import { serverlessResolver } from "./serverless.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { appHost, mappedPort } from "@runix/shared/container";
import http from "node:http";
import net from "node:net";
import { baseDomain, domainKey, projectSlug, redirectEntry, wwwCounterpart } from "@runix/shared/domain";
import path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { db, loadInstanceId } from "@runix/db";
import { createRedisClient, recordEvent, requestPath } from "@runix/queue";

const PROXY_PORT = Number(process.env.PROXY_PORT) || 8080;
// Loopback behind Caddy on a host install; 0.0.0.0 when Runix runs in Docker and Caddy is another container.
const PROXY_HOST = process.env.PROXY_HOST || "127.0.0.1";
const CACHE_TTL_SEC = 300;
// The API drops a domain's cache entry when the domain is added or removed; this only bounds staleness.
const DOMAIN_CACHE_TTL_SEC = 60;
const routeKey = (slug: string) => `runix:route:${slug}`;

// Reuse upstream connections instead of opening a TCP connection per request.
const upstreamAgent = new http.Agent({ keepAlive: true, maxSockets: 512, maxFreeSockets: 64, timeout: 60_000 });

// Hop-by-hop headers describe one connection and must not be forwarded (RFC 9110 §7.6.1).
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate",
  "proxy-authorization", "te", "trailer", "upgrade"]);

