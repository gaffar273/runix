import { db } from "../../../packages/db/src/index.js";
import { createRedisClient, DEPLOY_STREAM } from "../../../packages/queue/src/index.js";
import { cloneRepo } from "./git.js";
import { buildAndRunContainer } from "./docker.js";

const GROUP = "runix-workers";
const CONSUMER = "worker-1";

async function startWorker() {
  const redis = createRedisClient();
  await redis.connect();

  // Consumer group banao (agar pehle se bana ho toh ignore karo)
  try {
    await redis.xGroupCreate(DEPLOY_STREAM, GROUP, "0", { MKSTREAM: true });
  } catch (err: any) {
    if (!err.message.includes("BUSYGROUP")) throw err;
  }

  console.log("Worker listening for deployments...");

  while (true) {
    const response = await redis.xReadGroup(
      GROUP,
      CONSUMER,
      { key: DEPLOY_STREAM, id: ">" },
      { COUNT: 1, BLOCK: 5000 }
    );

    if (!response) continue;

    for (const stream of response) {
      for (const message of stream.messages) {
        const deploymentId = message.message.deploymentId;
        console.log("Picked up deployment:", deploymentId);

        const res = await db.query(
          `SELECT d.id, p.slug, p.repo_url, p.branch
           FROM deployments d
           JOIN projects p ON d.project_id = p.id
           WHERE d.id = $1`,
          [deploymentId]
        );

        console.log("Project details:", res.rows[0]);

        const project = res.rows[0];
if (!project) continue;

console.log(`Cloning ${project.repo_url} (${project.branch})...`);
const buildDir = await cloneRepo(deploymentId, project.repo_url, project.branch);
console.log("Cloned to:", buildDir);

const deployed = await buildAndRunContainer(
  project.slug,
  deploymentId,
  buildDir
);
console.log("LIVE AT:", deployed.url);

        // Job acknowledge karo taaki dobara pick na ho
        await redis.xAck(DEPLOY_STREAM, GROUP, message.id);
      }
    }
  }
}

startWorker().catch(console.error);