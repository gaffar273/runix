import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { activateDeployment, db, CADDY_IMAGE, withServer } from "@runix/db";
import type { RedisClient } from "@runix/queue";
import { composeContainers, composeLabels, removeCompose } from "@runix/shared/compose";
import { mappedPort, waitForReady } from "@runix/shared/container";
import { connectNetwork, ensureNetwork } from "@runix/shared/network";
import { projectUrl } from "@runix/shared/domain";
import { docker, remoteEngine } from "@runix/shared/engine";
import { composePlan, type StackProject } from "./compose-plan.js";
import { withBuilder } from "./builder.js";
import { recordImageSize, runBuild, runCommandStream } from "./docker.js";

const labelArgs = (labels: Record<string, string>) =>
  Object.entries(labels).flatMap(([key, value]) => ["--label", key + "=" + value]);

// A distinct Compose project for each release, but stable, project-owned volumes.
async function ensureVolume(name: string, project: string) {
  const labels = composeLabels(project);
  await docker(["volume", "create", ...labelArgs(labels), name]);
  const { stdout } = await docker(["volume", "inspect", "--format", "{{json .Labels}}", name]);
  const actual = JSON.parse(stdout);
  if (Object.entries(labels).some(([k, v]) => actual?.[k] !== v)) throw new Error("Volume belongs to another project");
}

async function restoreStack(redis: RedisClient, slug: string, active: string, names: string[]) {
  if (names.length) {
    await docker(["start", ...names]);
    const { rows: [old] } = await db.query(
      "SELECT container_name, port, runtime_config FROM deployments WHERE id=$1", [active]);
    const port = remoteEngine.getStore() ? old.port : await mappedPort(old.container_name);
    await waitForReady(old.container_name, port, { healthCheckPath: old.runtime_config?.healthCheckPath, timeoutMs: 120_000 });
  }
  if (!remoteEngine.getStore()) await redis.del(["runix:route:" + slug, "runix:switch:" + slug]);
}

// The advisory lock is released by Postgres even if the worker is killed. Re-read the
// committed pointer under that lock so a restart never retires the winning release.
async function withStack(redis: RedisClient, projectId: string,
  deploy?: (previous: string | null) => Promise<void>) {
  const lock = await db.connect();
  try {
    const { rows: [row] } = await lock.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held", [projectId]);
    if (!row.held) {
      if (!deploy) return;
      throw new Error("Another deployment is changing this stack. Try again when it finishes.");
    }
    const { rows: [project] } = await lock.query(
      "SELECT active_deployment_id, compose_pending_id, slug FROM projects WHERE id=$1", [projectId]);
    if (!project) throw new Error("Project was deleted");
    const { active_deployment_id: active, compose_pending_id: pending } = project;
    if (pending && pending !== active) {
      await removeCompose(projectId, pending);
      if (active) {
        const names = await composeContainers(projectId, active);
        await restoreStack(redis, project.slug, active, names);
      }
      await lock.query("UPDATE projects SET compose_pending_id=NULL WHERE id=$1", [projectId]);
    }
    await deploy?.(active);
  } finally {
    lock.release(true);
  }
}

export async function recoverCompose(redis: RedisClient) {
  const { rows } = await db.query("SELECT id, server_id FROM projects WHERE compose_pending_id IS NOT NULL");
  for (const project of rows) {
    await withServer(project.server_id, () => withStack(redis, project.id))
      .catch(error => console.error("Compose recovery failed for", project.id, error.message));
  }
}

