import { mkdir, rm } from "node:fs/promises";
import { deployCompose, recoverCompose } from "./compose.js";
import { hostname } from "node:os";
import { removeContainer, removeImage } from "@runix/shared/container";
import { projectUrl } from "@runix/shared/domain";
import { activateDeployment, checkSecretKey, connectLinkedDatabases, db, encryptSecrets, githubRepo, linkedDatabaseEnv, loadInstanceId, migrate, repoToken, unseal, unsealValues, withServer } from "@runix/db";
import { createRedisClient, DEPLOY_STREAM, enqueueDeployment, type RedisClient } from "@runix/queue";
import { cloneRepo } from "./git.js";
import { sourceDirectory, missingVariables } from "./source.js";
import { extractUpload } from "./archive.js";
import path from "node:path";
import { buildConcurrency, buildHost } from "./builder.js";
import { claimBuild, STALE_BUILD } from "./claim.js";
import { buildAndRunContainer } from "./docker.js";
import { BuildQueue, type Outcome } from "./queue.js";
import { buildStaticSite, isPlainStaticSite } from "./static.js";
import { startIdleReaper } from "./reaper.js";
import { pruneProjectArtifacts, startJanitor } from "./janitor.js";
import { startDatabaseJobs } from "./backups.js";

const GROUP = "runix-workers";
// Unique per process, so several workers (or a restarted one) never share pending messages.
const CONSUMER = `${hostname()}-${process.pid}`;
const BUILD_TIMEOUT_MS = (Number(process.env.RUNIX_BUILD_TIMEOUT_SEC) || 1200) * 1000;
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 5_000;
// A delivered message nobody acknowledged for this long is taken over by another worker.
const RECLAIM_IDLE_MS = 5 * 60_000;

/** Turns git's bare "Authentication failed" into the step that fixes it. */
function explainCloneError(error: Error, repoUrl: string, usedToken: boolean) {
  if (!/authentication failed|could not read username|repository not found|terminal prompts disabled/i.test(error.message)) return error;
  const name = githubRepo(repoUrl);
  const hint = !name
    ? "The repository is private or does not exist. Add credentials to the repository URL."
    : usedToken
      ? `The Runix GitHub App cannot see ${name}. On GitHub, give the app access to this repository (Settings → GitHub → Manage).`
      : `${name} is private or does not exist. Connect GitHub under Settings → GitHub and give Runix access to it.`;
  return new Error(`${error.message}\n${hint}`);
}

class Shutdown extends Error { constructor() { super("Worker is shutting down"); } }
class Cancelled extends Error { constructor() { super("Deployment cancelled"); } }

let shuttingDown = false;
const running = new Set<AbortController>();

