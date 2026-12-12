#!/usr/bin/env node
import { appendFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { parseVariables } from "./env.js";
import { verifyProject } from "./verify.js";

type Credentials = { apiUrl: string; apiKey: string };
type Config = Credentials & { profile: string };
type Profiles = { active: string; profiles: Record<string, Credentials> };
type Project = { root_directory?: string; id: string; name: string; slug: string; deployment_mode: string; active_status: string | null;
  active_deployment_id: string | null; url: string; repo_url: string; compose_template?: string };
type Build = { status: string; build_logs: string; error_message?: string };
type Metrics = { container: { cpuPercent: number; memoryUsage: string; memoryLimit: string } | null;
  proxy: { requests: number; errors: number; avgLatencyMs: number | null } };
type Link = { profile?: string; projectId: string; slug: string; apiUrl: string };
type Dns = { status: "ok" | "elsewhere" | "missing" | "unknown"; addresses: string[] };
type Domain = { hostname: string; verified: boolean; taken: boolean; dns: Dns;
  verification: { type: string; name: string; value: string } | null;
  www: { hostname: string; redirect: boolean; blocked: boolean; dns: Dns | null } | null };
type DomainList = { domains: Domain[]; target: { addresses: string[]; cname: string | null } };

const run = promisify(execFile);
const directory = path.join(homedir(), ".runix");
const configFile = path.join(directory, "config.json");
const usage = `Usage:
  runix start | stop | status     Manage this local Compose installation from its Runix checkout
  runix pause                     Warn users for two minutes, then stop local hosting until runix start
  runix login [--profile <name>] [--url <runix_url>] [--email <email>]   (or --key <api_key> for scripts)
  runix use <profile>             Select a server for unlinked folders and project commands
  runix profiles                  List saved servers
  runix share <slug> [--stop]     Get or remove a temporary public HTTPS link
  runix verify cloudflare|funnel <slug> <page-text>   Check an existing public route over HTTPS
  runix env push [file] [--yes]   Review names and import variables in a linked folder
  runix env list | set NAME[=value] | unset NAME
  runix deploy [folder] [--name <name>] [--slug <slug>] [--mode server|static|serverless|compose] [--port <port>] [--service <name>]
      Uploads the folder (default: the current one) and deploys it. The first deploy creates
      the project and links the folder to it in .runix/project.json.
  runix link <slug> [folder]       Link a folder to an existing project
  runix redeploy <slug>            Deploy a project again from its repository or last upload
  runix projects
  runix logs <slug>
  runix rollback <slug> <deployment_id>
  runix metrics <slug>
  runix domains list <slug>                        Custom domains and whether they are live
  runix domains add <slug> <hostname> [--www]      --www also redirects the www (or non-www) address
  runix domains remove <slug> <hostname>
  runix domains www <slug> <hostname> on|off       Turn that www redirect on or off`;

async function request(config: Config, route: string, options: { method?: string; json?: object; body?: Buffer; type?: string; signal?: AbortSignal } = {}) {
  const { json, body } = options;
  const response = await fetch(config.apiUrl + route, {
    method: options.method ?? (json || body ? "POST" : "GET"), signal: options.signal,
    headers: {
      Authorization: "Bearer " + config.apiKey,
      ...(json && { "Content-Type": "application/json" }),
      ...(body && { "Content-Type": options.type ?? "application/octet-stream" }),
    },
    body: json ? JSON.stringify(json) : body, redirect: "error",
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as { error?: string; message?: string };
    const error = new Error(detail.message || detail.error || `API returned HTTP ${response.status}`) as Error & { status: number };
    error.status = response.status;
    throw error;
  }
  return response;
}

async function list(config: Config): Promise<Project[]> {
  const projects = await (await request(config, "/projects")).json();
  if (!Array.isArray(projects)) throw new Error("Expected a Runix project list");
  return projects;
}

/** The dashboard URL serves the API under /api; a bare API URL (local development) works too. */
async function findApi(base: string) {
  for (const candidate of [base + "/api", base]) {
    const health = await fetch(candidate + "/health", { redirect: "error" }).then(r => r.json(), () => null).catch(() => null);
    if (health && typeof health === "object" && "postgres" in health) return candidate;
  }
  throw new Error(`No Runix server answers at ${base}`);
}

function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("Not a terminal: pass --key <api_key> instead");
  if (!hidden) {
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    return new Promise(resolve => prompt.question(question, answer => { prompt.close(); resolve(answer.trim()); }));
  }
  // Read a password without echoing it.
  return new Promise((resolve, reject) => {
    process.stderr.write(question);
    const stdin = process.stdin;
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") { done(); return resolve(value); }
        if (char === "\u0003") { done(); return reject(new Error("Cancelled")); }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    const done = () => { stdin.off("data", onData); stdin.setRawMode(false); stdin.pause(); process.stderr.write("\n"); };
    stdin.on("data", onData);
  });
}

async function readProfiles(): Promise<Profiles> {
  const raw = await readFile(configFile, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  if (!raw) return { active: "default", profiles: {} };
  const data = JSON.parse(raw);
  if (data.apiUrl && data.apiKey) return { active: "default", profiles: { default: data } };
  if (!data.profiles || !data.active) throw new Error("Invalid Runix profile configuration");
  return data;
}

function select(saved: Profiles, link?: Link | null): Config {
  const profile = !link ? saved.active : link.profile ??
    Object.keys(saved.profiles).find(key => saved.profiles[key].apiUrl === link.apiUrl);
  if (!profile || !Object.hasOwn(saved.profiles, profile) ||
      (link && saved.profiles[profile].apiUrl !== link.apiUrl)) {
    throw new Error(link ? "No matching login for this folder. Sign in to its saved server or run runix link <slug>." : "Run runix login first");
  }
  return { ...saved.profiles[profile], profile };
}

async function login(args: string[]) {
  const { values } = parseArgs({ args, options: { profile: { type: "string" }, url: { type: "string" }, key: { type: "string" }, email: { type: "string" } } });
  const saved = await readProfiles();
  const profile = values.profile ?? "default";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(profile)) throw new Error("Invalid profile name");
  const url = new URL(values.url || await ask("Runix URL (e.g. https://runix.example.com): "));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("Use an HTTP(S) URL such as https://runix.example.com");
  const apiUrl = await findApi(url.href.replace(/\/+$/, ""));
  let apiKey = values.key;
  if (!apiKey) {
    const email = values.email || await ask("Email: ");
    const password = await ask("Password: ", true);
    const response = await fetch(apiUrl + "/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
      body: JSON.stringify({ email, password, client: "cli", clientName: "CLI on " + hostname() }),
    });
    const result = await response.json().catch(() => ({})) as { token?: string; error?: string; message?: string };
    if (!response.ok || !result.token) throw new Error(result.error || result.message || `Sign-in failed (HTTP ${response.status})`);
    apiKey = result.token;
  }
  await list({ apiUrl, apiKey, profile });
  saved.profiles[profile] = { apiUrl, apiKey };
  saved.active = profile;
  await writePrivate(configFile, saved);
  console.log("Logged in to " + apiUrl + (values.key ? "" : ". The CLI's key is listed under Settings → API keys, where you can revoke it."));
}

