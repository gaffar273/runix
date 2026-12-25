import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { forwardRequest } from "../src/forward.ts";
import { parseRange, serveStatic } from "../src/static.ts";
import { serverlessResolver } from "../src/serverless.ts";

const servers: (http.Server | net.Server)[] = [];
async function listen(server: http.Server | net.Server) {
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** A raw request, so tests see exactly how the connection ends. */
function get(port: number, url = "/", headers: http.OutgoingHttpHeaders = {}, method = "GET") {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; complete: boolean }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: url, method, headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", () => {});
      res.on("close", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks), complete: res.complete }));
    });
    req.setTimeout(5000, () => req.destroy(new Error("The proxy left the visitor waiting")));
    req.on("error", reject);
    req.end();
  });
}

let dir: string;
let site: number;
const video = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "runix-static-"));
  await mkdir(path.join(dir, "docs"));
  await writeFile(path.join(dir, "index.html"), "<h1>home</h1>");
  await writeFile(path.join(dir, "docs/index.html"), "docs");
  await writeFile(path.join(dir, "about.html"), "about");
  await writeFile(path.join(dir, "clip.mp4"), video);
  await writeFile(path.join(dir, "empty.mp4"), "");
  await writeFile(path.join(dir, "guide.pdf"), "%PDF");
  await writeFile(path.join(dir, "brand.ttf"), "font");
  await writeFile(path.join(dir, "app.css"), "body{}");
  await writeFile(path.join(dir, ".env"), "SECRET=1");
  site = await listen(http.createServer((req, res) => void serveStatic(dir, req, res)));
});
after(async () => {
  for (const server of servers) {
    if (server instanceof http.Server) server.closeAllConnections();
    server.close();
  }
  await rm(dir, { recursive: true, force: true });
});

function proxyTo(port: number) {
  const failures: string[] = [];
  return listen(http.createServer((req, res) =>
    forwardRequest(req, res, { host: "127.0.0.1", port }, error => failures.push(error.message)))).then(port => ({ port, failures }));
}

for (const [name, head] of [["a known length", "Content-Length: 1000"], ["chunks", "Transfer-Encoding: chunked"]]) {
  test(`an app that dies while answering with ${name} ends the visitor's request`, async () => {
    const app = await listen(net.createServer(socket => {
      socket.on("error", () => {});
      socket.once("data", () => {
        socket.write(`HTTP/1.1 200 OK\r\n${head}\r\n\r\n${head.startsWith("T") ? "5\r\nhello\r\n" : "hello"}`);
        setTimeout(() => socket.destroy(), 50);
      });
    }));
    const { port, failures } = await proxyTo(app);
    const answer = await get(port);
    assert.equal(answer.status, 200);
    assert.equal(answer.body.toString(), "hello");
    assert.equal(answer.complete, false, "A cut-off answer must not look finished");
    assert.equal(failures.length, 1);
  });
}

test("an unreachable app and an invalid status code become 502", async () => {
  const closed = net.createServer();
  const port = await listen(closed);
  await new Promise(resolve => closed.close(resolve));
  const unreachable = await proxyTo(port);
  assert.equal((await get(unreachable.port)).status, 502);
  assert.equal(unreachable.failures.length, 1);

  const odd = await proxyTo(await listen(net.createServer(socket => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end("HTTP/1.1 042 Odd\r\nContent-Length: 2\r\n\r\nhi"));
  })));
  assert.equal((await get(odd.port)).status, 502);
  assert.equal(odd.failures.length, 1);
});

test("a complete answer passes through, and a visitor who leaves is not an app failure", async () => {
  let aborted!: () => void;
  const stopped = new Promise<void>(resolve => { aborted = resolve; });
  const app = await listen(http.createServer((req, res) => {
    if (req.url === "/slow") {
      res.write("start");
      res.once("close", aborted);
      return;
    }
    res.setHeader("X-App", String(req.headers["x-forwarded-proto"]));
    res.end("done");
  }));
  const { port, failures } = await proxyTo(app);
  const answer = await get(port, "/ok");
  assert.deepEqual([answer.status, answer.body.toString(), answer.complete, answer.headers["x-app"]], [200, "done", true, "http"]);
  await new Promise<void>((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/slow", agent: false }, res => {
      res.once("data", () => { req.destroy(); resolve(); });
      res.on("error", () => {});
    }).on("error", reject);
  });
  await stopped;
  assert.deepEqual(failures, []);
});

test("static files have their own types", async () => {
  for (const [url, type] of Object.entries({ "/clip.mp4": "video/mp4", "/guide.pdf": "application/pdf", "/brand.ttf": "font/ttf",
    "/app.css": "text/css; charset=utf-8", "/": "text/html; charset=utf-8" })) {
    const answer = await get(site, url);
    assert.equal(answer.status, 200, url);
    assert.equal(answer.headers["content-type"], type, url);
  }
});

