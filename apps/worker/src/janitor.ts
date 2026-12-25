import path from "node:path";
import { removeCompose } from "@runix/shared/compose";
import { docker } from "@runix/shared/engine";
import { readdir, rm, stat } from "node:fs/promises";
import { withServer, db } from "@runix/db";
import { instanceId, removeContainer, removeImage } from "@runix/shared/container";
import { appNetworks, removeNetwork } from "@runix/shared/network";
import { pruneBuildCache } from "./builder.js";

/** How many inactive successful deployments per project stay available for rollback. */
const KEEP = Math.max(1, Number(process.env.RUNIX_KEEP_DEPLOYMENTS) || 5);
const STATIC_ROOT = path.resolve("data", "static");
const BUILDS_ROOT = path.resolve("tmp", "builds");

function inside(root: string, target: string) {
  const relative = path.relative(root, path.resolve(target));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Deletes the images and static folders of a project's older deployments. Their history and
 * logs stay; they just stop offering rollback.
 */
export async function pruneProjectArtifacts(projectId: string, log: (message: string) => void = console.log) {
  const { rows } = await db.query(
    `SELECT d.id, d.image_tag, d.static_dir, d.container_name
     FROM deployments d JOIN projects p ON p.id = d.project_id
     WHERE d.project_id = $1 AND d.id IS DISTINCT FROM p.active_deployment_id
       AND (d.image_tag IS NOT NULL OR d.static_dir IS NOT NULL)
     ORDER BY d.created_at DESC OFFSET $2`, [projectId, KEEP]);
  for (const row of rows) {
    if (row.container_name) await removeContainer(row.container_name).catch(() => {});
    if (row.image_tag) await removeImage(row.image_tag);
    if (row.static_dir && inside(STATIC_ROOT, row.static_dir)) {
      await rm(row.static_dir, { recursive: true, force: true }).catch(() => {});
    }
    await db.query("UPDATE deployments SET image_tag = NULL, static_dir = NULL, container_name = NULL WHERE id = $1", [row.id]);
  }
  if (rows.length) log(`Pruned ${rows.length} old deployment artifact(s), keeping the last ${KEEP} for rollback`);
}

/**
 * Containers this install started that no deployment references any more (for example after a
 * crash). Only containers with this install's label: another Runix on the same Docker engine has
 * its own database, so its containers would all look orphaned from here. Containers started
 * before the label existed are left alone; a redeploy replaces them.
 */
async function removeOrphanContainers() {
  // App containers only (runix.managed): system containers such as Funnel nodes carry the
  // instance label too. Docker ANDs the two filters.
  const { stdout } = await docker(["ps", "-a", "--filter", "label=runix.managed=true",
    "--filter", `label=runix.instance=${instanceId()}`, "--format", "{{.Names}}"]);
  const names = stdout.split("\n").map(name => name.trim()).filter(Boolean);
  if (!names.length) return;
  const { rows } = await db.query("SELECT container_name FROM deployments WHERE container_name = ANY($1)", [names]);
  const referenced = new Set(rows.map(row => row.container_name));
  for (const name of names) {
    if (referenced.has(name)) continue;
    // A container that is still being started or rolled back is not referenced yet: give it time.
    const { stdout: created } = await docker(["inspect", "-f", "{{.Created}}", name]).catch(() => ({ stdout: "" }));
    const age = Date.now() - Date.parse(created.trim());
    if (!(age > 30 * 60_000)) continue;
    console.log(`Removing orphaned container ${name}`);
    await removeContainer(name).catch(() => {});
  }
}

/**
 * Compose stacks of projects that no longer exist: they were deleted while their server was away.
 * Their named volumes stay, because this only knows the project is missing from the database.
 */
async function removeOrphanStacks() {
  const { stdout } = await docker(["ps", "-a", "--filter", "label=runix.compose", "--filter", `label=runix.instance=${instanceId()}`,
    "--format", '{{.Label "runix.compose"}} {{.Label "runix.deployment"}}']);
  const stacks = new Map(stdout.split("\n").map(line => line.trim().split(" ")).filter(([project, deployment]) => project && deployment)
    .map(([project, deployment]) => [deployment, project]));
  if (!stacks.size) return;
  const { rows } = await db.query("SELECT id FROM projects WHERE id::text = ANY($1)", [[...stacks.values()]]);
  for (const [deployment, project] of stacks) {
    if (rows.some(row => row.id === project)) continue;
    console.log(`Removing the Compose stack of deleted project ${project}`);
    await removeCompose(project, deployment).catch(error => console.error("Stack cleanup failed:", error.message));
  }
}

/** Networks of owners who have nothing left on this machine. Docker has room for about 30 networks. */
async function removeUnusedNetworks(serverId: string | null) {
  const networks = await appNetworks();
  if (!networks.length) return;
  const { rows } = await db.query(
    `SELECT COALESCE(team_id, user_id)::text AS owner FROM projects WHERE server_id IS NOT DISTINCT FROM $1
     UNION SELECT user_id::text FROM databases WHERE $1::uuid IS NULL`, [serverId]);
  const used = new Set(rows.map(row => row.owner ?? "server"));
  for (const { name, owner } of networks) {
    if (!used.has(owner)) await removeNetwork(name).catch(error => console.error("Network cleanup failed:", error.message));
  }
}

async function removeStaleCheckouts() {
  const entries = await readdir(BUILDS_ROOT).catch(() => [] as string[]);
  for (const entry of entries) {
    const dir = path.join(BUILDS_ROOT, entry);
    const info = await stat(dir).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 24 * 3600_000) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function sweep() {
  const servers = await db.query("SELECT id FROM servers WHERE docker_version IS NOT NULL");
  for (const serverId of [null, ...servers.rows.map(row => row.id)]) {
    await withServer(serverId, async () => {
      const projects = await db.query("SELECT id FROM projects WHERE server_id IS NOT DISTINCT FROM $1", [serverId]);
      for (const { id } of projects.rows) await pruneProjectArtifacts(id).catch(error => console.error("Prune failed:", error.message));
      await removeOrphanContainers();
      await removeOrphanStacks();
      await removeUnusedNetworks(serverId);
      await pruneBuildCache();
    }).catch(error => console.error("Server cleanup failed:", error.message));
  }
  await removeStaleCheckouts();
  // Dangling layers from this install's rebuilt tags, and build cache nobody used for three days.
  // Build cache has no labels, so that prune is engine-wide; it only makes later builds slower.
  await docker(["image", "prune", "-f", "--filter", `label=runix.instance=${instanceId()}`]).catch(() => {});
  await docker(["builder", "prune", "-f", "--filter", "until=72h"]).catch(() => {});
}

export function startJanitor() {
  const configured = process.env.RUNIX_JANITOR_INTERVAL_HOURS;
  const hours = configured === undefined || configured === "" ? 6 : Number(configured);
  if (!(hours > 0)) {
    console.log("Janitor disabled (RUNIX_JANITOR_INTERVAL_HOURS=0)");
    return;
  }
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await sweep(); }
    catch (error) { console.error("Janitor failed:", (error as Error).message); }
    finally { running = false; }
  };
  // First pass shortly after startup, then on a fixed interval.
  setTimeout(run, 60_000).unref();
  setInterval(run, hours * 3600_000).unref();
}
