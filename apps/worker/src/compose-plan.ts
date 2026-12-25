import path from "node:path";
import { lstat, readFile, realpath } from "node:fs/promises";
import { parse } from "yaml";
import { composeLabels } from "@runix/shared/compose";
import { direct, PORT_LABEL, type ResourceLimits } from "@runix/shared/container";
import type { Owner } from "@runix/shared/network";
import { templateStack } from "./templates.js";

export type StackProject = ResourceLimits & Owner & {
  id: string; project_id: string; compose_template: string | null; compose_secret: string | null;
  compose_service: string | null; compose_auto_port: boolean; container_port: number;
  health_check_path: string | null; slug: string; domain?: string; https?: boolean; http_port?: number;
};
type Vars = Record<string, string>;
type Fields = Record<string, unknown>;
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const filenames = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

function fields(obj: unknown, where: string, allowed?: string[]): Fields {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error(`Expected a mapping for ${where}`);
  if (allowed) {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) throw new Error(`Unsupported Compose option ${where}.${key}`);
    }
  }
  return obj as Fields;
}

async function localPath(root: string, relative: unknown, directory = false) {
  const error = new Error("Compose files, build contexts and Dockerfiles must stay inside the project");
  if (typeof relative !== "string" || path.isAbsolute(relative) || relative.includes("\\") ||
      relative.includes(":") || relative.split("/").includes("..")) throw error;
  const target = path.resolve(root, relative);
  const info = await lstat(target).catch(() => null);
  if (!info || !(directory ? info.isDirectory() : info.isFile())) throw error;
  const inside = path.relative(await realpath(root), await realpath(target));
  if (inside.startsWith("..") || path.isAbsolute(inside)) throw error;
  return target;
}

async function readStack(dir: string) {
  for (const filename of filenames) {
    if (!await lstat(path.join(dir, filename)).catch(() => null)) continue;
    const file = await localPath(dir, filename);
    if ((await lstat(file)).size > 512 * 1024) throw new Error("Compose file exceeds 512 KiB");
    const doc = fields(parse(await readFile(file, "utf8"), { merge: true, maxAliasCount: 50, prettyErrors: false }),
      filename, ["services", "volumes", "version", "name", "networks"]);
    for (const [name, volume] of Object.entries(fields(doc.volumes ?? {}, "volumes"))) {
      if (!namePattern.test(name)) throw new Error("Invalid volume name");
      fields(volume ?? {}, "volumes." + name, []);
    }
    const networks = fields(doc.networks ?? {}, "networks", ["default"]);
    fields(networks.default ?? {}, "networks.default", []);
    return fields(doc.services, "services");
  }
  throw new Error("Add compose.yaml or docker-compose.yml to the root of the repository (.yaml and .yml both work).");
}

// Interpolate against project variables only. Never ask Compose to read the checkout, .env,
// or worker variables. Escape dollars again when serializing the final document for the CLI.
function expand(value: string, vars: Vars) {
  return value.replace(/\$\$|\$\{(\w+)(?:(:?[-?])([^}]*))?\}|\$([A-Za-z_]\w*)/g,
    (_, key, op, fallback, bare) => {
      if (!key && !bare) return "$";
      const name = key || bare;
      const v = Object.hasOwn(vars, name) ? vars[name] : undefined;
      if (v !== undefined && (v || !op?.startsWith(":"))) return v;
      if (op?.endsWith("?")) throw new Error(`Set ${name} in Environment variables before deploying`);
      return fallback ?? "";
    });
}

function environment(input: unknown, vars: Vars) {
  const entries = Array.isArray(input) ? input.map((item): [string, string | null] => {
    if (typeof item !== "string") throw new Error("Invalid environment entry");
    const split = item.indexOf("=");
    return split < 0 ? [item, null] : [item.slice(0, split), item.slice(split + 1)];
  }) : Object.entries(fields(input ?? {}, "environment"));
  const env: Vars = Object.create(null);
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z_]\w*$/.test(key) || (value !== null && typeof value === "object")) throw new Error("Invalid environment entry");
    if (value != null) env[key] = expand(String(value), vars);
    else if (Object.hasOwn(vars, key)) env[key] = vars[key];
  }
  return env;
}

function ports(input: unknown, vars: Vars) {
  if (!Array.isArray(input)) throw new Error("Expected a list of Compose ports");
  const result: number[] = [];
  for (const item of input) {
    const { target, protocol } = typeof item === "object"
      ? fields(item, "port", ["target", "published", "protocol", "host_ip", "mode", "name", "app_protocol"])
      : { target: String(item), protocol: "tcp" };
    const port = expand(String(target), vars).split(":").pop()!.replace(/\/tcp$/, "");
    if (protocol === "udp" || port.endsWith("/udp")) continue;
    if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) throw new Error("Expected a single TCP target port");
    result.push(+port);
  }
  return result;
}