/** Builds one deployment. "busy" when its project is still building another one: nothing was done then. */
async function processMessage(redis: RedisClient, messageId: string, deploymentId: string): Promise<Outcome> {
  let buildDir: string | null = null;
  let remoteSite: string | undefined;
  let logBuffer = "";
  let logBytes = 0;
  let truncated = false;
  let pendingFlush: Promise<unknown> | undefined;
  let claimed = false;
  let acknowledge = true;
  const controller = new AbortController();

  let lineStart = true;
  const appendLog = (chunk: string) => {
    if (!chunk) return;
    // Builds run side by side: say which one each line of the worker's own log belongs to.
    const name = `[${deploymentId.slice(0, 8)}] `;
    process.stdout.write((lineStart ? name : "") + chunk.replace(/\n(?=[^\n])/g, "\n" + name));
    // Docker and Git can split a single line across several writes.
    const timestamp = "[" + new Date().toISOString() + "] ";
    const prefix = lineStart && !chunk.startsWith("\n") ? timestamp : "";
    lineStart = chunk.endsWith("\n");
    if (truncated) return;
    chunk = prefix + chunk.replace(/\n(?=[^\n])/g, "\n" + timestamp);
    logBytes += Buffer.byteLength(chunk);
    if (logBytes > MAX_LOG_BYTES) {
      truncated = true;
      logBuffer += `\n[Build log truncated at ${MAX_LOG_BYTES / 1024 / 1024} MB. The build continues.]\n`;
      return;
    }
    logBuffer += chunk;
  };

  const flushLogs = async () => {
    if (pendingFlush || !logBuffer) return;
    const toWrite = logBuffer;
    logBuffer = "";
    try {
      pendingFlush = db.query(
        "UPDATE deployments SET build_logs = build_logs || $1, updated_at = NOW() WHERE id = $2",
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

  const flushTimer = setInterval(() => { flushLogs().catch(() => {}); }, 1000);
  // The heartbeat proves this build is alive and picks up cancellation from the API.
  const heartbeat = setInterval(async () => {
    try {
      const { rows: [row] } = await db.query(
        "UPDATE deployments SET updated_at = NOW() WHERE id = $1 RETURNING status", [deploymentId]);
      if (!row || row.status === "cancelled") controller.abort(new Cancelled());
    } catch { /* Postgres hiccup: try again on the next beat */ }
  }, HEARTBEAT_MS);
  const timeout = setTimeout(() => controller.abort(
    new Error(`Build timed out after ${Math.round(BUILD_TIMEOUT_MS / 60_000)} minutes (RUNIX_BUILD_TIMEOUT_SEC)`)
  ), BUILD_TIMEOUT_MS);

  try {
    const { rows: [project] } = await db.query(
      `SELECT d.id, d.project_id, d.commit_sha, d.status, d.source_archive, p.user_id,
              p.user_id, p.team_id, p.root_directory, p.server_id, s.domain, s.https, s.http_port, p.slug, p.repo_url, p.branch, p.deployment_mode, p.container_port, p.health_check_path,
              p.env_vars, p.memory_limit_mb, p.cpu_limit, p.pids_limit,
              p.compose_service, p.compose_auto_port, p.compose_template, p.compose_secret,
              p.install_command, p.build_command, p.start_command, p.output_directory
       FROM deployments d JOIN projects p ON d.project_id = p.id LEFT JOIN servers s ON s.id=p.server_id
       WHERE d.id = $1`,
      [deploymentId]
    );
    if (!project) {
      console.warn(`Deployment ${deploymentId} not found in DB, skipping.`);
      return "done";
    }

    // A burst of pushes only needs its newest commit built.
    // Compared in SQL: a JS Date drops the microseconds of created_at.
    const superseded = await db.query(
      `UPDATE deployments d SET status = 'cancelled', finished_at = NOW(), updated_at = NOW(),
              error_message = 'Superseded by a newer deployment'
       WHERE d.id = $1 AND d.status = 'queued' AND EXISTS (
         SELECT 1 FROM deployments newer WHERE newer.project_id = d.project_id AND newer.status = 'queued'
           AND (newer.created_at, newer.id) > (d.created_at, d.id))`,
      [deploymentId]);
    if (superseded.rowCount) {
      console.log(`Deployment ${deploymentId} superseded by a newer one`);
      return "done";
    }

    const claim = await claimBuild(deploymentId);
    if (claim === "busy") acknowledge = false;
    if (claim !== "claimed") return claim;
    claimed = true;
    if (project.compose_secret) project.compose_secret = unseal(project.compose_secret);
    running.add(controller);
    // The signal can arrive while this build is being claimed.
    if (shuttingDown) controller.abort(new Shutdown());
    controller.signal.throwIfAborted();
    console.log("Building deployment:", deploymentId);

    if (project.compose_template) {
      buildDir = path.resolve("tmp", "builds", deploymentId);
      await mkdir(buildDir, { recursive: true });
      appendLog("Preparing the " + project.compose_template + " template\n");
    } else if (project.source_archive) {
      // A folder uploaded with `runix deploy`. The archive path comes from the API, but is checked anyway.
      const uploads = path.resolve("data", "uploads");
      const archive = path.resolve(project.source_archive);
      if (path.relative(uploads, archive).startsWith("..")) throw new Error("Upload archive is outside data/uploads");
      buildDir = path.join(process.cwd(), "tmp", "builds", deploymentId);
      await rm(buildDir, { recursive: true, force: true });
      appendLog("Unpacking the uploaded folder...\n");
      const files = await extractUpload(archive, buildDir).catch(error => {
        throw (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error("The uploaded files were cleaned up. Upload again with runix deploy.") : error;
      });
      appendLog(`Unpacked ${files} files\n`);
    } else {
      if (!project.repo_url) throw new Error("This project has no repository and no upload. Deploy it with runix deploy.");
      appendLog(`Cloning ${project.repo_url.replace(/\/\/[^/@\s]+@/g, "//***@")} (${project.commit_sha?.slice(0, 7) ?? project.branch})...\n`);
      const token = await repoToken(project.repo_url, project.user_id, project.project_id).catch(error => {
        appendLog(`Could not get GitHub access (${error.message}); trying without it\n`);
        return null;
      });
      if (token) appendLog("Using the Runix GitHub App for access\n");
      const checkout = await cloneRepo(deploymentId, project.repo_url, project.branch, project.commit_sha, controller.signal, token)
        .catch(error => { throw explainCloneError(error, project.repo_url, Boolean(token)); });
      buildDir = checkout.buildDir;
      appendLog(`Checked out commit ${checkout.commitSha.slice(0, 7)}\n`);
      await db.query("UPDATE deployments SET commit_sha = COALESCE(commit_sha, $2) WHERE id = $1", [deploymentId, checkout.commitSha]);
    }

    const checkout = await sourceDirectory(buildDir, project.root_directory);
    if (project.root_directory) appendLog("Root directory: " + project.root_directory + "\n");
    // Linked databases add their connection URLs (by name only in the log: the values are secrets).
    const linked = await linkedDatabaseEnv(project.project_id);
    await connectLinkedDatabases({ ...project, id: project.project_id });
    const overridden = Object.keys(linked).filter(name => project.env_vars?.[name] !== undefined);
    if (Object.keys(linked).length) {
      appendLog(`Linked databases provide: ${Object.keys(linked).join(", ")}` +
        (overridden.length ? ` (replacing the project's own ${overridden.join(", ")})` : "") + "\n");
    }
    const envVars: Record<string, string> = { ...unsealValues(project.env_vars), ...linked };
    const missing = await missingVariables(checkout, envVars).catch(() => []);
    // Publish warnings before activation. A CLI following logs stops polling as soon as it sees "live".
    if (missing.length) {
      appendLog("Warning: variables in .env.example are not set: " + missing.join(", ") + "\n");
      await pendingFlush?.catch(() => {});
      await flushLogs().catch(() => {});
    }
    const commands = { install: project.install_command, build: project.build_command, start: project.start_command };
    const options = { envVars, commands, onLog: appendLog, signal: controller.signal };
    if (project.deployment_mode === "compose") {
      await withServer(project.server_id, () => deployCompose(redis, project, checkout, options));
      appendLog(`\nLIVE AT: ${projectUrl(project.slug, project)}\n`);
      return "done";
    }
    if (project.deployment_mode !== "static" && await isPlainStaticSite(checkout, commands)) {
      // Activation, routing and rollback all read the project's mode, so the switch is saved.
      await db.query("UPDATE projects SET deployment_mode = 'static' WHERE id = $1", [project.project_id]);
      appendLog(`\nNo Dockerfile or package.json, but an index.html: this is a static site. ` +
        `Switched the project from ${project.deployment_mode} to static mode.\n`);
      project.deployment_mode = "static";
    }
    await withServer(project.server_id, async () => {
      if (project.server_id) appendLog("Using remote Docker over SSH for " + project.domain + "\n");
      const site = project.deployment_mode === "static"
        ? await buildStaticSite(project.slug, deploymentId, checkout, { ...options, outputDirectory: project.output_directory }) : null;
      if (project.server_id) remoteSite = site?.staticDir;
      const deployed = site && !project.server_id
        ? { type: "static" as const, ...site }
        : {
            type: "server" as const,
            ...await buildAndRunContainer(project.slug, deploymentId, site?.staticDir ?? checkout, {
              ...options, staticInfo: site?.info,
              project,
              containerPort: site ? 8080 : project.container_port,
              healthCheckPath: project.health_check_path,
            }),
          };

      // The dashboard shows what was detected next to the command overrides.
      await db.query("UPDATE projects SET build_info = $2 WHERE id = $1", [project.project_id, JSON.stringify(deployed.info)])
        .catch(() => {});
      try {
        controller.signal.throwIfAborted();
        await activateDeployment(redis, project.project_id, deploymentId, deployed.type === "static"
          ? deployed
          : { ...deployed, config: { port: project.container_port, env: envVars } });
      } catch (error) {
        // A new PR commit or close can cancel between readiness and activation.
        // These artifacts were never recorded, so project cleanup cannot find them.
        const { rows: [row] } = await db.query("SELECT status FROM deployments WHERE id=$1", [deploymentId]);
        if (!row || row.status === "cancelled") {
          if (deployed.type === "static") await rm(deployed.staticDir, { recursive: true, force: true });
          else {
            await removeContainer(deployed.containerName).catch(() => {});
            await removeImage(deployed.imageTag);
          }
          throw new Cancelled();
        }
        throw error;
      }

      const url = projectUrl(project.slug, project);
      appendLog(`\n${deployed.type === "server" ? "LIVE AT" : "LIVE STATIC SITE AT"}: ${url}\n`);
      await pruneProjectArtifacts(project.project_id, (message) => appendLog(message + "\n"))
        .catch(error => console.error("Could not prune old artifacts:", error.message));
    });
  } catch (err: any) {
    const reason = controller.signal.aborted ? controller.signal.reason : err;
    if (reason instanceof Shutdown && claimed) {
      // Hand the build to the next worker start instead of failing it.
      appendLog("\n--- Worker restarting. This deployment will build again. ---\n");
      await db.query(
        "UPDATE deployments SET status = 'queued', started_at = NULL, updated_at = NOW() WHERE id = $1 AND status = 'building'",
        [deploymentId]);
      await enqueueDeployment(redis, deploymentId).catch(() => {});
    } else if (reason instanceof Cancelled) {
      appendLog("\n--- Deployment cancelled ---\n");
    } else if (claimed) {
      const message = reason?.message ?? "Unknown build error";
      console.error(`Deployment ${deploymentId} failed:`, message);
      appendLog(`\n--- Deployment failed: ${message} ---\n`);
      await db.query(
        `UPDATE deployments SET status = 'failed', error_message = $1, finished_at = NOW(), updated_at = NOW()
         WHERE id = $2 AND status = 'building'`,
        [message, deploymentId]
      );
    } else {
      // Failed before claiming (for example Postgres is down): leave the message pending so
      // recovery hands it out again instead of losing the deployment.
      acknowledge = false;
      throw err;
    }
  } finally {
    running.delete(controller);
    clearInterval(flushTimer);
    clearInterval(heartbeat);
    clearTimeout(timeout);
    await pendingFlush?.catch(() => {});
    await flushLogs().catch((error) => console.error(`Could not flush build logs for ${deploymentId}:`, error));
    if (remoteSite) await rm(remoteSite, { recursive: true, force: true }).catch(() => {});
    if (buildDir) await rm(buildDir, { recursive: true, force: true }).catch(() => {});
    // A cancellation may race a build error before the heartbeat notices it.
    if (claimed) await db.query(
      "UPDATE deployments SET finished_at=NOW() WHERE id=$1 AND status='cancelled' AND finished_at IS NULL",
      [deploymentId]).catch(() => {});
    // Ack once handled (even failed) so it is not retried; failures are recorded in Postgres.
    if (acknowledge) await redis.xAck(DEPLOY_STREAM, GROUP, messageId);
  }
  return "done";
}

/** Repairs state left by a worker that crashed or lost power. Safe to run with several workers. */
async function recover(redis: RedisClient) {
  await recoverCompose(redis);
  const stale = await db.query(
    `UPDATE deployments SET status = 'failed', finished_at = NOW(), updated_at = NOW(),
            error_message = 'The worker stopped during this build (crash or restart). Deploy again.'
     WHERE status = 'building' AND updated_at < NOW() - INTERVAL '${STALE_BUILD}' RETURNING id`);
  for (const { id } of stale.rows) console.warn(`Marked interrupted deployment ${id} as failed`);

  // Deployments the API saved while Redis was unreachable.
  const orphaned = await db.query(
    `SELECT id FROM deployments WHERE status = 'queued' AND enqueued_at IS NULL
       AND created_at < NOW() - INTERVAL '1 minute' ORDER BY created_at LIMIT 50`);
  for (const { id } of orphaned.rows) {
    await enqueueDeployment(redis, id);
    await db.query("UPDATE deployments SET enqueued_at = NOW() WHERE id = $1", [id]);
    console.warn(`Re-queued deployment ${id}`);
  }

  // Messages delivered to a worker that died before acknowledging them.
  const claimed = await redis.xAutoClaim(DEPLOY_STREAM, GROUP, CONSUMER, RECLAIM_IDLE_MS, "0-0", { COUNT: 20 });
  return claimed.messages.filter((message): message is NonNullable<typeof message> => Boolean(message));
}

async function startWorker() {
  await migrate();
  await loadInstanceId();
  await checkSecretKey();
  if (!process.env.RUNIX_SECRET_KEY) console.warn("RUNIX_SECRET_KEY is not set: secrets are stored in the database as plain text");
  // An update restarts the worker last. Services of the previous version that are still stopping
  // could not read encrypted values, so give them a minute.
  setTimeout(() => {
    encryptSecrets().then(rows => { if (rows) console.log(`Encrypted the secrets of ${rows} database rows`); })
      .catch(error => console.error("Could not encrypt stored secrets:", error.message));
  }, 60_000).unref();
  const redis = createRedisClient();
  await redis.connect();
  // Waiting for the next message blocks a connection, and running builds need theirs meanwhile.
  const reader = createRedisClient();
  await reader.connect();

  try {
    await redis.xGroupCreate(DEPLOY_STREAM, GROUP, "0", { MKSTREAM: true });
  } catch (err: any) {
    if (!err.message.includes("BUSYGROUP")) throw err;
  }

  await startIdleReaper();
  startJanitor();
  startDatabaseJobs();
  const limit = buildConcurrency(await buildHost().catch(error => {
    console.warn("Could not read the Docker host's size, building one project at a time:", (error as Error).message);
    return null;
  }));
  const queue = new BuildQueue(limit, job => processMessage(redis, job.id, job.deploymentId));
  console.log(`Worker ${CONSUMER} listening for deployments (up to ${limit} build${limit === 1 ? "" : "s"} at a time)...`);

  let lastRecovery = 0;
  while (!shuttingDown) {
    try {
      let messages: { id: string; message: Record<string, string> }[] = [];
      if (Date.now() - lastRecovery > 60_000) {
        lastRecovery = Date.now();
        messages = await recover(redis);
      }
      if (!messages.length) {
        if (!queue.free) {
          await queue.change(5000);
          continue;
        }
        const response = await reader.xReadGroup(GROUP, CONSUMER, { key: DEPLOY_STREAM, id: ">" },
          { COUNT: 1, BLOCK: queue.idle ? 5000 : 1000 });
        messages = response?.flatMap(stream => stream.messages) ?? [];
      }
      for (const { id, message } of messages) queue.add({ id, deploymentId: message.deploymentId });
      queue.pump();
    } catch (error) {
      if (shuttingDown) break;
      // Redis or Postgres is down: wait instead of spinning, then carry on.
      console.error("Worker loop error:", (error as Error).message);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }

  // Deployments this process took but never started go back for the next worker.
  for (const { id, deploymentId } of await queue.stop()) {
    await enqueueDeployment(redis, deploymentId).then(() => redis.xAck(DEPLOY_STREAM, GROUP, id))
      .catch(error => console.error("Could not hand back a deployment:", (error as Error).message));
  }
  console.log("Worker stopped.");
  await reader.quit().catch(() => {});
  await redis.quit().catch(() => {});
  await db.end().catch(() => {});
  process.exit(0);
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) process.exit(1);
    console.log(`${signal} received: stopping after the current step...`);
    shuttingDown = true;
    for (const controller of running) controller.abort(new Shutdown());
  });
}

startWorker().catch((error) => {
  console.error("Worker failed to start:", error);
  process.exit(1);
});
