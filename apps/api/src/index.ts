import { randomBytes } from "node:crypto";
import { removeCompose, templates } from "@runix/shared/compose";
import { registerTeams, teamAccess } from "./teams.js";
import { registerServers } from "./servers.js";
import { registerMetrics } from "./metrics.js";
import { registerRuntimeLogs } from "./runtime-logs.js";
import { registerProjectLogs } from "./project-logs.js";
import { canAccessProject, checkUserLimits, registerAuth, USER_LIMITS } from "./auth.js";
import fastify, { type FastifyError } from "fastify";
import path from "node:path";
import { rm } from "node:fs/promises";
import { removeContainer, removeImage } from "@runix/shared/container";
import { domainKey, projectUrl } from "@runix/shared/domain";
import { registerDomains } from "./domains.js";
import { linkedVariable, registerDatabases, resumeDatabases } from "./databases.js";
import { ensureTunnel, registerTunnel } from "./tunnel.js";
import { reconcileFunnels, registerFunnels, startFunnels } from "./funnel.js";
import { startPreviewJobs } from "./previews.js";
import { registerGithub } from "./github.js";
import { registerUploads, UPLOADS_ROOT } from "./uploads.js";
import { activateDeployment, db, DeploymentError, GithubError, githubRepo, loadInstanceId, migrate, syncProxy, withServer } from "@runix/db";
import { createRedisClient, enqueueDeployment, logKey } from "@runix/queue";
import { sourcePath } from "@runix/shared/source";
import { registerNetwork, prepareNetwork } from "./network.js";
import { registerHosting } from "./hosting.js";
import { registerShares, reconcileShares, withoutShare } from "./share.js";

const pathSchema = { type: "string", maxLength: 512, pattern: sourcePath.source };
const sourceSchema = {
  rootDirectory: { anyOf: [{ const: "" }, pathSchema] },
  watchPaths: { type: "array", items: pathSchema, maxItems: 64, uniqueItems: true },
};
const serviceSchema = { type: "string", pattern: "^([a-zA-Z0-9][a-zA-Z0-9_.-]{0,62})?$" };
const resourceSchema = {
  memoryLimitMb: { type: "integer", minimum: 64, maximum: 4096 },
  cpuLimit: { type: "number", minimum: 0.1, maximum: 4 },
  pidsLimit: { type: "integer", minimum: 32, maximum: 1024 },
};
const idleTimeoutSchema = { type: "integer", minimum: 1, maximum: 2147483647 };
const uuidParams = { type: "object", properties: { id: { type: "string", format: "uuid" } } };

const redis = createRedisClient();

// EventSource credentials travel in the query string. Only log the path.
const app = fastify({ logger: { serializers: {
  req: req => ({ method: req.method, url: req.url?.split("?")[0] })
} } });
registerAuth(app);
registerTeams(app);
registerGithub(app, redis);
registerRuntimeLogs(app);
registerProjectLogs(app, redis);
registerMetrics(app, redis);
registerUploads(app, redis, (req, projectId) => canAccessProject(req.caller, projectId, "developer"));
registerDomains(app, redis);
registerTunnel(app);
registerShares(app);
registerHosting(app, redis);
registerNetwork(app);
registerFunnels(app, redis);
registerDatabases(app);
registerServers(app);

app.setErrorHandler((error: FastifyError, req, reply) => {
  if (error instanceof DeploymentError) return reply.code(error.statusCode).send({ error: error.message });
  if (error instanceof GithubError) return reply.code(error.status === 409 ? 409 : 502).send({ error: error.message });
  // Postgres: invalid input / foreign key / check constraint are the caller's mistake.
  const code = (error as { code?: string }).code;
  if (code === "22P02" || code === "23503" || code === "23514") return reply.code(400).send({ error: error.message });
  if ((error as { validation?: unknown }).validation) return reply.code(400).send({ error: error.message });
  req.log.error(error);
  return reply.code(error.statusCode && error.statusCode < 500 ? error.statusCode : 500)
    .send({ error: error.statusCode && error.statusCode < 500 ? error.message : "Internal server error" });
});

