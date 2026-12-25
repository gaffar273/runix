import http from "node:http";
import { pipeline } from "node:stream";

// Reuse upstream connections instead of opening a TCP connection per request.
const upstreamAgent = new http.Agent({ keepAlive: true, maxSockets: 512, maxFreeSockets: 64, timeout: 60_000 });

// Hop-by-hop headers describe one connection and must not be forwarded (RFC 9110 §7.6.1).
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate",
  "proxy-authorization", "te", "trailer", "upgrade"]);

export function forwardedHeaders(req: http.IncomingMessage) {
  const headers: http.OutgoingHttpHeaders = {};
  const listed = String(req.headers.connection ?? "").toLowerCase().split(",").map(name => name.trim());
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || listed.includes(name)) continue;
    headers[name] = value;
  }
  // The proxy only listens on loopback, behind Caddy, which already sets these. Fill them in
  // for direct local use so apps always see the client address, scheme and original host.
  const clientIp = req.socket.remoteAddress ?? "";
  headers["x-forwarded-for"] ??= clientIp;
  headers["x-forwarded-proto"] ??= "http";
  headers["x-forwarded-host"] ??= req.headers.host;
  headers["x-real-ip"] ??= String(headers["x-forwarded-for"]).split(",")[0].trim();
  return headers;
}

/**
 * Sends a request to an app container and streams its answer back. `onFailure` runs once when the
 * app is unreachable or stops answering, but not when the visitor leaves.
 */
export function forwardRequest(req: http.IncomingMessage, res: http.ServerResponse,
  target: { host: string; port: number }, onFailure: (error: Error) => void) {
  let done = false;
  const fail = (error: Error) => {
    if (done) return;
    done = true;
    onFailure(error);
    if (res.headersSent) {
      // Part of the answer is already on its way. Closing the connection is the only way left
      // to say it is incomplete; leaving it open would keep the visitor waiting forever.
      res.destroy();
    } else {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("Bad Gateway: container unreachable");
    }
  };

  const proxyReq = http.request({
    hostname: target.host,
    port: target.port,
    path: req.url,
    method: req.method,
    // The original Host is kept, so apps build correct absolute URLs and cookies.
    headers: forwardedHeaders(req),
    agent: upstreamAgent,
  }, proxyRes => {
    // "error" also reports a connection that closed before the whole body arrived.
    proxyRes.once("error", fail);
    const headers = { ...proxyRes.headers };
    for (const name of HOP_BY_HOP) delete headers[name];
    try {
      res.writeHead(proxyRes.statusCode ?? 502, headers);
    } catch (error) {
      // An app can answer with a status code or header Node refuses to send.
      fail(error as Error);
      proxyReq.destroy();
      return;
    }
    pipeline(proxyRes, res, () => {});
  });
  // The visitor went away: stop the upstream request instead of finishing it for nobody.
  res.once("close", () => {
    if (res.writableFinished) return;
    done = true;
    proxyReq.destroy();
  });
  proxyReq.on("error", fail);
  req.pipe(proxyReq, { end: true });
}
