import { spawn } from "node:child_process";
import { CADDY_IMAGE, db } from "@runix/db";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { docker, engineEnv, remoteEngine } from "@runix/shared/engine";
import { access } from "node:fs/promises";
import {
  containerLogs, dockerEnv, mappedPort, ownLabels, removeContainer, removeImage, runContainer, waitForReady,
  type ResourceLimits,
} from "@runix/shared/container";
import { generateDockerfile, readPackageJson } from "./dockerfile.js";
import { prepareRailpack, type BuildCommands, type BuildInfo } from "./railpack.js";

/** BuildKit in a container of its own, for Railpack builds on engines with the classic image store. */
export const RAILPACK_BUILDER = "runix-railpack";
let railpackBuilder: Promise<string[]> | undefined;

/**
 * The `docker` arguments that start a Railpack build. Railpack's frontend uses BuildKit merge
 * operations, which Docker's built-in builder allows only with the containerd image store: the
 * default from Docker 29 and in Docker Desktop, but not on older engines or on servers upgraded
 * from one. There the build runs on a `docker-container` builder and the image is loaded back.
 */
function railpackBuild(onLog?: (chunk: string) => void): Promise<string[]> {
  const remote = remoteEngine.getStore();
  // Remote builders record a temporary pipe address, so create and release them per build.
  const builder = remote ? RAILPACK_BUILDER + "-" + randomUUID() : RAILPACK_BUILDER;
  const prepare = async () => {
    const { stdout } = await docker(["info", "--format", "{{json .DriverStatus}}"]);
    if (stdout.includes("io.containerd.snapshotter")) return ["build"];
    // The builder's container outlives this process and is reused by name when it is recreated.
    await docker(["buildx", "inspect", builder]).catch(() =>
      docker(["buildx", "create", "--name", builder, "--driver", "docker-container"]));
    return ["buildx", "build", "--builder", builder, "--load"];
  };
  if (remote) return prepare();
  railpackBuilder ??= prepare();
  railpackBuilder.catch(() => { railpackBuilder = undefined; });
  return railpackBuilder.then(args => {
    if (args[0] === "buildx") {
      onLog?.(`Docker uses its classic image store: building with BuildKit in a container (builder ${RAILPACK_BUILDER})\n`);
    }
    return args;
  });
}

export function runCommandStream(
  cmd: string,
  args: string[],
  onLog?: (chunk: string) => void,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    const { signal, env } = options;
    if (signal?.aborted) return reject(signal.reason);
    const child = spawn(cmd, args, { cwd: options.cwd, env: cmd === "docker" ? engineEnv(env) : env, windowsHide: true });
    if (options.input !== undefined) {
      child.stdin.on("error", () => {}); // Early CLI failure is reported by close.
      child.stdin.end(options.input);
    }
    const forward = (data: Buffer) => onLog?.(data.toString());
    child.stdout.on("data", forward);
    child.stderr.on("data", forward);

    // Stopping the Docker CLI also cancels the BuildKit build it started.
    const abort = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 5000).unref();
    };
    signal?.addEventListener("abort", abort, { once: true });

    child.on("error", (error) => {
      signal?.removeEventListener("abort", abort);
      // Spawn errors can list every argument; keep only the reason.
      reject(new Error(`${cmd} could not start: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args[0]} exited with code ${code}`));
    });
  });
}

const hasOverrides = (commands: BuildCommands) => Boolean(commands.install || commands.build || commands.start);

/**
 * Builds an image from the checkout and says what it detected. In order:
 * - the repository's Dockerfile (server mode);
 * - a generated Dockerfile for Node.js/Bun when there is a package.json (and always for static builds);
 * - Railpack for everything else: Python, Go, PHP, Ruby, Java, ...
 * The project's install, build and start commands replace the detected ones one by one.
 */
