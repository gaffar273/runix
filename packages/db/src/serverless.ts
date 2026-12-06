import type { PoolClient } from "pg";
import { db } from "./client.js";

// Serialize lifecycle changes with each other and with worker activation of a new deployment.
export async function withServerlessProject<T>(slug: string, action: (client: PoolClient, projectId: string) => Promise<T>) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const project = await client.query(
      "SELECT id FROM projects WHERE slug = $1 AND deployment_mode = 'serverless' FOR UPDATE", [slug]
    );
    const result = project.rowCount ? await action(client, project.rows[0].id) : null;
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
