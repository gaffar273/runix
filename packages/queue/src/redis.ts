import { createClient } from "redis";

export const createRedisClient = () => {
  const client = createClient({
    url: process.env.REDIS_URL,
    socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 5000) },
  });
  // node-redis emits "error" on every failed reconnect. Unhandled, it would crash the process.
  let lastLogged = 0;
  client.on("error", (error) => {
    if (Date.now() - lastLogged < 10_000) return;
    lastLogged = Date.now();
    console.error("Redis error:", error.message);
  });
  return client;
};

export type RedisClient = ReturnType<typeof createRedisClient>;
