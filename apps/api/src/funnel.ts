import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";
import type { createRedisClient } from "@runix/queue";
import { dockerEnv, instanceId } from "@runix/shared/container";
import { domainKey } from "@runix/shared/domain";
import { canAccessProject, requireAdmin } from "./auth.js";
import { TUNNEL_NETWORK, TUNNEL_ORIGIN } from "./tunnel.js";

/**
 * Tailscale Funnel: public HTTPS for a machine with no public IP, through the admin's tailnet.
 * Funnel only serves a node's own name (<node>.<tailnet>.ts.net), never wildcards or custom
 * domains, so Runix runs one small Tailscale node per published app, plus one for the dashboard
 * if wanted. Each node forwards to Caddy: apps to the tunnel origin (8081), where the proxy finds
 * the project from the node's name (funnels.hostname); the dashboard to its own origin (8082).
 */

const docker = promisify(execFile);
const IMAGE = process.env.RUNIX_TAILSCALE_IMAGE || "tailscale/tailscale:v1.90.9";
/** Caddy's dashboard-only origin, reached the same way as the tunnel origin. */
export const DASHBOARD_ORIGIN = process.env.RUNIX_DASHBOARD_ORIGIN || "http://localhost:8082";
const STATE_DIR = "/var/lib/tailscale";
const SERVE_CONFIG = "/run/runix/serve.json";
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const AUTH_KEY = /^tskey-auth-[A-Za-z0-9_-]{10,}$/;

type Redis = ReturnType<typeof createRedisClient>;
type Row = { name: string; project_id: string | null; hostname: string | null };
type Status = "connected" | "connecting" | "error" | "stopped";
type NodeStatus = { status: Status; detail: string; hostname?: string };

/** Container and state volume of a node; the instance prefix keeps two installs on one Docker apart. */
const containerOf = (name: string) => `runix-funnel-${instanceId().slice(0, 8)}-${name}`;

async function savedKey(): Promise<string | null> {
  const { rows: [row] } = await db.query("SELECT value FROM settings WHERE key = 'tailscale'");
  return typeof row?.value?.authKey === "string" ? row.value.authKey : null;
}

/** Funnel on 443 for the node's own name, forwarding everything to the target. */
function serveConfig(target: string) {
  const host = "${TS_CERT_DOMAIN}:443";
  return JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: { [host]: { Handlers: { "/": { Proxy: target } } } },
    AllowFunnel: { [host]: true },
  });
}

async function startNode(row: Row, authKey: string) {
  const container = containerOf(row.name);
  await docker("docker", ["rm", "-f", container]).catch(() => {});
  // The auth key is a secret: Docker copies it from the CLI's environment, never its arguments.
  const env = dockerEnv({
    TS_AUTHKEY: authKey,
    TS_HOSTNAME: row.name,
    TS_STATE_DIR: STATE_DIR,
    // The node keeps its identity in the state volume; the key is only used to join once.
    TS_AUTH_ONCE: "true",
    TS_SERVE_CONFIG: SERVE_CONFIG,
    RUNIX_SERVE_CONFIG: serveConfig(row.project_id ? TUNNEL_ORIGIN : DASHBOARD_ORIGIN),
  });
  try {
    await docker("docker", ["run", "-d", "--name", container, "--restart", "unless-stopped",
      "--network", TUNNEL_NETWORK, "--label", "runix.system=funnel", "--label", `runix.instance=${instanceId()}`,
      "--label", `runix.funnel=${row.name}`, "-v", `${container}:${STATE_DIR}`,
      "--log-driver=json-file", "--log-opt", "max-size=5m", "--log-opt", "max-file=2",
      ...env.args, "--entrypoint", "sh", IMAGE, "-c",
      // containerboot reads the serve config from a file; write it from the environment first.
      `mkdir -p ${SERVE_CONFIG.replace(/\/[^/]+$/, "")} && printf '%s' "$RUNIX_SERVE_CONFIG" > ${SERVE_CONFIG} && exec /usr/local/bin/containerboot`,
    ], { env: env.env, timeout: 300_000 });
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim().split("\n").pop();
    throw new Error(`Docker could not start the Tailscale node ${row.name}${stderr ? `: ${stderr}` : ""}`);
  }
}

/** Logs the node out (so it leaves the tailnet), then removes its container and state. */
async function removeNode(name: string) {
  const container = containerOf(name);
  await docker("docker", ["exec", container, "tailscale", "logout"], { timeout: 20_000 }).catch(() => {});
  await docker("docker", ["rm", "-f", container]).catch(() => {});
  await docker("docker", ["volume", "rm", "-f", container]).catch(() => {});
}

const capability = (caps: Record<string, unknown>, name: string) =>
  Object.keys(caps).some(key => key === name || key.endsWith(`/cap/${name}`));

