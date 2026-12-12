import { createConnection } from "node:net";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { docker, remoteEngine } from "./engine.js";

export type ResourceLimits = { memory_limit_mb: number; cpu_limit: number | string; pids_limit: number };

/**
 * How Runix's own processes reach an app container.
 * - host (default): Runix runs on the host (systemd), so it uses the port Docker publishes on loopback.
 * - direct: Runix itself runs in Docker (docker compose) on the runix-apps network, where
 *   loopback is its own container: it connects to the app container by name and container port.
 */
const direct = process.env.RUNIX_APP_NETWORK === "direct";

/** The host to connect to for an app container. */
export function appHost(containerName: string) {
  return direct ? containerName : "127.0.0.1";
}

export async function ensureAppNetwork() {
  const inspect = () => docker(["network", "inspect", "--format", "{{.Driver}}", "runix-apps"]);
  let network;
  try {
    network = await inspect();
  } catch {
    try {
      await docker(["network", "create", "--driver", "bridge", "runix-apps"]);
      return;
    } catch (error) {
      // Another service may have created the network concurrently.
      network = await inspect().catch(() => { throw error; });
    }
  }
  if (network.stdout.trim() !== "bridge") throw new Error("runix-apps must be a Docker bridge network");
}

/**
 * Turns app environment variables into `docker run`/`docker build` arguments without putting
 * their values on the command line, where any local user could read them with `ps`.
 * `-e NAME` makes Docker copy the value from the CLI's own environment. A name that already
 * means something to this process (PATH, HOME, DOCKER_HOST, ...) is passed inline instead,
 * so it cannot change how the Docker CLI itself runs.
 */
export function dockerEnv(vars: Record<string, string>, flag = "-e") {
  const args: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(vars)) {
    if (!key || key.includes("=") || key.includes("\0")) throw new Error(`Invalid environment variable name: ${JSON.stringify(key)}`);
    if (process.env[key] !== undefined || /^DOCKER_/i.test(key)) {
      args.push(flag, `${key}=${value}`);
    } else {
      args.push(flag, key);
      env[key] = value;
    }
  }
  return { args, env };
}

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

/** The labels every container and image Runix creates carries. */
export function ownLabels(): Record<string, string> {
  return { "runix.managed": "true", "runix.instance": instanceId() };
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

export type RunOptions = { labels?: Record<string, string> };

export async function runContainer(name: string, image: string, port: number, env: Record<string, string>,
  limits: ResourceLimits, options: RunOptions = {}) {
  await ensureAppNetwork();
  // Most Node, Python and Ruby frameworks read PORT. A user-defined PORT still wins.
  const passed = dockerEnv({ PORT: String(port), ...env });
  const labels = Object.entries({ ...options.labels, ...ownLabels() })
    .flatMap(([key, value]) => ["--label", `${key}=${value}`]);
  try {
    await docker(["run", "-d", ...(remoteEngine.getStore() ? [] : ["-p", `127.0.0.1::${port}`]), "--restart", "unless-stopped", "--init",
      `--memory=${limits.memory_limit_mb}m`, `--cpus=${limits.cpu_limit}`, `--pids-limit=${limits.pids_limit}`,
      "--security-opt=no-new-privileges", "--network=runix-apps",
      // Without rotation, json-file logs grow until the VM disk is full.
      "--log-driver=json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
      ...labels, ...passed.args, "--name", name, image], { env: passed.env });
  } catch (error) {
    const stderr = dockerError(error);
    throw new Error(`Docker could not start ${name}${stderr ? `: ${stderr}` : ""}`);
  }
}

/**
 * The port Runix connects to for an app container (see appHost): the loopback port Docker
 * published, or with direct networking the container's own port.
 */
export async function mappedPort(name: string, containerPort?: number) {
  if (remoteEngine.getStore() && containerPort) return containerPort;
  const { stdout } = await docker(containerPort === undefined ? ["port", name] : ["port", name, String(containerPort)]);
  const line = stdout.trim().split("\n")[0];
  // Without a container port the line reads "3000/tcp -> 127.0.0.1:49153".
  const port = direct
    ? containerPort ?? Number(line.split("/")[0])
    : Number(line.split(":").pop());
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid mapped port for ${name}`);
  return port;
}

export type ContainerState = { running: boolean; startedAt: string; exitCode: number; restarts: number; oomKilled: boolean };

export async function containerState(name: string): Promise<ContainerState | null> {
  try {
    const { stdout } = await docker(["container", "inspect", "-f",
      "{{.State.Running}} {{.State.StartedAt}} {{.State.ExitCode}} {{.RestartCount}} {{.State.OOMKilled}}", name]);
    const [running, startedAt, exitCode, restarts, oomKilled] = stdout.trim().split(" ");
    return { running: running === "true", startedAt, exitCode: Number(exitCode), restarts: Number(restarts) || 0,
      oomKilled: oomKilled === "true" };
  } catch (error) {
    if (/No such (container|object)/i.test((error as { stderr?: string }).stderr ?? "")) return null;
    throw error;
  }
}

export async function changeContainerState(action: "start" | "stop", name: string) {
  await docker(action === "stop" ? ["stop", "--time", "10", name] : ["start", name]);
}

/** The last lines a container printed, for explaining why it would not start. */
export async function containerLogs(name: string, tail = 40) {
  try {
    const { stdout, stderr } = await docker(["logs", "--tail", String(tail), name], { maxBuffer: 4 * 1024 * 1024 });
    return (stdout + stderr).trim();
  } catch {
    return "";
  }
}

function tcpProbe(host: string, port: number, timeoutMs: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host, port });
    let settled: NodeJS.Timeout;
    const finish = (ok: boolean) => {
      clearTimeout(settled);
      socket.destroy();
      resolve(ok);
    };
    // Docker's port forwarder can accept TCP and immediately reset it while the app boots.
    socket.once("connect", () => { settled = setTimeout(() => finish(true), 50); });
    socket.once("end", () => finish(false));
    socket.once("error", () => finish(false));
    socket.setTimeout(Math.max(1, Math.min(500, timeoutMs)), () => finish(false));
  });
}

function httpProbe(host: string, port: number, path: string) {
  return new Promise<string | true>((resolve) => {
    const req = http.get({ host, port, path, timeout: 2000, headers: { "User-Agent": "runix-healthcheck" } }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      resolve(status >= 200 && status < 400 ? true : `${path} answered HTTP ${status}`);
    });
    req.once("timeout", () => req.destroy(new Error("timed out")));
    req.once("error", (error) => resolve(`${path}: ${error.message}`));
  });
}

// Test the same bridge address that the remote Caddy will use. No app ports are published.
type ProbeNetwork = { name: string; image: string };
async function probeFromProxy(proxy: string, name: string, port: number, path?: string | null, network?: ProbeNetwork) {
  const probe = path ? ["wget", "-S", "-T", "2", "-O", "/dev/null", `http://${name}:${port}${path}`]
    : ["nc", "-z", "-w", "1", name, String(port)];
  try {
    const command = network ? ["run", "--rm", "--network", network.name, network.image] : ["exec", proxy];
    await docker([...command, ...probe], { timeout: network ? 15000 : 5000 });
    return true;
  } catch {
    return `Remote proxy could not reach port ${port}${path || ""}`;
  }
}

export async function waitForPort(host: string, port: number, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tcpProbe(host, port, deadline - Date.now())) return;
    await delay(Math.max(0, Math.min(100, deadline - Date.now())));
  }
  throw new Error(`Container did not accept connections on port ${port} within ${Math.round(timeoutMs / 1000)}s`);
}

