import { serverlessResolver } from "./serverless.js";
import http from "node:http";
import { projectSlug, baseDomain } from "@runix/shared/domain";
import path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { db } from "@runix/db";
import { createRedisClient } from "@runix/queue";

const PROXY_PORT = Number(process.env.PROXY_PORT) || 8080;
const CACHE_TTL_SEC = 300;
const routeKey = (slug: string) => `runix:route:${slug}`;

type RouteTarget =
  | { type: "server"; port: number }
  | { type: "static"; staticDir: string };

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

function extractSlug(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const hostname = hostHeader.split(":")[0].toLowerCase();
  return projectSlug(hostname);
}

function withinRoot(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readStaticFile(root: string, filePath: string) {
  try {
    const resolved = await realpath(filePath);
    if (!withinRoot(root, resolved) || !(await stat(resolved)).isFile()) return null;
    return await readFile(resolved);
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
    const content = await readStaticFile(root, candidate);
    if (!content) continue;
    const ext = path.extname(candidate).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": content.length,
    });
    res.end(req.method === "HEAD" ? undefined : content);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not Found");
}

async function startProxy() {
  const redis = createRedisClient();
  await redis.connect();

  const resolveServerless = serverlessResolver(redis);
  async function serverlessRoute(slug: string, cached?: Parameters<typeof resolveServerless>[1]): Promise<RouteTarget | null> {
    const port = await resolveServerless(slug, cached);
    return port ? { type: "server", port } : null;
  }

  async function resolveRoute(slug: string): Promise<RouteTarget | null> {
    const cached = await redis.get(routeKey(slug)).catch(() => null);
    if (cached) {
      try {
        const target = JSON.parse(cached);
        if (target?.type === "serverless") return serverlessRoute(slug, target);
        if (target?.version === 2 && target.type === "server" && Number.isInteger(target.port) && target.port > 0 && target.port <= 65535) {
          return target;
        }
        if (target?.type === "static" && typeof target.staticDir === "string" && path.isAbsolute(target.staticDir)) {
          return target;
        }
      } catch {
        // Use Postgres when the cached route is invalid.
      }
    }

    const result = await db.query(
      `SELECT p.deployment_mode, d.port, d.static_dir, d.status
       FROM projects p
       LEFT JOIN deployments d ON p.active_deployment_id = d.id
       WHERE p.slug = $1`,
      [slug]
    );

    const deployment = result.rows[0];
    if (deployment?.deployment_mode === "serverless") return serverlessRoute(slug);
    if (!deployment || deployment.status !== "live") return null;

    const target: RouteTarget | null = deployment.static_dir
      ? { type: "static", staticDir: deployment.static_dir }
      : deployment.port ? { type: "server", port: Number(deployment.port) } : null;

    if (target) {
      await redis.set(routeKey(slug), JSON.stringify({ ...target, version: 2 }), { EX: CACHE_TTL_SEC, NX: true }).catch(() => {});
    }
    return target;
  }

  const server = http.createServer(async (req, res) => {
    const slug = extractSlug(req.headers.host);
    if (!slug) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(`Invalid host. Use <project-slug>.${baseDomain}`);
      return;
    }

    const started = performance.now();
    let countRequest = true;
    res.once("close", () => {
      if (!countRequest || !redis.isReady) return;
      const latencyKey = `runix:metrics:latency:${slug}`;
      const metrics = redis.multi().incr(`runix:metrics:req:${slug}`);
      if (res.statusCode >= 500 && res.statusCode < 600) metrics.incr(`runix:metrics:err:${slug}`);
      void metrics.lPush(latencyKey, String(Math.round(performance.now() - started)))
        .lTrim(latencyKey, 0, 49).exec().catch(() => {});
    });
    try {
      const target = await resolveRoute(slug);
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

      const { port } = target;
      const proxyReq = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${port}`,
          },
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(res, { end: true });
        }
      );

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

  server.listen(PROXY_PORT, "127.0.0.1", () => {
    console.log(`Runix Proxy listening for *.${baseDomain} on port ${PROXY_PORT}`);
  });
}

startProxy().catch(console.error);