app.post<{ Params: { id: string }; Body: { deploymentId: string } }>("/projects/:id/rollback", {
  schema: {
    params: { type: "object", properties: { id: { type: "string", format: "uuid" } } },
    body: { type: "object", required: ["deploymentId"], properties: { deploymentId: { type: "string", format: "uuid" } } }
  }
}, async (req) => {
  try {
    const { rows: [project] } = await db.query("SELECT server_id FROM projects WHERE id=$1", [req.params.id]);
    await withServer(project?.server_id, () => activateDeployment(redis, req.params.id, req.body.deploymentId));
  } catch (error) {
    if (error instanceof DeploymentError) throw error;
    // Usually the old version would not start again; the reason helps more than a bare 500.
    throw new DeploymentError(502, `Rollback failed, the current version keeps serving: ${(error as Error).message}`);
  }
  return { active_deployment_id: req.body.deploymentId };
});

app.get("/compose-templates", async () => templates);

app.get("/projects", async (req) => {
  const params = [req.caller.id, req.caller.root];
  const result = await db.query(
    `SELECT p.id, p.name, p.slug, p.root_directory, p.team_id, t.name AS team_name, COALESCE(a.role, 'owner') AS role,
            ($2 OR p.user_id=$1) AS is_creator, p.branch, p.preview_parent_id, p.preview_number, p.previews_enabled, p.repo_url, p.deployment_mode, p.compose_template, p.active_deployment_id,
            p.server_id, s.name AS server_name, s.domain, s.https, s.http_port, d.status AS active_status, d.created_at AS active_since, d.commit_sha AS active_commit
     FROM projects p LEFT JOIN servers s ON s.id=p.server_id LEFT JOIN deployments d ON d.id = p.active_deployment_id
     LEFT JOIN teams t ON t.id=p.team_id
     LEFT JOIN project_access a ON a.project_id=p.id AND a.user_id=$1
     WHERE ($2 OR a.role IS NOT NULL) ORDER BY p.created_at DESC`, params
  );
  return result.rows.map(project => {
    const repo = githubRepo(project.repo_url);
    if (project.role === "viewer" || project.role === "developer") {
      project.repo_url = repo ? "https://github.com/" + repo : project.repo_url ? "Git repository" : "";
    }
    return { ...project, url: projectUrl(project.slug, project) };
  });
});

app.get("/deployments", async (req) => {
  const params = [req.caller.id, req.caller.root];
  const result = await db.query(
    `SELECT d.id, d.project_id, d.status, d.commit_sha, d.created_at, p.name AS project_name, p.team_id, COALESCE(a.role, 'owner') AS role
     FROM deployments d JOIN projects p ON p.id = d.project_id
     LEFT JOIN project_access a ON a.project_id=p.id AND a.user_id=$1
     WHERE ($2 OR a.role IS NOT NULL)
     ORDER BY d.created_at DESC, d.id DESC LIMIT 50`, params
  );
  return result.rows;
});

app.get<{ Params: { id: string } }>("/projects/:id/config", { schema: { params: uuidParams } }, async (req, reply) => {
  const result = await db.query(
    `SELECT root_directory, watch_paths, previews_enabled, env_vars, compose_service, compose_auto_port, container_port, health_check_path, idle_timeout_sec, memory_limit_mb, cpu_limit, pids_limit,
            install_command, build_command, start_command, build_info
     FROM projects WHERE id = $1`, [req.params.id]);
  reply.header("Cache-Control", "no-store");
  return result.rows[0] ?? reply.code(404).send({ error: "Project not found" });
});

app.get<{ Params: { id: string } }>("/projects/:id/env", { schema: { params: uuidParams } }, async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  const { rows } = await db.query("SELECT jsonb_object_keys(env_vars) AS name FROM projects WHERE id=$1 ORDER BY name", [req.params.id]);
  return rows.map(row => row.name);
});

// CLI writes are atomic so concurrent updates to unrelated keys are preserved.
app.patch<{ Params: { id: string }; Body: { set?: Record<string, string>; unset?: string[] } }>("/projects/:id/env", {
  schema: { params: uuidParams, body: { type: "object", properties: {
    set: { type: "object", propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$", maxLength: 256 },
      additionalProperties: { type: "string" } },
    unset: { type: "array", items: { type: "string", maxLength: 256 } },
  } } },
}, async (req, reply) => {
  const { set = {}, unset = [] } = req.body;
  const linked = await linkedVariable(req.params.id, [...Object.keys(set), ...unset]);
  if (linked) return reply.code(409).send({ error: linked });
  await db.query("UPDATE projects SET env_vars = (env_vars || $2::jsonb) - $3::text[] WHERE id=$1",
    [req.params.id, JSON.stringify(set), unset]);
  return reply.code(204).send();
});

