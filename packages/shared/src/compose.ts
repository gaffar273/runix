import { docker } from "./engine.js";
import { instanceId } from "./container.js";

export const templates = [
  { id: "wordpress", name: "WordPress", service: "wordpress", port: 80, memory: 1024, cpu: 1, pids: 256 },
  { id: "n8n", name: "n8n", service: "n8n", port: 5678, memory: 1024, cpu: 1, pids: 128 },
  { id: "plausible", name: "Plausible Analytics", service: "plausible", port: 8000, memory: 3072, cpu: 2, pids: 1024 },
  { id: "uptime-kuma", name: "Uptime Kuma", service: "kuma", port: 3001, memory: 512, cpu: 0.5, pids: 128 },
];

export function composeLabels(project: string, deployment?: string) {
  return { "runix.instance": instanceId(), "runix.compose": project,
    ...(deployment && { "runix.deployment": deployment }) };
}

async function resources(kind: string, field: string, project: string, deployment?: string) {
  const filters = Object.entries(composeLabels(project, deployment)).flatMap(([k, v]) => ["--filter", "label=" + k + "=" + v]);
  const { stdout } = await docker([kind, "ls", ...(kind === "container" ? ["-a"] : []), ...filters, "--format", field]);
  return stdout.trim().split(/\s+/).filter(Boolean);
}

export function composeContainers(project: string, deployment: string) {
  return resources("container", "{{.Names}}", project, deployment);
}

// No checkout or credentials needed to retire a stack. Only project deletion removes named volumes.
export async function removeCompose(project: string, deployment?: string) {
  const names = await resources("container", "{{.Names}}", project, deployment);
  if (names.length) {
    await docker(["stop", "-t", "10", ...names]).catch(() => {});
    await docker(["rm", "-fv", ...names]);
  }
  const networks = await resources("network", "{{.Name}}", project, deployment);
  if (networks.length) await docker(["network", "rm", ...networks]);
  const images = await resources("image", "{{.Repository}}:{{.Tag}}", project, deployment);
  for (const tag of images) {
    if (tag.startsWith("runix-compose-")) await docker(["image", "rm", tag]).catch(() => {});
  }
  if (!deployment) {
    const volumes = await resources("volume", "{{.Name}}", project);
    if (volumes.length) await docker(["volume", "rm", ...volumes]);
  }
}