export async function deployCompose(redis: RedisClient, project: StackProject, dir: string,
  options: { envVars: Record<string, string>; onLog: (chunk: string) => void; signal: AbortSignal }) {
  const { envVars, onLog, signal } = options;
  const { id, project_id: projectId } = project;
  const remote = !!remoteEngine.getStore();
  const plan = await composePlan(dir, project, envVars, projectUrl(project.slug, project), remote);
  const stableAlias = remote && plan.volumeNames.length > 0;
  const timeout = Number(process.env.RUNIX_READY_TIMEOUT_SEC) || 120;
  onLog(`Docker Compose • public service ${plan.name} on port ${plan.port}\n`);
  // An empty directory keeps Compose from discovering unrelated .env or override files.
  const cwd = await mkdtemp(path.join(tmpdir(), "runix-compose-"));
  const compose = (args: string[]) => runCommandStream("docker",
    ["compose", "--progress", "plain", "-p", plan.stack, "-f", "-", ...args], onLog,
    { signal, cwd, input: plan.input, env: { ...process.env, COMPOSE_DISABLE_ENV_FILE: "1" } });
  try {
    await withStack(redis, projectId, async previous => {
      const old = previous ? await composeContainers(projectId, previous) : [];
      await db.query("UPDATE projects SET compose_pending_id=$2 WHERE id=$1", [projectId, id]);
      let stopped = false;
      try {
        signal.throwIfAborted();
        const network = await ensureNetwork(project);
        if (plan.builds.length) await withBuilder({ onLog }, async (command, env) => {
          for (const build of plan.builds) {
            onLog("Building " + build.image + "\n");
            await runBuild([...command, "--progress=plain", "-f", build.dockerfile,
              ...labelArgs(plan.labels), "-t", build.image, build.context], onLog, { signal, env });
          }
        });
        for (const name of plan.volumeNames) await ensureVolume(name, projectId);
        // Finish all pulls and validate the stack before interrupting a stateful release.
        await compose(["create", "--no-build", "--quiet-pull"]);
        // Connect before startup for linked databases. Only the unique container name is
        // registered on the owner's bridge, never the stack's short service aliases.
        if (!stableAlias) await connectNetwork(network, plan.container);
        if (old.length && plan.volumeNames.length) {
          onLog("Holding new requests while switching the stack's volumes\n");
          if (!remote) await redis.set("runix:switch:" + project.slug, id, { EX: 300 });
          stopped = true;
          await docker(["stop", "-t", "10", ...old]);
        }
        await compose(["up", "-d", "--no-build", "--no-recreate", "--pull", "never", "--wait", "--wait-timeout", String(timeout)]);
        await recordImageSize(id, plan.container, onLog);
        const port = await mappedPort(plan.container, plan.port);
        // A stateful SSH target must pass readiness on its private bridge before
        // becoming resolvable by Caddy. Never advertise two writers on one alias.
        await waitForReady(plan.container, port, {
          healthCheckPath: project.health_check_path, timeoutMs: timeout * 1000, signal,
          probeNetwork: stableAlias ? { name: plan.stack + "_default", image: CADDY_IMAGE } : undefined,
        });
        signal.throwIfAborted();
        await activateDeployment(redis, projectId, id, {
          compose: true, containerName: plan.container, port,
          config: { stableAlias, services: plan.services, public: plan.name, healthCheckPath: project.health_check_path },
        });
      } catch (error) {
        const result = await db.query("SELECT compose_pending_id FROM projects WHERE id=$1", [projectId]);
        if (result.rows[0]?.compose_pending_id !== id) throw error;
        await removeCompose(projectId, id);
        if (stopped && previous) {
          onLog("Restarting the previous stack\n");
          await restoreStack(redis, project.slug, previous, old);
        }
        await db.query("UPDATE projects SET compose_pending_id=NULL WHERE id=$1", [projectId]);
        throw error;
      }
      if (previous) {
        try {
          if (stopped && !remote) await redis.del("runix:switch:" + project.slug);
          await removeCompose(projectId, previous);
          await db.query("UPDATE projects SET compose_pending_id=NULL WHERE id=$1", [projectId]);
        } catch (error) {
          onLog("Will retry retiring the previous stack: " + (error as Error).message + "\n");
        }
      }
    });
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
