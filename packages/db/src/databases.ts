import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { dockerEnv, dockerError, instanceId } from "@runix/shared/container";
import { connectNetwork, ensureNetwork, networksOf, type Owner } from "@runix/shared/network";
import { db } from "./client.js";
import { unseal, unsealValues } from "./secrets.js";

/**
 * One-click databases: each is a container on its owner's network, and on the networks of linked
 * projects of others (so linked apps reach it by name), with a named volume for its data. Both carry this install's label (runix.instance) and
 * runix.system=database, never runix.managed, so the janitor's orphan sweep leaves them alone.
 * Credentials reach containers through the Docker CLI's environment, never its arguments.
 */

const docker = promisify(execFile);

export type Engine = "postgres" | "mysql" | "mariadb" | "redis" | "mongodb";
export type DatabaseRow = {
  id: string; user_id: string | null; name: string; engine: Engine; version: string;
  container_name: string; volume_name: string; db_name: string; username: string; password: string;
  memory_limit_mb: number; public: boolean; public_port: number | null;
};

/** A row of the databases table with its password in plain text, for the functions below. */
export function openDatabase<T extends { password: string }>(row: T): T {
  return { ...row, password: unseal(row.password) };
}

type EngineSpec = {
  label: string;
  versions: string[];
  image: (version: string) => string;
  port: number;
  dataDir: (version: string) => string;
  envVar: string;
  env: (db: DatabaseRow) => Record<string, string>;
  /** Overrides the image's command; runs through `sh -c` with the image's entrypoint after it. */
  command?: { entrypoint: string; args: string[] };
  url: (db: DatabaseRow, host: string, port: number) => string;
  /** Exits 0 once the server accepts authenticated connections over TCP. */
  ready: string;
};

const enc = encodeURIComponent;

/** Reads the root/admin credentials from the container's own environment. */
const mongoConnect = `connect("mongodb://" + encodeURIComponent(process.env.MONGO_INITDB_ROOT_USERNAME) + ":" +
  encodeURIComponent(process.env.MONGO_INITDB_ROOT_PASSWORD) + "@127.0.0.1:27017/admin")`;

