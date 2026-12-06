import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";

const digest = (key: string) => createHash("sha256").update(key).digest();
const metadata = "id, name, prefix, created_at, last_used_at";

export function registerAuth(app: FastifyInstance) {
  const root = process.env.RUNIX_API_KEY && digest(process.env.RUNIX_API_KEY);
  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if ((req.method === "GET" && route === "/health") ||
        (req.method === "POST" && route === "/webhooks/github")) return;

    const header = req.headers.authorization;
    let token = header && /^Bearer ([^\s]+)$/i.exec(header)?.[1];
    if (!token && req.method === "GET" && route === "/deployments/:id/runtime-logs") {
      const { token: queryToken } = req.query as { token?: unknown };
      if (typeof queryToken === "string") token = queryToken;
    }
    if (token) {
      const hash = digest(token);
      if (root && timingSafeEqual(root, hash)) return;
      const used = await db.query("UPDATE api_keys SET last_used_at = NOW() WHERE key_hash = $1", [hash.toString("hex")]);
      if (used.rowCount) return;
    }
    return reply.header("WWW-Authenticate", "Bearer").code(401).send({ error: "A valid API key is required" });
  });

  app.get("/api-keys", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    return (await db.query(`SELECT ${metadata} FROM api_keys ORDER BY created_at DESC, id`)).rows;
  });
  app.post<{ Body: { name: string } }>("/api-keys", {
    schema: { body: { type: "object", required: ["name"], properties: {
      name: { type: "string", pattern: "\\S", maxLength: 160 }
    } } }
  }, async (req, reply) => {
    const key = "runix_" + randomBytes(32).toString("base64url");
    const result = await db.query(
      `INSERT INTO api_keys (name, key_hash, prefix) VALUES ($1, $2, $3) RETURNING ${metadata}`,
      [req.body.name.trim(), digest(key).toString("hex"), key.slice(0, 14)]
    );
    return reply.header("Cache-Control", "no-store").code(201).send({ ...result.rows[0], key });
  });
  app.delete<{ Params: { id: string } }>("/api-keys/:id", {
    schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } }
  }, async (req, reply) => {
    const removed = await db.query("DELETE FROM api_keys WHERE id = $1", [req.params.id]);
    if (!removed.rowCount) return reply.code(404).send({ error: "API key not found" });
    return reply.code(204).send();
  });
}
