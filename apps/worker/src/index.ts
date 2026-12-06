import { rm } from "node:fs/promises";
import { projectUrl } from "@runix/shared/domain";
import { activateDeployment, db } from "@runix/db";
import { createRedisClient, DEPLOY_STREAM } from "@runix/queue";
import { cloneRepo } from "./git.js";
import { buildAndRunContainer } from "./docker.js";
import { buildStaticSite } from "./static.js";

import { startIdleReaper } from "./reaper.js";

const GROUP = "runix-workers";
const CONSUMER = "worker-1";

async function startWorker() {
  const redis = createRedisClient();
  await redis.connect();

  try {
    await redis.xGroupCreate(DEPLOY_STREAM, GROUP, "0", { MKSTREAM: true });
  } catch (err: any) {
    if (!err.message.includes("BUSYGROUP")) throw err;
  }

  await startIdleReaper();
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

        let buildDir: string | null = null;
        let logBuffer = "";
        let pendingFlush: Promise<unknown> | undefined;

        const appendLog = (chunk: string) => {
          logBuffer += chunk;
        };

        const flushLogs = async () => {
          if (pendingFlush || !logBuffer) return;

          const toWrite = logBuffer;
          logBuffer = "";

          try {
            pendingFlush = db.query(
              `UPDATE deployments
               SET build_logs = build_logs || $1, updated_at = NOW()
               WHERE id = $2`,
              [toWrite, deploymentId]
            );
            await pendingFlush;
          } catch (error) {
            logBuffer = toWrite + logBuffer;
            throw error;
          } finally {
            pendingFlush = undefined;
          }
        };

        const flushTimer = setInterval(() => {
          flushLogs().catch(() => {});
        }, 1000);

        try {
          const res = await db.query(
            `SELECT
               d.id,
               d.project_id,
               d.commit_sha,
               p.slug,
               p.repo_url,
               p.branch,
               p.deployment_mode,
               p.container_port,
               p.env_vars, p.memory_limit_mb, p.cpu_limit, p.pids_limit
             FROM deployments d
             JOIN projects p ON d.project_id = p.id
             WHERE d.id = $1`,
            [deploymentId]
          );

          const project = res.rows[0];
          if (!project) {
            console.warn(`Deployment ${deploymentId} not found in DB, skipping.`);
            continue;
          }

          // 1. building
          const claimed = await db.query(
            `UPDATE deployments
             SET status = 'building', updated_at = NOW()
             WHERE id = $1 AND status = 'queued'`,
            [deploymentId]
          );

          if (!claimed.rowCount) continue;

          // 2. Clone & build
          const cloneMessage = `Cloning ${project.repo_url} (${project.branch})...`;
          console.log(cloneMessage);
          appendLog(`${cloneMessage}\n`);
          buildDir = await cloneRepo(deploymentId, project.repo_url, project.branch, project.commit_sha);

          const options = { envVars: project.env_vars ?? {}, onLog: appendLog };
          const deployed = project.deployment_mode === "static"
            ? {
                type: "static" as const,
                ...await buildStaticSite(project.slug, deploymentId, buildDir, options),
              }
            : {
                type: "server" as const,
                ...await buildAndRunContainer(project.slug, deploymentId, buildDir, {
                  ...options,
                  limits: project,
                  containerPort: project.container_port,
                }),
              };

          const container = deployed.type === "server" ? deployed : null;
          await activateDeployment(redis, project.project_id, deploymentId, deployed.type === "static"
            ? deployed
            : { ...deployed, config: { port: project.container_port, env: options.envVars } });

          const liveMessage = container ? "LIVE AT" : "LIVE STATIC SITE AT";
          const url = projectUrl(project.slug);
          console.log(`${liveMessage}: ${url}`);
          appendLog(`\n${liveMessage}: ${url}\n`);

        } catch (err: any) {
          console.error(`Deployment ${deploymentId} failed:`, err);
          await db.query(
            `UPDATE deployments
             SET status = 'failed', error_message = $1, updated_at = NOW()
             WHERE id = $2`,
            [err?.message ?? "Unknown build error", deploymentId]
          );
        } finally {
          clearInterval(flushTimer);
          await pendingFlush?.catch(() => {});
          await flushLogs().catch((error) => {
            console.error(
              `Could not flush build logs for deployment ${deploymentId}:`,
              error
            );
          });

          // 5. Clean up cloned repo from disk
          if (buildDir) {
            await rm(buildDir, { recursive: true, force: true }).catch(() => {});
          }
          // Always ack so failed jobs don't block the queue
          await redis.xAck(DEPLOY_STREAM, GROUP, message.id);
        }
      }
    }
  }
}

startWorker().catch(console.error);