export const ENGINES: Record<Engine, EngineSpec> = {
  postgres: {
    label: "PostgreSQL",
    versions: ["17", "16", "18"],
    image: version => `postgres:${version}-alpine`,
    port: 5432,
    // From 18 on, the image keeps its data in a versioned folder below /var/lib/postgresql.
    dataDir: version => Number(version) >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data",
    envVar: "DATABASE_URL",
    env: d => ({ POSTGRES_USER: d.username, POSTGRES_PASSWORD: d.password, POSTGRES_DB: d.db_name }),
    url: (d, host, port) => `postgresql://${enc(d.username)}:${enc(d.password)}@${host}:${port}/${enc(d.db_name)}`,
    // The image's first-start initialisation listens on the socket only, so TCP means "ready".
    ready: `pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"`,
  },
  mysql: {
    label: "MySQL",
    versions: ["8.4"],
    image: version => `mysql:${version}`,
    port: 3306,
    dataDir: () => "/var/lib/mysql",
    envVar: "DATABASE_URL",
    env: d => ({ MYSQL_ROOT_PASSWORD: d.password, MYSQL_DATABASE: d.db_name, MYSQL_USER: d.username, MYSQL_PASSWORD: d.password }),
    url: (d, host, port) => `mysql://${enc(d.username)}:${enc(d.password)}@${host}:${port}/${enc(d.db_name)}`,
    ready: `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -h 127.0.0.1 -uroot -e "SELECT 1" >/dev/null 2>&1`,
  },
  mariadb: {
    label: "MariaDB",
    versions: ["11.4", "10.11"],
    image: version => `mariadb:${version}`,
    port: 3306,
    dataDir: () => "/var/lib/mysql",
    envVar: "DATABASE_URL",
    env: d => ({ MARIADB_ROOT_PASSWORD: d.password, MARIADB_DATABASE: d.db_name, MARIADB_USER: d.username, MARIADB_PASSWORD: d.password }),
    url: (d, host, port) => `mysql://${enc(d.username)}:${enc(d.password)}@${host}:${port}/${enc(d.db_name)}`,
    ready: `MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -h 127.0.0.1 -uroot -e "SELECT 1" >/dev/null 2>&1`,
  },
  redis: {
    label: "Redis",
    versions: ["7", "8"],
    image: version => `redis:${version}-alpine`,
    port: 6379,
    dataDir: () => "/data",
    envVar: "REDIS_URL",
    env: d => ({ REDIS_PASSWORD: d.password }),
    // The password goes into a config file, not redis-server's arguments (visible in `ps` on the host).
    // The file sits in a folder of its own: a restart must be able to write it again, which the
    // kernel refuses for another user's file in a sticky folder such as /tmp.
    command: { entrypoint: "sh", args: ["-c",
      'set -e; umask 077; mkdir -p /run/runix; printf "requirepass %s\\n" "$REDIS_PASSWORD" > /run/runix/redis.conf; ' +
      "chown -R redis /run/runix; exec docker-entrypoint.sh redis-server /run/runix/redis.conf --appendonly yes"] },
    url: (d, host, port) => `redis://default:${enc(d.password)}@${host}:${port}`,
    ready: `REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -h 127.0.0.1 ping 2>/dev/null | grep -q PONG`,
  },
  mongodb: {
    label: "MongoDB",
    versions: ["8.0", "7.0"],
    image: version => `mongo:${version}`,
    port: 27017,
    dataDir: () => "/data/db",
    envVar: "MONGODB_URL",
    env: d => ({ MONGO_INITDB_ROOT_USERNAME: d.username, MONGO_INITDB_ROOT_PASSWORD: d.password, MONGO_INITDB_DATABASE: d.db_name }),
    url: (d, host, port) => `mongodb://${enc(d.username)}:${enc(d.password)}@${host}:${port}/${enc(d.db_name)}?authSource=admin`,
    ready: `mongosh --quiet --nodb --eval '${mongoConnect}.runCommand({ ping: 1 }).ok || quit(1)' >/dev/null 2>&1`,
  },
};

export const isEngine = (value: string): value is Engine => Object.hasOwn(ENGINES, value);

/** The Docker names of a new database: the instance prefix keeps two installs on one Docker apart. */
export function databaseNames(id: string) {
  const name = `runix-db-${instanceId().slice(0, 8)}-${id.slice(0, 8)}`;
  return { container: name, volume: `${name}-data` };
}

/** What a linked app reads: the database's address on their common network. */
export function internalUrl(d: DatabaseRow) {
  return ENGINES[d.engine].url(d, d.container_name, ENGINES[d.engine].port);
}

/** The address from outside, when the database has a public port. */
export function publicUrl(d: DatabaseRow, host: string) {
  return d.public && d.public_port ? ENGINES[d.engine].url(d, host, d.public_port) : null;
}

/** Never let a password reach a log or an API error. */
export function redact(text: string, d: Pick<DatabaseRow, "password">) {
  return d.password ? text.split(d.password).join("***").split(encodeURIComponent(d.password)).join("***") : text;
}

/**
 * The connection URLs of the databases linked to a project, by variable name. Merged over the
 * project's own variables wherever an app container starts (build, rollback, serverless wake).
 */
export async function linkedDatabaseEnv(projectId: string, client: Pick<PoolClient, "query"> = db) {
  const { rows } = await client.query(
    `SELECT l.env_var, d.* FROM database_links l JOIN databases d ON d.id = l.database_id WHERE l.project_id = $1`, [projectId]);
  return Object.fromEntries(rows.map(row => [row.env_var as string, internalUrl(openDatabase(row as DatabaseRow))]));
}

/** A project's runtime environment: its own variables (as stored), then its linked databases. */
export async function projectEnv(projectId: string, envVars: Record<string, string> | null,
  client: Pick<PoolClient, "query"> = db) {
  return { ...unsealValues(envVars), ...await linkedDatabaseEnv(projectId, client) };
}

