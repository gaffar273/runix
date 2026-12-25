import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { needsPostgres, testDatabase } from "../../../packages/db/test/database.ts";
import { Attempts, TRUSTED_PROXIES, visitorKey } from "../src/throttle.ts";

test("guesses are counted before they are checked, and one flood does not reset the others", () => {
  let clock = 0;
  const attempts = new Attempts(3, 1000, 5, () => clock);
  assert.deepEqual([1, 2, 3, 4].map(() => attempts.allow("a")), [true, true, true, false]);
  assert(attempts.allow("b"), "Another key has its own count");
  for (let i = 0; i < 3; i++) attempts.allow("flood" + i);
  assert.equal(attempts.allow("a"), false, "Still blocked after new keys arrive");
  clock = 1000;
  assert(attempts.allow("a"), "Open again after the window");
  attempts.allow("a");
  attempts.clear("a");
  assert.deepEqual([1, 2, 3, 4].map(() => attempts.allow("a")), [true, true, true, false]);
});

test("one visitor is one key", () => {
  assert.equal(visitorKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(visitorKey("2001:db8:1:2::1"), visitorKey("2001:0DB8:1:2:aaaa:bbbb:cccc:dddd"));
  assert.notEqual(visitorKey("2001:db8:1:2::1"), visitorKey("2001:db8:1:3::1"));
  assert.equal(visitorKey("::1"), "0:0:0:0::/64");
});

const setupKey = randomUUID();
let database: Awaited<ReturnType<typeof testDatabase>>;
let app: FastifyInstance;
before(async () => {
  process.env.RUNIX_API_KEY = setupKey;
  database = await testDatabase();
  if (!database) return;
  const { registerAuth } = await import("../src/auth.ts");
  const { registerTeams } = await import("../src/teams.ts");
  app = (await import("fastify")).default({ trustProxy: TRUSTED_PROXIES });
  registerAuth(app);
  registerTeams(app);
});
after(async () => {
  await app?.close();
  await database?.drop();
});

async function call(method: string, url: string, { token, body, ip = "203.0.113.1" }: { token?: string; body?: object; ip?: string } = {}) {
  // As Caddy sends it: the connection is private, the visitor is in the header.
  const response = await app.inject({ method: method as "GET", url, payload: body, remoteAddress: "172.18.0.5",
    headers: { "x-forwarded-for": ip, ...(token && { authorization: "Bearer " + token }) } });
  return { status: response.statusCode, data: response.body ? response.json() : null };
}
const password = "correct horse battery";
async function signup(name: string) {
  const { status, data } = await call("POST", "/auth/signup", { body: { email: name + "@example.test", password, name, setupKey } });
  assert.equal(status, 201, JSON.stringify(data));
  return { id: data.user.id as string, email: data.user.email as string, token: data.token as string };
}
const login = (email: string, pass = password, ip?: string, extra = {}) =>
  call("POST", "/auth/login", { ip, body: { email, password: pass, ...extra } });

let admin: Awaited<ReturnType<typeof signup>>;
test("someone else's wrong passwords do not lock an account out", { skip: needsPostgres }, async () => {
  admin = await signup("admin");
  assert.equal((await call("PATCH", "/admin/settings", { token: admin.token, body: { signupOpen: true } })).status, 200);
  // Sent together, so none can slip past a count that is only updated afterwards.
  const guesses = await Promise.all(Array.from({ length: 15 }, () => login(admin.email, "wrong password", "198.51.100.9")));
  assert.deepEqual([401, 429].map(status => guesses.filter(guess => guess.status === status).length), [10, 5]);
  assert.equal((await login(admin.email, password, "198.51.100.9")).status, 429);
  assert.equal((await login(admin.email, password, "203.0.113.1")).status, 200, "The owner signs in from another address");
  // A visitor cannot escape the count by sending a header of their own: Caddy puts the real address last.
  assert.equal((await login(admin.email, password, "192.0.2.77, 198.51.100.9")).status, 429);
});

test("typing mistakes are forgotten after the right password", { skip: needsPostgres }, async () => {
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 6; i++) assert.equal((await login(admin.email, "wrong password")).status, 401);
    assert.equal((await login(admin.email)).status, 200);
  }
});

