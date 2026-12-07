import type { RedisClient } from "./redis.js";

export const DEPLOY_STREAM = "runix:deployments";

export async function enqueueDeployment(client: RedisClient, deploymentId: string) {
  // Keep the stream bounded; deployments themselves live in Postgres.
  await client.xAdd(DEPLOY_STREAM, "*", { deploymentId }, { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: 10_000 } });
}
