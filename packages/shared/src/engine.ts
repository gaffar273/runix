import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

type Engine = { id: string; endpoint: string; proxy: string };
export const remoteEngine = new AsyncLocalStorage<Engine>();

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