test("an unknown email takes as long as a known one", { skip: needsPostgres }, async () => {
  const time = async (email: string, ip: string) => {
    const samples: number[] = [];
    for (let i = 0; i < 7; i++) {
      const started = performance.now();
      assert.equal((await login(email, "wrong password", ip)).status, 401);
      samples.push(performance.now() - started);
    }
    return samples.sort((a, b) => a - b)[3];
  };
  const known = await time(admin.email, "192.0.2.1"), unknown = await time("nobody@example.test", "192.0.2.2");
  assert(unknown > known / 2 && unknown < known * 2, `known ${known.toFixed(1)} ms, unknown ${unknown.toFixed(1)} ms`);
});

const me = async (token: string) => (await call("GET", "/auth/me", { token })).status;

test("a new password signs out the CLI and other browsers, not API keys", { skip: needsPostgres }, async () => {
  const user = await signup("ada");
  const browser = (await login(user.email)).data.token;
  const cli = (await login(user.email, password, undefined, { client: "cli", clientName: "CLI on laptop" })).data.token;
  const { data: created } = await call("POST", "/api-keys", { token: user.token, body: { name: "CI" } });
  const { data: listed } = await call("GET", "/api-keys", { token: user.token });
  assert.deepEqual(listed.map((key: any) => [key.name, key.kind, Boolean(key.expires_at)]).sort(), [["CI", "key", false], ["CLI on laptop", "cli", true]]);
  // Using the CLI extends its login.
  await database!.db.query("UPDATE api_keys SET expires_at = NOW() + INTERVAL '1 day' WHERE kind = 'cli'");
  assert.equal(await me(cli), 200);
  assert.equal((await database!.db.query("SELECT 1 FROM api_keys WHERE kind='cli' AND expires_at > NOW() + INTERVAL '89 days'")).rowCount, 1);

  const change = (currentPassword: string) => call("POST", "/auth/password", { token: user.token, body: { currentPassword, newPassword: "another password" } });
  assert.equal((await change("wrong password")).status, 403);
  assert.equal((await change(password)).status, 204);
  assert.deepEqual(await Promise.all([user.token, browser, cli, created.key].map(me)), [200, 401, 401, 200]);
  await database!.db.query("UPDATE api_keys SET expires_at = NOW() - INTERVAL '1 second' WHERE kind = 'session' AND user_id = $1", [user.id]);
  assert.equal(await me(user.token), 401);
  await login(user.email, "another password");
  assert.equal((await database!.db.query("SELECT 1 FROM api_keys WHERE expires_at < NOW()")).rowCount, 0, "Expired logins are removed");
});

test("an admin's one-time code resets a password", { skip: needsPostgres }, async () => {
  const user = await signup("grace");
  assert.equal((await call("POST", `/admin/users/${admin.id}/reset`, { token: user.token })).status, 403);
  assert.equal((await call("POST", `/admin/users/${randomUUID()}/reset`, { token: admin.token })).status, 404);
  const old = (await call("POST", `/admin/users/${user.id}/reset`, { token: admin.token })).data.code;
  const { code } = (await call("POST", `/admin/users/${user.id}/reset`, { token: admin.token })).data;
  const reset = (email: string, code: string, ip?: string) =>
    call("POST", "/auth/reset", { ip, body: { email, code, newPassword: "reset password" } });
  assert.equal((await reset(user.email, old)).status, 403, "A newer code replaces the old one");
  assert.equal((await reset(admin.email, code)).status, 403, "A code is for one account");
  assert.equal((await reset("nobody@example.test", code)).status, 403);
  assert.equal(await me(user.token), 200);
  const both = await Promise.all([reset(user.email, ` ${code} `), reset(user.email, code)]);
  assert.deepEqual(both.map(answer => answer.status).sort(), [200, 403], "A code works once");
  assert.equal(await me(both.find(answer => answer.status === 200)!.data.token), 200);
  assert.equal(await me(user.token), 401);
  assert.equal((await login(user.email)).status, 401);
  assert.equal((await login(user.email, "reset password")).status, 200);

  const expired = (await call("POST", `/admin/users/${user.id}/reset`, { token: admin.token })).data.code;
  await database!.db.query("UPDATE password_resets SET expires_at = NOW()");
  assert.equal((await reset(user.email, expired)).status, 403);
  // The only admin has nobody to ask: the setup key from the server works.
  assert.equal((await reset(user.email, setupKey)).status, 200);
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await reset(user.email, "guess", "198.51.100.20")).status);
  assert.deepEqual([statuses[9], statuses[10]], [403, 429]);
});