app.get<{ Params: { id: string } }>("/projects/:id/deployments", async (req) => {
  const result = await db.query(
    `SELECT d.id, d.status, d.image_bytes, d.commit_sha, d.created_at, d.started_at, d.finished_at, d.error_message,
            d.id = p.active_deployment_id AS active,
            p.preview_number IS NULL AND d.id IS DISTINCT FROM p.active_deployment_id AND d.status IN ('live', 'sleeping') AND
              CASE WHEN p.deployment_mode = 'static' AND p.server_id IS NULL THEN d.static_dir IS NOT NULL ELSE d.image_tag IS NOT NULL END AS can_rollback
     FROM deployments d JOIN projects p ON p.id = d.project_id
     WHERE project_id = $1 ORDER BY d.created_at DESC LIMIT 50`, [req.params.id]
  );
  if (req.projectRole === "viewer") return result.rows.map(row => ({ ...row, error_message: null, can_rollback: false }));
  return result.rows;
});

// Used by systemd, uptime monitors and load balancers: healthy only when its dependencies are.
const standby = process.env.RUNIX_STANDBY === "1";
app.get("/health", async (_req, reply) => {
  reply.header("X-Runix-Listener", standby ? "standby" : "primary");
  const checks = await Promise.allSettled([db.query("SELECT 1"), redis.ping()]);
  const [postgres, cache] = checks.map(check => check.status === "fulfilled" ? "ok" : "down");
  return reply.code(postgres === "ok" && cache === "ok" ? 200 : 503).send({ postgres, redis: cache });
});

