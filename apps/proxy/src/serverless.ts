import { connectLinkedDatabases, projectEnv, unsealValues, withServerlessProject } from "@runix/db";
import type { createRedisClient } from "@runix/queue";
import { appHost, changeContainerState, containerState, mappedPort, runContainer, waitForPort } from "@runix/shared/container";

type Upstream = { host: string; port: number; projectId: string };
export type CachedRoute = { id?: string; startedAt?: string; port?: number };

/** What the resolver needs from Postgres and Docker. Tests pass their own. */
const runtime = { connectLinkedDatabases, projectEnv, withServerlessProject, appHost, changeContainerState, containerState, mappedPort, runContainer, waitForPort };

// How long an awake container is trusted without asking Docker again.
const VERIFIED_MS = 5_000;
// How often a busy project's activity is written to Redis.
const ACTIVITY_MS = 1_000;

export function serverlessResolver(redis: Pick<ReturnType<typeof createRedisClient>, "set">, deps = runtime, now = Date.now) {
  const pending = new Map<string, Promise<Upstream | null>>();
  /** Containers this process saw running, checked under the project lock. */
  const awake = new Map<string, { route: Required<CachedRoute>; upstream: Upstream; idleMs: number; verifiedAt: number; activeAt: number }>();

  async function ensureRunning(slug: string, activeAt: number, cached?: CachedRoute) {
    return deps.withServerlessProject(slug, async (client, projectId) => {
      const { rows: [d] } = await client.query(
        `SELECT d.id, d.status, d.port, d.container_name, d.image_tag, d.runtime_config,
                p.user_id, p.team_id, p.container_port, p.env_vars, p.memory_limit_mb, p.cpu_limit, p.pids_limit, p.idle_timeout_sec
         FROM projects p JOIN deployments d ON d.id = p.active_deployment_id
         WHERE p.id = $1 AND d.status IN ('live', 'sleeping')`, [projectId]
      );
      if (!d) return null;
      const remember = (startedAt: string, port: number) => {
        const upstream = { host: deps.appHost(d.container_name), port, projectId };
        awake.set(slug, { route: { id: d.id, startedAt, port }, upstream, idleMs: d.idle_timeout_sec * 1000, verifiedAt: now(), activeAt });
        return upstream;
      };
      let state = await deps.containerState(d.container_name);
      if (state?.running && d.status === "live" && cached?.id === d.id &&
          cached?.startedAt === state.startedAt && cached.port === d.port) {
        return remember(state.startedAt, d.port);
      }
      const internalPort = d.runtime_config?.port ?? d.container_port;
      if (!state) {
        if (!d.image_tag) throw new Error(`Missing image tag for deployment ${d.id}`);
        await deps.connectLinkedDatabases({ ...d, id: projectId }, client);
        await deps.runContainer(d.container_name, d.image_tag, internalPort, d.runtime_config?.env ? unsealValues(d.runtime_config.env) : await deps.projectEnv(projectId, d.env_vars, client), d);
      } else if (!state.running) {
        await deps.changeContainerState("start", d.container_name);
      }
      const restarted = !state?.running;
      let port: number;
      try {
        if (restarted) state = await deps.containerState(d.container_name);
        // Legacy deployments published a single port but did not snapshot their configuration.
        port = await deps.mappedPort(d.container_name, d.runtime_config?.port);
        await deps.waitForPort(deps.appHost(d.container_name), port);
      } catch (error) {
        if (restarted || d.status === "sleeping") {
          await deps.changeContainerState("stop", d.container_name).catch(stopError =>
            console.error(`Could not stop unready container ${d.container_name}:`, stopError)
          );
        }
        throw error;
      }
      if (restarted || d.status !== "live" || port !== d.port) {
        await client.query("UPDATE deployments SET status = 'live', port = $1, updated_at = NOW() WHERE id = $2", [port, d.id]);
      }
      const startedAt = state?.startedAt ?? "";
      await redis.set(`runix:route:${slug}`, JSON.stringify({ version: 2, type: "serverless", id: d.id, startedAt, port }), { EX: 300 });
      return remember(startedAt, port);
    });
  }

  const markActive = (slug: string, time: number) => redis.set(`runix:last_active:${slug}`, String(time / 1000));

  /**
   * The upstream of a project that is certainly awake, without asking Postgres or Docker.
   * The published route must still be the one this process verified (a deployment, rollback or
   * sleep replaces it), and the idle reaper must not be able to stop the container yet: it only
   * does after a whole idle timeout without activity.
   */
  function warm(slug: string, cached?: CachedRoute) {
    const known = awake.get(slug);
    if (!known) return null;
    const time = now();
    if (cached?.id !== known.route.id || cached.startedAt !== known.route.startedAt || cached.port !== known.route.port ||
        time - known.verifiedAt >= VERIFIED_MS || time - known.activeAt >= known.idleMs / 2) {
      awake.delete(slug);
      return null;
    }
    if (time - known.activeAt >= ACTIVITY_MS) {
      // Counts only once Redis has it, or the reaper could miss it.
      markActive(slug, time).then(() => { known.activeAt = Math.max(known.activeAt, time); }, () => {});
    }
    return known.upstream;
  }

  return {
    async resolve(slug: string, cached?: CachedRoute) {
      const upstream = warm(slug, cached);
      if (upstream) return upstream;
      const time = now();
      await markActive(slug, time);
      let work = pending.get(slug);
      if (!work) {
        work = ensureRunning(slug, time, cached).finally(() => pending.delete(slug));
        pending.set(slug, work);
      }
      return work;
    },
    /** The container did not answer: check it again before the next request. */
    forget(slug: string) { awake.delete(slug); },
  };
}