async function writePrivate(file: string, value: object) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

async function follow(config: Config, id: string) {
  let offset = 0;
  let status = "";
  for (;;) {
    const build = await (await request(config, "/deployments/" + id + "/logs")).json() as Build;
    const output = build.build_logs ?? "";
    process.stdout.write(output.slice(offset));
    offset = output.length;
    if (build.status !== status) console.error("[" + build.status + "]");
    status = build.status;
    if (status === "failed" || status === "cancelled") throw new Error(build.error_message || `Deployment ${status}`);
    if (status === "live" || status === "sleeping") return;
    await delay(1000);
  }
}

async function redeploy(config: Config, project: Project) {
  const { id } = await (await request(config, "/deployments", { json: { projectId: project.id } })).json() as { id: string };
  console.error("Deployment " + id);
  await follow(config, id);
  console.log("\nLive at " + project.url);
}

// ---------------------------------------------------------------------------------------------
// Packing a folder: a minimal tar writer (regular files and folders only) plus gzip.

const SKIP_ALWAYS = new Set([".git", "node_modules", ".runix", ".vercel", ".DS_Store", "__pycache__", ".venv", "venv"]);
const isLocalEnv = (name: string) => /^\.env(?:\.|$)/i.test(name) && name !== ".env.example";

async function gitFiles(dir: string) {
  try {
    await run("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { windowsHide: true });
  } catch { return null; }
  const { stdout } = await run("git", ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."],
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return stdout.split("\0").filter(Boolean);
}

async function walk(dir: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    if (SKIP_ALWAYS.has(entry.name) || isLocalEnv(entry.name)) continue;
    const relative = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...await walk(dir, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

function octal(block: Buffer, offset: number, length: number, value: number) {
  block.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, length, "latin1");
}

function tarHeader(name: string, size: number, type: "0" | "x", mode: number) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  octal(block, 100, 8, mode);
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, size);
  octal(block, 136, 12, Math.floor(Date.now() / 1000));
  block.write("        ", 148, 8, "latin1");
  block.write(type, 156, 1, "latin1");
  block.write("ustar\0" + "00", 257, 8, "latin1");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
  return block;
}

const pad = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);