test("deleting an account hands over or refuses what it owns", { skip: needsPostgres }, async () => {
  const { db } = database!;
  const leaver = await signup("leaver"), mate = await signup("mate");
  const project = async (user_id: string, slug: string, team_id: string | null = null) => (await db.query(
    "INSERT INTO projects (name, slug, user_id, team_id, deployment_mode) VALUES ($1,$1,$2,$3,'server') RETURNING id", [slug, user_id, team_id])).rows[0].id;
  const database_ = async (user_id: string, name: string, destination: string | null = null) => (await db.query(
    `INSERT INTO databases (user_id,name,engine,version,container_name,volume_name,db_name,username,password,backup_destination_id)
     VALUES ($1,$2,'postgres','16',gen_random_uuid()::text,gen_random_uuid()::text,'app','app','pw',$3) RETURNING id`, [user_id, name, destination])).rows[0].id;
  const storage = async (name: string) => (await db.query(
    "INSERT INTO backup_destinations (user_id,name,kind) VALUES ($1,$2,'local') RETURNING id", [leaver.id, name])).rows[0].id;
  const own = await project(leaver.id, "own");
  const { data: studio } = await call("POST", "/teams", { token: leaver.token, body: { name: "Studio" } });
  const { data: other } = await call("POST", "/teams", { token: mate.token, body: { name: "Other" } });
  await db.query("INSERT INTO team_members VALUES ($1,$2,'admin'),($3,$4,'viewer')", [other.id, leaver.id, studio.id, admin.id]);
  const shared = await project(leaver.id, "shared", other.id);
  const used = await storage("used"), unused = await storage("unused");
  await database_(admin.id, "main");
  const copy = await database_(leaver.id, "main", used);

  const remove = (id: string, query = "", token = admin.token) => call("DELETE", `/admin/users/${id}${query}`, { token });
  assert.equal((await remove(leaver.id, "", mate.token)).status, 403);
  assert.equal((await remove(admin.id)).status, 400);
  assert.equal((await remove(leaver.id, "?transfer=true", setupKey)).status, 400, "The server key is not an account");
  assert.equal((await call("DELETE", `/admin/users/${admin.id}`, { token: setupKey })).status, 409, "The only admin stays");
  const refused = await remove(leaver.id);
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.data.owned, { projects: 2, databases: 1, teams: 1 });
  assert.match(refused.data.error, /2 projects, 1 database, 1 team/);
  assert.equal(await me(leaver.token), 200);

  assert.equal((await remove(leaver.id, "?transfer=true")).status, 204);
  assert.equal(await me(leaver.token), 401);
  const owner = async (table: string, id: string) => (await db.query(`SELECT user_id FROM ${table} WHERE id=$1`, [id])).rows[0]?.user_id;
  assert.equal(await owner("projects", own), admin.id);
  assert.equal(await owner("projects", shared), mate.id, "A team's project goes to the team's owner");
  assert.equal(await owner("databases", copy), admin.id);
  assert.match((await db.query("SELECT name FROM databases WHERE id=$1", [copy])).rows[0].name, /^main-[0-9a-f]{8}$/);
  assert.equal(await owner("backup_destinations", used), admin.id);
  assert.equal(await owner("backup_destinations", unused), undefined);
  assert.deepEqual((await db.query("SELECT user_id, role FROM team_members WHERE team_id=$1", [studio.id])).rows, [{ user_id: admin.id, role: "owner" }]);
  assert.equal((await remove(leaver.id)).status, 404);

  const guest = await signup("guest");
  assert.equal((await remove(guest.id)).status, 204, "An account that owns nothing needs no transfer");
});
