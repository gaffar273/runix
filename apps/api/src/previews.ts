import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { db, github, githubRepo, repoToken } from "@runix/db";
import { enqueueDeployment, type RedisClient } from "@runix/queue";
import { projectUrl } from "@runix/shared/domain";
import { USER_LIMITS } from "./auth.js";

type PullEvent = {
  action: string;
  number: number;
  repository: { full_name: string };
  installation?: { id: number };
  changes?: { base?: { ref?: { from?: string } } };
  pull_request: {
    updated_at: string;
    base: { ref: string };
    head: { sha: string; ref: string; repo: { full_name: string } | null };
  };
};

function previewSlug(slug: string, number: number, fallback = false) {
  const full = `pr-${number}-${slug}`;
  if (!fallback && full.length <= 63) return full;
  const suffix = createHash("sha256").update(full).digest("hex").slice(0, 10);
  return full.slice(0, 52).replace(/-+$/, "") + "-" + suffix;
}

export async function pullRequest(body: Buffer, delivery: unknown, fromApp: boolean, redis: RedisClient, log: FastifyBaseLogger) {
  let event: PullEvent;
  try { event = JSON.parse(body.toString("utf8")); } catch { return 400; }
  const action = event?.action;
  if (!["opened", "reopened", "synchronize", "closed", "edited"].includes(action)) return 204;
  const previousBase = event.changes?.base?.ref?.from;
  if (action === "edited" && !previousBase) return 204;
  const name = event.repository?.full_name;
  const pr = event.pull_request;
  const number = event.number;
  if (typeof delivery !== "string" || !delivery || typeof name !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(name) ||
      !Number.isInteger(number) || number < 1 || number > 2147483647 ||
      typeof pr?.base?.ref !== "string" || typeof pr.updated_at !== "string" || !Number.isFinite(Date.parse(pr.updated_at)) ||
      (fromApp && (!Number.isSafeInteger(event.installation?.id) || Number(event.installation?.id) <= 0))) return 400;
  const repo = name.toLowerCase();
  if (action !== "closed") {
    if (typeof pr.head?.ref !== "string" || typeof pr.head.sha !== "string" || !/^[a-f0-9]{40}$/.test(pr.head.sha)) return 400;
    // Never execute code from an outside contributor's fork on a self-hosted builder.
    if (typeof pr.head.repo?.full_name !== "string" || pr.head.repo.full_name.toLowerCase() !== repo) return 204;
  }

  const { rows } = await db.query(
    `SELECT id, repo_url FROM projects WHERE previews_enabled AND preview_number IS NULL
       AND ($1 OR branch = $2 OR branch = $3)`,
    [action === "closed", pr.base.ref, previousBase]);
  for (const parent of rows) {
    if (githubRepo(parent.repo_url) !== repo) continue;
    const id = await recordPull(parent.id, repo, event, delivery, fromApp);
    if (!id) continue;
    try {
      await enqueueDeployment(redis, id);
      await db.query("UPDATE deployments SET enqueued_at=NOW() WHERE id=$1", [id]);
    } catch (err) {
      log.warn({ err }, "Preview saved for worker queue recovery");
    }
  }
  return 202;
}