export async function buildImage(buildDir: string, imageTag: string, options: {
  mode: "server" | "static"; containerPort?: number; envVars: Record<string, string>; labels: Record<string, string>;
  commands?: BuildCommands; onLog?: (chunk: string) => void; signal?: AbortSignal;
}): Promise<BuildInfo> {
  const { onLog, envVars, commands = {} } = options;
  let dockerfile = path.join(buildDir, "Dockerfile");
  let extraArgs: string[] = [];
  let extraEnv: NodeJS.ProcessEnv = {};
  let cleanup = async () => {};
  let info: BuildInfo;
  const ownDockerfile = options.mode === "server" && await access(path.join(buildDir, "Dockerfile")).then(() => true, () => false);
  if (ownDockerfile) {
    onLog?.("Using the repository's Dockerfile\n");
    if (hasOverrides(commands)) {
      onLog?.("The project's install, build and start commands are ignored: the repository's Dockerfile defines the build.\n");
    }
    info = { builder: "dockerfile", language: "Dockerfile", install: null, build: null, start: null };
  } else if (options.mode === "server" && !await readPackageJson(buildDir)) {
    const railpack = await prepareRailpack(buildDir, {
      envVars, commands, containerPort: options.containerPort ?? 3000, onLog, signal: options.signal,
    });
    dockerfile = railpack.planFile;
    extraArgs = railpack.args;
    extraEnv = railpack.env;
    cleanup = railpack.cleanup;
    info = railpack.info;
  } else {
    const generated = await generateDockerfile(buildDir, {
      mode: options.mode, containerPort: options.containerPort, buildEnv: envVars, commands,
      fileName: options.mode === "static" ? "Dockerfile.runix-static" : "Dockerfile",
    });
    dockerfile = path.join(buildDir, generated.fileName);
    // Build args receive values from the Docker CLI's environment, never from its argument list.
    const env = dockerEnv(Object.fromEntries(generated.args.map(name => [name, envVars[name]])), "--build-arg");
    extraArgs = env.args;
    extraEnv = env.env;
    info = generated.info;
    onLog?.(`No Dockerfile found, generated one for this ${options.mode === "static" ? "static site" : "Node.js app"}\n`);
  }
  logDetected(info, commands, options.mode, onLog);

  // The janitor prunes only images (and the containers made from them) that carry this install's label.
  const labels = Object.entries({ ...options.labels, ...ownLabels() }).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
  // Railpack's frontend ignores --label: build under a temporary tag, then stamp the labels on.
  const builtTag = info.builder === "railpack" ? `${imageTag}-unlabelled` : imageTag;
  let build: string[] = [];
  try {
    build = info.builder === "railpack" ? await railpackBuild(onLog) : ["build"];
    await runCommandStream("docker", [
      ...build, "--progress=plain", "-f", dockerfile, ...labels, ...extraArgs, "-t", builtTag, buildDir,
    ], onLog, { signal: options.signal, env: { ...process.env, ...extraEnv, DOCKER_BUILDKIT: "1" } });
    if (builtTag !== imageTag) await addLabels(builtTag, imageTag, labels, options.signal);
  } finally {
    if (remoteEngine.getStore() && build[0] === "buildx") {
      await docker(["buildx", "rm", build[3]]).catch(() => {});
    }
    await cleanup().catch(() => {});
    if (builtTag !== imageTag) await removeImage(builtTag);
  }
  return info;
}

/** A metadata-only build (`FROM image` plus labels): it shares every layer with the original. */
function addLabels(source: string, target: string, labels: string[], signal?: AbortSignal) {
  return buildFromStdin([...labels, "-t", target, "-"], `FROM ${source}\n`, signal);
}

function buildFromStdin(args: string[], file: string, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("docker", ["build", "-q", ...args], {
      env: engineEnv({ ...process.env, DOCKER_BUILDKIT: "1" }), windowsHide: true, signal,
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(`Docker build failed: ${stderr.trim()}`)));
    child.stdin.on("error", reject);
    child.stdin.end(file);
  });
}