/** A PAX record carries names that do not fit the 100 bytes of a plain tar header. */
function paxRecord(name: string) {
  const body = ` path=${name}\n`;
  let length = Buffer.byteLength(body);
  length += String(length + String(length).length).length;
  const record = Buffer.from(length + body, "utf8");
  return [tarHeader("PaxHeader", record.length, "x", 0o644), record, pad(record.length)];
}

async function gitPrefix(dir: string) {
  return run("git", ["-C", dir, "rev-parse", "--show-prefix"], { windowsHide: true })
    .then(({ stdout }) => stdout.trim().replace(/\/$/, ""), () => "");
}

async function pack(dir: string, prefix: string) {
  const listed = await gitFiles(dir);
  const names = (listed ?? await walk(dir))
    .map(name => name.replace(/\\/g, "/"))
    .filter(name => !name.split("/").some(part => SKIP_ALWAYS.has(part)) && !isLocalEnv(path.posix.basename(name)));
  const parts: Buffer[] = [];
  let files = 0;
  let bytes = 0;
  for (const name of names.sort()) {
    const info = await lstat(path.join(dir, name)).catch(() => null);
    if (!info?.isFile()) continue; // deleted files git still lists, symlinks
    const content = await readFile(path.join(dir, name));
    const entry = prefix ? prefix + "/" + name : name;
    if (Buffer.byteLength(entry) > 99) parts.push(...paxRecord(entry));
    parts.push(tarHeader(Buffer.byteLength(entry) > 99 ? entry.slice(0, 90) : entry, content.length, "0",
      info.mode & 0o111 ? 0o755 : 0o644), content, pad(content.length));
    files++;
    bytes += content.length;
  }
  if (!files) throw new Error(`No files to upload in ${dir}`);
  parts.push(Buffer.alloc(1024));
  return { archive: gzipSync(Buffer.concat(parts)), files, bytes, fromGit: Boolean(listed) };
}

// ---------------------------------------------------------------------------------------------

function slugify(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "") || "app";
}

/** Project files of the languages Runix builds with Railpack (Python, Go, PHP, Ruby, Java, ...). */
const LANGUAGE_FILES = ["requirements.txt", "pyproject.toml", "Pipfile", "setup.py", "main.py", "app.py", "go.mod",
  "go.work", "main.go", "composer.json", "index.php", "Gemfile", "config.ru", "pom.xml", "build.gradle",
  "build.gradle.kts", "gradlew", "Cargo.toml", "mix.exs", "deno.json", "deno.jsonc", "gleam.toml", "build.zig"];

/**
 * Server for anything with a start command, a Dockerfile or another language's project files;
 * static for a front-end build or plain HTML.
 */
