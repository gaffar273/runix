import { db, withServerlessProject } from "@runix/db";
import { createRedisClient } from "@runix/queue";
import { changeContainerState, containerState } from "@runix/shared/container";

export async function startIdleReaper() {
  // The worker's stream reader blocks its Redis connection.
  const redis = createRedisClient();
  await redis.connect();

  async function isIdle(slug: string, updatedAt: Date, timeout: number) {
    const activity = Number(await redis.get(`runix:last_active:${slug}`)) * 1000;
    const lastActive = Math.max(updatedAt.getTime(), activity || 0);
    return Date.now() - lastActive > timeout * 1000;
  }

  const liveProjects = `SELECT p.slug, p.id AS project_id, p.idle_timeout_sec,
                               d.id, d.container_name, d.updated_at
                        FROM projects p JOIN deployments d ON d.id = p.active_deployment_id
                        WHERE p.deployment_mode = 'serverless' AND d.status = 'live'`;

  async function sweep() {
    const { rows } = await db.query(liveProjects);
    for (const row of rows) {
      try {
        if (!await isIdle(row.slug, row.updated_at, row.idle_timeout_sec)) continue;
        await withServerlessProject(row.slug, async (client, projectId) => {
          const { rows: [current] } = await client.query(liveProjects + " AND p.id = $1 AND d.id = $2", [projectId, row.id]);
          if (!current || !await isIdle(row.slug, current.updated_at, current.idle_timeout_sec)) return;
          if ((await containerState(current.container_name))?.running) {
            await changeContainerState("stop", current.container_name);
          }
          await client.query("UPDATE deployments SET status = 'sleeping', port = NULL, updated_at = NOW() WHERE id = $1", [row.id]);
          await redis.del(`runix:route:${row.slug}`);
        });
      } catch (error) {
        console.error(`Could not reap ${row.slug}:`, error);
      }
    }
  }

  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try { await sweep(); }
    catch (error) { console.error("Idle reaper failed:", error); }
    finally { running = false; }
  }, 30_000);
}
