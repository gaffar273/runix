import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

type Engine = { id: string; endpoint: string; proxy: string };
export const remoteEngine = new AsyncLocalStorage<Engine>();

/** BuildKit in a container of its own, where builds run with limits (see the worker's builder.ts). */
export const BUILDER = "runix-railpack";
/** What buildx names the container; its cache volume adds "_state". */
export const BUILDER_CONTAINER = `buildx_buildkit_${BUILDER}0`;

let instance = "";

/**
 * This install's permanent ID (settings.instance in its database), loaded once at startup with
 * loadInstanceId from @runix/db. Several installs can share one Docker engine (a dev setup next
 * to the Compose stack, say); the label tells each one which containers and images are its own.
 */
export function setInstanceId(id: string) {
  instance = id;
}

export function instanceId() {
  if (!instance) throw new Error("This process did not load the Runix instance ID (loadInstanceId) at startup");
  return instance;
}

/**
 * The reason in a failed Docker command's stderr: the daemon's message, without the CLI's
 * trailing "Run 'docker run --help'" hint. Never the argument list (it can hold inline values).
 */
export function dockerError(error: unknown) {
  const lines = String((error as { stderr?: string }).stderr ?? "").split("\n").map(line => line.trim())
    .filter(line => line && !/^Run 'docker .*--help'/.test(line));
  return (lines.pop() ?? "").replace(/^docker: /, "").replace(/^Error response from daemon: /, "");
}

// Scope the CLI to one operation. API requests, the janitor and backup jobs can run concurrently.
export function engineEnv(env: NodeJS.ProcessEnv = process.env) {
  const remote = remoteEngine.getStore();
  if (!remote) return env;
  const result: NodeJS.ProcessEnv = { ...env, DOCKER_HOST: remote.endpoint };
  for (const name of ["DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "BUILDX_BUILDER"]) delete result[name];
  return result;
}

const exec = promisify(execFile);
export function docker(args: string[], options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout?: number } = {}) {
  return exec("docker", args, { windowsHide: true, timeout: 120_000, ...options, env: engineEnv(options.env) });
}