/**
 * Puts the databases linked to a project on its network, before its containers start. A database
 * may belong to someone else (a member of the project's team), or date from before owners had
 * their own networks.
 */
export async function connectLinkedDatabases(project: Owner & { id: string }, client: Pick<PoolClient, "query"> = db) {
  const { rows } = await client.query(
    "SELECT d.name, d.container_name FROM database_links l JOIN databases d ON d.id = l.database_id WHERE l.project_id = $1", [project.id]);
  if (!rows.length) return;
  const network = await ensureNetwork(project);
  for (const { name, container_name } of rows) {
    await connectNetwork(network, container_name).catch(error =>
      console.warn(`Could not connect the database ${name} to a linked project: ${dockerError(error) || error.message}`));
  }
}

/** The networks of the projects a database is linked to, and those their containers still run on. */
async function linkedNetworks(databaseId: string) {
  const { rows } = await db.query(
    `SELECT p.user_id, p.team_id, d.container_name FROM database_links l JOIN projects p ON p.id = l.project_id
     LEFT JOIN deployments d ON d.id = p.active_deployment_id WHERE l.database_id = $1`, [databaseId]);
  const networks = new Set<string>();
  for (const row of rows) {
    networks.add(await ensureNetwork(row));
    if (row.container_name) for (const name of await networksOf(row.container_name)) networks.add(name);
  }
  return networks;
}

