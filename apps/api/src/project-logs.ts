import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { db } from "@runix/db";
import { logKey, type RedisClient, type LogEntry } from "@runix/queue";
import { docker } from "@runix/shared/engine";
import { accessFor, permits, requireAdmin } from "./auth.js";
import { serviceEvent, type ServiceEvent } from "./service-events.js";

export async function canKeepReading(req: FastifyRequest, id: string, deployment: boolean, privileged: boolean) {
  const project = await accessFor(req.caller, id, deployment);
  if (!permits(project?.role, "developer")) return false;
  if (req.caller.root) return true;
  const { rows: [account] } = await db.query(
    "SELECT u.is_admin FROM api_keys k JOIN users u ON u.id=k.user_id " +
    "WHERE k.key_hash=$1 AND k.user_id=$2 AND (k.expires_at IS NULL OR k.expires_at > now())",
    [req.credentialHash, req.caller.id]);
  return Boolean(account && (!privileged || account.is_admin));
}

// Only platform containers. Share the snapshot across viewers to bound Docker CLI work.
let snapshot: Promise<ServiceEvent[]> | undefined;
let expires = 0;
async function platformEvents() {
  const project = process.env.RUNIX_COMPOSE_PROJECT;
  if (!project) return JSON.parse(await readFile("/run/runix-journal/events.json", "utf8")) as ServiceEvent[];
  if (!snapshot || Date.now() >= expires) {
    expires = Date.now() + 3000;
    snapshot = Promise.all(["api", "worker", "proxy", "caddy", "postgres", "redis"].map(async source => {
      const logs = await docker(["logs", "--timestamps", "--tail", "150", project + "-" + source + "-1"],
        { timeout: 2500, maxBuffer: 2_000_000 }).catch(() => null);
      if (!logs) return null;
      const result: ServiceEvent[] = [];
      for (const line of (logs.stdout + "\n" + logs.stderr).split("\n")) {
        const split = line.indexOf(" ");
        if (split < 0) continue;
        const event = serviceEvent(source, Date.parse(line.slice(0, split)), line.slice(split + 1));
        if (event) result.push(event);
      }
      return result;
    })).then(parts => {
      if (!parts.some(Boolean)) throw Error("No platform logs");
      return parts.flatMap(part => part || []).sort((a, b) => a.time - b.time);
    });
  }
  return snapshot;
}

type Source = "access" | "proxy" | "server" | "build";
type Query = { deployment?: string };

export function registerProjectLogs(app: FastifyInstance, redis: RedisClient) {
  app.get<{ Params: { id: string; source: Source }; Querystring: Query }>("/projects/:id/logs/:source", {
    schema: {
      params: { type: "object", properties: { id: { type: "string", format: "uuid" },
        source: { enum: ["access", "proxy", "server", "build"] } } },
      querystring: { type: "object", properties: { deployment: { type: "string", format: "uuid" } } },
    },
  }, async (req, reply) => {
    const { id, source } = req.params;
    if (source === "server" && !requireAdmin(req, reply)) return;
    const platform = source === "server" || (source === "proxy" && req.caller.admin);
    const deployment = req.query.deployment;
    if (source === "build" && (!deployment || !(await db.query(
      "SELECT 1 FROM deployments WHERE project_id=$1 AND id=$2", [id, deployment])).rowCount))
      return reply.code(404).send({ error: "Deployment not found" });

    const response = reply.raw;
    if (response.destroyed) return;
    reply.hijack();
    const abort = new AbortController();
    response.once("close", () => abort.abort());
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no" });
    response.flushHeaders();
    const send = (payload: object) => response.write("data: " + JSON.stringify(payload) + "\n\n");
    let recheck = Date.now() + 15000;
    let cursor = "-", offset = 0, finished = false;
    let lastService: ServiceEvent | undefined, previousNotice: string | undefined;
    try {
      while (!response.destroyed) {
        if (Date.now() >= recheck) {
          if (!await canKeepReading(req, id, false, platform)) {
            send({ error: "Log access expired" });
            break;
          }
          recheck = Date.now() + 15000;
          if (!response.writableNeedDrain) response.write(": keep-alive\n\n");
        }
        if (!response.writableNeedDrain) {
          if (source === "build") {
            const { rows: [row] } = await db.query(
              "SELECT substr(build_logs, $3::int + 1) AS chunk, length(build_logs) AS total, " +
              "started_at, created_at, finished_at, error_message, status FROM deployments WHERE project_id=$1 AND id=$2",
              [id, deployment, offset]);
            if (!row) { send({ error: "Deployment removed" }); break; }
            if (row.chunk) send({ chunk: row.chunk, start: row.started_at || row.created_at });
            offset = row.total;
            // The worker flushes the last buffer just after committing final status.
            if (finished) {
              send({ done: row.status, failure: row.error_message, end: row.finished_at });
              break;
            }
            finished = !["queued", "building"].includes(row.status);
          } else {
            const events: LogEntry[] = [];
            if (source !== "server") {
              const rows = await redis.xRange(logKey(id, source), cursor, "+", { COUNT: 600 });
              for (const row of rows ?? []) {
                cursor = "(" + row.id;
                events.push(JSON.parse(row.message.entry));
              }
            }
            if (platform) {
              const logs = await platformEvents().catch(() => null);
              const notice = logs ? "" : "Service logs unavailable. Check the Runix journal reader or Compose services.";
              const filtered = logs?.filter(row => source === "server" || ["caddy", "proxy"].includes(row.source)) || [];
              let last = filtered.length - 1;
              while (last >= 0 && lastService && (filtered[last].time !== lastService.time ||
                filtered[last].source !== lastService.source || filtered[last].text !== lastService.text)) last--;
              if (notice !== previousNotice || (last < 0 && lastService) || (!lastService && filtered.length)) {
                send({ platform: filtered, notice });
              } else if (last < filtered.length - 1) {
                send({ platformDelta: filtered.slice(last + 1), notice });
              }
              lastService = filtered.at(-1);
              previousNotice = notice;
            }
            if (events.length) send({ events });
          }
        }
        await delay(1000, undefined, { signal: abort.signal });
      }
    } catch {
      if (!response.destroyed) send({ error: "Log stream interrupted. Refresh to reconnect." });
    } finally {
      if (!response.destroyed) response.end();
    }
  });
}
