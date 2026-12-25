import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { needsPostgres, testDatabase } from "./database.ts";

// Real containers: isolation is Docker's work, so only Docker can show that it holds.
const needsDocker = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8", windowsHide: true }).stdout?.trim() === "linux"
  ? false : "needs a running Docker engine with Linux containers";
const skip = needsPostgres || needsDocker;

const run = randomUUID().slice(0, 8);
const limits = { memory_limit_mb: 64, cpu_limit: 1, pids_limit: 64 };
const alice = { user_id: randomUUID(), team_id: null }, bob = { user_id: randomUUID(), team_id: null };
const team = { user_id: alice.user_id, team_id: randomUUID() };
const names = { a1: `runix-test-${run}-a1`, a2: `runix-test-${run}-a2`, b: `runix-test-${run}-b`, old: `runix-test-${run}-old` };
const containers: string[] = Object.values(names);

let database: Awaited<ReturnType<typeof testDatabase>>;
let runix: typeof import("@runix/db");
let app: typeof import("@runix/shared/container");
let net: typeof import("@runix/shared/network");
let docker: typeof import("@runix/shared/engine").docker;

/** Stands in for the proxy service of a Compose install. */
async function startProxy(name: string) {
  containers.push(name);
  await docker(["run", "-d", "--name", name, "--label", "com.docker.compose.project=" + run, "--label", "com.docker.compose.service=proxy",
    "node:24-alpine", "sleep", "600"]);
}
const start = (name: string, owner: typeof alice) => app.runContainer(name, runix.CADDY_IMAGE, 80, {}, { ...limits, ...owner });
const reaches = (from: string, host: string) =>
  docker(["exec", from, "wget", "-q", "-T", "2", "-O", "/dev/null", "http://" + host]).then(() => true, () => false);

before(async () => {
  if (skip) return;
  process.env.RUNIX_APP_NETWORK = "direct";
  process.env.RUNIX_COMPOSE_PROJECT = run;
  database = await testDatabase();
  runix = await import("@runix/db");
  app = await import("@runix/shared/container");
  net = await import("@runix/shared/network");
  ({ docker } = await import("@runix/shared/engine"));
  await runix.loadInstanceId();
  await Promise.all(["node:24-alpine", runix.CADDY_IMAGE, "redis:7-alpine"].map(async image => {
    await docker(["image", "inspect", image]).catch(() => docker(["pull", "-q", image], { timeout: 300_000 }));
  }));
  await startProxy(`runix-test-${run}-proxy`);
});
after(async () => {
  if (skip) return;
  await docker(["rm", "-fv", ...containers]).catch(() => {});
  for (const { name } of await net.appNetworks()) await docker(["network", "rm", name]).catch(() => {});
  await database?.drop();
});

test("apps reach their owner's other apps and nobody else's", { skip }, async () => {
  await Promise.all([start(names.a1, alice), start(names.a2, alice), start(names.b, bob)]);
  await Promise.all([names.a1, names.a2, names.b].map(name => app.waitForReady(name, 80, { healthCheckPath: "/", timeoutMs: 20_000 })));
  const { stdout: address } = await docker(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", names.b]);
  assert.deepEqual(await Promise.all([reaches(names.a1, names.a2), reaches(names.a1, names.b), reaches(names.a1, address.trim())]),
    [true, false, false]);
  assert.equal(await app.mappedPort(names.a1), 80);
  await assert.rejects(app.waitForReady(names.a1, 81, { timeoutMs: 100 }), /nothing is listening on the container port/);
  await assert.rejects(app.waitForReady(names.a1, 80, { healthCheckPath: "/missing", timeoutMs: 100 }), /\/missing answered HTTP 404/);
  assert.throws(() => net.ownerNetwork({} as any), /Missing project owner/);
});

test("a new proxy container finds the networks that are already there", { skip }, async () => {
  await docker(["rm", "-fv", `runix-test-${run}-proxy`]);
  await assert.rejects(app.waitForReady(names.b, 80, { timeoutMs: 100 }), /proxy is not running/);
  await startProxy(`runix-test-${run}-proxy2`);
  await net.joinNetworks((await net.proxyContainer())!);
  await Promise.all([names.a1, names.b].map(name => app.waitForReady(name, 80, { timeoutMs: 20_000 })));
});

test("a database is on the network of every project it is linked to", { skip }, async () => {
  const { db } = database!;
  const one = async (sql: string, values: unknown[]) => (await db.query(sql, values)).rows[0];
  for (const { user_id } of [alice, bob]) await one("INSERT INTO users (id,email,password_hash) VALUES ($1,$1::uuid::text || '@example.test','x')", [user_id]);
  await one("INSERT INTO teams (id,name) VALUES ($1,'team')", [team.team_id]);
  const id = randomUUID();
  const { container, volume } = runix.databaseNames(id);
  containers.push(container);
  const row = await one(`INSERT INTO databases (id,user_id,name,engine,version,container_name,volume_name,db_name,username,password,memory_limit_mb)
    VALUES ($1,$2,'cache','redis','7',$3,$4,'cache','default','secret',128) RETURNING *`, [id, alice.user_id, container, volume]);
  const link = async (slug: string, owner: typeof team | typeof alice, running?: string) => {
    const project = await one("INSERT INTO projects (name,slug,deployment_mode,user_id,team_id) VALUES ($1,$1,'server',$2,$3) RETURNING id,user_id,team_id",
      [slug, owner.user_id, owner.team_id]);
    if (running) await db.query(`WITH d AS (INSERT INTO deployments (project_id,status,container_name) VALUES ($1,'live',$2) RETURNING id)
      UPDATE projects SET active_deployment_id=(SELECT id FROM d) WHERE id=$1`, [project.id, running]);
    await one("INSERT INTO database_links (database_id,project_id,env_var) VALUES ($1,$2,'REDIS_URL')", [id, project.id]);
    return project;
  };
  // An app that has been running since before owners had networks: here, on a third network.
  const legacy = net.SHARED_NETWORK + "-test-" + run;
  await docker(["network", "create", "--label", "runix.system=network", "--label", "runix.owner=old",
    "--label", "runix.instance=" + app.instanceId(), legacy]);
  await docker(["run", "-d", "--name", names.old, "--network", legacy, runix.CADDY_IMAGE]);
  await link("old-app", alice, names.old);

  await runix.startDatabaseContainer(runix.openDatabase(row));
  assert.deepEqual((await net.networksOf(container)).sort(), [legacy, net.ownerNetwork(alice)].sort());

  const project = await link("team-app", team);
  await runix.connectLinkedDatabases(project);
  await runix.connectLinkedDatabases(project);
  assert.deepEqual((await net.networksOf(container)).sort(), [legacy, net.ownerNetwork(alice), net.ownerNetwork(team)].sort());
  assert(!(await net.networksOf(container)).includes(net.ownerNetwork(bob)));
  await runix.removeDatabaseContainer(row, true);
});

test("a network goes when nothing but the proxy uses it", { skip }, async () => {
  const name = net.ownerNetwork(bob);
  assert.equal(await net.removeNetwork(name), false);
  await app.removeContainer(names.b);
  assert.equal(await net.removeNetwork(name), true);
  assert(!(await net.appNetworks()).some(network => network.name === name));
});
