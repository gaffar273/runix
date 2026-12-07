#!/usr/bin/env node
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

type Config = { apiUrl: string; apiKey: string };
type Project = { id: string; slug: string; deployment_mode: string; active_status: string | null;
  active_deployment_id: string | null; url: string };
type Build = { status: string; build_logs: string; error_message?: string };
type Metrics = { container: { cpuPercent: number; memoryUsage: string; memoryLimit: string } | null;
  proxy: { requests: number; errors: number; avgLatencyMs: number | null } };
const directory = path.join(homedir(), ".runix");
const configFile = path.join(directory, "config.json");
const usage = `runix login --url <api_url> --key <api_key>
runix projects
runix deploy <slug>
runix logs <slug>
runix rollback <slug> <deployment_id>
runix metrics <slug>`;

async function request(config: Config, route: string, body?: object) {
  const response = await fetch(config.apiUrl + route, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + config.apiKey, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body), redirect: "error",
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as { error?: string; message?: string };
    throw new Error(detail.message || detail.error || `API returned HTTP ${response.status}`);
  }
  return response;
}

async function list(config: Config): Promise<Project[]> {
  const projects = await (await request(config, "/projects")).json();
  if (!Array.isArray(projects)) throw new Error("Expected a Runix project list");
  return projects;
}

async function login(args: string[]) {
  const { values } = parseArgs({ args, options: { url: { type: "string" }, key: { type: "string" } } });
  if (!values.url || !values.key) throw new Error(usage);
  const url = new URL(values.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("Use an HTTP(S) API base URL");
  const config = { apiUrl: url.href.replace(/\/+$/, ""), apiKey: values.key };
  await list(config);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = path.join(directory, randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(config) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, configFile);
  } finally { await rm(temp, { force: true }); }
  console.log("Logged in to " + config.apiUrl);
}

async function deploy(config: Config, project: Project) {
  const { id } = await (await request(config, "/deployments", { projectId: project.id })).json() as { id: string };
  console.error("Deployment " + id);
  let offset = 0;
  let status = "";
  for (;;) {
    const build = await (await request(config, "/deployments/" + id + "/logs")).json() as Build;
    const output = build.build_logs ?? "";
    process.stdout.write(output.slice(offset));
    offset = output.length;
    if (build.status !== status) console.error(build.status);
    status = build.status;
    if (status === "failed" || status === "cancelled") throw new Error(build.error_message || `Deployment ${status}`);
    if (status === "live" || status === "sleeping") return;
    await delay(1000);
  }
}

async function logs(config: Config, project: Project) {
  if (!project.active_deployment_id) throw new Error("No active deployment");
  const response = await request(config, "/deployments/" + project.active_deployment_id +
    "/runtime-logs?" + new URLSearchParams({ token: config.apiKey }));
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
    throw new Error("Expected a runtime log stream");
  const lines = createInterface({ input: Readable.fromWeb(response.body), crlfDelay: Infinity });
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

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") return console.log(usage);
  if (command === "login") return login(args);
  const arity: Record<string, number> = { projects: 0, deploy: 1, logs: 1, rollback: 2, metrics: 1 };
  if (args.length !== arity[command]) throw new Error(usage);
  const config: Config = JSON.parse(await readFile(configFile, "utf8").catch(() => {
    throw new Error("Run runix login --url <api_url> --key <api_key> first");
  }));
  const projects = await list(config);
  if (command === "projects") {
    console.table(projects.map(p => ({ slug: p.slug, mode: p.deployment_mode, status: p.active_status ?? "inactive", url: p.url })));
    return;
  }
  const project = projects.find(p => p.slug === args[0]);
  if (!project) throw new Error("Unknown project: " + args[0]);
  if (command === "deploy") return deploy(config, project);
  if (command === "logs") return logs(config, project);
  if (command === "rollback") {
    const result = await request(config, "/projects/" + project.id + "/rollback", { deploymentId: args[1] });
    return console.log(await result.json());
  }
  const { proxy, container } = await (await request(config, "/projects/" + project.id + "/metrics")).json() as Metrics;
  console.log("CPU:", container ? container.cpuPercent + "%" : "unavailable");
  console.log("RAM:", container ? container.memoryUsage + " / " + container.memoryLimit : "unavailable");
  console.log("Requests:", proxy.requests, "\nErrors:", proxy.errors);
  console.log("Average latency:", proxy.avgLatencyMs == null ? "no samples" : proxy.avgLatencyMs.toFixed(1) + " ms");
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