app.post("/projects", { schema: { body: {
  type: "object", required: ["name", "slug"],
  properties: {
    name: { type: "string", minLength: 1 },
    slug: { type: "string", pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$" },
    // Empty for a project deployed by uploading a folder (runix deploy).
    repoUrl: { type: "string", pattern: "^(?:[^-\\s].*)?$" },
    branch: { type: "string", minLength: 1 },
    ...resourceSchema, ...sourceSchema,
    idleTimeoutSec: idleTimeoutSchema,
    serverId: { type: "string", format: "uuid" },
    teamId: { type: "string", format: "uuid" },
    deploymentMode: { enum: ["static", "server", "serverless", "compose"] },
    composeTemplate: { enum: templates.map(t => t.id) },
    composeService: serviceSchema,
    containerPort: { type: "integer", minimum: 1, maximum: 65535 }
  }
} } }, async (req, res) => {
  const { name, slug, rootDirectory = "", watchPaths = [], teamId, serverId, repoUrl, branch, deploymentMode, idleTimeoutSec, composeTemplate, composeService, containerPort } = req.body as any;
  if (teamId && !await teamAccess(req.caller, teamId, "admin", res)) return;
  const template = templates.find(t => t.id === composeTemplate);
  const compose = deploymentMode === "compose";
  if (!compose && (composeTemplate || composeService)) return res.code(400).send({ error: "Choose Docker Compose mode" });
  if (template && (rootDirectory || watchPaths.length || repoUrl || composeService || containerPort)) return res.code(400).send({ error: "Templates define their own source, service and port" });
  const { memoryLimitMb = template?.memory ?? (compose ? 512 : 256), cpuLimit = template?.cpu ?? 0.5,
    pidsLimit = template?.pids ?? 128 } = req.body as any;
  if (serverId) {
    if (!req.caller.admin) return res.code(403).send({ error: "Only admins can assign remote servers" });
    if (deploymentMode === "serverless") return res.code(400).send({ error: "Serverless mode requires the local proxy" });
    const ready = await db.query("SELECT 1 FROM servers WHERE id=$1 AND docker_version IS NOT NULL AND error IS NULL", [serverId]);
    if (!ready.rowCount) return res.code(409).send({ error: "Check this server before deploying to it" });
  }
  const limitError = checkUserLimits(req.caller, { memoryLimitMb, cpuLimit });
  if (limitError) return res.code(403).send({ error: limitError });
  if (!req.caller.admin) {
    const { rows: [{ count }] } = await db.query("SELECT COUNT(*)::int AS count FROM projects WHERE user_id = $1", [req.caller.id]);
    if (count >= USER_LIMITS.projects) {
      return res.code(403).send({ error: `Accounts can have up to ${USER_LIMITS.projects} projects. Delete one or ask an admin.` });
    }
  }

  const result = await db.query(
    `INSERT INTO projects (name, slug, repo_url, branch, deployment_mode, idle_timeout_sec, memory_limit_mb, cpu_limit, pids_limit, user_id, server_id,
       compose_service, compose_template, compose_secret, container_port, compose_auto_port, team_id, root_directory, watch_paths)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT (slug) DO NOTHING RETURNING *`,
    [name, slug, (repoUrl ?? "").trim(), branch ?? "main", deploymentMode ?? "server", idleTimeoutSec ?? 300, memoryLimitMb, cpuLimit, pidsLimit,
      req.caller.id, serverId, template?.service ?? (composeService || null), template?.id, template && randomBytes(48).toString("hex"),
      template?.port ?? containerPort ?? 3000, compose && !template && !containerPort, teamId, rootDirectory, watchPaths]
  );

  if (!result.rows[0]) return res.code(409).send({ error: "Slug already in use" });
  const { compose_secret, compose_pending_id, ...created } = result.rows[0];
  return res.status(201).send(created);
});

app.patch<{
  Params: { id: string };
  Body: { rootDirectory?: string; watchPaths?: string[]; previewsEnabled?: boolean; memoryLimitMb?: number; cpuLimit?: number; pidsLimit?: number; idleTimeoutSec?: number; containerPort?: number | null; composeService?: string;
    envVars?: Record<string, string>; healthCheckPath?: string | null;
    installCommand?: string; buildCommand?: string; startCommand?: string };
}>("/projects/:id/config", {
  schema: {
    body: {
      type: "object",
      properties: {
        ...resourceSchema, ...sourceSchema,
        previewsEnabled: { type: "boolean" },
        idleTimeoutSec: idleTimeoutSchema,
        composeService: serviceSchema,
        containerPort: { type: "integer", minimum: 1, maximum: 65535, nullable: true },
        // Empty string clears the health check (readiness then means "accepts TCP").
        healthCheckPath: { type: "string", pattern: "^(/\\S*)?$", maxLength: 512, nullable: true },
        // One line each; an empty string goes back to the detected command.
        installCommand: { type: "string", pattern: "^[^\\r\\n\\u0000]*$", maxLength: 2000 },
        buildCommand: { type: "string", pattern: "^[^\\r\\n\\u0000]*$", maxLength: 2000 },
        startCommand: { type: "string", pattern: "^[^\\r\\n\\u0000]*$", maxLength: 2000 },
        envVars: {
          type: "object",
          nullable: true,
          propertyNames: { pattern: "^[^=\\u0000]+$", maxLength: 256 },
          additionalProperties: { type: "string" },
        },
      },
    },
  },
}, async (req, reply) => {
  const { id } = req.params;
  const { containerPort, composeService, envVars, idleTimeoutSec, memoryLimitMb, cpuLimit, pidsLimit, healthCheckPath,
    installCommand, buildCommand, startCommand } = req.body;
  const limitError = checkUserLimits(req.caller, { memoryLimitMb, cpuLimit });
  if (limitError) return reply.code(403).send({ error: limitError });
  if (composeService !== undefined || containerPort !== undefined || req.body.rootDirectory !== undefined || req.body.watchPaths !== undefined) {
    const { rows: [project] } = await db.query("SELECT deployment_mode, compose_template FROM projects WHERE id=$1", [id]);
    if (project?.compose_template) return reply.code(400).send({ error: "Templates define their own source, service and port" });
    if (composeService !== undefined && project?.deployment_mode !== "compose") return reply.code(400).send({ error: "Choose Docker Compose mode" });
  }
  if (req.body.previewsEnabled) {
    const { rows: [project] } = await db.query("SELECT repo_url FROM projects WHERE id=$1", [id]);
    if (!project || !githubRepo(project.repo_url)) return reply.code(400).send({ error: "Previews require a GitHub repository" });
  }
  if (envVars) {
    const linked = await linkedVariable(id, Object.keys(envVars));
    if (linked) return reply.code(409).send({ error: linked });
  }

  const res = await db.query(
    `WITH changed AS (UPDATE projects
     SET
       root_directory = COALESCE($15, root_directory),
       watch_paths = COALESCE($16::text[], watch_paths),
       previews_enabled = COALESCE($14, previews_enabled),
       container_port = COALESCE($1, container_port),
       compose_service = CASE WHEN $12::text IS NULL THEN compose_service ELSE NULLIF($12, '') END,
       compose_auto_port = CASE WHEN deployment_mode = 'compose' AND $13 THEN $1 IS NULL ELSE compose_auto_port END,
       env_vars = COALESCE($2::jsonb, env_vars),
       idle_timeout_sec = COALESCE($4, idle_timeout_sec),
       memory_limit_mb = COALESCE($5, memory_limit_mb), cpu_limit = COALESCE($6, cpu_limit),
       pids_limit = COALESCE($7, pids_limit),
       health_check_path = CASE WHEN $8::text IS NULL THEN health_check_path ELSE NULLIF($8, '') END,
       install_command = CASE WHEN $9::text IS NULL THEN install_command ELSE NULLIF(btrim($9), '') END,
       build_command = CASE WHEN $10::text IS NULL THEN build_command ELSE NULLIF(btrim($10), '') END,
       start_command = CASE WHEN $11::text IS NULL THEN start_command ELSE NULLIF(btrim($11), '') END
     WHERE id = $3
     RETURNING id, slug, root_directory, watch_paths, previews_enabled, compose_service, compose_auto_port, container_port, health_check_path, env_vars, idle_timeout_sec, memory_limit_mb, cpu_limit, pids_limit,
               install_command, build_command, start_command),
     disabled AS (DELETE FROM preview_pulls WHERE project_id IN (SELECT id FROM changed WHERE NOT previews_enabled))
     SELECT * FROM changed`,
    [containerPort ?? null, envVars ? JSON.stringify(envVars) : null, id, idleTimeoutSec ?? null, memoryLimitMb, cpuLimit, pidsLimit,
      healthCheckPath ?? null, installCommand ?? null, buildCommand ?? null, startCommand ?? null, composeService, containerPort !== undefined, req.body.previewsEnabled, req.body.rootDirectory, req.body.watchPaths]
  );

  if (!res.rows[0]) {
    return reply.code(404).send({ error: "Project not found" });
  }
  return res.rows[0];
});

app.post<{ Body: { projectId: string } }>("/deployments", { schema: { body: {
  type: "object", required: ["projectId"], properties: { projectId: { type: "string", format: "uuid" } }
} } }, async (req, res) => {
  if (!await canAccessProject(req.caller, req.body.projectId, "developer")) return res.code(404).send({ error: "Project not found" });
  const result = await db.query(
    // A project without a repository rebuilds the folder it was last deployed from.
    `INSERT INTO deployments (project_id, source_archive)
     SELECT p.id, CASE WHEN p.repo_url = '' THEN (SELECT source_archive FROM deployments
       WHERE project_id = p.id AND source_archive IS NOT NULL ORDER BY created_at DESC LIMIT 1) END
     FROM projects p WHERE p.id = $1
     RETURNING id, project_id, status, created_at, source_archive`,
    [req.body.projectId]
  );
  const { source_archive, ...deployment } = result.rows[0] ?? {};
  if (!deployment.id) return res.code(404).send({ error: "Project not found" });

  // If Redis is briefly down the deployment stays queued and the worker re-queues it.
  try {
    await enqueueDeployment(redis, deployment.id);
    await db.query("UPDATE deployments SET enqueued_at = NOW() WHERE id = $1", [deployment.id]);
  } catch (error) {
    req.log.warn({ err: error }, "Could not enqueue deployment; the worker will pick it up");
  }
  return res.status(201).send(deployment);
});

app.post<{ Params: { id: string } }>("/deployments/:id/cancel", { schema: { params: uuidParams } }, async (req, reply) => {
  const result = await db.query(
    `UPDATE deployments SET status = 'cancelled', error_message = 'Cancelled by user',
            finished_at = CASE WHEN status = 'queued' THEN NOW() END, updated_at = NOW()
     WHERE id = $1 AND status IN ('queued', 'building') RETURNING id, status`, [req.params.id]);
  if (result.rows[0]) return result.rows[0];
  const exists = await db.query("SELECT status FROM deployments WHERE id = $1", [req.params.id]);
  if (!exists.rows[0]) return reply.code(404).send({ error: "Deployment not found" });
  return reply.code(409).send({ error: `Deployment already ${exists.rows[0].status}` });
});

app.delete<{ Params: { id: string } }>("/projects/:id", { schema: { params: uuidParams } }, async (req, reply) => {
  if (!await deleteProject(req.params.id)) return reply.code(404).send({ error: "Project not found" });
  return reply.code(204).send();
});

async function deleteProject(id: string, retiringPreview = false) {
  const { rows: [target] } = await db.query("SELECT server_id FROM projects WHERE id=$1", [id]);
  return withoutShare(id, () => withServer(target?.server_id, async () => {
    const client = await db.connect();
    let removed;
    try {
      await client.query("BEGIN");
      const { rows: [project] } = await client.query("SELECT slug, deployment_mode, preview_number, preview_parent_id FROM projects WHERE id = $1 FOR UPDATE", [id]);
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
        await removeCompose(id);
      }
      const artifacts = await client.query(
        "SELECT container_name, image_tag FROM deployments WHERE project_id = $1", [id]);
      const domains = await client.query(
        "SELECT hostname FROM domains WHERE project_id = $1 UNION SELECT hostname FROM funnels WHERE project_id = $1 AND hostname IS NOT NULL",
        [id]);
      // Running builds notice the missing project when they try to go live and clean up after themselves.
      await client.query("UPDATE projects SET active_deployment_id = NULL WHERE id = $1", [id]);
      await client.query("DELETE FROM projects WHERE id = $1", [id]);
      if (target?.server_id) await syncProxy(client);
      await client.query("COMMIT");
      removed = { slug: project.slug as string, artifacts: artifacts.rows,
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
  }));
}

app.get<{ Params: { id: string } }>("/deployments/:id", { schema: { params: uuidParams } }, async (req, reply) => {
  const { id } = req.params;
  const res = await db.query(
    `SELECT id, project_id, status, commit_sha, container_name, port, error_message, created_at, updated_at, started_at, finished_at
     FROM deployments
     WHERE id = $1`,
    [id]
  );

  if (!res.rows[0]) {
    return reply.code(404).send({ error: "Deployment not found" });
  }
  if (req.projectRole === "viewer") return { ...res.rows[0], error_message: null, container_name: null, port: null };
  return res.rows[0];
});

app.get<{ Params: { id: string } }>("/deployments/:id/logs", { schema: { params: uuidParams } }, async (req, reply) => {
  const { id } = req.params;
  const res = await db.query(
    `SELECT d.id, d.status, d.build_logs, d.error_message,
            CASE WHEN p.deployment_mode = 'compose' THEN d.runtime_config END AS stack,
            (d.container_name IS NOT NULL AND d.id = p.active_deployment_id) AS has_container
     FROM deployments d JOIN projects p ON p.id = d.project_id
     WHERE d.id = $1`,
    [id]
  );

  if (!res.rows[0]) {
    return reply.code(404).send({ error: "Deployment not found" });
  }
  return res.rows[0];
});

async function start() {
  if (!standby) await migrate();
  const instance = await loadInstanceId();
  await redis.connect();
  // The temporary HTTP listener shares the database, never the maintenance jobs.
  if (!standby) {
    await prepareNetwork(instance);
    ensureTunnel().catch(error => app.log.error(error, "Could not start the tunnel connector"));
    startFunnels(redis);
    reconcileShares();
    setInterval(reconcileShares, 60_000).unref();
    startPreviewJobs(id => deleteProject(id, true), app.log);
    resumeDatabases(message => app.log.info(message)).catch(error => app.log.error(error, "Could not resume database provisioning"));
  }
  // systemd holds the listening socket across restarts. Fastify forwards Node's fd option.
  const listener = process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === "1"
    ? { fd: 3, host: "127.0.0.1" }
    : { port: Number(process.env.API_PORT) || 4000, host: process.env.API_HOST || "127.0.0.1" };
  await app.listen(listener);
}

start().catch((error) => {
  app.log.error(error);
  process.exit(1);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    app.log.info(`${signal} received, closing`);
    await app.close().catch(() => {});
    await redis.quit().catch(() => {});
    await db.end().catch(() => {});
    process.exit(0);
  });
}
