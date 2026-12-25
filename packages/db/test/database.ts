import { randomUUID } from "node:crypto";
import pg from "pg";

// The apps are not ES modules, so a test can load a second copy of @runix/db with its own pool.
const pools = new Set<pg.Pool>();
const { connect } = pg.Pool.prototype;
pg.Pool.prototype.connect = function (this: pg.Pool, ...args: any[]) {
  pools.add(this);
  return (connect as any).apply(this, args);
};

async function onServer(url: string, work: (admin: pg.Client) => Promise<unknown>) {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try { await work(admin); } finally { await admin.end(); }
}

/**
 * A fresh, migrated database on the server in DATABASE_URL, for tests that need real SQL.
 * Import modules that use @runix/db only after calling this: they connect to the test database.
 */
export async function testDatabase() {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  const name = "runix_test_" + randomUUID().replaceAll("-", "");
  await onServer(url, admin => admin.query(`CREATE DATABASE ${name}`));
  const target = new URL(url);
  target.pathname = "/" + name;
  process.env.DATABASE_URL = target.href;
  const { db, migrate } = await import("@runix/db");
  await migrate(() => {});
  return { db, async drop() {
    await Promise.all([...pools].map(pool => pool.end()));
    // Postgres itself waits a few seconds for connections that are still closing.
    await onServer(url, admin => admin.query(`DROP DATABASE ${name}`));
  } };
}

export const needsPostgres = process.env.DATABASE_URL ? false : "set DATABASE_URL to a Postgres server";
