import { registerMetrics } from "./metrics.js";
import { registerRuntimeLogs } from "./runtime-logs.js";
import { registerAuth } from "./auth.js";
import fastify from "fastify";
import { projectUrl, projectSlug } from "@runix/shared/domain";
import { registerGithub } from "./github.js";
import { activateDeployment, db } from "@runix/db";
import { createRedisClient, enqueueDeployment } from "@runix/queue";

const resourceSchema = {
  memoryLimitMb: { type: "integer", minimum: 64, maximum: 4096 },
  cpuLimit: { type: "number", minimum: 0.1, maximum: 4 },
  pidsLimit: { type: "integer", minimum: 32, maximum: 1024 },
};
const idleTimeoutSchema = { type: "integer", minimum: 1, maximum: 2147483647 };

const redis = createRedisClient();
redis.connect();

// EventSource credentials travel in the query string. Only log the path.
const app = fastify({ logger: { serializers: {
  req: req => ({ method: req.method, url: req.url?.split("?")[0] })
} } });
registerAuth(app);
registerGithub(app, redis);
registerRuntimeLogs(app);
registerMetrics(app, redis);

app.post<{ Params: { id: string }; Body: { deploymentId: string } }>("/projects/:id/rollback", {
  schema: {
    params: { type: "object", properties: { id: { type: "string", format: "uuid" } } },
    body: { type: "object", required: ["deploymentId"], properties: { deploymentId: { type: "string", format: "uuid" } } }
  }
}, async (req) => {
  await activateDeployment(redis, req.params.id, req.body.deploymentId);
  return { active_deployment_id: req.body.deploymentId };
});

app.get<{ Querystring: { domain?: string } }>("/internal/tls", async (req, reply) => {
  const slug = projectSlug(req.query.domain || "");
  if (!slug) return reply.code(403).send();
  const result = await db.query("SELECT 1 FROM projects WHERE slug = $1", [slug]);
  return reply.code(result.rowCount ? 200 : 403).send();
});

app.get("/projects", async () => {
  const result = await db.query(
    `SELECT p.id, p.name, p.slug, p.branch, p.repo_url, p.deployment_mode, p.active_deployment_id,
            d.status AS active_status
     FROM projects p LEFT JOIN deployments d ON d.id = p.active_deployment_id ORDER BY p.created_at DESC`
  );
  return result.rows.map(project => ({ ...project, url: projectUrl(project.slug) }));
});

app.get("/deployments", async () => {
  const result = await db.query(
    `SELECT d.id, d.project_id, d.status, d.commit_sha, d.created_at, p.name AS project_name
     FROM deployments d JOIN projects p ON p.id = d.project_id
     ORDER BY d.created_at DESC, d.id DESC LIMIT 50`
  );
  return result.rows;
});

app.get<{ Params: { id: string } }>("/projects/:id/config", async (req, reply) => {
  const result = await db.query("SELECT env_vars, container_port, idle_timeout_sec, memory_limit_mb, cpu_limit, pids_limit FROM projects WHERE id = $1", [req.params.id]);
  reply.header("Cache-Control", "no-store");
  return result.rows[0] ?? reply.code(404).send({ error: "Project not found" });
});

app.get<{ Params: { id: string } }>("/projects/:id/deployments", async (req) => {
  const result = await db.query(
    `SELECT d.id, d.status, d.commit_sha, d.created_at,
            d.id = p.active_deployment_id AS active,
            d.id IS DISTINCT FROM p.active_deployment_id AND d.status IN ('live', 'sleeping') AND
              CASE WHEN p.deployment_mode = 'static' THEN d.static_dir IS NOT NULL ELSE d.image_tag IS NOT NULL END AS can_rollback
     FROM deployments d JOIN projects p ON p.id = d.project_id
     WHERE project_id = $1 ORDER BY d.created_at DESC LIMIT 50`, [req.params.id]
  );
  return result.rows;
});

app.get ('/health',async (req,res)=>{
   return res.status(200).send("Ok")
})

