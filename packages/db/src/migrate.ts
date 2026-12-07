import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { db } from "./client.js";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
// Any constant works: it only has to be the same for every Runix process.
const LOCK_ID = 7_406_281_934;

/**
 * Applies every migration in packages/db/migrations that has not run yet, in filename order.
 * An advisory lock lets the API and worker call this at startup at the same time.
 * Migrations must be idempotent: older installs ran them by hand before this table existed.
 */
export async function migrate(log: (message: string) => void = console.log) {
  const client = await db.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const applied = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map(row => row.name));
    const files = (await readdir(MIGRATIONS_DIR)).filter(name => name.endsWith(".sql")).sort();
    for (const name of files) {
      if (applied.has(name)) continue;
      log(`Applying migration ${name}`);
      try {
        await client.query(await readFile(MIGRATIONS_DIR + name, "utf8"));
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Migration ${name} failed: ${(error as Error).message}`);
      }
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    client.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrate().then(() => db.end(), async (error) => {
    console.error(error.message);
    await db.end();
    process.exitCode = 1;
  });
}
