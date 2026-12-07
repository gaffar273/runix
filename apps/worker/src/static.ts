import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, lstat, mkdir, rm } from "node:fs/promises";
import { removeImage } from "@runix/shared/container";
import { buildImage } from "./docker.js";
import { readPackageJson } from "./dockerfile.js";

const docker = promisify(execFile);
const OUTPUT_DIRS = ["dist", "build", "out", "public"];

async function statIfExists(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

async function findSiteRoot(dir: string, candidates: string[]) {
  for (const candidate of candidates) {
    const candidatePath = path.resolve(dir, candidate);
    if (!(await statIfExists(candidatePath))?.isDirectory()) continue;
    if ((await statIfExists(path.join(candidatePath, "index.html")))?.isFile()) return candidatePath;
  }
  return undefined;
}

/**
 * True for a plain HTML site: no Dockerfile, no package.json, and an index.html at the
 * repository root or in one of the usual output folders. Such a repository cannot run as a
 * server, but publishes as a static site without a build.
 */
export async function isPlainStaticSite(dir: string) {
  const absDir = path.resolve(dir);
  if (await statIfExists(path.join(absDir, "Dockerfile"))) return false;
  if (await statIfExists(path.join(absDir, "package.json"))) return false;
  return Boolean(await findSiteRoot(absDir, [...OUTPUT_DIRS, "."]));
}

/**
 * Runs the build inside an image (not a bind mount), so the build runs unprivileged, reuses
 * Docker's dependency cache, and never leaves root-owned files the worker cannot delete.
 * The build output is then copied out of a stopped container.
 */
async function buildInImage(slug: string, deploymentId: string, buildDir: string, envVars: Record<string, string>,
  onLog?: (chunk: string) => void, signal?: AbortSignal) {
  const imageTag = `runix-static-${slug}:${deploymentId}`;
  const container = `runix-static-${slug}-${deploymentId}`;
  const outputDir = path.join(buildDir, ".runix-output");
  try {
    await buildImage(buildDir, imageTag, {
      mode: "static", envVars, onLog, signal,
      labels: { "runix.managed": "true", "runix.project": slug, "runix.deployment": deploymentId },
    });
    await docker("docker", ["create", "--name", container, imageTag]);
    await mkdir(outputDir);
    for (const dir of OUTPUT_DIRS) {
      // A missing directory is the common case, not an error.
      const copied = await docker("docker", ["cp", `${container}:/app/${dir}`, path.join(outputDir, dir)]).then(() => true, () => false);
      if (copied) onLog?.(`Copied build output /app/${dir}\n`);
    }
    return outputDir;
  } finally {
    await docker("docker", ["rm", "-f", container]).catch(() => {});
    await removeImage(imageTag);
  }
}

export async function buildStaticSite(
  slug: string,
  deploymentId: string,
  buildDir: string,
  options?: {
    envVars?: Record<string, string>;
    onLog?: (chunk: string) => void;
    signal?: AbortSignal;
  }
) {
  const shortId = deploymentId.slice(0, 8);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) || !/^[a-f0-9]{8}$/i.test(shortId)) {
    throw new Error("Invalid slug or deployment ID for a static site");
  }

  const { envVars = {}, onLog, signal } = options ?? {};
  const absBuildDir = path.resolve(buildDir);
  const pkg = await readPackageJson(absBuildDir);

  let sourceDir: string | undefined;
  if (pkg?.scripts?.build) {
    onLog?.("\n--- Building static site ---\n");
    const outputDir = await buildInImage(slug, deploymentId, absBuildDir, envVars, onLog, signal);
    sourceDir = await findSiteRoot(outputDir, OUTPUT_DIRS);
  } else {
    onLog?.("\n--- No build script found, publishing static files directly ---\n");
    sourceDir = await findSiteRoot(absBuildDir, [...OUTPUT_DIRS, "."]);
  }
  if (!sourceDir) {
    throw new Error(`Static build output must contain an index.html file in one of: ${OUTPUT_DIRS.join(", ")}` +
      (pkg?.scripts?.build ? "" : ", or the repository root"));
  }

  const projectDir = path.resolve("data", "static", slug);
  const staticDir = path.join(projectDir, shortId);
  await mkdir(projectDir, { recursive: true });
  await rm(staticDir, { recursive: true, force: true });
  await mkdir(staticDir);
  try {
    await cp(sourceDir, staticDir, {
      recursive: true,
      filter: async (src) => {
        const name = path.basename(src).toLowerCase();
        if (src === sourceDir) return true;
        if (name === "node_modules" || (name.startsWith(".") && name !== ".well-known")) return false;
        const info = await lstat(src);
        return info.isFile() || info.isDirectory();
      },
    });
  } catch (error) {
    await rm(staticDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  onLog?.(`\n--- Static assets published to ${staticDir} ---\n`);
  return { staticDir };
}