app.post("/projects", { schema: { body: {
  type: "object", required: ["name", "slug", "repoUrl"],
  properties: {
    name: { type: "string", minLength: 1 },
    slug: { type: "string", pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$" },
    repoUrl: { type: "string", minLength: 1, pattern: "^[^-]" },
    branch: { type: "string", minLength: 1 },
    ...resourceSchema,
    idleTimeoutSec: idleTimeoutSchema,
    deploymentMode: { enum: ["static", "server", "serverless"] }
  }
} } }, async (req, res) => {
  const { name, slug, repoUrl, branch, deploymentMode, idleTimeoutSec, memoryLimitMb, cpuLimit, pidsLimit } = req.body as any;

  const result = await db.query(
    `INSERT INTO projects (name, slug, repo_url, branch, deployment_mode, idle_timeout_sec, memory_limit_mb, cpu_limit, pids_limit)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (slug) DO NOTHING RETURNING *`,
    [name, slug, repoUrl, branch ?? "main", deploymentMode ?? "server", idleTimeoutSec ?? 300, memoryLimitMb ?? 256, cpuLimit ?? 0.50, pidsLimit ?? 128]
  );

  if (!result.rows[0]) return res.code(409).send({ error: "Slug already in use" });
  return res.status(201).send(result.rows[0]);
});

app.patch<{
  Params: { id: string };
  Body: { memoryLimitMb?: number; cpuLimit?: number; pidsLimit?: number; idleTimeoutSec?: number; containerPort?: number; envVars?: Record<string, string> };
}>("/projects/:id/config", {
  schema: {
    body: {
      type: "object",
      properties: {
        ...resourceSchema,
        idleTimeoutSec: idleTimeoutSchema,
        containerPort: { type: "integer", minimum: 1, maximum: 65535, nullable: true },
        envVars: {
          type: "object",
          nullable: true,
          additionalProperties: { type: "string" },
        },
      },
    },
  },
}, async (req, reply) => {
  const { id } = req.params;
  const { containerPort, envVars, idleTimeoutSec, memoryLimitMb, cpuLimit, pidsLimit } = req.body;

  const res = await db.query(
    `UPDATE projects
     SET
       container_port = COALESCE($1, container_port),
       env_vars = COALESCE($2::jsonb, env_vars),
       idle_timeout_sec = COALESCE($4, idle_timeout_sec),
       memory_limit_mb = COALESCE($5, memory_limit_mb), cpu_limit = COALESCE($6, cpu_limit),
       pids_limit = COALESCE($7, pids_limit)
     WHERE id = $3
     RETURNING id, slug, container_port, env_vars, idle_timeout_sec, memory_limit_mb, cpu_limit, pids_limit`,
    [containerPort ?? null, envVars ? JSON.stringify(envVars) : null, id, idleTimeoutSec ?? null, memoryLimitMb, cpuLimit, pidsLimit]
  );

  if (!res.rows[0]) {
    return reply.code(404).send({ error: "Project not found" });
  }
  return res.rows[0];
});

app.post("/deployments", async (req, res) => {
  const { projectId } = req.body as any;

  const result = await db.query(
    "INSERT INTO deployments (project_id) VALUES ($1) RETURNING *",
    [projectId]
  );

  const deployment = result.rows[0];
  await enqueueDeployment(redis, deployment.id);

  return res.status(201).send(deployment);
});

app.get<{ Params: { id: string } }>("/deployments/:id", async (req, reply) => {
  const { id } = req.params;
  const res = await db.query(
    `SELECT id, project_id, status, container_name, port, error_message, created_at, updated_at
     FROM deployments
     WHERE id = $1`,
    [id]
  );

  if (!res.rows[0]) {
    return reply.code(404).send({ error: "Deployment not found" });
  }
  return res.rows[0];
});

app.get<{ Params: { id: string } }>("/deployments/:id/logs", async (req, reply) => {
  const { id } = req.params;
  const res = await db.query(
    `SELECT d.id, d.status, d.build_logs, d.error_message,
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

app.listen({ port: Number(process.env.API_PORT) || 4000, host: "127.0.0.1" }).catch((error) => {
    app.log.error(error)
    process.exitCode = 1
})
