import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { PassThrough } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { spawn } from "node:child_process";
import {
  db, deleteBackup, ENGINES, execInDatabase, openBackup, redact, setDatabaseRunning, storeBackup, waitForDatabase,
  type DatabaseRow, type Destination, type Engine,
} from "@runix/db";

/**
 * Database backups and restores, run by the worker. The API queues them (database_backups /
 * database_restores rows with status 'queued') and the worker queues scheduled backups itself.
 * Dumps run inside the database container with `docker exec`, reading the credentials from the
 * container's own environment, so no password is ever on a command line or in a log.
 */

const TMP = path.resolve("tmp", "backups");
const POLL_MS = 5_000;
const HEARTBEAT_MS = 10_000;
const JOB_TIMEOUT_MS = (Number(process.env.RUNIX_BACKUP_TIMEOUT_SEC) || 6 * 3600) * 1000;
const STALE = "2 minutes";

/** File extension per engine. Postgres' custom format is compressed already; the rest are gzipped here. */
const FORMAT: Record<Engine, { ext: string; gzip: boolean }> = {
  postgres: { ext: "dump", gzip: false },
  mysql: { ext: "sql.gz", gzip: true },
  mariadb: { ext: "sql.gz", gzip: true },
  redis: { ext: "rdb.gz", gzip: true },
  mongodb: { ext: "archive.gz", gzip: true },
};

/** mongodump/mongorestore read the password from a config file instead of their arguments. */
const mongoCredentials = `umask 077; printf 'password: "%s"\\n' "$MONGO_INITDB_ROOT_PASSWORD" > /tmp/runix-mongo.yml; ` +
  "trap 'rm -f /tmp/runix-mongo.yml' EXIT; ";
const mongoAuth = `--config /tmp/runix-mongo.yml --username "$MONGO_INITDB_ROOT_USERNAME" --authenticationDatabase admin`;

/** Prints a dump of the database's application data to stdout. */
const DUMP: Record<Engine, string> = {
  postgres: `exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-acl`,
  mysql: `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction --routines --triggers --events ` +
    `--no-tablespaces "$MYSQL_DATABASE"`,
  mariadb: `MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb-dump -uroot --single-transaction --routines --triggers --events ` +
    `"$MARIADB_DATABASE"`,
  redis: `set -e; trap 'rm -f /tmp/runix-backup.rdb' EXIT; ` +
    `REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -h 127.0.0.1 --rdb /tmp/runix-backup.rdb >/dev/null; cat /tmp/runix-backup.rdb`,
  mongodb: mongoCredentials + `mongodump --quiet --archive ${mongoAuth} --db "$MONGO_INITDB_DATABASE"`,
};

/**
 * Replaces the database's data with the dump on stdin. RUNIX_SOURCE_DB names the database the
 * dump came from (MongoDB archives are namespaced by it). Redis is restored separately.
 */
