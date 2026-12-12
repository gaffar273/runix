// Run against an HTTP test install. An optional argument selects a connected SSH server.
// RUNIX_TEST_API=http://127.0.0.1:4000 RUNIX_API_KEY=... node .github/e2e/compose.mjs
// Set RUNIX_TEST_ARCH=arm64 to require arm64 in both services.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { RUNIX_TEST_API: base, RUNIX_API_KEY: token } = process.env;
assert(base && token);
async function api(route, method = "GET", body) {
  const binary = Buffer.isBuffer(body);
  const response = await fetch(base + route, {
    method, headers: { Authorization: "Bearer " + token,
      ...(body && { "Content-Type": binary ? "application/gzip" : "application/json" }) },
    body: binary ? body : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(route + " " + response.status + " " + await response.text());
  return response.status === 204 ? null : response.json();
}

const slug = "stack-" + randomUUID().slice(0, 8);
const server = process.argv[2] && (await api("/servers")).find(s => s.name === process.argv[2]);
if (process.argv[2]) assert(server && !server.https, "Choose a connected HTTP-only LAN server");
const arch = process.env.RUNIX_TEST_ARCH;
const image = arch === "arm64" ? "node:22-alpine" : "node:20-alpine";
const project = await api("/projects", "POST", { name: slug, slug, deploymentMode: "compose", serverId: server?.id });
const route = "/projects/" + project.id;
const dir = await mkdtemp(path.join(tmpdir(), "runix stack "));
const secret = "project-$HOME-" + randomUUID();
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const resources = kind => docker(kind, "ls", ...(kind === "container" ? ["-a"] : []),
  "--filter", "label=runix.compose=" + project.id, "--format", "{{.ID}}");

async function upload(version, invalid = {}) {
  const file = {
    services: {
      web: { build: ".", ports: ["8088:3456"], depends_on: ["backend"],
        environment: { EXAMPLE: "${MESSAGE:?missing}", WORKER: "${RUNIX_API_KEY:-absent}" }, ...invalid },
      backend: { image, volumes: ["state:/state"],
        command: ["node", "-e", `const fs = require("fs");
          const file = "/state/value";
          if (!fs.existsSync(file)) fs.writeFileSync(file, "${version}");
          require("http").createServer((req,res)=>res.end(fs.readFileSync(file)+":"+process.arch)).listen(5000);`] },
    }, volumes: { state: {} },
  };
  const source = version === "crash" ? "process.exit(1)" :
    `require("http").createServer(async (req,res)=>{
      try {
        const value = await (await fetch("http://backend:5000")).text();
        res.end([value, process.arch, "${version}", process.env.EXAMPLE, process.env.WORKER].join(":"));
      } catch {res.writeHead(503).end()}
    }).listen(+process.env.PORT);`;
  await writeFile(path.join(dir, "Dockerfile"), "FROM " + image + "\nCMD " + JSON.stringify(["node", "-e", source]) + "\n");
  await writeFile(path.join(dir, "docker-compose.yml"), JSON.stringify(file));
  const archive = execFileSync("tar", ["-czf", "-", "-C", dir, "Dockerfile", "docker-compose.yml"]);
  const { id } = await api(route + "/uploads", "POST", archive);
  for (let i = 0; i < 420; ++i) {
    const d = await api("/deployments/" + id + "/logs");
    if (["failed", "live"].includes(d.status)) {
      assert(!d.build_logs.includes(secret));
      assert.equal(d.status, version === "crash" || version === "invalid" ? "failed" : "live", d.build_logs);
      console.log(version, d.status, d.error_message || "");
      return d;
    }
    await delay(1000);
  }
  throw new Error("Deployment timed out");
}

async function readRelease() {
  const url = new URL((await api("/projects")).find(p => p.id === project.id).url);
  const body = await new Promise((resolve, reject) => {
    const req = http.get({ host: server?.host || "127.0.0.1", port: url.port || 80, headers: { Host: url.host },
      timeout: 130_000 }, res => {
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("error", reject);
      res.on("end", () => res.statusCode === 200 ? resolve(data) : reject(new Error("HTTP " + res.statusCode)));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
  });
  const [stored, backendArch, webArch, version, message, worker] = body.split(":");
  assert.equal(stored, "one");
  assert.equal(backendArch, arch || webArch);
  assert.equal(webArch, arch || backendArch);
  assert(message === secret && worker === "absent");
  return version;
}

async function switchUnderTraffic(next, expected) {
  let running = true, count = 0, longest = 0;
  const errors = [];
  const traffic = (async () => {
    while (running) {
      const start = Date.now();
      try {
        const version = await readRelease();
        assert(["one", "two"].includes(version));
        count++;
      } catch (err) { errors.push(err.message); }
      longest = Math.max(longest, Date.now() - start);
      await delay(100);
    }
  })();
  try { await upload(next); }
  finally { running = false; await traffic; }
  console.log({ count, longestMs: longest, errors: errors.length, firstError: errors[0] });
  assert(count > 0);
  assert.deepEqual(errors, []);
  assert.equal(await readRelease(), expected);
}

try {
  assert(!("compose_secret" in project));
  await api(route + "/config", "PATCH", { envVars: { MESSAGE: secret }, healthCheckPath: "/" });
  await upload("one");
  assert.equal(await readRelease(), "one");
  await api(route + "/config", "PATCH", { composeService: "web", containerPort: 3456 });
  await switchUnderTraffic("two", "two");
  await api(route + "/config", "PATCH", { composeService: "", containerPort: null });
  assert.equal((await api(route + "/config")).compose_auto_port, true);
  await switchUnderTraffic("crash", "two");
  assert.match((await upload("invalid", { privileged: true })).error_message, /privileged/);
  assert.match((await upload("invalid", { volumes: ["./host:/data"] })).error_message, /named volumes/);
  assert.match((await upload("invalid", { build: ".." })).error_message, /inside the project/);
  if (!server) assert.equal(resources("container").split("\n").length, 2);
  assert.equal(await readRelease(), "two");
} finally {
  await rm(dir, { recursive: true, force: true });
  for (let attempt = 0; ; attempt++) {
    try { await api(route, "DELETE"); break; }
    catch (error) {
      if (!error.message.includes(" 409 ") || attempt >= 60) throw error;
      await delay(1000); // A live release may still be retiring its predecessor.
    }
  }
}
if (!server) for (const kind of ["container", "network", "image", "volume"]) assert.equal(resources(kind), "");
console.log("Compose deployment, persistence, recovery, validation and cleanup passed");
