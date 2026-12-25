// node .github/e2e/previews.mjs — isolated Postgres and Redis, real Git, worker and proxy.
// The GitHub App uses a test key and a local fetch stub. No network access to GitHub.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { checkV5 } from "./v5.mjs";
import { checkTeams } from "./teams.mjs";

const dir = await mkdtemp(path.join(tmpdir(), "runix-pr-"));
const containers = [], children = [];
const key = randomUUID(), secret = randomUUID();
// With an encryption key, the worker encrypts the stored secrets a minute into this run.
const env = { ...process.env, RUNIX_API_KEY: key, RUNIX_SECRET_KEY: randomBytes(32).toString("hex"), GITHUB_WEBHOOK_SECRET: randomUUID(),
  RUNIX_TUNNEL_NETWORK: "none", RUNIX_CLOUDFLARED_IMAGE: "runix-test-share-" + randomUUID(),
  RUNIX_BASE_DOMAIN: "localhost", RUNIX_MODE: "public", RUNIX_JANITOR_INTERVAL_HOURS: "0",
  GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
env.RUNIX_TAILSCALE_IMAGE = env.RUNIX_CLOUDFLARED_IMAGE;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
function service(image, port, ...args) {
  const id = docker("run", "--rm", "-d", "-p", "127.0.0.1::" + port, ...args, image);
  containers.push(id);
  return docker("port", id, String(port)).split(":").at(-1);
}

async function port() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const value = server.address().port;
  server.close();
  return String(value);
}
let logs = "";
function start(name) {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"),
    "--import", pathToFileURL(path.join(dir, "mock.mjs")).href, path.resolve("apps", name, "src/index.ts")],
    { cwd: dir, env, windowsHide: true });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs = (logs + chunk).slice(-6000); });
}
async function until(check) {
  for (let i = 0; i < 120; i++) {
    const result = await check();
    if (result) return result;
    await delay(200);
  }
  throw new Error("Timed out waiting for " + check);
}
async function api(route, method = "GET", data, expected = 200, headers = {}) {
  const response = await fetch("http://127.0.0.1:" + env.API_PORT + route, {
    method, signal: AbortSignal.timeout(15000), headers: { Authorization: "Bearer " + key, ...(data && { "Content-Type": "application/json" }), ...headers },
    body: JSON.stringify(data),
  });
  const body = await response.text();
  assert.equal(response.status, expected, route + " " + body);
  return body && JSON.parse(body);
}
function webhook(data, expected = 202, delivery = randomUUID(), event = "pull_request", signingKey = secret) {
  return api("/webhooks/github", "POST", data, expected, { Authorization: "",
    "x-github-event": event, "x-github-delivery": delivery,
    "x-hub-signature-256": "sha256=" + createHmac("sha256", signingKey).update(JSON.stringify(data)).digest("hex") });
}
function site(slug, hostname = slug + ".localhost") {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port: env.PROXY_PORT, headers: { Host: hostname } }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve(res.statusCode === 200 ? body : res.statusCode));
    }).on("error", reject);
    request.setTimeout(15000, () => request.destroy(new Error("Proxy timeout: " + slug)));
  });
}