function forwardedHeaders(req: http.IncomingMessage) {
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

type RouteTarget =
  | { type: "server"; host: string; port: number; projectId: string }
  | { type: "static"; staticDir: string; projectId: string };

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

function hostnameOf(hostHeader: string | undefined) {
  return hostHeader?.split(":")[0].toLowerCase().replace(/\.$/, "") || null;
}

function withinRoot(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readStaticFile(root: string, filePath: string) {
  try {
    const resolved = await realpath(filePath);
    const info = await stat(resolved);
    if (!withinRoot(root, resolved) || !info.isFile()) return null;
    return { content: await readFile(resolved), etag: `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function serveStatic(staticDir: string, req: http.IncomingMessage, res: http.ServerResponse) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" });
    res.end("Method Not Allowed");
    return;
  }

  let urlPath: string;
  try {
    urlPath = decodeURIComponent((req.url ?? "/").split("?", 1)[0]);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Invalid URL encoding");
    return;
  }

  const root = await realpath(staticDir);
  const filePath = path.resolve(root, `.${urlPath}`);
  const privatePath = urlPath.toLowerCase().split("/").some((name) =>
    name === "node_modules" || (name.startsWith(".") && name !== ".well-known")
  );
  if (!urlPath.startsWith("/") || /[\\:\u0000]/.test(urlPath) || privatePath || !withinRoot(root, filePath)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  const candidates = [filePath, path.join(filePath, "index.html")];
  if (filePath !== root && !path.extname(filePath)) {
    candidates.push(`${filePath}.html`, path.join(root, "index.html"));
  }

  for (const candidate of candidates) {
    const file = await readStaticFile(root, candidate);
    if (!file) continue;
    const ext = path.extname(candidate).toLowerCase();
    // Bundlers put a content hash in asset names (app.3f9a1c.js): those never change.
    const fingerprinted = /[.-](?=[a-z0-9_-]*\d)[a-z0-9_-]{8,}\.(?:js|mjs|css|woff2?|png|jpe?g|gif|svg|webp|avif|wasm)$/i.test(candidate)
      && !candidate.endsWith(".html");
    const headers = {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": fingerprinted ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate",
      ETag: file.etag,
      "X-Content-Type-Options": "nosniff",
    };
    if (req.headers["if-none-match"] === file.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": file.content.length });
    res.end(req.method === "HEAD" ? undefined : file.content);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not Found");
}

async function startProxy() {
  const redis = createRedisClient();
  await redis.connect();
  // Woken serverless containers carry this install's label (see loadInstanceId).
  await loadInstanceId();

  const resolveServerless = serverlessResolver(redis);
  // Docker can publish a different host port after a restart. A new proxy must
  // verify persisted server routes before it forwards even the first request.
  const proxyInstance = randomUUID();
  async function serverlessRoute(slug: string, cached?: Parameters<typeof resolveServerless>[1]): Promise<RouteTarget | null> {
    const upstream = await resolveServerless(slug, cached);
    return upstream ? { type: "server", ...upstream } : null;
  }

  type HostAnswer = { slug: string } | { redirect: string } | null;
  const answerOf = (entry: string): HostAnswer => entry.startsWith(redirectEntry(""))
    ? { redirect: entry.slice(redirectEntry("").length) }
    : entry ? { slug: entry } : null;

  /**
   * What a request's Host serves: a project (<slug>.<base domain> or a custom domain), or a
   * redirect from the www/apex counterpart of a custom domain to the domain itself.
   */
  async function resolveHost(hostHeader: string | undefined): Promise<HostAnswer> {
    const hostname = hostnameOf(hostHeader);
    if (!hostname) return null;
    if (hostname === baseDomain || hostname.endsWith(`.${baseDomain}`)) {
      const slug = projectSlug(hostname);
      return slug ? { slug } : null;
    }

    const cached = await redis.get(domainKey(hostname)).catch(() => null);
    if (cached !== null) return answerOf(cached);
    // A verified custom domain, or the name of the project's Tailscale Funnel node (<node>.<tailnet>.ts.net).
    const { rows: [row] } = await db.query(
      `SELECT p.slug FROM domains d JOIN projects p ON p.id = d.project_id WHERE d.hostname = $1 AND d.verified_at IS NOT NULL
       UNION ALL SELECT p.slug FROM funnels f JOIN projects p ON p.id = f.project_id WHERE f.hostname = $1
       LIMIT 1`, [hostname]);
    let entry: string = row?.slug ?? "";
    // A domain of its own always wins; only otherwise can the counterpart redirect it.
    const counterpart = row ? null : wwwCounterpart(hostname);
    if (counterpart && (await db.query(
      "SELECT 1 FROM domains WHERE hostname = $1 AND verified_at IS NOT NULL AND redirect_www", [counterpart])).rowCount) {
      entry = redirectEntry(counterpart);
    }
    // Unknown hostnames are cached as "", so random Host headers do not reach Postgres every time.
    await redis.set(domainKey(hostname), entry, { EX: DOMAIN_CACHE_TTL_SEC }).catch(() => {});
    return answerOf(entry);
  }

  /** The project slug for a request's Host; redirects have none. */
  async function resolveSlug(hostHeader: string | undefined): Promise<string | null> {
    const answer = await resolveHost(hostHeader);
    return answer && "slug" in answer ? answer.slug : null;
  }

  // Hold incoming requests before opening an upstream connection. A single poller
  // serves all waiting requests for a project, including WebSocket handshakes.
  const switching = new Map<string, Promise<RouteTarget | null>>();
  async function waitForSwitch(slug: string) {
    const deadline = Date.now() + 120_000;
    do {
      await delay(150);
      if (!await redis.exists("runix:switch:" + slug)) return;
    } while (Date.now() < deadline);
    throw new Error("Timed out waiting for Compose services");
  }

  async function resolveRoute(slug: string): Promise<RouteTarget | null> {
    const [cached, pending] = await redis.mGet([routeKey(slug), "runix:switch:" + slug]).catch(() => [null, null]);
    if (pending) {
      // Recheck Docker once for the whole group after the switch.
      let waiting = switching.get(slug);
      if (!waiting) {
        waiting = waitForSwitch(slug).finally(() => switching.delete(slug)).then(() => resolveRoute(slug));
        switching.set(slug, waiting);
      }
      return waiting;
    }
    if (cached) {
      try {
        const target = JSON.parse(cached);
        if (target?.type === "serverless") return serverlessRoute(slug, target);
        if (target?.projectId && target.verifiedBy === proxyInstance && target.type === "server" && typeof target.host === "string" &&
            Number.isInteger(target.port) && target.port > 0 && target.port <= 65535) {
          return target;
        }
        if (target?.projectId && target.type === "static" && typeof target.staticDir === "string" && path.isAbsolute(target.staticDir)) {
          return target;
        }
      } catch {
        // Use Postgres when the cached route is invalid.
      }
    }

    const result = await db.query(
      `SELECT p.id AS project_id, p.deployment_mode, d.id, d.container_name, d.port, d.static_dir, d.status
       FROM projects p
       LEFT JOIN deployments d ON p.active_deployment_id = d.id
       WHERE p.slug = $1 AND p.server_id IS NULL`,
      [slug]
    );

    const deployment = result.rows[0];
    if (deployment?.deployment_mode === "serverless") return serverlessRoute(slug);
    if (!deployment || deployment.status !== "live") return null;

    if (deployment.static_dir) {
      const target = { type: "static" as const, staticDir: deployment.static_dir, projectId: deployment.project_id };
      await redis.set(routeKey(slug), JSON.stringify({ ...target, version: 2 }), { EX: CACHE_TTL_SEC, NX: true }).catch(() => {});
      return target;
    }
    if (!deployment.container_name) return null;
    const port = await mappedPort(deployment.container_name);
    if (port !== deployment.port) {
      await db.query("UPDATE deployments SET port = $1 WHERE id = $2 AND container_name = $3 AND port IS NOT DISTINCT FROM $4",
        [port, deployment.id, deployment.container_name, deployment.port]);
    }
    const target = { type: "server" as const, host: appHost(deployment.container_name), port, projectId: deployment.project_id };
    const verified = JSON.stringify({ ...target, version: 2, id: deployment.id, verifiedBy: proxyInstance });
    // A deployment or rollback may have published a newer route during docker inspect.
    await redis.eval("if (redis.call('get',KEYS[1]) or '') == ARGV[1] then return redis.call('set',KEYS[1],ARGV[2],'EX',ARGV[3]) end",
      { keys: [routeKey(slug)], arguments: [cached ?? "", verified, String(CACHE_TTL_SEC)] }).catch(() => {});
    return target;
  }

  const server = http.createServer(async (req, res) => {
    // A reserved host lets the installer verify both direct and Caddy-routed traffic
    // without claiming a path on any customer site.
    if (req.headers.host === "runix-probe.invalid" && req.url === "/ready") {
      res.setHeader("X-Runix-Listener", process.env.RUNIX_STANDBY === "1" ? "standby" : "primary");
      res.writeHead(redis.isReady ? 200 : 503);
      res.end();
      return;
    }
    const started = performance.now();
    let answer: HostAnswer;
    try {
      answer = await resolveHost(req.headers.host);
    } catch (err: any) {
      console.error("Proxy lookup failed:", err.message);
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Internal Proxy Error");
      return;
    }
    if (answer && "redirect" in answer) {
      // Caddy and tunnels say how the visitor connected; keep that scheme and any port.
      const scheme = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
      const port = /:\d+$/.exec(req.headers.host ?? "")?.[0] ?? "";
      res.writeHead(308, { Location: `${scheme}://${answer.redirect}${port}${req.url ?? "/"}`, "Content-Type": "text/plain" });
      res.end(`Moved to ${answer.redirect}`);
      return;
    }
    const slug = answer?.slug ?? null;
    if (!slug) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end(`Unknown host. Use <project-slug>.${baseDomain} or a domain added to a project.`);
      return;
    }

    let route: RouteTarget | null = null;
    let countRequest = true;
    res.once("close", () => {
      if (!countRequest || !redis.isReady) return;
      if (route) {
        const status = res.writableFinished ? res.statusCode : 499;
        const latency = Math.round((performance.now() - started) * 100) / 100;
        const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
        const time = Date.now();
        recordEvent(redis, route.projectId, "access", { time, level, source: "http", status,
          method: req.method, latency, text: requestPath(req.url ?? "/") });
        recordEvent(redis, route.projectId, "proxy", { time, level, source: "route", status,
          text: hostnameOf(req.headers.host) + " → " + (route.type === "static" ? "static site" : "container") +
            (status === 502 ? " · upstream unavailable" : "") });
      }
      const latencyKey = `runix:metrics:latency:${slug}`;
      const metrics = redis.multi().incr(`runix:metrics:req:${slug}`);
      if (res.statusCode >= 500 && res.statusCode < 600) metrics.incr(`runix:metrics:err:${slug}`);
      void metrics.lPush(latencyKey, String(Math.round(performance.now() - started)))
        .lTrim(latencyKey, 0, 49).exec().catch(() => {});
    });
    try {
      const target = route = await resolveRoute(slug);
      if (res.destroyed) return;
      if (!target) {
        countRequest = false;
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end(`No live deployment found for "${slug}"`);
        return;
      }

      if (target.type === "static") {
        await serveStatic(target.staticDir, req, res);
        return;
      }

      const proxyReq = http.request(
        {
          hostname: target.host,
          port: target.port,
          path: req.url,
          method: req.method,
          // The original Host is kept, so apps build correct absolute URLs and cookies.
          headers: forwardedHeaders(req),
          agent: upstreamAgent,
        },
        (proxyRes) => {
          const headers = { ...proxyRes.headers };
          for (const name of HOP_BY_HOP) delete headers[name];
          res.writeHead(proxyRes.statusCode ?? 502, headers);
          proxyRes.pipe(res, { end: true });
        }
      );
      // The visitor went away: stop the upstream request instead of finishing it for nobody.
      res.once("close", () => { if (!res.writableFinished) proxyReq.destroy(); });

      proxyReq.on("error", async (err) => {
        console.error(`Proxy error for ${slug}:`, err.message);
        // Evict stale route so next request re-checks Postgres
        await redis.del(routeKey(slug)).catch(() => {});
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Bad Gateway: container unreachable");
        }
      });

      req.pipe(proxyReq, { end: true });
    } catch (err: any) {
      console.error("Proxy lookup failed:", err.message);
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Internal Proxy Error");
    }
  });

  // WebSockets (and other Upgrade requests) are tunnelled as raw TCP once the upstream accepts.
  server.on("upgrade", async (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const reject = (status: string) => {
      if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    let slug: string | null;
    let target: RouteTarget | null;
    try {
      slug = await resolveSlug(req.headers.host);
      if (!slug) return reject("404 Not Found");
      target = await resolveRoute(slug);
    } catch (error) {
      console.error("Proxy lookup failed:", (error as Error).message);
      return reject("500 Internal Server Error");
    }
    if (socket.destroyed) return;
    if (!target) return reject("404 Not Found");
    if (target.type !== "server") return reject("400 Bad Request");

    const upstream = net.connect(target.port, target.host);
    upstream.setNoDelay(true);
    socket.setNoDelay(true);
    upstream.once("connect", () => {
      const headers = forwardedHeaders(req);
      // Upgrade needs its Connection/Upgrade headers, which forwardedHeaders strips.
      headers.connection = "Upgrade";
      headers.upgrade = req.headers.upgrade;
      let head_ = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item !== undefined) head_ += `${name}: ${String(item).replace(/[\r\n]/g, "")}\r\n`;
        }
      }
      upstream.write(head_ + "\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.once("error", async (error) => {
      console.error(`WebSocket proxy error for ${slug}:`, error.message);
      await redis.del(routeKey(slug)).catch(() => {});
      reject("502 Bad Gateway");
    });
    upstream.once("close", () => socket.destroy());
    socket.once("close", () => upstream.destroy());
  });

  // Slowloris protection without cutting off long requests that are actively sending.
  server.headersTimeout = 30_000;
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;

  const listener = process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === "1"
    ? { fd: 3 }
    : { port: PROXY_PORT, host: PROXY_HOST };
  server.listen(listener, () => {
    console.log(`Runix Proxy listening for *.${baseDomain} and custom domains on port ${PROXY_PORT}`);
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      console.log(`${signal} received: draining connections...`);
      server.close(() => process.exit(0));
      server.closeIdleConnections();
      // Long-lived connections (WebSockets, SSE) get a few seconds, then the process exits.
      setTimeout(() => process.exit(0), 10_000).unref();
    });
  }
}

startProxy().catch((error) => {
  console.error("Proxy failed to start:", error);
  process.exit(1);
});
