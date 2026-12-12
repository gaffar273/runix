import assert from "node:assert/strict";
import { test } from "node:test";
import { logKey, requestPath } from "@runix/queue";
import { serviceEvent } from "../src/service-events.js";
import { cpuUsage, memoryStats } from "../src/host-metrics.js";
import { buildRows, consumeLogs, filterRows, formatRow } from "../../web/src/log-stream.js";

test("project access history discards query strings and common token paths", () => {
  assert.equal(requestPath("/products?page=1&api_key=private"), "/products");
  assert.equal(requestPath("/invite/abc123?team=demo"), "/invite/[redacted]");
  assert.equal(requestPath("/" + "a".repeat(50)), "/[redacted]");
  assert.notEqual(logKey("project-a", "access"), logKey("project-b", "access"));
});

test("service events never forward raw environments, build output or request details", () => {
  assert.equal(serviceEvent("caddy", 1, "RUNIX_API_KEY=private"), undefined);
  assert.equal(serviceEvent("worker", 1, "untrusted app output"), undefined);
  const tls = serviceEvent("caddy", 2, JSON.stringify({ msg: "certificate obtained successfully",
    identifier: "app.test", privateKey: "private" }));
  assert.equal(tls?.text, "certificate obtained successfully · app.test");
  const api = serviceEvent("api", 3, JSON.stringify({ msg: "request completed", res: { statusCode: 500 },
    responseTime: 1.25, req: { url: "/auth?token=private" } }));
  assert.deepEqual(api, { time: 3, source: "api", level: "error", text: "HTTP 500 · 1.25 ms" });
  assert(!JSON.stringify(serviceEvent("worker", 1, "password=private", 3)).includes("private"));
});

test("CPU uses interval deltas and RAM excludes reclaimable cache", () => {
  const stats = cpuUsage([{ total: 100, idle: 10 }, { total: 50, idle: 20 }],
    [{ total: 200, idle: 35 }, { total: 150, idle: 95 }]);
  assert.deepEqual(stats, { perCore: [75, 25], percent: 50 });
  assert.equal(cpuUsage([], []).percent, null);
  assert.deepEqual(memoryStats("MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 12 kB\nSwapFree: 3 kB"),
    { total: 1024000, used: 768000, swap: 12288, swapUsed: 9216 });
});

test("SSE chunk boundaries, keepalive and build time fallback", async () => {
  const packets: any[] = [];
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(': keep-alive\n\ndata: {"ch');
      controller.enqueue('unk":"hello"}\n\ndata: {"done":"live"}\n');
      controller.enqueue('\n');
      controller.close();
    },
  });
  await consumeLogs(stream.getReader(), (row: any) => packets.push(row));
  assert.deepEqual(packets, [{ chunk: "hello" }, { done: "live" }]);
  const rows = buildRows("old build\n[2026-01-02T03:04:05.006Z] Warning: missing variable", "2026-01-01");
  assert(rows[0].approximate);
  assert.equal(formatRow(rows[1]), "2026-01-02T03:04:05.006Z  build  warn  Warning: missing variable");
  assert.deepEqual(filterRows(rows, "MISSING", "warn", "build", ""), [rows[1]]);
});