let db;
try {
  env.DATABASE_URL = "postgres://postgres:test@127.0.0.1:" + service("postgres:16-alpine", 5432, "-e", "POSTGRES_PASSWORD=test") + "/postgres";
  env.REDIS_URL = "redis://127.0.0.1:" + service("redis:7-alpine", 6379);
  env.API_PORT = await port();
  env.PROXY_PORT = await port();
  db = new pg.Pool({ connectionString: env.DATABASE_URL });
  await until(() => db.query("SELECT 1").catch(() => false));
  await writeFile(path.join(dir, "mock.mjs"), `
    import { appendFile } from "node:fs/promises";
    globalThis.fetch = async (url, options) => {
      if (url === "https://api.github.com/app/installations/42/access_tokens")
        return Response.json({ token: "mock", expires_at: new Date(Date.now()+3600000) });
      if (url === "https://api.github.com/repos/test/site/issues/12/comments" &&
          options.method === "POST" && options.headers.Authorization === "Bearer mock") {
        await appendFile("comments", JSON.parse(options.body).body + "\\n");
        return Response.json({ id: 1 });
      }
      throw new Error("Unexpected fetch " + url);
    };`);
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  git("init", "-q", "-b", "main", "site");
  git("config", "--global", "url." + pathToFileURL(path.join(dir, "site")).href + ".insteadOf", "https://github.com/test/site");
  async function commit(text) {
    await writeFile(path.join(dir, "site/index.html"), text);
    git("-C", "site", "add", ".");
    git("-C", "site", "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", text);
    return git("-C", "site", "rev-parse", "HEAD");
  }
  const prod = await commit("production");
  const first = await commit("first");
  const second = await commit("second");
  start("api");
  await until(() => api("/health").catch(() => false));
  console.log("Test API ready");
  await api("/auth/signup", "POST", { email: "local@example.test", password: randomUUID() }, 403, { Authorization: "" });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { format: "pem", type: "pkcs8" } });
  await db.query("INSERT INTO settings(key,value) VALUES('github_app',$1)", [{ id: 1, privateKey, webhookSecret: secret }]);
  await db.query("INSERT INTO github_installations(id,account_login,account_type) VALUES(42,'test','User')");
  start("proxy");
  start("worker");
  const repository = { full_name: "test/site" };
  const parent = await api("/projects", "POST", { name: "Site", slug: "site", deploymentMode: "static",
    repoUrl: "https://github.com/test/site" }, 201);
  const config = "/projects/" + parent.id + "/config";
  const preview = async () => (await api("/projects")).find(p => p.preview_number === 12);
  let stamp = Date.now();
  const event = (action, sha = first, repo = repository) => ({ action, number: 12, repository, installation: { id: 42 },
    pull_request: { updated_at: new Date(stamp += 1000).toISOString(), base: { ref: "main" },
      head: { sha, ref: "feature", repo } } });
  await webhook({ repository, ref: "refs/heads/main", after: prod }, 202, randomUUID(), "push");
  await until(async () => await site("site").catch(() => null) === "production");
  console.log("Production fixture is live");
  await webhook(event("opened"));
  assert(!await preview());
  await api(config, "PATCH", { previewsEnabled: true, envVars: { SECRET: "production-only" }, buildCommand: "private-command" });
  await webhook(event("opened"), 401, randomUUID(), "pull_request", "wrong");
  await webhook(event("opened", first, { full_name: "fork/site" }), 204);
  const wrongBranch = event("opened");
  wrongBranch.pull_request.base.ref = "other";
  await webhook(wrongBranch);
  assert(!await preview());
  const opened = event("opened"), delivery = randomUUID();
  await Promise.all([webhook(opened, 202, delivery), webhook(opened, 202, delivery)]);
  const p = await preview();
  assert.equal(p.preview_parent_id, parent.id);
  assert.equal(p.slug, "pr-12-site");
  const route = "/projects/" + p.id;
  const settings = await api(route + "/config");
  assert.deepEqual(settings.env_vars, {});
  assert.equal(settings.build_command, null);
  await api(route + "/config", "PATCH", { envVars: { FORBIDDEN: "value" } }, 404);
  await api("/deployments", "POST", { projectId: p.id }, 404);
  await until(async () => await site(p.slug) === "first");
  const comments = () => readFile(path.join(dir, "comments"), "utf8").catch(() => "");
  await until(async () => (await comments()).includes(p.url));
  await webhook({ repository, ref: "refs/heads/feature", after: second }, 202, randomUUID(), "push");
  assert.equal((await api(route + "/deployments")).length, 1);
  await webhook(event("synchronize", second));
  await until(async () => await site(p.slug) === "second");
  await webhook(opened, 202, delivery);
  assert.equal((await api(route + "/deployments")).length, 2);
  assert.equal(await site("site"), "production");
  await webhook(event("synchronize", "f".repeat(40)));
  await until(async () => (await api(route + "/deployments"))[0]?.status === "failed");
  assert.equal(await site(p.slug), "second");
  await webhook(event("closed", second, null));
  await until(async () => !await preview() && await site(p.slug) === 404);
  await webhook(opened, 202, delivery);
  assert(!await preview());
  await webhook(event("reopened", second));
  await until(async () => await site(p.slug) === "second");
  await api(config, "PATCH", { previewsEnabled: false });
  await until(async () => !await preview());
  assert.equal((await comments()).trim().split("\n").length, 1);
  assert.equal(await site("site"), "production");
  // A name collision must never reuse or remove another project. Check cleanup
  // after deleting the parent, and the repository webhook path without App comments.
  const occupied = await api("/projects", "POST", { name: "Occupied", slug: p.slug }, 201);
  await api(config, "PATCH", { previewsEnabled: true });
  await webhook(event("opened"), 202, randomUUID(), "pull_request", env.GITHUB_WEBHOOK_SECRET);
  const alternate = await preview();
  assert.notEqual(alternate.id, occupied.id);
  assert.match(alternate.slug, /^pr-12-site-[0-9a-f]{10}$/);
  await until(async () => await site(alternate.slug) === "first");
  await api("/projects/" + parent.id, "DELETE", undefined, 204);
  await until(async () => !await preview() && await site(alternate.slug) === 404);
  assert.deepEqual((await api("/projects")).map(row => row.id), [occupied.id]);
  await checkV5({ api, env, key, dir, git, site, until, webhook, docker });
  console.log("Preview lifecycle complete, checking team access");
  await checkTeams(api, key, async () => {
    await webhook(event("opened"));
    await until(async () => await site("pr-12-team-site") === "first");
  });
  const name = "runix-log-test-" + randomUUID();
  containers.push(docker("run", "--rm", "-d", "--name", name, "--network", "none", "redis:7-alpine",
    "sh", "-c", "echo runtime-ready; echo runtime-warning >&2; sleep 90"));
  const logsProject = await api("/projects", "POST", { name, slug: name }, 201);
  const release = randomUUID();
  await db.query("INSERT INTO deployments (id,project_id,status,container_name) VALUES ($1,$2,'live',$3)",
    [release, logsProject.id, name]);
  await db.query("UPDATE projects SET active_deployment_id=$1 WHERE id=$2", [release, logsProject.id]);
  const stream = await fetch("http://127.0.0.1:" + env.API_PORT + "/deployments/" + release + "/runtime-logs?format=json", {
    signal: AbortSignal.timeout(10000), headers: { Authorization: "Bearer " + key },
  });
  assert.equal(stream.status, 200);
  let output = "";
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    output += chunk;
    if (output.includes("runtime-ready") && output.includes("runtime-warning")) break;
  }
  assert.match(output, /"source":"stdout","text":"runtime-ready"/);
  assert.match(output, /"source":"stderr","text":"runtime-warning"/);
  assert.match(output, /"time":\d{13}/);
  console.log("PASS: timestamped Docker stdout and stderr");
  console.log("PASS: signed PR lifecycle, pinned Git commits, isolated production, one preview comment, cleanup");
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  // On Linux SIGTERM starts a graceful shutdown. The worker may still be
  // blocked in XREADGROUP for five seconds and needs Redis to finish quitting.
  await Promise.all(children.map(child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timeout = setTimeout(() => child.kill("SIGKILL"), 12000);
    child.once("exit", () => { clearTimeout(timeout); resolve(); });
    child.kill("SIGTERM");
  })));
  await db?.end();
  for (const id of containers) docker("rm", "-fv", id);
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