const RESTORE: Record<Exclude<Engine, "redis">, string> = {
  // Converted to SQL first: a damaged or too-new archive fails here, before anything is dropped.
  // Then one transaction drops the old tables and loads the backup, so a failure changes nothing.
  postgres: `set -e; umask 077; trap 'rm -f /tmp/runix-restore.sql' EXIT; ` +
    `pg_restore --no-owner --no-acl -f /tmp/runix-restore.sql; ` +
    `{ printf 'DROP SCHEMA IF EXISTS public CASCADE;\\nCREATE SCHEMA public;\\n'; ` +
    `grep -v -E '^(CREATE SCHEMA public;|COMMENT ON SCHEMA public )' /tmp/runix-restore.sql; } | ` +
    `psql -q -v ON_ERROR_STOP=1 --single-transaction -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null`,
  mysql: `set -e; export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; ` +
    `mysql -uroot -e "DROP DATABASE IF EXISTS \\\`$MYSQL_DATABASE\\\`; CREATE DATABASE \\\`$MYSQL_DATABASE\\\`"; ` +
    `mysql -uroot "$MYSQL_DATABASE"`,
  mariadb: `set -e; export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"; ` +
    `mariadb -uroot -e "DROP DATABASE IF EXISTS \\\`$MARIADB_DATABASE\\\`; CREATE DATABASE \\\`$MARIADB_DATABASE\\\`"; ` +
    `mariadb -uroot "$MARIADB_DATABASE"`,
  mongodb: mongoCredentials + `set -e; ` +
    `mongosh --quiet --nodb --eval 'connect("mongodb://" + encodeURIComponent(process.env.MONGO_INITDB_ROOT_USERNAME) + ":" + ` +
    `encodeURIComponent(process.env.MONGO_INITDB_ROOT_PASSWORD) + "@127.0.0.1:27017/admin")` +
    `.getSiblingDB(process.env.MONGO_INITDB_DATABASE).dropDatabase()' >/dev/null; ` +
    `mongorestore --quiet --archive --drop ${mongoAuth} --nsFrom "$RUNIX_SOURCE_DB.*" --nsTo "$MONGO_INITDB_DATABASE.*"`,
};

type BackupRow = {
  id: string; database_id: string; destination_id: string | null; engine: Engine; source_db_name: string;
  trigger: "manual" | "scheduled"; location: string | null; created_at: Date;
};

async function loadDatabase(id: string) {
  const { rows: [row] } = await db.query<DatabaseRow>("SELECT * FROM databases WHERE id = $1", [id]);
  if (!row) throw new Error("The database was deleted");
  return row;
}

async function loadDestination(id: string | null) {
  const { rows: [row] } = id ? await db.query<Destination>("SELECT * FROM backup_destinations WHERE id = $1", [id]) : { rows: [] };
  if (!row) throw new Error("The backup destination was deleted");
  return row;
}

const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

async function runBackup(backup: BackupRow) {
  const database = await loadDatabase(backup.database_id);
  const destination = await loadDestination(backup.destination_id);
  const format = FORMAT[database.engine];
  await mkdir(TMP, { recursive: true, mode: 0o700 });
  const file = path.join(TMP, `${backup.id}.${format.ext}`);
  try {
    const output = createWriteStream(file, { mode: 0o600 });
    const stream = new PassThrough();
    const written = format.gzip ? pipeline(stream, createGzip(), output) : pipeline(stream, output);
    await execInDatabase(database, DUMP[database.engine], { stdout: stream, timeoutMs: JOB_TIMEOUT_MS })
      .finally(() => stream.end());
    await written;
    const { size } = await stat(file);
    if (!size) throw new Error("The dump was empty");
    const key = `${database.name}-${database.id.slice(0, 8)}/${stamp(backup.created_at)}-${backup.id.slice(0, 8)}.${format.ext}`;
    const location = await storeBackup(destination, key, file);
    await db.query(
      `UPDATE database_backups SET status = 'succeeded', location = $2, size_bytes = $3, finished_at = NOW(), updated_at = NOW()
       WHERE id = $1`, [backup.id, location, size]);
    console.log(`Backed up database ${database.name} (${size} bytes) to ${destination.kind}`);
  } finally {
    await rm(file, { force: true });
  }
  if (backup.trigger === "scheduled") await pruneScheduled(database.id).catch(error => console.error("Backup pruning failed:", error.message));
}

/** Keeps the newest `backup_keep` scheduled backups; manual backups stay until deleted. */
async function pruneScheduled(databaseId: string) {
  const { rows } = await db.query(
    `SELECT b.id, b.destination_id, b.location FROM database_backups b JOIN databases d ON d.id = b.database_id
     WHERE b.database_id = $1 AND b.trigger = 'scheduled' AND b.status = 'succeeded'
     ORDER BY b.created_at DESC OFFSET (SELECT backup_keep FROM databases WHERE id = $1)`, [databaseId]);
  for (const row of rows) {
    const destination = await loadDestination(row.destination_id).catch(() => null);
    if (destination && row.location) await deleteBackup(destination, row.location);
    await db.query("DELETE FROM database_backups WHERE id = $1", [row.id]);
  }
}

