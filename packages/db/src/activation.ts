import { syncProxy } from "./remote-proxy.js";
import { remoteEngine } from "@runix/shared/engine";
import { randomUUID } from "node:crypto";
import type { createRedisClient } from "@runix/queue";
import { connectNetwork, ensureNetwork } from "@runix/shared/network";
import { mappedPort, removeContainer, retireContainer, runContainer, waitForReady } from "@runix/shared/container";
import { db } from "./client.js";
import { connectLinkedDatabases, projectEnv } from "./databases.js";
import { sealValues } from "./secrets.js";

type RuntimeConfig = { port: number; env: Record<string, string> };
type Artifact =
  | { staticDir: string }
  | { imageTag: string; containerName: string; port: number; config: RuntimeConfig }
  | { compose: true; containerName: string; port: number; imageTag?: never;
      config: { stableAlias: boolean; services: string[]; public: string; healthCheckPath: string | null } };

export class DeploymentError extends Error {
  /** `code` lets a client react to one particular problem. */
  constructor(readonly statusCode: number, message: string, readonly code?: string) { super(message); }
}

async function cleanup(name: string, graceful = false) {
  await (graceful ? retireContainer(name) : removeContainer(name))
    .catch(error => console.warn("Container cleanup failed:", name, error.message));
}

// A build supplies its new artifact. A rollback restores the saved artifact under the same project lock.
export async function activateDeployment(redis: ReturnType<typeof createRedisClient>, projectId: string,
  deploymentId: string, artifact?: Artifact) {
  const client = await db.connect();
  let candidate = artifact && "containerName" in artifact ? artifact.containerName : null;
  let previous: string | null = null;
  let published: { key: string; value: string } | undefined;
  try {
    await client.query("BEGIN");
    const { rows: [project] } = await client.query(
      "SELECT id, user_id, team_id, slug, server_id, active_deployment_id, compose_pending_id, deployment_mode, env_vars, container_port, health_check_path, memory_limit_mb, cpu_limit, pids_limit FROM projects WHERE id = $1 FOR UPDATE",
      [projectId]);
    if (!project) throw new DeploymentError(404, "Project not found");
    if (project.server_id !== (remoteEngine.getStore()?.id ?? null)) throw new Error("Deployment server changed");
    if (project.deployment_mode === "compose" && (!artifact || !("compose" in artifact) || project.compose_pending_id !== deploymentId)) {
      throw new DeploymentError(409, "Compose projects require a new stack deployment");
    }
    const { rows: [target] } = await client.query(
      // Locks the row, so a concurrent cancel waits for this activation to finish.
      "SELECT status, static_dir, image_tag FROM deployments WHERE id = $1 AND project_id = $2 FOR UPDATE",
      [deploymentId, projectId]);
    if (!target) throw new DeploymentError(404, "Deployment not found in project");
    if (artifact && target.status !== "building") {
      throw new DeploymentError(409, target.status === "cancelled" ? "Deployment was cancelled" : `Deployment is ${target.status}`);
    }

    if (!artifact) {
      const staticSite = !project.server_id && project.deployment_mode === "static";
      if (!["live", "sleeping"].includes(target.status) || !(staticSite ? target.static_dir : target.image_tag)) {
        throw new DeploymentError(400, "Deployment has no successful artifact to restore");
      }
      if (project.active_deployment_id === deploymentId) {
        await client.query("COMMIT");
        return;
      }
      if (staticSite) {
        artifact = { staticDir: target.static_dir };
      } else {
        candidate = `runix-${project.slug}-${randomUUID()}`;
        const config = { port: project.deployment_mode === "static" ? 8080 : project.container_port, env: await projectEnv(projectId, project.env_vars, client) };
        await connectLinkedDatabases(project, client);
        await runContainer(candidate, target.image_tag, config.port, config.env, project,
          { labels: { "runix.project": project.slug, "runix.deployment": deploymentId } });
        const port = await mappedPort(candidate, config.port);
        await waitForReady(candidate, port, { healthCheckPath: project.health_check_path,
          timeoutMs: (Number(process.env.RUNIX_READY_TIMEOUT_SEC) || 60) * 1000 });
        artifact = { imageTag: target.image_tag, containerName: candidate, port, config };
      }
    }

    if (project.active_deployment_id && project.active_deployment_id !== deploymentId) {
      const { rows: [old] } = await client.query("SELECT container_name FROM deployments WHERE id = $1", [project.active_deployment_id]);
      // The Compose worker retires the entire stack after commit.
      if (project.deployment_mode !== "compose") previous = old?.container_name;
      await client.query("UPDATE deployments SET container_name = NULL, port = NULL WHERE id = $1", [project.active_deployment_id]);
    }
    const container = "containerName" in artifact ? artifact : null;
    const staticDir = "staticDir" in artifact ? artifact.staticDir : null;
    // What the proxy starts a sleeping app with, or what the next Compose release needs to know.
    const config = !container || !["serverless", "compose"].includes(project.deployment_mode) ? null
      : "env" in container.config ? { ...container.config, env: await sealValues(container.config.env, client) } : container.config;
    await client.query(
      `UPDATE deployments SET status = 'live', static_dir = $2, container_name = $3, port = $4,
         image_tag = $5, runtime_config = $6, finished_at = COALESCE(finished_at, NOW()), updated_at = NOW()
       WHERE id = $1`,
      [deploymentId, staticDir, container?.containerName, container?.port, container?.imageTag, config]);
    await client.query(`UPDATE projects SET active_deployment_id = $2,
      compose_pending_id = CASE WHEN deployment_mode = 'compose' THEN active_deployment_id END WHERE id = $1`, [projectId, deploymentId]);
    if (project.server_id) {
      if ("compose" in artifact && artifact.config.stableAlias) {
        await connectNetwork(await ensureNetwork(project), artifact.containerName, "runix-live-" + projectId + ".invalid");
      }
      await syncProxy(client);
    } else {
      const key = `runix:route:${project.slug}`;
      const value = JSON.stringify({ version: 2, id: deploymentId, projectId, type: project.deployment_mode,
        ...(container ? { port: container.port } : { staticDir }) });
      published = { key, value };
      await redis.set(key, value, { EX: 300 });
    }
    await client.query("COMMIT");
  } catch (error) {
    if (published) {
      await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end",
        { keys: [published.key], arguments: [published.value] }).catch(() => {});
    }
    await client.query("ROLLBACK");
    if (candidate && !(artifact && "compose" in artifact)) await cleanup(candidate);
    throw error;
  } finally {
    client.release();
  }
  // Traffic already goes to the new version; let the old one finish in-flight requests.
  if (previous) await cleanup(previous, true);
}