async function detectMode(dir: string) {
  const has = (file: string) => lstat(path.join(dir, file)).then(() => true, () => false);
  if (await has("Dockerfile")) return "server";
  for (const file of LANGUAGE_FILES) if (await has(file)) return "server";
  const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8").catch(() => "null"));
  if (pkg) {
    if (pkg.scripts?.start) return "server";
    if (pkg.scripts?.build) return "static";
    return "server";
  }
  return await has("index.html") ? "static" : "server";
}

async function readLink(dir: string): Promise<Link | null> {
  return JSON.parse(await readFile(path.join(dir, ".runix", "project.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "null";
    throw error;
  }));
}

async function writeLink(dir: string, link: Link) {
  await mkdir(path.join(dir, ".runix"), { recursive: true });
  await writeFile(path.join(dir, ".runix", "project.json"), JSON.stringify(link, null, 2) + "\n");
  await writeFile(path.join(dir, ".runix", "README.txt"),
    "This folder links the project to Runix (runix deploy). It holds no secrets; keep it out of Git.\n");
  const gitignore = path.join(dir, ".gitignore");
  const current = await readFile(gitignore, "utf8").catch(() => null);
  if (!/^\/?\.runix\/?$/m.test(current ?? "") && process.stdin.isTTY &&
      /^y(es)?$/i.test(await ask("Add .runix/ to .gitignore? [y/N] "))) {
    await appendFile(gitignore, (!current || current.endsWith("\n") ? "" : "\n") + ".runix/\n");
  }
}

async function createProject(config: Config, dir: string, values: { name?: string; slug?: string; mode?: string }) {
  const rootDirectory = await gitPrefix(dir);
  const name = values.name || path.basename(dir);
  const mode = values.mode || await detectMode(dir);
  if (!["server", "static", "serverless", "compose"].includes(mode)) throw new Error("--mode must be server, static, serverless or compose");
  let slug = values.slug || slugify(name);
  for (let attempt = 0; ; attempt++) {
    try {
      const project = await (await request(config, "/projects", { json: { name, slug, deploymentMode: mode, rootDirectory } })).json();
      console.error(`Created project ${name} (${mode} mode) at ${slug}`);
      return project as { id: string; slug: string };
    } catch (error) {
      // The subdomain is taken: pick a free variant unless the user asked for that exact slug.
      if ((error as { status?: number }).status !== 409 || values.slug || attempt >= 4) throw error;
      slug = slugify(name) + "-" + randomBytes(2).toString("hex");
    }
  }
}

async function deployFolder(saved: Profiles, dir: string, values: { name?: string; slug?: string; mode?: string; port?: string; service?: string }) {
  const info = await lstat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`${dir} is not a folder`);
  const link = await readLink(dir);
  const config = select(saved, link);
  console.error("Server " + config.profile + " (" + config.apiUrl + ")");
  const projects = await list(config);
  let project = link && link.apiUrl === config.apiUrl ? projects.find(item => item.id === link.projectId) : undefined;
  if (link && !project) throw new Error("Linked project missing or inaccessible. Run runix link <slug> to change it.");
  if (!project) {
    if (values.service && !values.mode) values.mode = "compose";
    if (values.service && values.mode !== "compose") throw new Error("--service requires Compose mode");
    const created = await createProject(config, dir, values);
    await writeLink(dir, { projectId: created.id, slug: created.slug, apiUrl: config.apiUrl, profile: config.profile });
    project = (await list(config)).find(item => item.id === created.id)!;
  } else if (project.repo_url) {
    console.error(`Note: ${project.slug} also deploys from ${project.repo_url}; this upload replaces it until the next push.`);
  }
  if (values.mode && project.deployment_mode !== values.mode) throw new Error("This folder is linked to a " + project.deployment_mode + " project");
  if (values.port || values.service) {
    const port = values.port ? Number(values.port) : undefined;
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("--port must be 1-65535");
    await request(config, "/projects/" + project.id + "/config", { method: "PATCH", json: { containerPort: port, composeService: values.service } });
  }

  const root = project.root_directory ?? "";
  const prefix = root && root === await gitPrefix(dir) ? root : "";
  const { archive, files, bytes, fromGit } = await pack(dir, prefix);
  console.error(`Uploading ${files} files (${(bytes / 1024 / 1024).toFixed(1)} MB, ${(archive.length / 1024 / 1024).toFixed(1)} MB compressed)` +
    (fromGit ? ", following .gitignore" : ""));
  const deployment = await (await request(config, "/projects/" + project.id + "/uploads",
    { body: archive, type: "application/gzip" })).json() as { id: string };
  console.error("Deployment " + deployment.id);
  await follow(config, deployment.id);
  console.log("\nLive at " + project.url);
}

