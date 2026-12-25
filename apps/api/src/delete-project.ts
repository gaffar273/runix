import { rm } from "node:fs/promises";
import path from "node:path";
import { db, DeploymentError, syncProxy, withServer } from "@runix/db";
import { logKey, type RedisClient } from "@runix/queue";
import { removeCompose } from "@runix/shared/compose";
import { removeContainer, removeImage } from "@runix/shared/container";
import { domainKey } from "@runix/shared/domain";
import { remoteEngine } from "@runix/shared/engine";
import { reconcileFunnels } from "./funnel.js";
import { withoutShare } from "./share.js";
import { UPLOADS_ROOT } from "./uploads.js";

type Redis = RedisClient;

/** A remote server did not answer or could not be cleaned up. The dashboard offers to go on without it. */
export const SERVER_UNREACHABLE = "server_unreachable";

/** The transaction and clean-up of one deletion. Runs inside withServer for a project on a remote server. */
async function remove(redis: Redis, id: string, retiringPreview: boolean) {
  const remote = Boolean(remoteEngine.getStore());
  const client = await db.connect();
  let removed;
  try {
    await client.query("BEGIN");
    const { rows: [project] } = await client.query("SELECT slug, server_id, deployment_mode, preview_number, preview_parent_id FROM projects WHERE id = $1 FOR UPDATE", [id]);
    // A reopen can win the race between the cleanup scan and this row lock.
    const stillOpen = retiringPreview && project?.preview_number && (await client.query(
      "SELECT 1 FROM preview_pulls WHERE project_id=$1 AND number=$2 AND NOT closed",
      [project.preview_parent_id, project.preview_number])).rowCount;
    if (!project || (retiringPreview && (!project.preview_number || stillOpen))) {
      await client.query("ROLLBACK");
      return false;
    }
    if (retiringPreview) {
      // Also stop builds when the parent was deleted or previews were disabled.
      await client.query(
        `UPDATE deployments SET status='cancelled', error_message='Preview removed',
           finished_at=CASE WHEN status='queued' THEN NOW() END
         WHERE project_id=$1 AND status IN ('queued','building')`, [id]);
      const running = await client.query(
        `SELECT 1 FROM deployments WHERE project_id=$1 AND status='cancelled'
           AND finished_at IS NULL AND updated_at > NOW()-interval '2 minutes'`, [id]);
      if (running.rowCount) {
        await client.query("COMMIT");
        return false;
      }
    }
    if (project.deployment_mode === "compose") {
      const { rows: [lock] } = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS held", [id]);
      if (!lock.held) throw new DeploymentError(409, "Wait for the Compose deployment to finish or cancel it before deleting.");
      // Without a connection (see below) the stack stays on a server Runix cannot reach.
      if (remote || !project.server_id) await removeCompose(id);
    }
    const artifacts = await client.query(
      "SELECT container_name, image_tag FROM deployments WHERE project_id = $1", [id]);
    const domains = await client.query(
      "SELECT hostname FROM domains WHERE project_id = $1 UNION SELECT hostname FROM funnels WHERE project_id = $1 AND hostname IS NOT NULL",
      [id]);
    // Running builds notice the missing project when they try to go live and clean up after themselves.
    await client.query("UPDATE projects SET active_deployment_id = NULL WHERE id = $1", [id]);
    await client.query("DELETE FROM projects WHERE id = $1", [id]);
    if (remote) await syncProxy(client);
    await client.query("COMMIT");
    removed = { slug: project.slug as string, artifacts: remote || !project.server_id ? artifacts.rows : [],
      domainKeys: domains.rows.map(row => domainKey(row.hostname)) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await redis.del([logKey(id, "access"), logKey(id, "proxy"),
    `runix:route:${removed.slug}`, `runix:switch:${removed.slug}`, `runix:last_active:${removed.slug}`,
    `runix:metrics:req:${removed.slug}`, `runix:metrics:err:${removed.slug}`, `runix:metrics:latency:${removed.slug}`, ...removed.domainKeys]).catch(() => {});
  for (const { container_name, image_tag } of removed.artifacts) {
    if (container_name) await removeContainer(container_name).catch(() => {});
    if (image_tag) await removeImage(image_tag);
  }
  const staticRoot = path.resolve("data", "static");
  const staticDir = path.resolve(staticRoot, removed.slug);
  if (path.dirname(staticDir) === staticRoot) await rm(staticDir, { recursive: true, force: true }).catch(() => {});
  await rm(path.join(UPLOADS_ROOT, id), { recursive: true, force: true }).catch(() => {});
  // Its Funnel node (if any) leaves the tailnet; the row went with the project.
  reconcileFunnels(redis).catch(() => {});
  return true;
}

/**
 * Deletes a project and everything it runs. A project on a remote server needs that server; with
 * `force` it is deleted from Runix even when the server is gone for good. What is left there is
 * cleaned up by the worker's janitor if the server ever answers again.
 */
export async function deleteProject(redis: Redis, id: string, options: { preview?: boolean; force?: boolean } = {}) {
  const { preview = false, force = false } = options;
  const { rows: [target] } = await db.query(
    "SELECT p.server_id, s.name FROM projects p LEFT JOIN servers s ON s.id=p.server_id WHERE p.id=$1", [id]);
  return withoutShare(id, async () => {
    if (!target?.server_id) return remove(redis, id, preview);
    try {
      return await withServer(target.server_id, () => remove(redis, id, preview));
    } catch (error) {
      if (error instanceof DeploymentError) throw error;
      if (!force) {
        throw new DeploymentError(502, `Could not remove this project from the server ${target.name}. ${(error as Error).message}`, SERVER_UNREACHABLE);
      }
      console.warn(`Deleting project ${id} without its server ${target.name}: ${(error as Error).message}`);
      return remove(redis, id, preview);
    }
  });
}