function publicService(services: Record<string, number[]>, project: StackProject) {
  const names = Object.keys(services);
  const exposed = names.filter(n => services[n].length);
  const preferred = names.filter(n => /^(web|app|frontend|proxy|nginx)$/i.test(n));
  const name = project.compose_service || (preferred.length === 1 ? preferred[0] :
    exposed.length === 1 ? exposed[0] : names.length === 1 ? names[0] : null);
  if (!name || !Object.hasOwn(services, name)) {
    throw new Error(`Choose a public service under Configuration → General (${names.join(", ")})`);
  }
  const port = project.compose_auto_port ? services[name][0] : project.container_port;
  if (!port) throw new Error(`Set the container port for ${name} under Configuration → General or declare ports or expose`);
  return { name, port };
}

export async function composePlan(dir: string, project: StackProject, vars: Vars, url: string, remote: boolean) {
  const template = project.compose_template;
  const source: Fields = template ? templateStack(template, project.compose_secret!, url) : await readStack(dir);
  const count = Object.keys(source).length;
  if (!count || count > 16) throw new Error("A Compose project needs between 1 and 16 services");
  const labels = composeLabels(project.project_id, project.id);
  const stack = "runix-compose-" + project.id;
  const services: Record<string, Fields> = Object.create(null);
  const targets: Record<string, number[]> = Object.create(null);
  const volumes: Fields = Object.create(null);
  const builds = [];
  const memory = Math.floor(project.memory_limit_mb / count);
  const pids = Math.floor(project.pids_limit / count);
  if (memory < 32 || pids < 8) throw new Error("Increase the project limits to allow 32 MB and 8 processes per service");

  for (const [name, raw] of Object.entries(source)) {
    if (!namePattern.test(name)) throw new Error("Invalid service name");
    const s = fields(raw, name, ["image", "build", "command", "entrypoint", "environment", "ports", "expose",
      "volumes", "depends_on", "healthcheck", "restart", "working_dir", "user", "init", "read_only"]);
    targets[name] = [...ports(s.ports ?? [], vars), ...ports(s.expose ?? [], vars)];
    let image: string;
    if (s.build !== undefined) {
      const build = typeof s.build === "string" ? { context: s.build } : fields(s.build, name + ".build", ["context", "dockerfile"]);
      const context = await localPath(dir, build.context ?? ".", true);
      const dockerfile = await localPath(context, build.dockerfile ?? "Dockerfile");
      image = stack + ":" + name;
      builds.push({ context, dockerfile, image });
    } else {
      if (typeof s.image !== "string" || !/^[a-z0-9][a-zA-Z0-9_./:@-]*$/.test(s.image) ||
          /^(?:(?:index\.)?docker\.io\/)?(?:library\/)?runix-/.test(s.image)) {
        throw new Error(`${name} needs a Docker image or a local build context`);
      }
      image = s.image;
    }
    if (s.volumes !== undefined && !Array.isArray(s.volumes)) throw new Error("Expected a list of named volumes");
    for (const mount of s.volumes ?? []) {
      const match = typeof mount === "string" && /^([a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}):\/[^:$\r\n\\]+(?::r[ow])?$/.exec(mount);
      if (!match) throw new Error("Use named volumes such as data:/app/data. Host paths and bind mounts are disabled.");
      volumes[match[1]] = { external: true, name: `runix-compose-${project.project_id}-${match[1]}` };
    }
    const service: Fields = {
      image, container_name: stack + "-" + name, labels: { ...labels, "runix.managed": "false" },
      restart: "unless-stopped", security_opt: ["no-new-privileges:true"],
      mem_limit: memory + "m", pids_limit: pids, cpus: Math.floor(Number(project.cpu_limit) * 1000 / count) / 1000,
      logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
      environment: environment(s.environment, vars),
      volumes: s.volumes, depends_on: s.depends_on, working_dir: s.working_dir, user: s.user,
      init: s.init ?? true, read_only: s.read_only,
    };
    const interpolate = (arg: unknown) => {
      if (typeof arg !== "string") throw new Error(`Expected strings in ${name}'s command`);
      return expand(arg, vars);
    };
    for (const key of ["command", "entrypoint"]) {
      const value = s[key];
      if (value != null) service[key] = Array.isArray(value) ? value.map(interpolate) : interpolate(value);
    }
    if (s.healthcheck) {
      const check = fields(s.healthcheck, "healthcheck", ["test", "interval", "timeout", "retries", "start_period", "disable"]);
      if (check.test) check.test = Array.isArray(check.test) ? check.test.map(interpolate) : interpolate(check.test);
      service.healthcheck = check;
    }
    services[name] = service;
  }
  const { name, port } = publicService(targets, project);
  const app = services[name];
  app.environment = { PORT: String(port), ...vars, ...app.environment as Vars };
  app.labels = { ...app.labels as Vars, [PORT_LABEL]: String(port) };
  if (!remote && !direct) app.ports = [`127.0.0.1::${port}`];
  const config = { services, volumes, networks: { default: { labels } } };
  return { stack, builds, labels, name, port, container: app.container_name as string, services: Object.keys(services),
    volumeNames: Object.values(volumes).map(v => (v as { name: string }).name),
    input: JSON.stringify(config).replaceAll("$", () => "$$") };
}