/**
 * Waits until a freshly started container serves traffic: it accepts TCP, or answers the
 * health check path with 2xx/3xx when one is set. Fails fast if the container exits or
 * restarts, so a crashing build never receives traffic.
 */
export async function waitForReady(name: string, port: number,
  options: { healthCheckPath?: string | null; timeoutMs?: number; signal?: AbortSignal; probeNetwork?: ProbeNetwork } = {}) {
  const { healthCheckPath, timeoutMs = 60_000, signal } = options;
  const deadline = Date.now() + timeoutMs;
  let lastProblem = "";
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await containerState(name);
    if (!state) throw new Error(`Container ${name} disappeared while starting`);
    if (state.oomKilled) throw new Error("The app ran out of memory while starting. Raise the memory limit.");
    if (state.restarts > 0) {
      // After a restart Docker reports the new attempt's exit code, so do not quote one.
      throw new Error(`The app crashed while starting (Docker restarted it ${state.restarts} time${state.restarts === 1 ? "" : "s"}). See its output below.`);
    }
    if (!state.running) throw new Error(`The app exited while starting (exit code ${state.exitCode}). See its output below.`);
    const host = appHost(name);
    const remote = remoteEngine.getStore();
    const result = remote ? await probeFromProxy(remote.proxy, name, port, healthCheckPath, options.probeNetwork) :
      healthCheckPath ? await httpProbe(host, port, healthCheckPath) : await tcpProbe(host, port, 1000);
    if (result === true) return;
    lastProblem = typeof result === "string" ? result : `nothing is listening on the container port yet`;
    await delay(500);
  }
  throw new Error(`The app did not become ready within ${Math.round(timeoutMs / 1000)}s (${lastProblem}). ` +
    "Check that it listens on 0.0.0.0 and on the configured container port.");
}

export async function removeContainer(name: string) {
  await docker(["rm", "-f", name]);
}

/** Lets in-flight requests finish (SIGTERM, then SIGKILL after the grace period) before removal. */
export async function retireContainer(name: string, graceSec = 10) {
  await docker(["stop", "--time", String(graceSec), name]).catch(() => {});
  await removeContainer(name);
}

export async function removeImage(tag: string) {
  await docker(["image", "rm", tag]).catch(() => {});
}
