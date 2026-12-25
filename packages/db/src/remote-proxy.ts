import { spawn } from "node:child_process";
import type { PoolClient } from "pg";
import { instanceId } from "@runix/shared/container";
import { appNetworks, ensureSharedNetwork, joinNetworks, SHARED_NETWORK } from "@runix/shared/network";
import { BUILDER_CONTAINER, docker, engineEnv, remoteEngine } from "@runix/shared/engine";
import { wwwCounterpart } from "@runix/shared/domain";
import { db } from "./client.js";
import { diskUsage, withServer } from "./ssh.js";

export const CADDY_IMAGE = "caddy:2.11.9-alpine";

async function ensureProxy(name: string, https: boolean, httpPort: number) {
  await ensureSharedNetwork();
  const found = await docker(["ps", "-a", "--filter", "name=^/" + name + "$", "--filter",
    "label=runix.instance=" + instanceId(), "--filter", "label=runix.system=proxy", "--format", "{{.State}}"]);
  if (found.stdout.trim()) {
    if (found.stdout.trim() !== "running") await docker(["start", name]);
    return;
  }
  // Caddy persists certificates in /data and the last accepted configuration in /config.
  await docker(["run", "-d", "--name", name, "--restart=unless-stopped", "--network=" + SHARED_NETWORK,
    "--label", "runix.instance=" + instanceId(), "--label", "runix.system=proxy",
    "-v", name + "-data:/data", "-v", name + "-config:/config",
    "-p", httpPort + ":80", ...(https ? ["-p", "443:443"] : []),
    CADDY_IMAGE, "caddy", "run", "--resume"]);
  await joinNetworks(name);
}

function reload(name: string, config: string) {
  return new Promise<void>((resolve, reject) => {
    // Named pipes do not support half-close. Read the exact length instead of waiting for EOF.
    const child = spawn("docker", ["exec", "-i", name, "sh", "-c",
      'head -c "$1" | caddy reload --adapter caddyfile --config -', "reload", String(Buffer.byteLength(config))],
      { env: engineEnv(), windowsHide: true, timeout: 20_000 });
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.stdout.resume();
    let error = "";
    child.stderr.on("data", chunk => { error = (error + chunk).slice(-2048); });
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Caddy reload failed. " + error.trim())));
    child.stdin.end(config);
  });
}

// Serialize configuration changes per host. Read the full routing table after taking the lock,
// including the invoking transaction's uncommitted deployment switch or project removal.
export async function syncProxy(client: PoolClient, provision = false) {
  const remote = remoteEngine.getStore();
  if (!remote) throw new Error("Missing SSH connection for proxy");
  const { rows: [server] } = await client.query("SELECT domain, https, http_port FROM servers WHERE id=$1 FOR UPDATE", [remote.id]);
  if (!server) throw new Error("Server was removed");
  if (provision) await ensureProxy(remote.proxy, server.https, server.http_port);
  const { rows } = await client.query(
    `SELECT p.id, p.slug, d.container_name, d.port, h.hostname, h.redirect_www,
            p.deployment_mode='compose' AND d.runtime_config->>'stableAlias'='true' AS stable_alias
     FROM projects p JOIN deployments d ON d.id=p.active_deployment_id
     LEFT JOIN domains h ON h.project_id=p.id AND h.verified_at IS NOT NULL
     WHERE p.server_id=$1 AND d.status='live' ORDER BY p.slug, h.hostname`, [remote.id]);
  const sites = new Map<string, string>();
  const redirects = new Map<string, string>();
  const scheme = server.https ? "https://" : "http://";
  for (const row of rows) {
    // Stateful Compose releases hand off the same alias. Caddy can keep the request
    // on its original handler until Docker DNS resolves the ready replacement.
    const app = row.stable_alias
      ? `reverse_proxy runix-live-${row.id}.invalid:${row.port} {
    lb_try_duration 120s
    lb_try_interval 200ms
  }`
      : "reverse_proxy " + row.container_name + ":" + row.port;
    sites.set(row.slug + "." + server.domain, app);
    if (!row.hostname) continue;
    sites.set(row.hostname, app);
    const other = row.redirect_www && wwwCounterpart(row.hostname);
    if (other) {
      const port = server.http_port === 80 ? "" : ":" + server.http_port;
      redirects.set(other, "redir " + scheme + row.hostname + port + "{uri} 308");
    }
  }
  for (const [host, rule] of redirects) if (!sites.has(host)) sites.set(host, rule);
  const config = [...sites].map(([host, rule]) => scheme + host + " {\n  " + rule + "\n}\n").join("\n");
  await reload(remote.proxy, config || ":80 {\n  respond 404\n}\n");
}

export async function checkServer(id: string) {
  try {
    await withServer(id, async ssh => {
      const { stdout } = await docker(["version", "--format", "{{.Server.Os}} {{.Server.Version}}"], { timeout: 15_000 });
      if (!stdout.startsWith("linux ")) throw new Error("Runix needs a Linux Docker engine");
      const disk = await diskUsage(ssh!);
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        await syncProxy(client, true);
        await client.query(`UPDATE servers SET checked_at=now(), docker_version=$2, disk_total=$3,
          disk_available=$4, error=NULL WHERE id=$1`, [id, stdout.trim().split(" ")[1], disk.total, disk.available]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
  } catch (error) {
    const message = (error as Error).message.slice(-1000);
    await db.query("UPDATE servers SET checked_at=now(), error=$2 WHERE id=$1", [id, message]);
    throw new Error(message);
  }
}

// Release the HTTP(S) ports only on a host that this install successfully provisioned.
// Keep certificate storage. Revoking the authorized key belongs to the host administrator.
// With `force`, a server that does not answer any more is removed from Runix anyway.
export async function removeServer(id: string, force = false) {
  const { rows: [server] } = await db.query(`SELECT docker_version FROM servers WHERE id=$1
    AND NOT EXISTS (SELECT 1 FROM projects WHERE server_id=$1)`, [id]);
  if (!server) return false;
  const remove = async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const { rows: [locked] } = await client.query("SELECT docker_version FROM servers WHERE id=$1 FOR UPDATE", [id]);
      if (!locked || locked.docker_version !== server.docker_version ||
          (await client.query("SELECT 1 FROM projects WHERE server_id=$1", [id])).rowCount) {
        await client.query("ROLLBACK");
        return false;
      }
      const remote = remoteEngine.getStore();
      if (remote) {
        const { stdout } = await docker(["ps", "-aq", "--filter", "name=^/" + remote.proxy + "$",
          "--filter", "label=runix.instance=" + instanceId(), "--filter", "label=runix.system=proxy"]);
        if (stdout.trim()) await docker(["rm", "-f", stdout.trim()]);
        // The build container only holds a cache.
        await docker(["rm", "-f", BUILDER_CONTAINER]).catch(() => {});
        await docker(["volume", "rm", BUILDER_CONTAINER + "_state"]).catch(() => {});
        for (const { name } of await appNetworks()) await docker(["network", "rm", name]).catch(() => {});
      }
      await client.query("DELETE FROM servers WHERE id=$1", [id]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };
  try {
    return await withServer(server.docker_version ? id : null, remove);
  } catch (error) {
    if (!force) throw error;
    return remove();
  }
}
