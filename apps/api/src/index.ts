import fastify from "fastify";
import { db } from "../../../packages/db/src/index.js";

import { createRedisClient, enqueueDeployment } from "../../../packages/queue/src/index.js";

const redis = createRedisClient();
redis.connect();

const app = fastify({logger:true})

app.get ('/health',async (req,res)=>{
   return res.status(200).send("Ok")
})

app.post("/projects", async (req, res) => {
  const { name, slug, repoUrl, branch, deploymentMode } = req.body as any;

  const result = await db.query(
    `INSERT INTO projects (name, slug, repo_url, branch, deployment_mode)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [name, slug, repoUrl, branch ?? "main", deploymentMode ?? "server"]
  );

  return res.status(201).send(result.rows[0]);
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

app.listen({ port: 4000 }).catch((error) => {
    app.log.error(error)
    process.exitCode = 1
})
