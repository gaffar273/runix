import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { dockerError } from "@runix/shared/container";
import { BUILDER, BUILDER_CONTAINER, docker, remoteEngine } from "@runix/shared/engine";

const GB = 2 ** 30;
type Host = { cpus: number; memory: number; containerd: boolean };

/** A number from the environment; Compose passes settings that are not set as empty strings. */
function setting(name: string, env: NodeJS.ProcessEnv) {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 0) return value;
  console.warn(`Ignoring ${name}: expected a number, 0 or higher`);
  return undefined;
}

/**
 * What all builds on one machine may use together, so that a heavy build does not slow down or
 * push out the apps running there: three quarters of it, unless configured. 0 means no limit;
 * null when there is no limit at all.
 */
export function buildLimits(host: Host, env = process.env) {
  const cpus = setting("RUNIX_BUILD_CPUS", env);
  const memoryMb = setting("RUNIX_BUILD_MEMORY_MB", env);
  if (cpus === 0 && memoryMb === 0) return null;
  return {
    cpus: Math.min(host.cpus, cpus === undefined ? host.cpus * 0.75 : cpus || host.cpus),
    // BuildKit itself needs some memory.
    memory: Math.floor(Math.min(host.memory, memoryMb === undefined ? host.memory * 0.75 : memoryMb ? Math.max(256, memoryMb) * 2 ** 20 : host.memory)),
  };
}

/** How many builds run at a time: configured, or as many as get about 2 GB and 2 CPUs each (1 to 4). */
export function buildConcurrency(host: Host | null, env = process.env) {
  const configured = setting("RUNIX_BUILD_CONCURRENCY", env);
  if (configured !== undefined) return Math.min(32, Math.max(1, Math.floor(configured)));
  if (!host) return 1;
  const memory = buildLimits(host, env)?.memory ?? host.memory;
  return Math.max(1, Math.min(4, Math.floor(host.cpus / 2), Math.floor(memory / (2 * GB))));
}

export async function buildHost(): Promise<Host> {
  const { stdout } = await docker(["info", "--format", "{{.NCPU}} {{.MemTotal}} {{json .DriverStatus}}"]);
  const [cpus, memory] = stdout.split(" ").map(Number);
  if (!(cpus > 0) || !(memory > 0)) throw new Error("Could not read the Docker host's CPUs and memory");
  return { cpus, memory, containerd: stdout.includes("io.containerd.snapshotter") };
}

type Log = ((chunk: string) => void) | undefined;

/** Starts the build container if needed and applies the current limits. It outlives this process and keeps its cache. */
async function startBuilder(limits: { cpus: number; memory: number }, env: NodeJS.ProcessEnv, onLog: Log) {
  const quota = Math.round(limits.cpus * 100_000);
  // Swap stays available: a build that needs more memory gets slower instead of failing.
  const options = `memory=${limits.memory},memory-swap=-1,cpu-period=100000,cpu-quota=${quota}`;
  await docker(["buildx", "inspect", BUILDER], { env }).catch(() =>
    docker(["buildx", "create", "--name", BUILDER, "--driver", "docker-container", "--driver-opt", options], { env }));
  const known = await docker(["container", "inspect", BUILDER_CONTAINER]).then(() => true, () => false);
  if (!known) onLog?.("Starting the build container. The first time, Docker downloads BuildKit.\n");
  await docker(["buildx", "inspect", "--bootstrap", BUILDER], { env, timeout: 10 * 60_000 });
  // The container may be older than these settings.
  await docker(["update", "--memory", String(limits.memory), "--memory-swap", "-1", "--cpu-period", "100000",
    "--cpu-quota", String(quota), BUILDER_CONTAINER])
    .catch(error => onLog?.(`Could not apply the build limits: ${dockerError(error)}\n`));
}

// Two builds must not create the container of one machine at the same time.
const starting = new Map<string, Promise<unknown>>();
function serial<T>(machine: string, work: () => Promise<T>): Promise<T> {
  const next = (starting.get(machine) ?? Promise.resolve()).then(work, work);
  starting.set(machine, next);
  return next;
}

/**
 * Runs builds with the machine's limits. `work` gets the start of a `docker` build command and
 * the environment for it.
 *
 * Docker's built-in builder ignores limits, so builds run on BuildKit in a container of its own
 * and the image is loaded into Docker. Railpack (`merges`) also needs that container on engines
 * with the classic image store: its frontend uses merge operations, which the built-in builder
 * only supports with the containerd store (the default from Docker 29).
 */
export async function withBuilder<T>({ merges = false, onLog }: { merges?: boolean; onLog?: Log },
  work: (command: string[], env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const remote = remoteEngine.getStore();
  const host = await buildHost();
  const limits = buildLimits(host);
  const required = merges && !host.containerd;
  if (!limits && !required) return work(["build"], process.env);

  // buildx remembers a builder's address. The one of a remote server only exists during this operation.
  const config = remote && await mkdtemp(path.join(tmpdir(), "runix-buildx-"));
  const env = config ? { ...process.env, BUILDX_CONFIG: config } : process.env;
  try {
    let command = ["buildx", "build", "--builder", BUILDER, "--load"];
    const { cpus, memory } = limits ?? host;
    try {
      await serial(remote?.id ?? "local", () => startBuilder({ cpus, memory }, env, onLog));
      if (limits) onLog?.(`Builds on this machine share up to ${Number(cpus.toFixed(2))} CPUs and ${(memory / GB).toFixed(1)} GB of memory\n`);
    } catch (error) {
      if (required) throw error;
      onLog?.(`Could not start the build container (${dockerError(error) || (error as Error).message}). Building without CPU and memory limits.\n`);
      command = ["build"];
    }
    return await work(command, env);
  } finally {
    if (config) await rm(config, { recursive: true, force: true }).catch(() => {});
  }
}

/** Explains a build step the kernel stopped: Docker only reports its exit code. */
export function outOfMemory(output: string) {
  return /exit code: 137\b|signal: killed|cannot allocate memory/i.test(output)
    ? "A build step was stopped, most likely because it ran out of memory. RUNIX_BUILD_MEMORY_MB sets the limit for builds." : null;
}

/** Forgets build cache nobody used for three days, on this machine or the current remote server. */
export async function pruneBuildCache() {
  await docker(["exec", BUILDER_CONTAINER, "buildctl", "prune", "--keep-duration", "72h"]).catch(() => {});
}