// ---------------------------------------------------------------------------------------------
// Custom domains

const dnsLabels: Record<Dns["status"], string> = {
  ok: "points here", elsewhere: "points to another server", missing: "no record yet", unknown: "not checked",
};

const dnsLabel = (dns: Dns) => dnsLabels[dns.status] + (dns.status === "elsewhere" ? ` (${dns.addresses.join(", ")})` : "");

/** The records a domain needs at its DNS provider, as the dashboard lists them. */
function printDnsSetup(target: DomainList["target"]) {
  if (!target.addresses.length && !target.cname) return;
  console.log("\nPoint the domain at this server with one of these records:");
  for (const address of target.addresses) console.log(`  ${(address.includes(":") ? "AAAA" : "A").padEnd(6)}${address}`);
  if (target.cname) console.log(`  ${"CNAME".padEnd(6)}${target.cname}   (subdomains only, not the root domain)`);
  console.log("Redirecting the www address? Create the same record for it too.");
}

function printVerification(domain: Pick<Domain, "hostname" | "verification">) {
  if (!domain.verification) return;
  const { type, name, value } = domain.verification;
  console.log(`\n${domain.hostname} is not served until you prove you own it. Create this DNS record:`);
  console.log(`  ${type}  ${name}  "${value}"`);
  console.log("Then run runix domains list to check again.");
}

async function domains(config: Config, args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { www: { type: "boolean" } } });
  const [action, slug, host, toggle] = positionals;
  const expected: Record<string, number> = { list: 2, add: 3, remove: 3, www: 4 };
  if (!(action in expected) || positionals.length !== expected[action] || (values.www && action !== "add")) throw new Error(usage);
  const project = (await list(config)).find(item => item.slug === slug);
  if (!project) throw new Error("Unknown project: " + slug);
  const route = "/projects/" + project.id + "/domains";
  const fetchList = async () => await (await request(config, route)).json() as DomainList;

  if (action === "list") {
    const { domains: found, target } = await fetchList();
    if (!found.length) return console.log(`No custom domains for ${slug}. Add one with runix domains add ${slug} <hostname>.`);
    console.table(found.map(domain => ({
      domain: domain.hostname,
      status: domain.verified ? "live" : domain.taken ? "taken by another project" : "waiting for TXT record",
      dns: dnsLabel(domain.dns),
      www: !domain.www?.redirect ? "" : domain.www.blocked
        ? `${domain.www.hostname}: its own domain, not redirected`
        : !domain.verified ? `${domain.www.hostname} will redirect here once live`
        : `${domain.www.hostname} redirects here` + (domain.www.dns ? ` (DNS: ${dnsLabel(domain.www.dns)})` : ""),
    })));
    for (const domain of found) if (!domain.taken) printVerification(domain);
    if (found.some(domain => domain.dns.status !== "ok")) printDnsSetup(target);
    return;
  }

  if (action === "add") {
    const added = await (await request(config, route, { json: { hostname: host, redirectWww: Boolean(values.www) } })).json() as
      Pick<Domain, "hostname" | "verified" | "verification"> & { redirectWww: boolean };
    console.log(`Added ${added.hostname} to ${slug}` + (added.verified ? "." : ", waiting for proof of ownership."));
    printVerification(added);
    printDnsSetup((await fetchList()).target);
    return;
  }

  const domainRoute = route + "/" + encodeURIComponent(host.toLowerCase());
  if (action === "remove") {
    await request(config, domainRoute, { method: "DELETE" });
    return console.log(`Removed ${host} from ${slug}. It stops serving within a minute.`);
  }
  if (toggle !== "on" && toggle !== "off") throw new Error(usage);
  await request(config, domainRoute, { method: "PATCH", json: { redirectWww: toggle === "on" } });
  console.log(`The www redirect for ${host} is ${toggle}.`);
}

