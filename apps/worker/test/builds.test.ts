import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { needsPostgres, testDatabase } from "../../../packages/db/test/database.ts";
import { BuildQueue, type Job, type Outcome } from "../src/queue.ts";

const GB = 2 ** 30;
let database: Awaited<ReturnType<typeof testDatabase>>;
let builder: typeof import("../src/builder.ts");
let claimBuild: typeof import("../src/claim.ts").claimBuild;
let buildStaticSite: typeof import("../src/static.ts").buildStaticSite;
before(async () => {
  database = await testDatabase();
  builder = await import("../src/builder.ts");
  ({ claimBuild } = await import("../src/claim.ts"));
  ({ buildStaticSite } = await import("../src/static.ts"));
});
after(() => database?.drop());

/** Jobs that finish when the test says so. */
function jobs(limit: number, retryMs = 20) {
  const started: string[] = [], finish = new Map<string, (outcome: Outcome | Error) => void>();
  const queue = new BuildQueue(limit, job => new Promise((resolve, reject) => {
    started.push(job.deploymentId);
    finish.set(job.deploymentId, outcome => outcome instanceof Error ? reject(outcome) : resolve(outcome));
  }), retryMs);
  const add = (...names: string[]) => names.forEach(name => queue.add({ id: "m-" + name, deploymentId: name } satisfies Job));
  const end = async (name: string, outcome: Outcome | Error = "done") => { finish.get(name)!(outcome); await delay(1); };
  return { queue, started, add, end };
}

test("builds run side by side up to the limit", async () => {
  const { queue, started, add, end } = jobs(2);
  add("a", "b", "c");
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(queue.free, false);
  add("a", "c");
  await end("a");
  assert.deepEqual(started, ["a", "b", "c"], "A message Redis hands out twice builds once");
  await end("b");
  assert.equal(queue.free, true);
  await end("c");
});

test("a deployment of a busy project waits without blocking other projects", async () => {
  const { queue, started, add, end } = jobs(2, 60_000);
  add("app-1", "app-2");
  await end("app-2", "busy");
  assert.equal(queue.free, true, "It does not take a place while it waits");
  add("other");
  assert.deepEqual(started, ["app-1", "app-2", "other"]);
  await end("app-1");
  assert.deepEqual(started, ["app-1", "app-2", "other", "app-2"], "It starts as soon as the project is free");
  await Promise.all([end("app-2"), end("other")]);
  assert.equal(queue.idle, true);
});

test("a deployment that could not start is tried again, and stopping hands back what never ran", async t => {
  t.mock.method(console, "error", () => {});
  const { queue, started, add, end } = jobs(1, 20);
  add("a");
  await end("a", new Error("Postgres is down"));
  assert.deepEqual(started, ["a"]);
  await queue.change(40);
  assert.deepEqual(started, ["a", "a"]);
  add("b");
  const stopping = queue.stop();
  await end("a");
  assert.deepEqual((await stopping).map(job => job.deploymentId), ["b"]);
  assert.deepEqual(started, ["a", "a"]);
});

