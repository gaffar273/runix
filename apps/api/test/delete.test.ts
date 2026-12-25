import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { needsPostgres, testDatabase } from "../../../packages/db/test/database.ts";

let database: Awaited<ReturnType<typeof testDatabase>>;
let remove: typeof import("../src/delete-project.ts").deleteProject;
let removeServer: typeof import("@runix/db").removeServer;
const deleted: string[] = [];
const redis = { del: async (keys: string[]) => { deleted.push(...keys); return keys.length; } } as any;

let dir: string;
const cwd = process.cwd();
before(async () => {
  // Deleting a project removes its files below the working directory. Never touch a real install's.
  dir = await mkdtemp(path.join(tmpdir(), "runix-delete-"));
  process.chdir(dir);
  database = await testDatabase();
  if (!database) return;
  const { loadInstanceId, removeServer: removeServer_, serverKey } = await import("@runix/db");
  removeServer = removeServer_;
  await loadInstanceId();
  ({ deleteProject: remove } = await import("../src/delete-project.ts"));
  // A server that is gone: nothing listens on this port.
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  const key = serverKey();
  await database.db.query(
    `INSERT INTO servers (name,host,port,username,fingerprint,public_key,private_key,domain,docker_version,error)
     VALUES ('dead','127.0.0.1',$1,'deploy','SHA256:x',$2,$3,'dead.example.test','28.0.0','offline')`, [port, key.public, key.private]);
});
after(async () => {
  await database?.drop();
  process.chdir(cwd);
  // On Windows, tsx's compiler may still have the folder open as its working directory.
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const one = async (sql: string, params: unknown[] = []) => (await database!.db.query(sql, params)).rows[0];
const serverId = async () => (await one("SELECT id FROM servers"))?.id;
async function project(slug: string, columns: Record<string, unknown> = {}) {
  const row = { name: slug, slug, deployment_mode: "server", server_id: await serverId(), ...columns };
  const names = Object.keys(row);
  return (await one(`INSERT INTO projects (${names}) VALUES (${names.map((_, i) => "$" + (i + 1))}) RETURNING id`, Object.values(row))).id as string;
}

test("a project on a dead server is only deleted when asked to go on without it", { skip: needsPostgres }, async () => {
  for (const mode of ["server", "compose"]) {
    const id = await project("shop-" + mode, { deployment_mode: mode });
    const deployment = await one("INSERT INTO deployments (project_id,status,container_name) VALUES ($1,'live','gone') RETURNING id", [id]);
    await database!.db.query("UPDATE projects SET active_deployment_id=$2 WHERE id=$1", [id, deployment.id]);
    await assert.rejects(remove(redis, id), (error: any) => error.statusCode === 502 && error.code === "server_unreachable" && /dead/.test(error.message));
    assert(await one("SELECT 1 FROM projects WHERE id=$1", [id]), "Nothing changes when the server cannot be cleaned up");
    assert.equal(await removeServer(await serverId(), true), false, "A server with projects always stays");
    assert.equal(await remove(redis, id, { force: true }), true);
    assert.equal(await one("SELECT 1 FROM deployments WHERE project_id=$1", [id]), undefined);
    assert(deleted.includes("runix:route:shop-" + mode));
  }
  assert.equal(await remove(redis, randomUUID(), { force: true }), false);
});

test("a preview waits for its pull request to close, even with force", { skip: needsPostgres }, async () => {
  const parent = await project("site", { server_id: null });
  const preview = await project("pr-1-site", { preview_parent_id: parent, preview_number: 1 });
  await database!.db.query("INSERT INTO preview_pulls (project_id,number,updated_at,closed,delivery) VALUES ($1,1,NOW(),false,'d')", [parent]);
  assert.equal(await remove(redis, preview, { preview: true, force: true }), false);
  assert.equal(await remove(redis, parent), true);
  assert.equal(await remove(redis, preview, { preview: true, force: true }), true);
});

test("a dead server can be removed once it has no projects", { skip: needsPostgres }, async () => {
  const id = await serverId();
  await assert.rejects(removeServer(id), /SSH connection failed/);
  assert.equal(await serverId(), id);
  assert.equal(await removeServer(id, true), true);
  assert.equal(await serverId(), undefined);
});
