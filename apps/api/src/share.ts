import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";
import { instanceId } from "@runix/shared/container";
import { docker } from "@runix/shared/engine";
import { baseDomain } from "@runix/shared/domain";
import { requireAdmin } from "./auth.js";
import { TUNNEL_IMAGE, TUNNEL_NETWORK, TUNNEL_ORIGIN } from "./tunnel.js";

const name = (id: string) => "runix-share-" + instanceId().slice(0, 8) + "-" + id;

export function parseShareLog(log: string) {
  const url = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|$)/gi)?.at(-1) ?? null;
  const connected = log.lastIndexOf("Registered tunnel connection");
  if (Math.max(log.lastIndexOf("ERR Failed to"), log.lastIndexOf("Unregistered tunnel connection"),
      log.lastIndexOf("connection terminated")) > connected) return { status: "error", url: null };
  return { status: url && connected >= 0 ? "connected" : "connecting", url };
}

export async function shareStatus(id: string) {
  try {
    const { stdout } = await docker(["inspect", "--type", "container", "-f", "{{.State.Status}} {{.State.StartedAt}}", name(id)]);
    const [state, started] = stdout.trim().split(" ");
    if (state !== "running") return { status: state === "restarting" ? "connecting" : "error", url: null };
    // Docker retains logs across restarts. Ignore URLs from previous processes.
    const logs = await docker(["logs", "--since", started, name(id)], { maxBuffer: 12 * 1024 * 1024 });
    return parseShareLog(logs.stdout + "\n" + logs.stderr);
  } catch {
    return { status: "error", url: null };
  }
}

async function ensure(id: string, slug: string, retry = false) {
  const host = slug + "." + baseDomain;
  const current = await docker(["inspect", "--type", "container", "-f",
    '{{.State.Status}} {{index .Config.Labels "runix.origin"}}', name(id)]).catch(() => null);
  if (current) {
    const [state, origin] = current.stdout.trim().split(" ");
    if (origin === host + "@" + TUNNEL_ORIGIN && ["running", "restarting"].includes(state)) {
      if (!retry || (await shareStatus(id)).status !== "error") return;
    }
    await docker(["rm", "-f", name(id)]);
  }
  await docker(["run", "-d", "--name", name(id), "--restart", "unless-stopped", "--network", TUNNEL_NETWORK,
    "--label", "runix.system=share", "--label", "runix.instance=" + instanceId(), "--label", "runix.share=" + id,
    "--label", "runix.origin=" + host + "@" + TUNNEL_ORIGIN,
    "--log-driver=json-file", "--log-opt", "max-size=5m", "--log-opt", "max-file=2",
    TUNNEL_IMAGE, "tunnel", "--no-autoupdate", "--url", TUNNEL_ORIGIN, "--http-host-header", host], { timeout: 300000 });
}

// Serialize changes so a slow image pull cannot revive a removed link.
let pending = Promise.resolve();
function serial<T>(action: () => Promise<T>) {
  const next = pending.then(action);
  pending = next.then(() => {}, error => console.error("Public link:", error.message));
  return next;
}

async function remove(id: string) {
  await docker(["rm", "-f", name(id)]).catch(error => {
    if (!/No such container/i.test(error.stderr ?? "")) throw error;
  });
}

// Stop forwarding before the slug can be assigned to another project.
export function withoutShare<T>(id: string, action: () => Promise<T>) {
  return serial(async () => {
    if ((await db.query("SELECT 1 FROM quick_links WHERE project_id=$1", [id])).rowCount) await remove(id);
    return action();
  });
}

export function reconcileShares() {
  void serial(async () => {
    const { rows } = await db.query("SELECT p.id, p.slug FROM quick_links q JOIN projects p ON p.id=q.project_id WHERE p.server_id IS NULL");
    const { stdout } = await docker(["ps", "-a", "--filter", "label=runix.system=share",
      "--filter", "label=runix.instance=" + instanceId(), "--format", '{{.Label "runix.share"}}']);
    for (const id of stdout.trim().split(/\s+/)) {
      if (id && !rows.some(p => p.id === id)) await remove(id);
    }
    for (const p of rows) await ensure(p.id, p.slug).catch(() => console.error("Could not start public link for " + p.slug));
  });
}

export function registerShares(app: FastifyInstance) {
  app.route<{ Params: { id: string } }>({
    method: ["GET", "PUT", "DELETE"], url: "/projects/:id/share",
    schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } },
    async handler(req, reply) {
      if (!requireAdmin(req, reply)) return;
      reply.header("Cache-Control", "no-store");
      const { id } = req.params;
      const { rows: [p] } = await db.query(
        "SELECT slug, active_deployment_id, q.project_id FROM projects p LEFT JOIN quick_links q ON q.project_id=p.id WHERE p.id=$1 AND server_id IS NULL AND preview_number IS NULL", [id]);
      if (!p) return reply.code(400).send({ error: "Public links require a local, non-preview project." });
      if (req.method === "DELETE") {
        await serial(async () => {
          await remove(id);
          await db.query("DELETE FROM quick_links WHERE project_id=$1", [id]);
        });
        return reply.code(204).send();
      }
      if (req.method === "PUT") {
        if (!p.active_deployment_id) return reply.code(409).send({ error: "Deploy the project first." });
        await serial(async () => {
          const created = await db.query("INSERT INTO quick_links (project_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
          try {
            await ensure(id, p.slug, true);
          } catch (error) {
            // Never unexpectedly publish a first request later if Docker failed to start it.
            if (created.rowCount) {
              await db.query("DELETE FROM quick_links WHERE project_id=$1", [id]);
              await remove(id).catch(() => {});
            }
            throw error;
          }
        });
      } else if (!p.project_id) return { status: "off", url: null };
      return shareStatus(id);
    }
  });
}