test("browsers can seek in a video", async () => {
  const full = await get(site, "/clip.mp4");
  assert.equal(full.headers["accept-ranges"], "bytes");
  assert(full.body.equals(video));
  for (const [range, start, end] of [["bytes=0-1", 0, 1], ["bytes=4000-", 4000, 4999], ["bytes=-10", 4990, 4999], ["bytes=10-999999", 10, 4999]] as const) {
    const part = await get(site, "/clip.mp4", { Range: range });
    assert.equal(part.status, 206, range);
    assert.equal(part.headers["content-range"], `bytes ${start}-${end}/5000`);
    assert.equal(part.headers["content-length"], String(end - start + 1));
    assert(part.body.equals(video.subarray(start, end + 1)), range);
  }
  const beyond = await get(site, "/clip.mp4", { Range: "bytes=5000-" });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers["content-range"], "bytes */5000");
  // A resumed download only continues the file it started with.
  const modified = full.headers["last-modified"]!;
  assert.equal((await get(site, "/clip.mp4", { Range: "bytes=0-1", "If-Range": modified })).status, 206);
  assert.equal((await get(site, "/clip.mp4", { Range: "bytes=0-1", "If-Range": new Date(0).toUTCString() })).status, 200);
  assert.equal((await get(site, "/clip.mp4", { Range: "bytes=0-1", "If-Range": full.headers.etag })).status, 200);
  // Caddy compresses text, so a range of it would be wrong.
  const css = await get(site, "/app.css", { Range: "bytes=0-1" });
  assert.deepEqual([css.status, css.headers["accept-ranges"], css.body.toString()], [200, undefined, "body{}"]);
});

test("range headers", () => {
  assert.equal(parseRange(undefined, 10), undefined);
  assert.equal(parseRange("bytes=0-1,3-4", 10), undefined);
  assert.equal(parseRange("items=0-1", 10), undefined);
  assert.equal(parseRange("bytes=5-2", 10), undefined);
  assert.equal(parseRange("bytes=-", 10), undefined);
  assert.equal(parseRange("bytes=-0", 10), null);
  assert.equal(parseRange("bytes=0-", 0), null);
  assert.deepEqual(parseRange("bytes=-99", 10), { start: 0, end: 9 });
});

test("static pages, caching and private files", async () => {
  assert.equal((await get(site, "/docs")).body.toString(), "docs");
  assert.equal((await get(site, "/about")).body.toString(), "about");
  assert.equal((await get(site, "/app/route")).body.toString(), "<h1>home</h1>");
  assert.equal((await get(site, "/missing.png")).status, 404);
  assert.equal((await get(site, "/.env")).status, 403);
  assert.equal((await get(site, "/%2e%2e/secret")).status, 403);
  assert.equal((await get(site, "/", {}, "POST")).status, 405);
  const etag = (await get(site, "/")).headers.etag!;
  const cached = await get(site, "/", { "If-None-Match": `"other", ${etag}` });
  assert.deepEqual([cached.status, cached.body.length], [304, 0]);
  const head = await get(site, "/clip.mp4", {}, "HEAD");
  assert.deepEqual([head.status, head.headers["content-length"], head.body.length], [200, "5000", 0]);
  const empty = await get(site, "/empty.mp4");
  assert.deepEqual([empty.status, empty.headers["content-length"], empty.complete], [200, "0", true]);
});

function serverless(idle = 300) {
  const state = { inspects: 0, queries: 0, starts: 0, running: true, startedAt: "t1", clock: 1_000_000, redis: new Map<string, string>() };
  const redis = { set: async (key: string, value: string) => { state.redis.set(key, value); return "OK"; } };
  const row = { id: "d1", status: "live", port: 3000, container_name: "app", image_tag: "image", runtime_config: { port: 3000, env: {} }, idle_timeout_sec: idle };
  const resolver = serverlessResolver(redis as any, {
    withServerlessProject: async (_slug: string, work: any) => work({ query: async () => { state.queries++; return { rows: [row] }; } }, "p1"),
    containerState: async () => { state.inspects++; return { running: state.running, startedAt: state.startedAt }; },
    changeContainerState: async (action: string) => { if (action === "start") { state.starts++; state.running = true; state.startedAt = "t" + (state.starts + 1); } },
    appHost: (name: string) => name, mappedPort: async () => 3000, waitForPort: async () => {},
    runContainer: async () => {}, connectLinkedDatabases: async () => {}, projectEnv: async () => ({}),
  } as any, () => state.clock);
  const route = () => JSON.parse(state.redis.get("runix:route:app") ?? "null") ?? undefined;
  return { state, resolver, request: () => resolver.resolve("app", route()) };
}

test("warm serverless requests do not ask Docker or Postgres every time", async () => {
  const { state, request } = serverless();
  await request();
  const { inspects, queries } = state;
  for (let i = 0; i < 20; i++) {
    state.clock += 200;
    assert.deepEqual(await request(), { host: "app", port: 3000, projectId: "p1" });
  }
  assert.deepEqual([state.inspects, state.queries], [inspects, queries], "4 seconds of traffic needs no new check");
  assert.equal(Number(state.redis.get("runix:last_active:app")) * 1000, state.clock, "Activity keeps the container awake");
  state.clock += 5000;
  await request();
  assert.equal(state.inspects, inspects + 1, "The container is checked again after 5 seconds");
});

test("the warm path never outlives a sleep, a deployment or a crash", async () => {
  const { state, resolver, request } = serverless();
  await request();
  // The reaper stops the container and removes the route.
  state.running = false;
  state.redis.delete("runix:route:app");
  await request();
  assert.equal(state.starts, 1);
  // A deployment publishes a route without a start time.
  let { inspects } = state;
  state.redis.set("runix:route:app", JSON.stringify({ id: "d2", port: 3000 }));
  await request();
  assert(state.inspects > inspects);
  // The proxy could not reach the container.
  ({ inspects } = state);
  state.running = false;
  resolver.forget("app");
  await request();
  assert.deepEqual([state.starts, state.inspects > inspects], [2, true]);
});

test("a short idle timeout bounds how long the warm path is trusted", async () => {
  const { state, resolver } = serverless(4);
  await resolver.resolve("app");
  const route = JSON.parse(state.redis.get("runix:route:app")!);
  state.redis.delete("runix:last_active:app");
  const { inspects } = state;
  state.clock += 2000;
  await resolver.resolve("app", route);
  assert(state.inspects > inspects);
});