async function variables(saved: Profiles, args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { yes: { type: "boolean" } } });
  const [action, arg] = positionals;
  const link = await readLink(process.cwd());
  if (!link) throw new Error("Run runix link <slug> or runix deploy in this folder first.");
  const config = select(saved, link);
  const project = (await list(config)).find(p => p.id === link.projectId);
  if (!project) throw new Error("Linked project missing or inaccessible.");
  const route = "/projects/" + project.id;
  if (positionals.length > 2 || (action !== "push" && values.yes)) throw new Error(usage);
  if (action === "list" && !arg) {
    const names = await (await request(config, route + "/env")).json() as string[];
    for (const key of names) console.log(key);
    return;
  }
  let changes: { set?: Record<string, string>; unset?: string[] };
  if (action === "push") {
    const file = arg ?? (await lstat(".env.local").catch(() => null) ? ".env.local" : ".env.production");
    const set = parseVariables(await readFile(file, "utf8"));
    console.error("Import into " + project.slug + " on " + config.apiUrl + ": " + Object.keys(set).join(", "));
    if (!values.yes) {
      if (!process.stdin.isTTY) throw new Error("Confirmation required. Pass --yes to import in a script.");
      if (!/^y(es)?$/i.test(await ask("Replace matching variables? [y/N] "))) return;
    }
    changes = { set };
  } else if (arg && (action === "set" || action === "unset")) {
    const key = arg.split("=", 1)[0];
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,255}$/.test(key) || ["__proto__", "constructor", "prototype"].includes(key)) throw new Error("Invalid variable name");
    if (action === "unset" && arg !== key) throw new Error(usage);
    changes = action === "unset" ? { unset: [key] } :
      { set: { [key]: arg === key ? await ask("Value for " + key + ": ", true) : arg.slice(key.length + 1) } };
  } else throw new Error(usage);
  await request(config, route + "/env", { method: "PATCH", json: changes });
  console.log("Saved. Redeploy for changes to take effect.");
}

