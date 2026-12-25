import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { needsPostgres, testDatabase } from "./database.ts";

const KEY = "ab".repeat(32), OTHER = "cd".repeat(32);
let database: Awaited<ReturnType<typeof testDatabase>>;
let runix: typeof import("@runix/db");
before(async () => {
  delete process.env.RUNIX_SECRET_KEY;
  database = await testDatabase();
  runix = await import("@runix/db");
});
after(() => database?.drop());
afterEach(() => { process.env.RUNIX_SECRET_KEY = KEY; });

const github = { id: 1, slug: "app", name: "App", htmlUrl: "https://github.com/apps/app", clientId: "client",
  clientSecret: "github-client-secret", privateKey: "github-private-key", webhookSecret: "github-webhook-secret" };

test("secrets are encrypted in place and stay readable to Runix", { skip: needsPostgres }, async () => {
  const { db } = database!;
  const one = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows[0];
  // An installation from before encryption: everything is plain text.
  const project = await one(`INSERT INTO projects (name,slug,deployment_mode,env_vars,compose_secret)
    VALUES ('app','app','serverless',$1,'stack-secret') RETURNING id`, [{ TOKEN: "env-secret", EMPTY: "" }]);
  await one("INSERT INTO deployments (project_id,runtime_config) VALUES ($1,$2)", [project.id, { port: 3000, env: { TOKEN: "running-secret" } }]);
  await one("INSERT INTO deployments (project_id,runtime_config) VALUES ($1,$2)", [project.id, { services: ["web"], public: "web" }]);
  await one(`INSERT INTO servers (name,host,port,username,fingerprint,domain,public_key,private_key)
    VALUES ('s','h',22,'u','f','example.test','public','ssh-secret')`);
  const row = await one(`INSERT INTO databases (name,engine,version,container_name,volume_name,db_name,username,password)
    VALUES ('data','postgres','17','c','v','data','runix','database-secret') RETURNING id`);
  await one("INSERT INTO database_links (database_id,project_id,env_var) VALUES ($1,$2,'DATABASE_URL')", [row.id, project.id]);
  await one(`INSERT INTO backup_destinations (name,kind,endpoint,bucket,access_key_id,secret_access_key)
    VALUES ('s3','s3','https://s3.test','b','id','s3-secret')`);
  await runix.saveGithubApp(github);
  await runix.saveSecretSetting("tunnel", { token: "tunnel-secret" });
  const dump = async () => JSON.stringify(await Promise.all(["projects", "deployments", "servers", "databases", "backup_destinations", "settings"]
    .map(async table => (await db.query(`SELECT * FROM ${table}`)).rows)));
  const secrets = ["env-secret", "stack-secret", "running-secret", "ssh-secret", "database-secret", "s3-secret", "tunnel-secret",
    github.clientSecret, github.privateKey, github.webhookSecret];

  assert.equal(await runix.encryptSecrets(), 0, "Nothing happens without a key");
  process.env.RUNIX_SECRET_KEY = KEY;
  assert.equal(await runix.seal("early"), "early", "The worker has not switched encryption on yet");
  const plain = await dump();
  for (const secret of secrets) assert(plain.includes(secret));

  assert.equal(await runix.encryptSecrets(), 8);
  const stored = await dump();
  for (const secret of secrets) assert(!stored.includes(secret), secret + " is still readable");
  assert(stored.includes('"TOKEN"') && stored.includes("github.com/apps/app"), "Names and public details stay readable");
  assert.equal(await runix.encryptSecrets(), 0, "A second run changes nothing");
  assert.equal(await dump(), stored);

  const { env_vars, compose_secret } = await one("SELECT env_vars, compose_secret FROM projects WHERE id=$1", [project.id]);
  assert.deepEqual(await runix.projectEnv(project.id, env_vars),
    { TOKEN: "env-secret", EMPTY: "", DATABASE_URL: "postgresql://runix:database-secret@c:5432/data" });
  assert.equal(runix.unseal(compose_secret), "stack-secret");
  assert.equal(runix.unseal((await one("SELECT private_key FROM servers")).private_key), "ssh-secret");
  assert.deepEqual(await runix.readSecretSetting("tunnel"), { token: "tunnel-secret" });
  assert.deepEqual(await runix.readSecretSetting("github_app"), github);
  assert.deepEqual((await one("SELECT runtime_config FROM deployments WHERE runtime_config ? 'services'")).runtime_config, { services: ["web"], public: "web" });

  // New values are encrypted from now on, each differently.
  const [a, b] = [await runix.seal("same"), await runix.seal("same")];
  assert.match(a, /^enc:v1:/);
  assert.notEqual(a, b);
  assert.equal(runix.unseal(a), "same");
  assert.deepEqual(runix.unsealValues(await runix.sealValues({ A: "ü\n$x", B: "" })), { A: "ü\n$x", B: "" });
});

test("Runix refuses to run without the key its secrets were encrypted with", { skip: needsPostgres }, async () => {
  process.env.RUNIX_SECRET_KEY = KEY;
  const sealed = await runix.seal("value");
  await runix.checkSecretKey();
  delete process.env.RUNIX_SECRET_KEY;
  await assert.rejects(runix.checkSecretKey(), /RUNIX_SECRET_KEY is not set/);
  assert.throws(() => runix.unseal(sealed), /RUNIX_SECRET_KEY is not set/);
  process.env.RUNIX_SECRET_KEY = OTHER;
  await assert.rejects(runix.checkSecretKey(), /not the key/);
  assert.throws(() => runix.unseal(sealed), /could not be decrypted/);
  process.env.RUNIX_SECRET_KEY = "short";
  await assert.rejects(runix.checkSecretKey(), /64 hexadecimal/);
  process.env.RUNIX_SECRET_KEY = KEY;
  const tampered = sealed.slice(0, -6) + (sealed.at(-6) === "A" ? "B" : "A") + sealed.slice(-5);
  assert.throws(() => runix.unseal(tampered), /could not be decrypted/);
  for (const text of ["", "plain", "enc:v1:", "enc:v1:not sealed"]) assert.equal(runix.unseal(text), text);
});