/** Streams a stored backup into a local file, decompressed, so a broken download changes nothing. */
async function download(backup: BackupRow, destination: Destination, file: string) {
  if (!backup.location) throw new Error("The backup has no stored file");
  const source = await openBackup(destination, backup.location);
  const output = createWriteStream(file, { mode: 0o600 });
  if (FORMAT[backup.engine].gzip) await pipeline(source, createGunzip(), output);
  else await pipeline(source, output);
}

/**
 * Loads the snapshot on stdin into the Redis volume at /data. With its append-only file on (as
 * Runix runs it), Redis ignores a bare dump.rdb at start, so a temporary server loads the snapshot
 * and writes the append-only files itself. A damaged snapshot makes that server exit: nothing is
 * reported as restored.
 */
const REDIS_LOAD = `set -e
rm -rf /data/appendonlydir /data/appendonly.aof /data/dump.rdb
cat > /data/dump.rdb
redis-server --dir /data --appendonly no --port 0 --unixsocket /tmp/runix-restore.sock --daemonize yes \\
  --pidfile /tmp/runix-restore.pid --logfile /tmp/runix-restore.log >/dev/null
cli() { redis-cli -s /tmp/runix-restore.sock "$@" 2>/dev/null; }
fail() { echo "$1" >&2; tail -n 5 /tmp/runix-restore.log >&2 2>/dev/null || true; exit 1; }
i=0
until [ "$(cli ping)" = PONG ]; do
  i=$((i + 1))
  if [ $i -gt 5 ] && ! kill -0 "$(cat /tmp/runix-restore.pid 2>/dev/null)" 2>/dev/null; then fail "Redis could not load the snapshot"; fi
  [ $i -lt 3600 ] || fail "Redis did not finish loading the snapshot"
  sleep 1
done
cli config set appendonly yes >/dev/null
i=0
until cli info persistence | grep -q "aof_enabled:1" && cli info persistence | grep -q "aof_rewrite_in_progress:0" \\
    && cli info persistence | grep -q "aof_rewrite_scheduled:0"; do
  i=$((i + 1)); [ $i -lt 3600 ] || fail "Redis did not finish writing its append-only file"
  sleep 1
done
cli info persistence | grep -q "aof_last_bgrewrite_status:ok" || fail "Redis could not write its append-only file"
cli shutdown nosave || true
chown -R redis:redis /data`;

/** Redis keeps its data in files: replace them while the server is stopped. */
async function restoreRedis(database: DatabaseRow, file: string) {
  const image = ENGINES.redis.image(database.version);
  await setDatabaseRunning(database, false);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("docker", ["run", "--rm", "-i", "--network", "none", "-v", `${database.volume_name}:/data`,
        "--entrypoint", "sh", image, "-c", REDIS_LOAD], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
      let stderr = "";
      child.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve() : reject(new Error(stderr.trim() || `exited with code ${code}`)));
      child.stdin!.on("error", () => {});
      createReadStream(file).pipe(child.stdin!);
    });
  } finally {
    await setDatabaseRunning(database, true);
  }
  await waitForDatabase(database);
}