/** What a node is doing: its container, then Tailscale's own state. */
async function nodeStatus(name: string): Promise<NodeStatus> {
  const container = containerOf(name);
  let state: string;
  try {
    ({ stdout: state } = await docker("docker", ["container", "inspect", "-f", "{{.State.Running}} {{.RestartCount}}", container]));
  } catch {
    return { status: "stopped", detail: "The node is not running." };
  }
  const [running, restarts] = state.trim().split(" ");
  if (running === "true") {
    const status = await docker("docker", ["exec", container, "tailscale", "status", "--json", "--peers=false"],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }).then(({ stdout }) => JSON.parse(stdout), () => null);
    const backend: string | undefined = status?.BackendState;
    const dnsName = typeof status?.Self?.DNSName === "string" ? status.Self.DNSName.replace(/\.$/, "").toLowerCase() : "";
    if (backend === "Running" && dnsName) {
      const caps = status.Self.CapMap;
      // Only judged when Tailscale lists the node's capabilities at all.
      if (caps && typeof caps === "object" && Object.keys(caps).length) {
        if (!capability(caps, "funnel")) return { status: "error", hostname: dnsName,
          detail: "Connected to the tailnet, but its access policy does not allow Funnel for this device (see the steps below)." };
        if (!capability(caps, "https")) return { status: "error", hostname: dnsName,
          detail: "Connected to the tailnet, but HTTPS certificates are off. Turn on HTTPS under DNS in the Tailscale admin console." };
      }
      return { status: "connected", hostname: dnsName, detail: "Public through Tailscale Funnel." };
    }
    if (backend === "NeedsMachineAuth") {
      return { status: "error", detail: "Waiting for approval: approve the device in the Tailscale admin console (Machines)." };
    }
    if (Number(restarts) === 0) return { status: "connecting", detail: "Joining the tailnet." };
  }
  // A failed login (bad, expired or used-up key) makes containerboot exit and Docker restart it.
  const { stdout, stderr } = await docker("docker", ["logs", "--tail", "300", container], { maxBuffer: 4 * 1024 * 1024 })
    .catch(() => ({ stdout: "", stderr: "" }));
  const lines = (stdout + stderr).split("\n").map(line => line.trim()).filter(Boolean).reverse();
  // Login failures first ("backend error: invalid key: ..."); warnings and health notes are noise.
  const problem = lines.find(line => /backend error:/i.test(line))
    ?? lines.find(line => /failed to auth|tailscale up failed/i.test(line))
    ?? lines.find(line => /\b(failed|invalid|expired)\b/i.test(line) && !/\[warning\]|health\(|magicsock/i.test(line));
  const clean = (line: string) => line.replace(/^(?:boot:\s*)?\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d\s+/, "").replace(/^backend error:\s*/i, "").replace(/\.$/, "").slice(0, 300);
  if (problem) {
    const keyProblem = /auth|key|login/i.test(problem) ? " Check that the auth key is valid, reusable and not expired, then save it again." : "";
    return { status: "error", detail: "Tailscale: " + clean(problem) + "." + keyProblem };
  }
  return running === "true"
    ? { status: "connecting", detail: "Joining the tailnet." }
    : { status: "error", detail: "The node stopped." };
}

let chain: Promise<unknown> = Promise.resolve();

/**
 * Makes the running nodes match the funnels table: starts missing ones, removes ones whose row
 * is gone (a deleted project, say) and records each connected node's DNS name for the proxy.
 * Calls run one after another.
 */
export function reconcileFunnels(redis: Redis) {
  const next = chain.then(() => reconcile(redis));
  chain = next.catch(error => console.error("Tailscale Funnel:", (error as Error).message));
  return next;
}

async function reconcile(redis: Redis) {
  const key = await savedKey();
  const { rows } = await db.query<Row>("SELECT name, project_id, hostname FROM funnels");
  const wanted = key ? rows : [];
  const { stdout } = await docker("docker", ["ps", "-a", "--filter", "label=runix.system=funnel",
    "--filter", `label=runix.instance=${instanceId()}`, "--format", '{{.Label "runix.funnel"}}']);
  const running = new Set(stdout.split("\n").map(name => name.trim()).filter(Boolean));
  for (const name of running) {
    if (!wanted.some(row => row.name === name)) await removeNode(name);
  }
  for (const row of wanted) {
    if (!running.has(row.name)) {
      await startNode(row, key!).catch(error => console.error(error.message));
      continue;
    }
    const { hostname } = await nodeStatus(row.name);
    if (hostname && hostname !== row.hostname) {
      // A name another row already has is left alone; the admin sees the node without a URL.
      const updated = await db.query("UPDATE funnels SET hostname = $2 WHERE name = $1 AND NOT EXISTS (SELECT 1 FROM funnels WHERE hostname = $2)",
        [row.name, hostname]);
      if (updated.rowCount) {
        await redis.del([domainKey(hostname), ...row.hostname ? [domainKey(row.hostname)] : []]).catch(() => {});
      }
    }
  }
}

