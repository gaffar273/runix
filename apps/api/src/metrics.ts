import { docker } from "@runix/shared/engine";
import type { FastifyInstance } from "fastify";
import { db, withServer } from "@runix/db";
import type { createRedisClient } from "@runix/queue";
import { requireAdmin } from "./auth.js";
import { hostMetrics } from "./host-metrics.js";

export function registerMetrics(app: FastifyInstance, redis: ReturnType<typeof createRedisClient>) {
  app.get("/admin/host-metrics", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return reply.header("Cache-Control", "no-store").send(await hostMetrics());
  });
  app.get<{ Params: { id: string } }>("/projects/:id/metrics", {
    schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } }
  }, async (req, reply) => {
    const { rows: [project] } = await db.query(
      `SELECT p.server_id, p.slug, d.status, d.container_name FROM projects p
       LEFT JOIN deployments d ON d.id = p.active_deployment_id WHERE p.id = $1`, [req.params.id]);
    if (!project) return reply.code(404).send({ error: "Project not found" });

    const { slug } = project;
    const [[requests, errors], samples] = await Promise.all([
      redis.mGet([`runix:metrics:req:${slug}`, `runix:metrics:err:${slug}`]),
      redis.lRange(`runix:metrics:latency:${slug}`, 0, 49),
    ]);
    const latencies = samples.map(Number).sort((a, b) => a - b);
    const proxy = {
      requests: Number(requests), errors: Number(errors),
      avgLatencyMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null,
      p95LatencyMs: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null,
    };
    let container = null;
    if (project.status === "live" && project.container_name) {
      try {
        const { stdout } = await withServer(project.server_id, () => docker(["stats", "--no-stream", "--format", "{{json .}}", project.container_name],
          { timeout: 4500 }));
        const stats = JSON.parse(stdout);
        const [memoryUsage, memoryLimit] = stats.MemUsage.split(" / ");
        const [networkInput, networkOutput] = stats.NetIO.split(" / ");
        container = { cpuPercent: parseFloat(stats.CPUPerc), memoryUsage, memoryLimit, networkInput, networkOutput,
          tasks: Number.parseInt(stats.PIDs, 10) || null };
      } catch {
        req.log.warn({ slug }, "Container stats unavailable");
      }
    }
    return reply.header("Cache-Control", "no-store").send({ proxy: project.server_id ? null : proxy, container });
  });
}
