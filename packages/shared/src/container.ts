import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const docker = promisify(execFile);

export type ResourceLimits = { memory_limit_mb: number; cpu_limit: number | string; pids_limit: number };

export async function ensureAppNetwork() {
  const inspect = () => docker("docker", ["network", "inspect", "--format", "{{.Driver}}", "runix-apps"]);
  let network;
  try {
    network = await inspect();
  } catch {
    try {
      await docker("docker", ["network", "create", "--driver", "bridge", "runix-apps"]);
      return;
    } catch (error) {
      // Another service may have created the network concurrently.
      network = await inspect().catch(() => { throw error; });
    }
  }
  if (network.stdout.trim() !== "bridge") throw new Error("runix-apps must be a Docker bridge network");
}

export async function runContainer(name: string, image: string, port: number, env: Record<string, string>, limits: ResourceLimits) {
  await ensureAppNetwork();
  const flags = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  try {
    await docker("docker", ["run", "-d", "-p", `127.0.0.1::${port}`, "--restart", "unless-stopped",
      `--memory=${limits.memory_limit_mb}m`, `--cpus=${limits.cpu_limit}`, `--pids-limit=${limits.pids_limit}`,
      "--security-opt=no-new-privileges", "--network=runix-apps", ...flags, "--name", name, image]);
  } catch (error) {
    // execFile errors can include secrets from the environment flags.
    if (!flags.length) throw error;
    throw new Error(`Docker could not start ${name}`);
  }
}

export async function mappedPort(name: string, containerPort?: number) {
  const { stdout } = await docker("docker", containerPort === undefined ? ["port", name] : ["port", name, String(containerPort)]);
  const port = Number(stdout.trim().split("\n")[0].split(":").pop());
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid mapped port for ${name}`);
  return port;
}

export async function containerState(name: string): Promise<{ running: boolean; startedAt: string } | null> {
  try {
    const { stdout } = await docker("docker", ["container", "inspect", "-f", "{{.State.Running}} {{.State.StartedAt}}", name]);
    const [running, startedAt] = stdout.trim().split(" ");
    return { running: running === "true", startedAt };
  } catch (error) {
    if (/No such (container|object)/i.test((error as { stderr?: string }).stderr ?? "")) return null;
    throw error;
  }
}

export async function changeContainerState(action: "start" | "stop", name: string) {
  await docker("docker", [action, name]);
}

export async function waitForPort(port: number) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ready = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port });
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
      socket.setTimeout(Math.max(1, Math.min(500, deadline - Date.now())), () => finish(false));
    });
    if (ready) return;
    await delay(Math.max(0, Math.min(100, deadline - Date.now())));
  }
  throw new Error(`Container did not accept connections on port ${port} within 15s`);
}

export async function removeContainer(name: string) {
  await docker("docker", ["rm", "-f", name]);
}
