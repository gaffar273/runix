import path from "node:path";
import { docker } from "@runix/shared/engine";
import { sourcePath } from "@runix/shared/source";
import { cp, lstat, mkdir, rm } from "node:fs/promises";
import { removeImage } from "@runix/shared/container";
import { buildImage } from "./docker.js";
import { sourceDirectory } from "./source.js";
import { readPackageJson } from "./dockerfile.js";
import type { BuildCommands, BuildInfo } from "./railpack.js";

/** Where build tools put a site, tried in this order unless the project sets its own folder. */
const OUTPUT_DIRS = ["dist", "build", "out", "public"];
/**
 * Files that mark an app in another language: such a repository is built with Railpack, even
 * when it also has an index.html (templates, a docs folder, a PHP site's static page, ...).
 */
const LANGUAGE_FILES = ["requirements.txt", "pyproject.toml", "Pipfile", "setup.py", "main.py", "app.py", "go.mod",
  "go.work", "main.go", "composer.json", "index.php", "Gemfile", "config.ru", "pom.xml", "build.gradle",
  "build.gradle.kts", "gradlew", "Cargo.toml", "mix.exs", "deno.json", "deno.jsonc", "gleam.toml", "build.zig"];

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
 * True for a plain HTML site: no Dockerfile, no package.json, no other language's project files,
 * no start command set for the project, and an index.html at the repository root or in one of
 * the usual output folders. Such a repository cannot run as a server, but publishes as a static
 * site without a build.
 */
export async function isPlainStaticSite(dir: string, commands: BuildCommands = {}) {
  const absDir = path.resolve(dir);
  if (commands.start) return false;
  for (const file of ["Dockerfile", "package.json", ...LANGUAGE_FILES]) {
    if (await statIfExists(path.join(absDir, file))) return false;
  }
  return Boolean(await findSiteRoot(absDir, [...OUTPUT_DIRS, "."]));
}

/**
 * Runs the build inside an image (not a bind mount), so the build runs unprivileged, reuses
 * Docker's dependency cache, and never leaves root-owned files the worker cannot delete.
 * The build output is then copied out of a stopped container.
 */
async function buildInImage(slug: string, deploymentId: string, buildDir: string, outputs: string[], envVars: Record<string, string>,
  commands: BuildCommands, onLog?: (chunk: string) => void, signal?: AbortSignal) {
  const imageTag = `runix-static-${slug}:${deploymentId}`;
  const container = `runix-static-${slug}-${deploymentId}`;
  const outputDir = path.join(buildDir, ".runix-output");
  try {
    const info = await buildImage(buildDir, imageTag, {
      mode: "static", envVars, commands, onLog, signal,
      labels: { "runix.project": slug, "runix.deployment": deploymentId },
    });
    await docker(["create", "--name", container, imageTag]);
    await mkdir(outputDir);
    for (const dir of outputs) {
      // A missing directory is the common case, not an error.
      await mkdir(path.dirname(path.join(outputDir, dir)), { recursive: true });
      const copied = await docker(["cp", `${container}:/app/${dir}`, path.join(outputDir, dir)]).then(() => true, () => false);
      if (copied) onLog?.(`Copied build output /app/${dir}\n`);
    }
    return { outputDir, info };
  } finally {
    await docker(["rm", "-f", container]).catch(() => {});
    await removeImage(imageTag);
  }
}

export async function buildStaticSite(
  slug: string,
  deploymentId: string,
  buildDir: string,
  options?: {
    envVars?: Record<string, string>;
    commands?: BuildCommands;
    /** The folder to publish, relative to the project's root directory. Empty: detect it. */
    outputDirectory?: string;
    onLog?: (chunk: string) => void;
    signal?: AbortSignal;
  }
) {
  const shortId = deploymentId.slice(0, 8);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) || !/^[a-f0-9]{8}$/i.test(shortId)) {
    throw new Error("Invalid slug or deployment ID for a static site");
  }

  const { envVars = {}, commands = {}, outputDirectory = "", onLog, signal } = options ?? {};
  if (outputDirectory && !sourcePath.test(outputDirectory)) throw new Error("Invalid output folder");
  const outputs = outputDirectory ? [outputDirectory] : OUTPUT_DIRS;
  const absBuildDir = path.resolve(buildDir);
  const pkg = await readPackageJson(absBuildDir);

  let sourceDir: string | undefined;
  let info: BuildInfo;
  if (pkg && (pkg.scripts?.build || commands.build)) {
    onLog?.("\n--- Building static site ---\n");
    const built = await buildInImage(slug, deploymentId, absBuildDir, outputs, envVars, commands, onLog, signal);
    info = built.info;
    sourceDir = await findSiteRoot(built.outputDir, outputs);
  } else {
    onLog?.("\n--- No build script found, publishing static files directly ---\n");
    if (commands.install || commands.build) {
      onLog?.("The project's install and build commands need a package.json in static mode; they were not run.\n");
    }
    info = { builder: "static", language: "Static files", install: null, build: null, start: null };
    sourceDir = outputDirectory
      ? await findSiteRoot(await sourceDirectory(absBuildDir, outputDirectory, "Output folder"), ["."])
      : await findSiteRoot(absBuildDir, [...OUTPUT_DIRS, "."]);
  }
  if (!sourceDir && outputDirectory) {
    throw new Error(`The output folder "${outputDirectory}" has no index.html after the build. Check Configuration → General → Output folder.`);
  }
  if (!sourceDir) {
    throw new Error(`Static build output must contain an index.html file in one of: ${OUTPUT_DIRS.join(", ")}` +
      (info.builder === "static" ? ", or the repository root" : "") + ". Set the output folder in the project's configuration if it is another one.");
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
        const stats = await lstat(src);
        return stats.isFile() || stats.isDirectory();
      },
    });
  } catch (error) {
    await rm(staticDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  onLog?.(`\n--- Static assets published to ${staticDir} ---\n`);
  return { staticDir, info };
}