async function share(config: Config, args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { stop: { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error(usage);
  const project = (await list(config)).find(p => p.slug === positionals[0]);
  if (!project) throw new Error("Unknown project");
  const route = "/projects/" + project.id + "/share";
  if (values.stop) {
    await request(config, route, { method: "DELETE" });
    return console.log("Stopped sharing " + project.slug);
  }
  console.error("Temporary public URL for demos only. Anyone with the link can visit. Use Funnel or a domain for a stable URL.");
  for (let i = 0; i < 30; i++) {
    const result = await (await request(config, route, { method: i ? "GET" : "PUT" })).json() as { url?: string; status: string };
    if (result.status === "connected" && result.url) return console.log(result.url);
    if (result.status !== "connecting") throw new Error("Public link " + result.status + ". Check the project dashboard.");
    await delay(2000);
  }
  throw new Error("Still connecting. Run runix share " + project.slug + " again to check.");
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h" || command === "help") return console.log(usage);
  if (["start", "stop", "pause", "status"].includes(command)) {
    if (args.length) throw new Error(usage);
    const win = process.platform === "win32";
    const launcher = win ? "install.ps1" : "install.sh";
    if (!await lstat(launcher).then(file => file.isFile(), () => false) ||
        !await lstat("infra/docker/control.mjs").then(file => file.isFile(), () => false)) {
      throw new Error("Run this from the trusted Runix installation folder on the Docker host.");
    }
    const params = win ? ["-NoProfile", "-File", launcher, "-Action", command] : [launcher, command];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(win ? "powershell.exe" : "sh", params, { stdio: "inherit" });
      child.on("error", reject);
      child.on("exit", code => code === 0 ? resolve() : reject(new Error("Runix " + command + " failed")));
    });
    return;
  }
  if (command === "login") return login(args);
  const saved = await readProfiles();
  if (command === "use") {
    if (args.length !== 1 || !Object.hasOwn(saved.profiles, args[0])) throw new Error("Unknown profile. Run runix profiles.");
    saved.active = args[0];
    await writePrivate(configFile, saved);
    return console.log("Using " + saved.active);
  }
  if (command === "profiles") {
    for (const [name, credentials] of Object.entries(saved.profiles)) {
      console.log((name === saved.active ? "* " : "  ") + name + "  " + credentials.apiUrl);
    }
    return;
  }
  if (command === "env") return variables(saved, args);
  const config = select(saved);
  if (command === "share") return share(config, args);
  if (command === "verify") {
    const host = await verifyProject(args, route => request(config, route, { signal: AbortSignal.timeout(20000) }));
    return console.log("PASS", args[0], host, "served the expected app over HTTPS on profile", config.profile);
  }

  if (command === "deploy") {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      name: { type: "string" }, slug: { type: "string" }, mode: { type: "string" }, port: { type: "string" }, service: { type: "string" },
    } });
    if (positionals.length > 1) throw new Error(usage);
    const target = positionals[0] ?? ".";
    // Older usage: "runix deploy <slug>" redeploys an existing project.
    const isFolder = await lstat(target).then(info => info.isDirectory(), () => false);
    if (!isFolder && positionals[0]) {
      const project = (await list(config)).find(item => item.slug === target);
      if (!project) throw new Error(`${target} is neither a folder nor a project`);
      return redeploy(config, project);
    }
    return deployFolder(saved, path.resolve(target), values);
  }

  if (command === "link") {
    if (args.length < 1 || args.length > 2) throw new Error(usage);
    const project = (await list(config)).find(item => item.slug === args[0]);
    if (!project) throw new Error("Unknown project: " + args[0]);
    const dir = path.resolve(args[1] ?? ".");
    await writeLink(dir, { projectId: project.id, slug: project.slug, apiUrl: config.apiUrl, profile: config.profile });
    return console.log(`Linked ${dir} to ${project.slug}. Run runix deploy there to upload it.`);
  }

  if (command === "domains") return domains(config, args);

  const arity: Record<string, number> = { projects: 0, redeploy: 1, logs: 1, rollback: 2, metrics: 1 };
  if (!(command in arity)) throw new Error(`Unknown command: ${command}\n\n${usage}`);
  if (args.length !== arity[command]) throw new Error(usage);
  const projects = await list(config);
  if (command === "projects") {
    console.table(projects.map(p => ({ slug: p.slug, mode: p.deployment_mode, status: p.active_status ?? "inactive",
      source: p.compose_template || p.repo_url || "upload", url: p.url })));
    return;
  }
  const project = projects.find(p => p.slug === args[0]);
  if (!project) throw new Error("Unknown project: " + args[0]);
  if (command === "redeploy") return redeploy(config, project);
  if (command === "logs") return logs(config, project);
  if (command === "rollback") {
    const result = await request(config, "/projects/" + project.id + "/rollback", { json: { deploymentId: args[1] } });
    return console.log(await result.json());
  }
  const { proxy, container } = await (await request(config, "/projects/" + project.id + "/metrics")).json() as Metrics;
  console.log("CPU:", container ? container.cpuPercent + "%" : "unavailable");
  console.log("RAM:", container ? container.memoryUsage + " / " + container.memoryLimit : "unavailable");
  console.log("Requests:", proxy.requests, "\nErrors:", proxy.errors);
  console.log("Average latency:", proxy.avgLatencyMs == null ? "no samples" : proxy.avgLatencyMs.toFixed(1) + " ms");
}

async function logs(config: Config, project: Project) {
  if (!project.active_deployment_id) throw new Error("No active deployment");
  const response = await request(config, "/deployments/" + project.active_deployment_id +
    "/runtime-logs?" + new URLSearchParams({ token: config.apiKey }));
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
    throw new Error("Expected a runtime log stream");
  const lines = createInterface({ input: Readable.fromWeb(response.body as any), crlfDelay: Infinity });
  let event = "";
  let data: string[] = [];
  for await (const line of lines) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    else if (!line) {
      if (event === "end") {
        if (data.join("") !== "Log stream ended") throw new Error(data.join("\n"));
        return;
      }
      if (data.length) console.log(data.join("\n"));
      event = "";
      data = [];
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