/** Runs a script in the database container through `sh -c`; stdin/stdout can be streamed. */
export function execInDatabase(d: DatabaseRow, script: string, options: {
  stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream; env?: Record<string, string>; timeoutMs?: number;
} = {}) {
  return new Promise<void>((resolve, reject) => {
    const passed = dockerEnv(options.env ?? {});
    const child = spawn("docker", ["exec", ...(options.stdin ? ["-i"] : []), ...passed.args, d.container_name, "sh", "-c", script],
      { env: passed.env, windowsHide: true, stdio: [options.stdin ? "pipe" : "ignore", options.stdout ? "pipe" : "ignore", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
    let failed: Error | null = null;
    if (options.stdout) child.stdout!.pipe(options.stdout, { end: false });
    if (options.stdin) {
      options.stdin.on("error", error => { failed ??= error; child.kill("SIGTERM"); });
      child.stdin!.on("error", () => {});
      options.stdin.pipe(child.stdin!);
    }
    const timer = options.timeoutMs ? setTimeout(() => {
      failed ??= new Error(`Timed out after ${Math.round(options.timeoutMs! / 60_000)} minutes`);
      child.kill("SIGTERM");
    }, options.timeoutMs) : null;
    child.on("error", error => { if (timer) clearTimeout(timer); reject(error); });
    child.on("close", code => {
      if (timer) clearTimeout(timer);
      if (failed) return reject(failed);
      if (code === 0) return resolve();
      const message = stderr.trim().split("\n").filter(line => !/^\s*$/.test(line)).slice(-6).join("\n");
      reject(new Error(redact(message || `exited with code ${code}`, d)));
    });
  });
}

export async function databaseState(d: Pick<DatabaseRow, "container_name">) {
  try {
    const { stdout } = await docker("docker", ["container", "inspect", "-f", "{{.State.Status}} {{.State.Health}}", d.container_name]);
    return stdout.trim().split(" ")[0];
  } catch {
    return "missing";
  }
}

async function waitUntilReady(d: DatabaseRow, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let streak = 0;
  while (Date.now() < deadline) {
    const state = await databaseState(d);
    if (state === "exited" || state === "dead" || state === "missing") {
      const { stdout, stderr } = await docker("docker", ["logs", "--tail", "15", d.container_name]).catch(() => ({ stdout: "", stderr: "" }));
      throw new Error(redact(`The database container stopped while starting.\n${(stdout + stderr).trim()}`, d));
    }
    const ok = await execInDatabase(d, ENGINES[d.engine].ready, { timeoutMs: 20_000 }).then(() => true, () => false);
    // Images run a temporary server while they initialise; two answers in a row mean the real one.
    streak = ok ? streak + 1 : 0;
    if (streak >= 2) return;
    await delay(ok ? 2000 : 1500);
  }
  throw new Error(`The database did not accept connections within ${Math.round(timeoutMs / 1000)}s`);
}

export function ownLabels(d: Pick<DatabaseRow, "id">) {
  return { "runix.system": "database", "runix.instance": instanceId(), "runix.database": d.id };
}

/**
 * (Re)creates the database container on its existing volume: used to provision, to restart and to
 * open or close the public port. The data lives in the volume and survives.
 */
export async function startDatabaseContainer(d: DatabaseRow, log: (message: string) => void = () => {}) {
  const spec = ENGINES[d.engine];
  const image = spec.image(d.version);
  const network = await ensureNetwork(d);
  const labels = Object.entries(ownLabels(d)).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
  // Pulling first keeps "docker run" quick and its errors about the run itself.
  const present = await docker("docker", ["image", "inspect", image]).then(() => true, () => false);
  if (!present) {
    log(`Pulling ${image}...`);
    await docker("docker", ["pull", "--quiet", image], { timeout: 15 * 60_000 }).catch(error => {
      throw new Error(`Could not pull ${image}: ${dockerError(error) || error.message}`);
    });
  }
  await docker("docker", ["volume", "create", ...labels, d.volume_name]);
  await docker("docker", ["stop", "--time", "30", d.container_name]).catch(() => {});
  await docker("docker", ["rm", "-f", d.container_name]).catch(() => {});
  const env = dockerEnv(spec.env(d));
  // Public: the saved host port, or one Docker picks (saved below, so it stays the same).
  const ports = d.public ? ["-p", d.public_port ? `${d.public_port}:${spec.port}` : String(spec.port)] : [];
  try {
    await docker("docker", ["create", "--name", d.container_name, "--restart", "unless-stopped",
      "--network", network, `--memory=${d.memory_limit_mb}m`, "--security-opt=no-new-privileges",
      "--log-driver=json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
      ...labels, "-v", `${d.volume_name}:${spec.dataDir(d.version)}`, ...ports, ...env.args,
      ...(spec.command ? ["--entrypoint", spec.command.entrypoint, image, ...spec.command.args] : [image])],
    { env: env.env });
    for (const name of await linkedNetworks(d.id)) if (name !== network) await connectNetwork(name, d.container_name);
    await docker("docker", ["start", d.container_name]);
  } catch (error) {
    const stderr = dockerError(error);
    // A failed start leaves a created container behind; it would block the next attempt's name.
    await docker("docker", ["rm", "-f", d.container_name]).catch(() => {});
    throw new Error(redact(`Docker could not start the database${stderr ? `: ${stderr}` : ""}`, d));
  }
  if (d.public && !d.public_port) {
    const { stdout } = await docker("docker", ["port", d.container_name, String(spec.port)]);
    const port = Number(stdout.trim().split("\n")[0].split(":").pop());
    if (Number.isInteger(port)) {
      await db.query("UPDATE databases SET public_port = $2 WHERE id = $1", [d.id, port]);
      d.public_port = port;
    }
  }
  log("Waiting for the database to accept connections...");
  await waitUntilReady(d);
}

/** Removes the container and, with `volume`, its data. */
export async function removeDatabaseContainer(d: Pick<DatabaseRow, "container_name" | "volume_name">, volume: boolean) {
  await docker("docker", ["stop", "--time", "30", d.container_name]).catch(() => {});
  await docker("docker", ["rm", "-f", d.container_name]).catch(() => {});
  if (volume) await docker("docker", ["volume", "rm", "-f", d.volume_name]).catch(() => {});
}

/** Stops and starts the container (same container, same volume): used around a Redis restore. */
export async function setDatabaseRunning(d: Pick<DatabaseRow, "container_name">, running: boolean) {
  await docker("docker", running ? ["start", d.container_name] : ["stop", "--time", "30", d.container_name]);
}

export { waitUntilReady as waitForDatabase };