/** The build log's summary of what was detected and which commands run, marking the overrides. */
function logDetected(info: BuildInfo, commands: BuildCommands, mode: "server" | "static", onLog?: (chunk: string) => void) {
  if (info.builder === "dockerfile") return;
  const line = (label: string, detected: string | null, override?: string | null) =>
    `  ${label.padEnd(8)} ${override || detected || "(none)"}${override ? "   [project setting]" : detected ? "   [detected]" : ""}\n`;
  onLog?.(`Detected: ${info.language}\n` +
    line("Install", info.install, commands.install) +
    line("Build", info.build, commands.build) +
    (mode === "server" ? line("Start", info.start, commands.start) : ""));
}

/** Best effort, including the public service of Compose deployments. */
export async function recordImageSize(id: string, container: string, log?: (chunk: string) => void) {
  try {
    const image = await docker(["inspect", "--type", "container", "-f", "{{.Image}}", container], { timeout: 5000 });
    const { stdout } = await docker(["image", "inspect", "-f", "{{.Size}}", image.stdout.trim()], { timeout: 5000 });
    const bytes = Number(stdout.trim());
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
    log?.("Image size: " + (bytes / 1e6).toFixed(1) + " MB\n");
    await db.query("UPDATE deployments SET image_bytes=$2 WHERE id=$1", [id, bytes]);
  } catch { /* Reporting shouldn't block an otherwise healthy deployment. */ }
}

export async function buildAndRunContainer(
  slug: string,
  deploymentId: string,
  buildDir: string,
  options: {
    staticInfo?: BuildInfo;
    limits: ResourceLimits;
    containerPort?: number;
    envVars?: Record<string, string>;
    commands?: BuildCommands;
    healthCheckPath?: string | null;
    onLog?: (chunk: string) => void;
    signal?: AbortSignal;
  }
) {
  const { containerPort = 3000, envVars = {}, onLog, signal } = options;
  const labels = { "runix.project": slug, "runix.deployment": deploymentId };
  const imageTag = `runix-${slug}:${deploymentId}`;
  const containerName = `runix-${slug}-${deploymentId}`;

  onLog?.(`\n--- Building Docker image: ${imageTag} ---\n`);
  let info: BuildInfo;
  try {
    if (options.staticInfo) {
      info = options.staticInfo;
      // Build only the filtered site directory. Supply our Dockerfile separately over stdin.
      const flags = Object.entries({ ...labels, ...ownLabels() }).flatMap(([key, value]) => ["--label", key + "=" + value]);
      await buildFromStdin(["-f", "-", ...flags, "-t", imageTag, buildDir],
        `FROM ${CADDY_IMAGE}\nCOPY . /srv/\nCMD ["caddy","file-server","--root","/srv","--listen",":8080"]\n`, signal);
    } else {
      info = await buildImage(buildDir, imageTag, { mode: "server", containerPort, envVars, labels, commands: options.commands, onLog, signal });
    }
  } catch (error) {
    await removeImage(imageTag);
    throw error;
  }

  onLog?.(`\n--- Starting container: ${containerName} (port ${containerPort}) ---\n`);
  try {
    signal?.throwIfAborted();
    await runContainer(containerName, imageTag, containerPort, envVars, options.limits, { labels });
    await recordImageSize(deploymentId, containerName, onLog);
    const port = await mappedPort(containerName, containerPort);
    const timeoutMs = (Number(process.env.RUNIX_READY_TIMEOUT_SEC) || 60) * 1000;
    onLog?.(options.healthCheckPath
      ? `Waiting for ${options.healthCheckPath} to answer with 2xx/3xx (up to ${timeoutMs / 1000}s)...\n`
      : `Waiting for the app to accept connections on port ${containerPort} (up to ${timeoutMs / 1000}s)...\n`);
    await waitForReady(containerName, port, { healthCheckPath: options.healthCheckPath, timeoutMs, signal });
    onLog?.("App is ready. Switching traffic.\n");
    return { imageTag, containerName, port, url: `http://localhost:${port}`, info };
  } catch (error) {
    const output = await containerLogs(containerName);
    if (output) onLog?.(`\n--- Last output from the app ---\n${output}\n`);
    await removeContainer(containerName).catch(() => {});
    await removeImage(imageTag);
    throw error;
  }
}