test("builds leave part of the machine to the apps", t => {
  t.mock.method(console, "warn", () => {});
  const { buildLimits, buildConcurrency } = builder;
  const vm = { cpus: 2, memory: 4 * GB, containerd: true }, big = { cpus: 32, memory: 64 * GB, containerd: true };
  assert.deepEqual(buildLimits(vm, {}), { cpus: 1.5, memory: 3 * GB });
  assert.deepEqual(buildLimits(vm, { RUNIX_BUILD_CPUS: "", RUNIX_BUILD_MEMORY_MB: "" }), { cpus: 1.5, memory: 3 * GB }, "Compose passes empty settings");
  assert.deepEqual(buildLimits(vm, { RUNIX_BUILD_CPUS: "8", RUNIX_BUILD_MEMORY_MB: "1024" }), { cpus: 2, memory: GB });
  assert.deepEqual(buildLimits(vm, { RUNIX_BUILD_CPUS: "0" }), { cpus: 2, memory: 3 * GB });
  assert.deepEqual(buildLimits(vm, { RUNIX_BUILD_MEMORY_MB: "much" }), { cpus: 1.5, memory: 3 * GB });
  assert.equal(buildLimits(vm, { RUNIX_BUILD_CPUS: "0", RUNIX_BUILD_MEMORY_MB: "0" }), null);
  assert.deepEqual([vm, big, { cpus: 16, memory: 7.4 * GB, containerd: true }, null].map(host => buildConcurrency(host, {})), [1, 4, 2, 1]);
  assert.equal(buildConcurrency(vm, { RUNIX_BUILD_CONCURRENCY: "3" }), 3);
  assert.equal(buildConcurrency(vm, { RUNIX_BUILD_CONCURRENCY: "0" }), 1);
  assert.match(builder.outOfMemory("process \"npm run build\" did not complete successfully: exit code: 137")!, /RUNIX_BUILD_MEMORY_MB/);
  assert.equal(builder.outOfMemory("exit code: 1"), null);
});

test("a project builds one deployment at a time", { skip: needsPostgres }, async () => {
  const { db } = database!;
  const project = async (slug: string) => (await db.query(
    "INSERT INTO projects (name,slug,deployment_mode) VALUES ($1,$1,'server') RETURNING id", [slug])).rows[0].id;
  const deploy = async (id: string) => (await db.query("INSERT INTO deployments (project_id) VALUES ($1) RETURNING id", [id])).rows[0].id;
  const app = await project("app"), other = await project("other");
  const all = await Promise.all(Array.from({ length: 5 }, () => deploy(app)));
  const claims = await Promise.all(all.map(claimBuild));
  assert.deepEqual([...claims].sort(), ["busy", "busy", "busy", "busy", "claimed"]);
  assert.equal(await claimBuild(await deploy(other)), "claimed", "Another project is not affected");

  const current = all[claims.indexOf("claimed")], next = all.find(id => id !== current)!;
  assert.equal(await claimBuild(current), "done", "A deployment is claimed once");
  await db.query("UPDATE deployments SET status='cancelled', updated_at=NOW() WHERE id=$1", [current]);
  assert.equal(await claimBuild(next), "busy", "A cancelled build is still stopping");
  await db.query("UPDATE deployments SET finished_at=NOW() WHERE id=$1", [current]);
  assert.equal(await claimBuild(next), "claimed");
});

test("a static site publishes the folder set for the project", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "runix-output-")), cwd = process.cwd();
  // Sites are published below the working directory.
  process.chdir(dir);
  t.after(async () => { process.chdir(cwd); await rm(dir, { recursive: true, force: true }); });
  const checkout = path.join(dir, "checkout");
  await mkdir(path.join(checkout, "site/public_html"), { recursive: true });
  await mkdir(path.join(checkout, "dist"));
  await mkdir(path.join(checkout, "empty"));
  await writeFile(path.join(checkout, "dist/index.html"), "default");
  await writeFile(path.join(checkout, "site/public_html/index.html"), "chosen");
  await symlink(path.join(checkout, "site"), path.join(checkout, "link"), "junction");
  const publish = async (outputDirectory?: string) => {
    const { staticDir } = await buildStaticSite("demo", "0a1b2c3d-0000-4000-8000-000000000000", checkout, { outputDirectory });
    return readFile(path.join(staticDir, "index.html"), "utf8");
  };
  assert.equal(await publish(), "default");
  assert.equal(await publish("site/public_html"), "chosen");
  await assert.rejects(publish("empty"), /output folder "empty" has no index\.html/i);
  await assert.rejects(publish("missing"), /Output folder is missing/);
  await assert.rejects(publish("link/public_html"), /symbolic link/);
  await assert.rejects(publish("../checkout/dist"), /Invalid output folder/);
});
