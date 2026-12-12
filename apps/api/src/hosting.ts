import type { FastifyInstance } from "fastify";
import { readFile, stat } from "node:fs/promises";
import { db } from "@runix/db";
import type { RedisClient } from "@runix/queue";
import { instanceId } from "@runix/shared/container";
import { docker } from "@runix/shared/engine";
import { projectUrl } from "@runix/shared/domain";
import { requireAdmin } from "./auth.js";
import { shareStatus } from "./share.js";

async function powerState() {
  const file = "/tmp/runix-power";
  try {
    if (Date.now() - (await stat(file)).mtimeMs > 90000) return null;
    const value = (await readFile(file, "utf8")).trim();
    if (["awake", "sleeping-soon", "monitoring"].includes(value)) return value;
  } catch { /* The Windows helper is optional. */ }
  return null;
}

export function registerHosting(app: FastifyInstance, redis: RedisClient) {
  // Only a local launcher can stop hosting. It owns the countdown in infra/docker/pause.mjs.
  const noticeKey = () => "hosting:pause:" + instanceId();
  async function notice() {
    const key = noticeKey();
    const [value, ttl] = await redis.multi().get(key).pTTL(key).execTyped();
    if (typeof value === "string" && value.startsWith("launcher:")) {
      const deadline = Number(value.split(":")[1]);
      return { pauseInMs: Math.max(0, deadline - Date.now()), automatic: true };
    }
    return { pauseInMs: Math.max(0, Number(ttl)) };
  }
  app.get("/hosting/warnings", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return { ...await notice(), ...(req.caller.admin && { power: await powerState() }) };
  });
  app.put("/admin/pause-notice", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    // A retry or a second admin must not restart the countdown.
    await redis.set(noticeKey(), "1", { EX: 120, NX: true });
    return notice();
  });
  app.delete("/admin/pause-notice", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await redis.del(noticeKey());
    return { pauseInMs: 0 };
  });
  app.get("/admin/power", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    reply.header("Cache-Control", "no-store");
    return { power: await powerState() };
  });
  app.get("/admin/hosting", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    reply.header("Cache-Control", "no-store");
    const { rows } = await db.query(
      `SELECT p.id, p.slug, p.name, p.server_id, s.domain, s.http_port, s.https,
              d.status, d.container_name, d.static_dir, q.project_id AS shared
       FROM projects p LEFT JOIN servers s ON s.id=p.server_id LEFT JOIN deployments d ON d.id=p.active_deployment_id
       LEFT JOIN project_access a ON a.project_id=p.id AND a.user_id=$1
       LEFT JOIN quick_links q ON q.project_id=p.id WHERE ($2 OR a.role IS NOT NULL) ORDER BY p.name`,
      [req.caller.id, req.caller.root]);
    const running = await docker(["ps", "--filter", "status=running", "--format", "{{.Names}}"], { timeout: 5000 })
      .then(({ stdout }) => new Set(stdout.trim().split(/\s+/)), () => null);
    const projects = await Promise.all(rows.map(async p => {
      let state = p.status ?? "inactive";
      if (p.server_id) state += " (remote)";
      else if (p.status === "live" && p.container_name) {
        state = !running ? "unknown" : running.has(p.container_name) ? "running" : "stopped";
      } else if (p.status === "live" && p.static_dir) {
        state = await stat(p.static_dir).then(info => info.isDirectory() ? "static" : "missing", () => "missing");
      }
      return { id: p.id, name: p.name, url: projectUrl(p.slug, p), state, share: p.shared ? await shareStatus(p.id) : null };
    }));
    return { docker: Boolean(running), power: await powerState(), projects };
  });
}