async function recordPull(parentId: string, repo: string, event: PullEvent, delivery: string, fromApp: boolean) {
  const { number, pull_request: pr, action } = event;
  const client = await db.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    // Serialize events with disable/delete, and recheck ownership of App installations.
    const { rows: [parent] } = await client.query(
      `SELECT id, slug, branch, user_id FROM projects p WHERE id=$1 AND previews_enabled AND
        ($2::bigint IS NULL OR p.user_id IS NULL OR EXISTS (
          SELECT 1 FROM github_installation_users u
          JOIN project_access a ON a.user_id=u.user_id AND a.project_id=p.id
          WHERE u.installation_id=$2 AND u.user_id=p.user_id AND a.role IN ('owner','admin')))
       FOR UPDATE`, [parentId, fromApp && action !== "closed" ? event.installation?.id : null]);
    if (!parent) return;
    const closed = action === "closed" || parent.branch !== pr.base.ref;
    const { rows: [last] } = await client.query(
      "SELECT * FROM preview_pulls WHERE project_id=$1 AND number=$2", [parentId, number]);
    const updated = new Date(pr.updated_at);
    if (last && (last.delivery === delivery || last.updated_at > updated ||
        (last.closed && !closed && action !== "reopened" && action !== "edited"))) return;

    const { rows: [existing] } = await client.query(
      "SELECT id FROM projects WHERE preview_parent_id=$1 AND preview_number=$2 FOR UPDATE", [parentId, number]);
    // GitHub timestamps have second precision. An earlier delivery in the same
    // second must not cancel the current build when redelivered.
    if (existing && (await client.query(
      "SELECT 1 FROM deployments WHERE project_id=$1 AND github_delivery=$2", [existing.id, delivery])).rowCount) return;
    let preview = existing;
    const head = closed ? null : pr.head.sha;
    if (!closed && !preview) {
      if (parent.user_id) {
        const { rows: [user] } = await client.query("SELECT is_admin FROM users WHERE id=$1 FOR UPDATE", [parent.user_id]);
        if (!user.is_admin) {
          const count = await client.query("SELECT count(*)::int AS n FROM projects WHERE user_id=$1", [parent.user_id]);
          if (count.rows[0].n >= USER_LIMITS.projects) throw new Error("Project limit reached for preview of " + parent.slug);
        }
      }
      // Explicit allowlist. No env, database links, custom commands, credentials or production domains.
      for (const fallback of [false, true]) {
        const { rows } = await client.query(
          `INSERT INTO projects (preview_parent_id, preview_number, name, slug, repo_url, branch, user_id, server_id, team_id,
              deployment_mode, container_port, health_check_path, idle_timeout_sec, memory_limit_mb, cpu_limit,
              pids_limit, compose_service, compose_auto_port, root_directory, output_directory)
           SELECT id, $2, name || ' · PR #' || $2::integer, $3, $4, $5, user_id, server_id, team_id,
              deployment_mode, container_port, health_check_path, idle_timeout_sec, memory_limit_mb, cpu_limit,
              pids_limit, compose_service, compose_auto_port, root_directory, output_directory FROM projects WHERE id=$1
           ON CONFLICT (slug) DO NOTHING RETURNING id`,
          [parentId, number, previewSlug(parent.slug, number, fallback), "https://github.com/" + repo, pr.head.ref]);
        preview = rows[0];
        if (preview) break;
      }
      if (!preview) throw new Error("Preview hostname already in use for " + parent.slug);
    }
    await client.query(
      `INSERT INTO preview_pulls (project_id, number, updated_at, closed, head, delivery, comment_after)
       VALUES ($1,$2,$3,$4,$5,$6,CASE WHEN $7 THEN NOW() END)
       ON CONFLICT (project_id, number) DO UPDATE SET updated_at=$3, closed=$4, head=$5, delivery=$6,
         comment_after=CASE WHEN preview_pulls.comment_url IS NULL OR $8 THEN
           COALESCE(preview_pulls.comment_after, EXCLUDED.comment_after) END`,
      [parentId, number, updated, closed, head, delivery, fromApp, !existing && !closed]);
    let deployment: string | undefined;
    if (preview && (closed || !last || last.head !== head || !existing)) {
      // An older build must never replace the head after a later push.
      await client.query(
        `UPDATE deployments SET status='cancelled', error_message=$2, updated_at=NOW(),
           finished_at=CASE WHEN status='queued' THEN NOW() END
         WHERE project_id=$1 AND status IN ('queued','building')`,
        [preview.id, closed ? "Pull request closed" : "Newer pull request commit"]);
      if (!closed) {
        const result = await client.query(
          `INSERT INTO deployments (project_id, github_delivery, commit_sha) VALUES ($1,$2,$3)
           ON CONFLICT (project_id, github_delivery) DO NOTHING RETURNING id`, [preview.id, delivery, head]);
        deployment = result.rows[0]?.id;
      }
    }
    await client.query("COMMIT");
    committed = true;
    return deployment;
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

// A short lease keeps concurrent API instances from posting the same link. A failed
// GitHub request is retried independently of both the webhook response and the build.
async function postComments(log: FastifyBaseLogger) {
  const { rows } = await db.query(
    `UPDATE preview_pulls r SET comment_after=NOW()+interval '5 minutes'
     FROM projects p LEFT JOIN servers s ON s.id=p.server_id
     WHERE r.project_id=p.preview_parent_id AND r.number=p.preview_number
       AND NOT r.closed AND r.comment_after <= NOW() AND p.active_deployment_id IS NOT NULL
     RETURNING r.project_id, r.number, r.comment_url, p.repo_url, p.user_id, p.slug, s.domain, s.https, s.http_port`);
  for (const row of rows) {
    try {
      const url = projectUrl(row.slug, row);
      if (row.comment_url !== url) {
        const token = await repoToken(row.repo_url, row.user_id, row.project_id);
        if (!token) throw new Error("No GitHub App access for preview " + row.slug);
        await github(`/repos/${githubRepo(row.repo_url)}/issues/${row.number}/comments`, {
          method: "POST", token, body: { body: `Runix preview is live: [${row.slug}](${url})` },
        });
      }
      await db.query("UPDATE preview_pulls SET comment_after=NULL, comment_url=$3 WHERE project_id=$1 AND number=$2",
        [row.project_id, row.number, url]);
    } catch (err) { log.warn({ err }, "Could not comment on PR, retrying in five minutes"); }
  }
}

type Remove = (id: string, force: boolean) => Promise<boolean>;
async function removeClosed(remove: Remove, log: FastifyBaseLogger) {
  const { rows } = await db.query(
    `SELECT p.id, p.preview_parent_id IS NULL AS abandoned FROM projects p LEFT JOIN preview_pulls r
       ON r.project_id=p.preview_parent_id AND r.number=p.preview_number
     WHERE p.preview_number IS NOT NULL AND r.closed IS DISTINCT FROM false`);
  for (const row of rows) {
    // Its project is already deleted, perhaps because their server is gone. Do not wait for that server.
    try { await remove(row.id, row.abandoned); }
    catch (err) { log.warn({ err }, "Could not remove preview, will retry"); }
  }
}

export function startPreviewJobs(remove: Remove, log: FastifyBaseLogger) {
  for (const job of [() => removeClosed(remove, log), () => postComments(log)]) {
    const run = async () => {
      try { await job(); }
      catch (err) { log.warn({ err }, "Preview job failed"); }
      setTimeout(run, 5000).unref();
    };
    void run();
  }
}
