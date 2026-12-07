import { Resolver } from "node:dns/promises";
import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";
import type { createRedisClient } from "@runix/queue";
import { baseDomain, domainKey, normalizeCustomDomain, projectSlug } from "@runix/shared/domain";

const uuidParams = { type: "object", properties: { id: { type: "string", format: "uuid" } } };

type DnsStatus = { status: "ok" | "elsewhere" | "missing" | "unknown"; addresses: string[] };

async function addresses(resolver: Resolver, hostname: string) {
  // resolve4/resolve6 follow CNAMEs, so a CNAME to the app URL ends at the server's addresses too.
  const results = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  return results.flatMap(result => result.status === "fulfilled" ? result.value : []);
}

/** The addresses of this server, as the base domain's DNS records give them. */
async function serverAddresses(resolver: Resolver) {
  return baseDomain === "localhost" ? [] : addresses(resolver, baseDomain);
}

/** Whether a domain's DNS already reaches this server. */
async function dnsStatus(resolver: Resolver, hostname: string, server: string[]): Promise<DnsStatus> {
  const found = await addresses(resolver, hostname);
  if (!server.length) return { status: "unknown", addresses: found };
  if (!found.length) return { status: "missing", addresses: found };
  return { status: found.some(address => server.includes(address)) ? "ok" : "elsewhere", addresses: found };
}

export function registerDomains(app: FastifyInstance, redis: ReturnType<typeof createRedisClient>) {
  // Caddy asks before it requests a certificate for a hostname it has not seen before.
  app.get<{ Querystring: { domain?: string } }>("/internal/tls", async (req, reply) => {
    const hostname = (req.query.domain || "").toLowerCase();
    const slug = projectSlug(hostname);
    const result = slug
      ? await db.query("SELECT 1 FROM projects WHERE slug = $1", [slug])
      : await db.query("SELECT 1 FROM domains WHERE hostname = $1", [hostname]);
    return reply.code(result.rowCount ? 200 : 403).send();
  });

  app.get<{ Params: { id: string } }>("/projects/:id/domains", { schema: { params: uuidParams } }, async (req, reply) => {
    const { rows: [project] } = await db.query("SELECT slug FROM projects WHERE id = $1", [req.params.id]);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const { rows } = await db.query(
      "SELECT hostname, created_at FROM domains WHERE project_id = $1 ORDER BY created_at", [req.params.id]);
    const resolver = new Resolver({ timeout: 3000, tries: 1 });
    const server = await serverAddresses(resolver);
    const domains = await Promise.all(rows.map(async row => ({ ...row, dns: await dnsStatus(resolver, row.hostname, server) })));
    reply.header("Cache-Control", "no-store");
    return {
      domains,
      // What the DNS records should point to, for the instructions in the dashboard.
      target: {
        addresses: server,
        cname: baseDomain === "localhost" ? null : `${project.slug}.${baseDomain}`,
      },
    };
  });

  app.post<{ Params: { id: string }; Body: { hostname: string } }>("/projects/:id/domains", { schema: {
    params: uuidParams,
    body: { type: "object", required: ["hostname"], properties: { hostname: { type: "string", maxLength: 300 } } },
  } }, async (req, reply) => {
    let hostname: string;
    try {
      hostname = normalizeCustomDomain(req.body.hostname);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
    const { rows: [added] } = await db.query(
      `INSERT INTO domains (hostname, project_id) SELECT $1, id FROM projects WHERE id = $2
       ON CONFLICT (hostname) DO NOTHING RETURNING hostname, created_at`, [hostname, req.params.id]);
    if (!added) {
      const { rows: [owner] } = await db.query(
        "SELECT p.id, p.name FROM domains d JOIN projects p ON p.id = d.project_id WHERE d.hostname = $1", [hostname]);
      if (!owner) return reply.code(404).send({ error: "Project not found" });
      return reply.code(409).send({ error: owner.id === req.params.id
        ? `${hostname} is already added`
        : `${hostname} is already used by the project ${owner.name}` });
    }
    // Drop a cached "not a custom domain" answer, so the proxy serves it straight away.
    await redis.del(domainKey(hostname)).catch(() => {});
    return reply.code(201).send(added);
  });

  app.delete<{ Params: { id: string; hostname: string } }>("/projects/:id/domains/:hostname", { schema: {
    params: { type: "object", properties: { id: { type: "string", format: "uuid" }, hostname: { type: "string" } } },
  } }, async (req, reply) => {
    const hostname = req.params.hostname.toLowerCase();
    const result = await db.query("DELETE FROM domains WHERE hostname = $1 AND project_id = $2", [hostname, req.params.id]);
    if (!result.rowCount) return reply.code(404).send({ error: "Domain not found" });
    await redis.del(domainKey(hostname)).catch(() => {});
    return reply.code(204).send();
  });
}
