import { projectEnv, withServerlessProject } from "@runix/db";
import type { createRedisClient } from "@runix/queue";
import { appHost, changeContainerState, containerState, mappedPort, runContainer, waitForPort } from "@runix/shared/container";

export function serverlessResolver(redis: ReturnType<typeof createRedisClient>) {
  const pending = new Map<string, Promise<{ host: string; port: number; projectId: string } | null>>();

  type CachedRoute = { id?: string; startedAt?: string; port?: number };

  async function ensureRunning(slug: string, cached?: CachedRoute) {
    return withServerlessProject(slug, async (client, projectId) => {
      const { rows: [d] } = await client.query(
        `SELECT d.id, d.status, d.port, d.container_name, d.image_tag, d.runtime_config,
                p.container_port, p.env_vars, p.memory_limit_mb, p.cpu_limit, p.pids_limit
         FROM projects p JOIN deployments d ON d.id = p.active_deployment_id
         WHERE p.id = $1 AND d.status IN ('live', 'sleeping')`, [projectId]
      );
      if (!d) return null;
      let state = await containerState(d.container_name);
      if (state?.running && d.status === "live" && cached?.id === d.id &&
          cached?.startedAt === state.startedAt && cached.port === d.port) {
        return { host: appHost(d.container_name), port: d.port as number, projectId };
      }
      const internalPort = d.runtime_config?.port ?? d.container_port;
      if (!state) {
        if (!d.image_tag) throw new Error(`Missing image tag for deployment ${d.id}`);
        await runContainer(d.container_name, d.image_tag, internalPort, d.runtime_config?.env ?? await projectEnv(projectId, d.env_vars, client), d);
      } else if (!state.running) {
        await changeContainerState("start", d.container_name);
      }
      const restarted = !state?.running;
      let port: number;
      try {
        if (restarted) state = await containerState(d.container_name);
        // Legacy deployments published a single port but did not snapshot their configuration.
        port = await mappedPort(d.container_name, d.runtime_config?.port);
        await waitForPort(appHost(d.container_name), port);
      } catch (error) {
        if (restarted || d.status === "sleeping") {
          await changeContainerState("stop", d.container_name).catch(stopError =>
            console.error(`Could not stop unready container ${d.container_name}:`, stopError)
          );
        }
        throw error;
      }
      if (restarted || d.status !== "live" || port !== d.port) {
        await client.query("UPDATE deployments SET status = 'live', port = $1, updated_at = NOW() WHERE id = $2", [port, d.id]);
      }
      await redis.set(`runix:route:${slug}`, JSON.stringify({ version: 2, type: "serverless", id: d.id, startedAt: state?.startedAt, port }), { EX: 300 });
      return { host: appHost(d.container_name), port, projectId };
    });
  }

  return async (slug: string, cached?: CachedRoute) => {
    await redis.set(`runix:last_active:${slug}`, String(Date.now() / 1000));
    let work = pending.get(slug);
    if (!work) {
      work = ensureRunning(slug, cached).finally(() => pending.delete(slug));
      pending.set(slug, work);
    }
    return work;
  };
}