/** Keeps the nodes running and their names current while the API runs. */
export function startFunnels(redis: Redis) {
  reconcileFunnels(redis).catch(() => {});
  setInterval(() => reconcileFunnels(redis).catch(() => {}), 60_000).unref();
}

export function registerFunnels(app: FastifyInstance, redis: Redis) {
  app.get("/admin/tailscale", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    reply.header("Cache-Control", "no-store");
    const configured = Boolean(await savedKey());
    const { rows } = await db.query(
      `SELECT f.name, f.hostname, p.id, p.name AS project_name, p.slug
       FROM funnels f LEFT JOIN projects p ON p.id = f.project_id ORDER BY f.project_id IS NOT NULL, f.name`);
    const funnels = await Promise.all(rows.map(async row => {
      const status = configured ? await nodeStatus(row.name) : { status: "stopped" as Status, detail: "No auth key." };
      const hostname = row.hostname ?? null;
      return {
        name: row.name,
        project: row.id ? { id: row.id, name: row.project_name, slug: row.slug } : null,
        hostname,
        url: hostname ? `https://${hostname}` : null,
        status: status.status,
        detail: status.detail,
      };
    }));
    return { configured, image: IMAGE, funnels };
  });

  app.put<{ Body: { authKey: string } }>("/admin/tailscale", { schema: { body: {
    type: "object", required: ["authKey"], properties: { authKey: { type: "string", minLength: 10, maxLength: 500 } },
  } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const authKey = req.body.authKey.trim();
    if (!AUTH_KEY.test(authKey)) {
      return reply.code(400).send({ error: "That is not a Tailscale auth key. It starts with tskey-auth- (Settings → Keys in the Tailscale admin console)." });
    }
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('tailscale', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify({ authKey })]);
    // Nodes that never joined (a bad key, say) start over with the new key; joined ones keep their identity.
    const { rows } = await db.query<Row>("SELECT name FROM funnels");
    for (const { name } of rows) {
      if ((await nodeStatus(name)).hostname === undefined) await removeNode(name);
    }
    await reconcileFunnels(redis);
    return reply.code(204).send();
  });

  app.delete("/admin/tailscale", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { rows } = await db.query<{ hostname: string | null }>("DELETE FROM funnels RETURNING hostname");
    await db.query("DELETE FROM settings WHERE key = 'tailscale'");
    const keys = rows.flatMap(row => row.hostname ? [domainKey(row.hostname)] : []);
    if (keys.length) await redis.del(keys).catch(() => {});
    await reconcileFunnels(redis);
    return reply.code(204).send();
  });

  app.post<{ Body: { projectId?: string | null; name?: string } }>("/admin/tailscale/funnels", { schema: { body: {
    type: "object", properties: {
      projectId: { anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] },
      name: { type: "string", maxLength: 63 },
    },
  } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!await savedKey()) return reply.code(400).send({ error: "Add a Tailscale auth key first." });
    const projectId = req.body.projectId ?? null;
    let fallback = "runix";
    if (projectId) {
      if (!await canAccessProject(req.caller, projectId)) return reply.code(404).send({ error: "Project not found" });
      const { rows: [project] } = await db.query("SELECT slug FROM projects WHERE id = $1 AND server_id IS NULL", [projectId]);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      fallback = project.slug;
    }
    const { rows: [existing] } = await db.query("SELECT name FROM funnels WHERE project_id IS NOT DISTINCT FROM $1", [projectId]);
    if (existing) {
      return reply.code(409).send({ error: `${projectId ? "This project" : "The dashboard"} is already published through Funnel (node ${existing.name}).` });
    }
    const name = (req.body.name?.trim().toLowerCase() || fallback);
    if (!NAME.test(name)) {
      return reply.code(400).send({ error: "The machine name may use lowercase letters, digits and dashes (up to 63), not starting or ending with a dash." });
    }
    try {
      await db.query("INSERT INTO funnels (name, project_id) VALUES ($1, $2)", [name, projectId]);
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      const constraint = (error as { constraint?: string }).constraint ?? "";
      return reply.code(409).send({ error: constraint === "funnels_pkey"
        ? `A node named ${name} already exists. Choose another machine name.`
        : projectId ? "This project is already published through Funnel." : "The dashboard is already published through Funnel." });
    }
    await reconcileFunnels(redis);
    return reply.code(201).send({ name });
  });

  app.delete<{ Params: { name: string } }>("/admin/tailscale/funnels/:name", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { rows: [row] } = await db.query<{ hostname: string | null }>(
      "DELETE FROM funnels WHERE name = $1 RETURNING hostname", [req.params.name]);
    if (!row) return reply.code(404).send({ error: "No such Funnel node" });
    if (row.hostname) await redis.del(domainKey(row.hostname)).catch(() => {});
    await reconcileFunnels(redis);
    return reply.code(204).send();
  });
}
