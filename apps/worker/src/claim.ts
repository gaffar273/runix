import { db } from "@runix/db";
import type { Outcome } from "./queue.js";

// A building deployment whose worker sent no heartbeat for this long belongs to a dead worker.
export const STALE_BUILD = "2 minutes";

/**
 * Takes a queued deployment. One build per project at a time: two would switch traffic in the
 * wrong order, and a Compose stack cannot have two. A cancelled build counts until it has stopped.
 */
export async function claimBuild(deploymentId: string): Promise<"claimed" | Outcome> {
  try {
    const { rows: [row] } = await db.query(
      `WITH target AS (SELECT d.id, EXISTS (SELECT 1 FROM deployments other WHERE other.project_id = d.project_id AND other.id <> d.id
           AND (other.status = 'building' OR (other.status = 'cancelled' AND other.started_at IS NOT NULL
             AND other.finished_at IS NULL AND other.updated_at > NOW() - INTERVAL '${STALE_BUILD}'))) AS busy
         FROM deployments d WHERE d.id = $1 AND d.status = 'queued'),
       claimed AS (UPDATE deployments SET status = 'building', started_at = NOW(), updated_at = NOW()
         WHERE id = (SELECT id FROM target WHERE NOT busy) AND status = 'queued' RETURNING id)
       SELECT busy, EXISTS (SELECT 1 FROM claimed) AS claimed FROM target`, [deploymentId]);
    return row?.claimed ? "claimed" : row?.busy ? "busy" : "done";
  } catch (error) {
    // Another worker claimed this project's other deployment at the same moment.
    if ((error as { constraint?: string }).constraint === "one_build_per_project") return "busy";
    throw error;
  }
}