async function runRestore(restore: { id: string; database_id: string; backup_id: string | null }) {
  const database = await loadDatabase(restore.database_id);
  const { rows: [backup] } = restore.backup_id
    ? await db.query<BackupRow>("SELECT * FROM database_backups WHERE id = $1 AND status = 'succeeded'", [restore.backup_id])
    : { rows: [] };
  if (!backup) throw new Error("The backup no longer exists");
  if (backup.engine !== database.engine) throw new Error(`A ${backup.engine} backup cannot be restored into ${database.engine}`);
  const destination = await loadDestination(backup.destination_id);
  await mkdir(TMP, { recursive: true, mode: 0o700 });
  const file = path.join(TMP, `restore-${restore.id}`);
  try {
    await download(backup, destination, file);
    if (database.engine === "redis") {
      await restoreRedis(database, file);
    } else {
      await execInDatabase(database, RESTORE[database.engine], {
        stdin: createReadStream(file), env: { RUNIX_SOURCE_DB: backup.source_db_name }, timeoutMs: JOB_TIMEOUT_MS,
      });
    }
    console.log(`Restored database ${database.name} from backup ${backup.id}`);
  } finally {
    await rm(file, { force: true });
  }
}

/** Claims the oldest queued row of a job table (several workers can run this at once). */
async function claim(table: "database_backups" | "database_restores") {
  const { rows: [row] } = await db.query(
    `UPDATE ${table} SET status = 'running', started_at = NOW(), updated_at = NOW()
     WHERE id = (SELECT id FROM ${table} WHERE status = 'queued' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING *`);
  return row;
}

async function runJob(table: "database_backups" | "database_restores", row: { id: string; database_id: string },
  work: () => Promise<void>) {
  const heartbeat = setInterval(() => {
    db.query(`UPDATE ${table} SET updated_at = NOW() WHERE id = $1`, [row.id]).catch(() => {});
  }, HEARTBEAT_MS);
  try {
    await work();
    if (table === "database_restores") {
      await db.query("UPDATE database_restores SET status = 'succeeded', finished_at = NOW(), updated_at = NOW() WHERE id = $1", [row.id]);
    }
  } catch (error) {
    const database = await db.query("SELECT password FROM databases WHERE id = $1", [row.database_id]).then(r => r.rows[0], () => null);
    const message = redact((error as Error).message || "Unknown error", { password: database?.password ?? "" }).slice(0, 2000);
    console.error(`${table === "database_backups" ? "Backup" : "Restore"} ${row.id} failed:`, message);
    await db.query(`UPDATE ${table} SET status = 'failed', error_message = $2, finished_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [row.id, message]);
  } finally {
    clearInterval(heartbeat);
  }
}

async function tick() {
  // Jobs whose worker died: nobody is running them any more.
  for (const table of ["database_backups", "database_restores"]) {
    await db.query(
      `UPDATE ${table} SET status = 'failed', finished_at = NOW(), updated_at = NOW(),
              error_message = 'The worker stopped while this was running (crash or restart). Start it again.'
       WHERE status = 'running' AND updated_at < NOW() - INTERVAL '${STALE}'`);
  }
  // Scheduled backups that are due: move the schedule on first, so a slow backup is not queued twice.
  const due = await db.query(
    `UPDATE databases SET next_backup_at = NOW() + make_interval(hours => backup_interval_hours)
     WHERE backup_interval_hours > 0 AND backup_destination_id IS NOT NULL AND next_backup_at <= NOW()
     RETURNING id, backup_destination_id, engine, version, db_name`);
  for (const row of due.rows) {
    await db.query(
      `INSERT INTO database_backups (database_id, destination_id, engine, version, source_db_name, trigger)
       VALUES ($1, $2, $3, $4, $5, 'scheduled')`, [row.id, row.backup_destination_id, row.engine, row.version, row.db_name]);
  }
  // Restores first: someone is waiting for them, and they must not race a backup of the same data.
  let restore;
  while ((restore = await claim("database_restores"))) {
    const job = restore;
    await runJob("database_restores", job, () => runRestore(job));
  }
  let backup;
  while ((backup = await claim("database_backups"))) {
    const job = backup as BackupRow;
    await runJob("database_backups", job, () => runBackup(job));
  }
}

export function startDatabaseJobs() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await tick(); }
    catch (error) { console.error("Database jobs:", (error as Error).message); }
    finally { running = false; }
  };
  run();
  setInterval(run, POLL_MS).unref();
}
