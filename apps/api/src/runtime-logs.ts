import { engineEnv } from "@runix/shared/engine";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { FastifyInstance } from "fastify";
import { canKeepReading } from "./project-logs.js";
import { db, withServer } from "@runix/db";

export function registerRuntimeLogs(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/deployments/:id/runtime-logs", {
    schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } }
  }, async (req, reply) => {
    const { rows: [deployment] } = await db.query(
      `SELECT p.server_id, d.id, d.container_name, p.deployment_mode, p.active_deployment_id = d.id AS active,
              CASE WHEN p.deployment_mode='compose' THEN d.runtime_config->'services' END AS services
       FROM deployments d JOIN projects p ON p.id = d.project_id WHERE d.id = $1`, [req.params.id]);
    if (!deployment) return reply.code(404).send({ error: "Deployment not found" });
    if (!deployment.active || !deployment.container_name || deployment.deployment_mode === "static") {
      return reply.code(400).send({ error: "This deployment has no active container" });
    }
    const { service, format } = req.query as { service?: string; format?: string };
    const structured = format === "json";
    if (service && !deployment.services?.includes(service)) {
      return reply.code(404).send({ error: "Unknown service for this deployment" });
    }
    const container = service ? `runix-compose-${deployment.id}-${service}` : deployment.container_name;
    return withServer(deployment.server_id, async () => {
      if (reply.raw.destroyed) return;
      reply.hijack();
      const response = reply.raw;
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no" });
      response.flushHeaders();
      const child = spawn("docker", ["logs", "-f", "--tail", structured ? "500" : "100", ...(structured ? ["--timestamps"] : []), container], {
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: engineEnv()
      });
      const streams = [child.stdout, child.stderr];
      for (const stream of streams) {
        createInterface({ input: stream, crlfDelay: Infinity }).on("line", line => {
          const stamp = structured && /^([0-9T:.-]+Z) /.exec(line);
          const data = structured ? JSON.stringify({ runtime: {
            time: stamp ? Date.parse(stamp[1]) : Date.now(), source: stream === child.stderr ? "stderr" : "stdout",
            text: line.slice(stamp ? stamp[0].length : 0, 16384),
          } }) : line;
          if (!response.destroyed && !response.write(`data: ${data}\n\n`)) {
            streams.forEach(input => input.pause());
          }
        });
      }
      response.on("drain", () => streams.forEach(input => input.resume()));
      const heartbeat = setInterval(async () => {
        if (!await canKeepReading(req, req.params.id, true, false).catch(() => false)) return stop();
        if (!response.writableNeedDrain) response.write(": keep-alive\n\n");
      }, 15000);
      function stop() {
        clearInterval(heartbeat);
        if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
      }
      response.once("close", stop);
      child.on("error", error => req.log.error(error, "Docker logs failed"));
      child.once("close", code => {
        clearInterval(heartbeat);
        if (!response.destroyed) response.end(`event: end\ndata: ${code === 0 ? "Log stream ended" : "Docker log stream unavailable"}\n\n`);
      });
      await new Promise<void>(resolve => child.once("close", () => resolve()));
    });
  });
}
