// Run against a connected LAN test server. Uses a unique disposable project and the existing key.
// RUNIX_TEST_API=http://127.0.0.1:4000 RUNIX_API_KEY=... node .github/e2e/servers.mjs SERVER_NAME
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { RUNIX_TEST_API: base, RUNIX_API_KEY: token } = process.env;
assert(base && token && process.argv[2], "Set RUNIX_TEST_API and RUNIX_API_KEY and give a server name");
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

const server = (await api("/servers")).find(s => s.name === process.argv[2]);
assert(server && !server.https, "Choose an HTTP-only LAN test server");
assert(!("private_key" in server));
await api("/servers/" + server.id + "/check", "POST");
const checked = (await api("/servers")).find(s => s.id === server.id);
assert(!checked.error && checked.docker_version && Number(checked.disk_total) > 0);
const slug = "runix-test-" + randomUUID().slice(0, 8);
const project = await api("/projects", "POST", { name: slug, slug, serverId: server.id });
const route = "/projects/" + project.id;
const dir = await mkdtemp(path.join(tmpdir(), "runix-ssh-test-"));

async function deploy(version) {
  const source = version
    ? `require('http').createServer((req,res)=>res.end('${version}')).listen(3000)`
    : "process.exit(1)";
  await writeFile(path.join(dir, "Dockerfile"), "FROM node:20-alpine\nCMD " + JSON.stringify(["node", "-e", source]) + "\n");
  const archive = execFileSync("tar", ["-czf", "-", "-C", dir, "Dockerfile"]);
  const { id } = await api(route + "/uploads", "POST", archive);
  for (let i = 0; i < 300; i++) {
    const d = await api("/deployments/" + id);
    if (["failed", "live"].includes(d.status)) {
      assert.equal(d.status, version ? "live" : "failed", d.error_message || "Unexpected deployment state");
      return id;
    }
    await delay(1000);
  }
  throw new Error("Deployment timed out");
}

async function expectRelease(version) {
  const url = (await api("/projects")).find(p => p.id === project.id).url;
  assert.equal(new URL(url).hostname, slug + "." + server.domain);
  // Use the SSH host directly so the test doesn't need wildcard DNS.
  const response = execFileSync("curl", ["-fsS", "--max-time", "10", "-H", "Host: " + new URL(url).host,
    "http://" + (server.host.includes(":") ? "[" + server.host + "]" : server.host) + ":" + server.http_port + "/"]);
  assert.equal(response.toString(), version);
}

try {
  await api(route + "/config", "PATCH", { healthCheckPath: "/health" });
  const first = await deploy("one");
  await expectRelease("one");
  await deploy("two");
  await expectRelease("two");
  await deploy(null);
  await expectRelease("two");
  await api(route + "/rollback", "POST", { deploymentId: first });
  await expectRelease("one");
  assert((await api(route + "/metrics")).container);
  console.log("Remote Docker, HTTP health checks, proxy, failed release, rollback and metrics passed");
} finally {
  await rm(dir, { recursive: true, force: true });
  await api(route, "DELETE");
}
