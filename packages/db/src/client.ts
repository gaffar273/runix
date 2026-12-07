import { Pool } from "pg";

export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DATABASE_POOL_MAX) || 10,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
});

// An idle client can lose its connection (Postgres restart, network blip). Without a
// listener that error crashes the whole process; the pool replaces the client on its own.
db.on("error", (error) => console.error("Postgres pool error:", error.message));
