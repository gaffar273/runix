import { spawn } from "node:child_process";
import path from "node:path";
import { access } from "node:fs/promises";
import {
  containerLogs, dockerEnv, mappedPort, ownLabels, removeContainer, removeImage, runContainer, waitForReady,
  type ResourceLimits,
} from "@runix/shared/container";
import { generateDockerfile } from "./dockerfile.js";

export function runCommandStream(
  cmd: string,
  args: string[],
  onLog?: (chunk: string) => void,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    const { signal, env } = options;
    if (signal?.aborted) return reject(signal.reason);
    const child = spawn(cmd, args, { env, windowsHide: true });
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

/** Builds an image from the checkout. Uses the repository's Dockerfile when it has one. */
export async function buildImage(buildDir: string, imageTag: string, options: {
  mode: "server" | "static"; containerPort?: number; envVars: Record<string, string>; labels: Record<string, string>;
  onLog?: (chunk: string) => void; signal?: AbortSignal;
}) {
  const { onLog, envVars } = options;
  let dockerfile = "Dockerfile";
  let buildArgs: string[] = [];
  const ownDockerfile = options.mode === "server" && await access(path.join(buildDir, "Dockerfile")).then(() => true, () => false);
  if (ownDockerfile) {
    onLog?.("Using the repository's Dockerfile\n");
  } else {
    const generated = await generateDockerfile(buildDir, {
      mode: options.mode, containerPort: options.containerPort, buildEnv: envVars,
      fileName: options.mode === "static" ? "Dockerfile.runix-static" : "Dockerfile",
    });
    dockerfile = generated.fileName;
    buildArgs = generated.args;
    onLog?.(`No Dockerfile found, generated one for this ${options.mode === "static" ? "static site" : "Node.js app"}\n`);
  }

  // Build args receive values from the Docker CLI's environment, never from its argument list.
  const env = dockerEnv(Object.fromEntries(buildArgs.map(name => [name, envVars[name]])), "--build-arg");
  // The janitor prunes only images (and the containers made from them) that carry this install's label.
  const labels = Object.entries({ ...options.labels, ...ownLabels() }).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
  await runCommandStream("docker", [
    "build", "--progress=plain", "-f", path.join(buildDir, dockerfile), ...labels, ...env.args, "-t", imageTag, buildDir,
  ], onLog, { signal: options.signal, env: { ...env.env, DOCKER_BUILDKIT: "1" } });
}

export async function buildAndRunContainer(
  slug: string,
  deploymentId: string,
  buildDir: string,
  options: {
    limits: ResourceLimits;
    containerPort?: number;
    envVars?: Record<string, string>;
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
  try {
    await buildImage(buildDir, imageTag, { mode: "server", containerPort, envVars, labels, onLog, signal });
  } catch (error) {
    await removeImage(imageTag);
    throw error;
  }

  onLog?.(`\n--- Starting container: ${containerName} (port ${containerPort}) ---\n`);
  try {
    signal?.throwIfAborted();
    await runContainer(containerName, imageTag, containerPort, envVars, options.limits, { labels });
    const port = await mappedPort(containerName, containerPort);
    const timeoutMs = (Number(process.env.RUNIX_READY_TIMEOUT_SEC) || 60) * 1000;
    onLog?.(options.healthCheckPath
      ? `Waiting for ${options.healthCheckPath} to answer with 2xx/3xx (up to ${timeoutMs / 1000}s)...\n`
      : `Waiting for the app to accept connections on port ${containerPort} (up to ${timeoutMs / 1000}s)...\n`);
    await waitForReady(containerName, port, { healthCheckPath: options.healthCheckPath, timeoutMs, signal });
    onLog?.("App is ready. Switching traffic.\n");
    return { imageTag, containerName, port, url: `http://localhost:${port}` };
  } catch (error) {
    const output = await containerLogs(containerName);
    if (output) onLog?.(`\n--- Last output from the app ---\n${output}\n`);
    await removeContainer(containerName).catch(() => {});
    await removeImage(imageTag);
    throw error;
  }
}
