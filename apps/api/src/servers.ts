import type { FastifyInstance } from "fastify";
import { checkServer, db, removeServer, seal, serverKey } from "@runix/db";
import { normalizeCustomDomain } from "@runix/shared/domain";
import { requireAdmin } from "./auth.js";
import { SERVER_UNREACHABLE } from "./delete-project.js";

const params = { type: "object", properties: { id: { type: "string", format: "uuid" } } };
type Input = { name: string; host: string; port?: number; username: string; fingerprint: string; domain: string; https?: boolean; httpPort?: number };

export function registerServers(app: FastifyInstance) {
  app.get("/servers", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    reply.header("Cache-Control", "no-store");
    return (await db.query(`SELECT id, name, host, port, username, fingerprint, public_key, domain, https, http_port,
      docker_version, disk_total, disk_available, checked_at, error,
      (SELECT count(*)::int FROM projects WHERE server_id=servers.id) AS projects
      FROM servers ORDER BY name`)).rows;
  });

  app.post<{ Body: Input }>("/servers", { schema: { body: {
    type: "object", required: ["name", "host", "username", "fingerprint", "domain"], properties: {
      name: { type: "string", minLength: 1, maxLength: 80, pattern: "\\S" },
      host: { type: "string", maxLength: 253, pattern: "^[a-zA-Z0-9:][a-zA-Z0-9.:-]*$" },
      port: { type: "integer", minimum: 1, maximum: 65535 },
      username: { type: "string", pattern: "^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$" },
      fingerprint: { type: "string", pattern: "^SHA256:[a-zA-Z0-9+/]{43}$" },
      domain: { type: "string", maxLength: 253 }, https: { type: "boolean" }, httpPort: { type: "integer", minimum: 1, maximum: 65535 },
    },
  } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { name, host, port = 22, username, fingerprint, https = true, httpPort = 80 } = req.body;
    let domain;
    try { domain = normalizeCustomDomain(req.body.domain, true); }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
    if (domain.length > 189) return reply.code(400).send({ error: "Leave room for a 63-character project slug." });
    const used = await db.query("SELECT 1 FROM domains WHERE hostname LIKE '%.' || $1", [domain]);
    if (used.rowCount) return reply.code(409).send({ error: "Projects already have custom domains under this domain." });
    const key = serverKey();
    const { rows: [row] } = await db.query(
      `INSERT INTO servers (name,host,port,username,fingerprint,domain,https,public_key,private_key,http_port)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id, public_key`,
      [name.trim(), host.toLowerCase(), port, username, fingerprint, domain, https, key.public.trim(), await seal(key.private), https ? 80 : httpPort]);
    if (!row) return reply.code(409).send({ error: "That name, SSH address or domain is already in use." });
    return reply.code(201).send(row);
  });

  app.post<{ Params: { id: string } }>("/servers/:id/check", { schema: { params } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params;
    if (!(await db.query("SELECT 1 FROM servers WHERE id=$1", [id])).rowCount) return reply.code(404).send({ error: "Server not found" });
    try { await checkServer(id); }
    catch (error) { return reply.code(502).send({ error: (error as Error).message }); }
    return { ok: true };
  });

  app.delete<{ Params: { id: string }; Querystring: { force?: boolean } }>("/servers/:id", { schema: { params,
    querystring: { type: "object", properties: { force: { type: "boolean" } } } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params;
    try {
      if (!await removeServer(id, req.query.force)) return reply.code(409).send({ error: "Server missing or still assigned to projects. Delete its projects first." });
    } catch (error) {
      return reply.code(502).send({ error: "Could not remove the remote proxy. " + (error as Error).message, code: SERVER_UNREACHABLE });
    }
    return reply.code(204).send();
  });

  if (process.env.RUNIX_STANDBY === "1") return;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const { rows } = await db.query("SELECT id FROM servers WHERE docker_version IS NOT NULL");
      for (const { id } of rows) await checkServer(id).catch(() => {});
    } catch (error) {
      app.log.warn(error, "Server health checks failed");
    } finally {
      running = false;
    }
  }, 60_000);
  timer.unref();
  app.addHook("onClose", async () => { clearInterval(timer); });
}
