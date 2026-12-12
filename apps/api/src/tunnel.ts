import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";
import { dockerEnv, instanceId } from "@runix/shared/container";
import { baseDomain, runixMode } from "@runix/shared/domain";
import { requireAdmin } from "./auth.js";

/**
 * Cloudflare Tunnel: public HTTPS URLs for a machine with no public IP (a laptop, a home server
 * behind a router). The admin creates a tunnel in Cloudflare and pastes its token; Runix runs
 * the cloudflared connector next to its own services. Cloudflare sends the tunnel's public
 * hostnames to Caddy's origin port (8081), which serves the dashboard, apps and custom domains.
 */

const docker = promisify(execFile);
const connector = () => "runix-cloudflared-" + instanceId().slice(0, 8);
export const TUNNEL_IMAGE = process.env.RUNIX_CLOUDFLARED_IMAGE || "cloudflare/cloudflared:2026.11.2";
/** Host install: cloudflared shares the host's network and reaches Caddy on localhost. */
export const TUNNEL_NETWORK = process.env.RUNIX_TUNNEL_NETWORK || "host";
export const TUNNEL_ORIGIN = process.env.RUNIX_TUNNEL_ORIGIN || "http://localhost:8081";

type TunnelToken = { accountTag: string; tunnelId: string };

/** A tunnel token is base64 JSON: {"a": account tag, "t": tunnel id, "s": secret}. */
export function parseTunnelToken(token: string): TunnelToken {
  let parsed: { a?: unknown; t?: unknown; s?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(token.trim(), "base64").toString("utf8"));
  } catch {
    throw new Error("That is not a tunnel token. Copy the token from the cloudflared install command in Cloudflare.");
  }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof parsed?.a !== "string" || typeof parsed.t !== "string" || !uuid.test(parsed.t) || typeof parsed.s !== "string") {
    throw new Error("That is not a tunnel token. Copy the token from the cloudflared install command in Cloudflare.");
  }
  return { accountTag: parsed.a, tunnelId: parsed.t.toLowerCase() };
}

async function savedToken(): Promise<string | null> {
  const { rows: [row] } = await db.query("SELECT value FROM settings WHERE key = 'tunnel'");
  return typeof row?.value?.token === "string" ? row.value.token : null;
}

/** The tunnel's id, for the CNAME target of custom domains (<id>.cfargotunnel.com). */
export async function tunnelId() {
  const token = await savedToken();
  try {
    return token ? parseTunnelToken(token).tunnelId : null;
  } catch {
    return null;
  }
}

async function removeConnector() {
  await docker("docker", ["rm", "-f", connector()]).catch(() => {});
}

async function startConnector(token: string) {
  await removeConnector();
  // The token is a secret: Docker copies it from the CLI's environment, never from its arguments.
  const env = dockerEnv({ TUNNEL_TOKEN: token });
  try {
    await docker("docker", ["run", "-d", "--name", connector(), "--restart", "unless-stopped",
      "--network", TUNNEL_NETWORK, "--label", "runix.system=tunnel", "--label", "runix.instance=" + instanceId(),
      "--log-driver=json-file", "--log-opt", "max-size=5m", "--log-opt", "max-file=2",
      ...env.args, TUNNEL_IMAGE, "tunnel", "--no-autoupdate", "run"], { env: env.env, timeout: 300_000 });
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim().split("\n").pop();
    throw new Error(`Docker could not start the tunnel connector${stderr ? `: ${stderr}` : ""}`);
  }
}

type Status = "connected" | "connecting" | "error" | "stopped";

/** What the connector is doing, read from its state and its last log lines. */
async function connectorStatus(): Promise<{ status: Status; detail: string }> {
  let state: string;
  try {
    ({ stdout: state } = await docker("docker", ["container", "inspect", "-f", "{{.State.Running}} {{.RestartCount}}", connector()]));
  } catch {
    return { status: "stopped", detail: "The connector is not running." };
  }
  const [running, restarts] = state.trim().split(" ");
  const { stdout, stderr } = await docker("docker", ["logs", "--tail", "60", connector()], { maxBuffer: 1024 * 1024 })
    .catch(() => ({ stdout: "", stderr: "" }));
  const lines = (stdout + stderr).split("\n").map(line => line.trim()).filter(Boolean);
  const problem = [...lines].reverse().find(line => / ERR | error=|Unauthorized|failed to/i.test(line));
  // A connection registered after the last error means the connector recovered.
  const lastConnected = lines.map(line => /Registered tunnel connection/i.test(line)).lastIndexOf(true);
  const connected = lastConnected >= 0;
  const lastProblem = problem ? lines.lastIndexOf(problem) : -1;
  const clean = (line: string) => line.replace(/^\S+\s+(?:INF|ERR|WRN)\s+/, "").slice(0, 300);
  if (running === "true" && connected && lastConnected > lastProblem) {
    return { status: "connected", detail: "Cloudflare reaches this server through the tunnel." };
  }
  if (problem && (running !== "true" || Number(restarts) > 0 || lastProblem > lastConnected)) {
    return { status: "error", detail: clean(problem) };
  }
  return running === "true"
    ? { status: "connecting", detail: "The connector is starting." }
    : { status: "error", detail: "The connector stopped." };
}

export function registerTunnel(app: FastifyInstance) {
  app.get("/admin/tunnel", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    reply.header("Cache-Control", "no-store");
    const token = await savedToken();
    const id = token ? parseTunnelToken(token).tunnelId : null;
    return {
      mode: runixMode,
      baseDomain,
      origin: TUNNEL_ORIGIN,
      // What to enter as public hostnames in Cloudflare for this tunnel.
      hostnames: baseDomain === "localhost" ? [] : [baseDomain, `*.${baseDomain}`],
      tunnel: id ? { id, cname: `${id}.cfargotunnel.com`, ...await connectorStatus() } : null,
    };
  });

  app.put<{ Body: { token: string } }>("/admin/tunnel", { schema: { body: {
    type: "object", required: ["token"], properties: { token: { type: "string", minLength: 20, maxLength: 4096 } },
  } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    let token = req.body.token.trim();
    // People often paste the whole install command; keep the token from its end.
    const fromCommand = /(?:--token\s+|install\s+)([A-Za-z0-9+/=_-]{40,})\s*$/.exec(token);
    if (fromCommand) token = fromCommand[1];
    let parsed: TunnelToken;
    try {
      parsed = parseTunnelToken(token);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('tunnel', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify({ token })]);
    await startConnector(token);
    return reply.code(201).send({ id: parsed.tunnelId });
  });

  app.delete("/admin/tunnel", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await removeConnector();
    await db.query("DELETE FROM settings WHERE key = 'tunnel'");
    return reply.code(204).send();
  });
}

/** Starts the connector after a restart of the API if it is configured but missing. */
export async function ensureTunnel() {
  const token = await savedToken();
  if (!token) return;
  // Upgrade only a pre-v5 connector with this installation's exact saved credential.
  const legacy = await docker("docker", ["inspect", "--type", "container", "-f", "{{json .Config}}", "runix-cloudflared"])
    .then(({ stdout }) => JSON.parse(stdout), () => null);
  if (legacy?.Labels?.["runix.system"] === "tunnel" && !legacy.Labels["runix.instance"] &&
      legacy.Env?.includes("TUNNEL_TOKEN=" + token)) {
    await docker("docker", ["rm", "-f", "runix-cloudflared"]);
  }
  const { status } = await connectorStatus();
  if (status === "stopped") await startConnector(token).catch(error => console.error(error.message));
}
