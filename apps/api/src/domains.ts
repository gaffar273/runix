import { randomBytes, randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";
import { recordEvent, type createRedisClient } from "@runix/queue";
import { baseDomain, domainKey, normalizeCustomDomain, projectSlug, runixMode, wwwCounterpart } from "@runix/shared/domain";
import { tunnelId } from "./tunnel.js";

/** Answered at /.well-known/runix-instance on every hostname, to check that one reaches this server. */
const INSTANCE = randomUUID();

const uuidParams = { type: "object", properties: { id: { type: "string", format: "uuid" } } };

/** The TXT record that proves a user controls a domain: its name and the value it must hold. */
export function verificationRecord(hostname: string, token: string) {
  return { type: "TXT", name: `_runix.${hostname}`, value: `runix-verification=${token}` };
}

type DnsStatus = { status: "ok" | "elsewhere" | "missing" | "unknown"; addresses: string[] };

async function addresses(resolver: Resolver, hostname: string) {
  // resolve4/resolve6 follow CNAMEs, so a CNAME to the app URL ends at the server's addresses too.
  const results = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  return results.flatMap(result => result.status === "fulfilled" ? result.value : []);
}

/** The addresses of this server, as the base domain's DNS records give them. */
async function serverAddresses(resolver: Resolver) {
  // On a LAN or behind a tunnel, the base domain does not give this server's public address.
  return baseDomain === "localhost" || runixMode !== "public" ? [] : addresses(resolver, baseDomain);
}

/**
 * Behind a tunnel, DNS gives Cloudflare's addresses, not this server's: ask the hostname itself
 * whether it reaches this Runix.
 */
async function reachesThisServer(hostname: string) {
  for (const scheme of ["https", "http"]) {
    try {
      const response = await fetch(`${scheme}://${hostname}/.well-known/runix-instance`, { signal: AbortSignal.timeout(4000) });
      if ((await response.text()).trim() === INSTANCE) return true;
    } catch {
      // Try the next scheme.
    }
  }
  return false;
}

/** Whether a domain's DNS already reaches this server. */
async function dnsStatus(resolver: Resolver, hostname: string, server: string[], mode: string): Promise<DnsStatus> {
  const found = await addresses(resolver, hostname);
  if (mode === "tunnel") {
    if (!found.length) return { status: "missing", addresses: found };
    return { status: await reachesThisServer(hostname) ? "ok" : "elsewhere", addresses: found };
  }
  if (!server.length) return { status: "unknown", addresses: found };
  if (!found.length) return { status: "missing", addresses: found };
  return { status: found.some(address => server.includes(address)) ? "ok" : "elsewhere", addresses: found };
}

export function registerDomains(app: FastifyInstance, redis: ReturnType<typeof createRedisClient>) {
  app.get("/internal/instance", async (_req, reply) => reply.header("Cache-Control", "no-store").type("text/plain").send(INSTANCE));

  // Caddy asks before it requests a certificate for a hostname it has not seen before.
  app.get<{ Querystring: { domain?: string } }>("/internal/tls", async (req, reply) => {
    const hostname = (req.query.domain || "").toLowerCase();
    const slug = projectSlug(hostname);
    const result = slug
      ? await db.query("SELECT id FROM projects WHERE slug = $1 AND server_id IS NULL", [slug])
      : await db.query("SELECT p.id FROM domains d JOIN projects p ON p.id=d.project_id WHERE p.server_id IS NULL AND hostname = $1 AND verified_at IS NOT NULL", [hostname]);
    // The www/apex counterpart of a verified domain that redirects it gets a certificate too.
    const counterpart = slug || result.rowCount ? null : wwwCounterpart(hostname);
    const redirect = counterpart && await db.query(
      "SELECT p.id FROM domains d JOIN projects p ON p.id=d.project_id WHERE p.server_id IS NULL AND hostname = $1 AND verified_at IS NOT NULL AND redirect_www", [counterpart]);
    const owner = result.rows[0] || (redirect && redirect.rows[0]);
    if (owner) recordEvent(redis, owner.id, "proxy", { time: Date.now(), level: "info", source: "tls",
      text: "Approved certificate request for " + hostname });
    return reply.code(owner ? 200 : 403).send();
  });

  /**
   * Drops cached proxy answers for a hostname and its www/apex counterpart, so a change is
   * served straight away.
   */
  const forget = (hostname: string) => {
    const counterpart = wwwCounterpart(hostname);
    return redis.del(counterpart ? [domainKey(hostname), domainKey(counterpart)] : [domainKey(hostname)]).catch(() => {});
  };

  /**
   * Why `hostname` cannot redirect its www/apex counterpart to itself, or null when it can.
   * The counterpart must not be served as a domain of its own: that would take precedence anyway.
   */
  async function redirectProblem(hostname: string) {
    const counterpart = wwwCounterpart(hostname);
    if (!counterpart) return { code: 400, error: `${hostname} has no www or apex counterpart to redirect` };
    const { rowCount } = await db.query("SELECT 1 FROM domains WHERE hostname = $1 AND verified_at IS NOT NULL", [counterpart]);
    return rowCount ? { code: 409, error: `${counterpart} is already served as a domain; remove it first` } : null;
  }

  /**
   * Marks a domain verified for a project and drops the other projects' pending claims on it.
   * False when another project verified it first.
   */
  async function markVerified(hostname: string, projectId: string) {
    try {
      await db.query("UPDATE domains SET verified_at = NOW() WHERE hostname = $1 AND project_id = $2 AND verified_at IS NULL",
        [hostname, projectId]);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return false;
      throw error;
    }
    await db.query("DELETE FROM domains WHERE hostname = $1 AND project_id <> $2 AND verified_at IS NULL", [hostname, projectId]);
    await forget(hostname);
    return true;
  }

  /** Looks for a pending domain's TXT record and verifies the domain when it is there. */
  async function checkOwnership(resolver: Resolver, hostname: string, projectId: string, token: string) {
    const { name, value } = verificationRecord(hostname, token);
    const records = await resolver.resolveTxt(name).catch(() => [] as string[][]);
    if (!records.some(chunks => chunks.join("") === value)) return "pending" as const;
    return await markVerified(hostname, projectId) ? "verified" as const : "taken" as const;
  }

  app.get<{ Params: { id: string } }>("/projects/:id/domains", { schema: { params: uuidParams } }, async (req, reply) => {
    const { rows: [project] } = await db.query("SELECT slug, domain, https FROM projects p LEFT JOIN servers s ON s.id=p.server_id WHERE p.id=$1", [req.params.id]);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const { rows } = await db.query(
      `SELECT d.hostname, d.created_at, d.verified_at, d.verification_token, d.redirect_www,
              EXISTS (SELECT 1 FROM domains other WHERE other.verified_at IS NOT NULL AND other.hostname =
                CASE WHEN d.hostname LIKE 'www.%' THEN substr(d.hostname, 5) ELSE 'www.' || d.hostname END) AS counterpart_served
       FROM domains d WHERE d.project_id = $1 ORDER BY d.created_at`,
      [req.params.id]);
    const resolver = new Resolver({ timeout: 3000, tries: 1 });
    const mode = project.domain ? (project.https ? "public" : "lan") : runixMode;
    const appHost = project.slug + "." + (project.domain || baseDomain);
    const server = project.domain ? await addresses(resolver, appHost) : await serverAddresses(resolver);
    const domains = await Promise.all(rows.map(async row => {
      // Pending domains are checked on every listing, so the dashboard shows them going live.
      const ownership = row.verified_at ? "verified" : await checkOwnership(resolver, row.hostname, req.params.id, row.verification_token);
      const counterpart = wwwCounterpart(row.hostname);
      return {
        hostname: row.hostname,
        created_at: row.created_at,
        verified: ownership === "verified",
        // Another project proved ownership first: this claim can only be removed.
        taken: ownership === "taken",
        verification: ownership === "verified" ? null : verificationRecord(row.hostname, row.verification_token),
        dns: await dnsStatus(resolver, row.hostname, server, mode),
        // The www/apex counterpart, and whether it redirects here. `blocked`: it is served as a
        // domain of its own, which wins over the redirect.
        www: counterpart && {
          hostname: counterpart,
          redirect: row.redirect_www,
          blocked: row.redirect_www && row.counterpart_served,
          dns: row.redirect_www ? await dnsStatus(resolver, counterpart, server, mode) : null,
        },
      };
    }));
    reply.header("Cache-Control", "no-store");
    const tunnel = mode === "tunnel" ? await tunnelId() : null;
    return {
      domains,
      // What the DNS records should point to, for the instructions in the dashboard. Behind a
      // tunnel a domain is a proxied CNAME to the tunnel (and a public hostname of the tunnel).
      target: {
        mode,
        addresses: server,
        cname: tunnel ? `${tunnel}.cfargotunnel.com` : !project.domain && baseDomain === "localhost" ? null : appHost,
      },
    };
  });

  app.post<{ Params: { id: string }; Body: { hostname: string; redirectWww?: boolean } }>("/projects/:id/domains", { schema: {
    params: uuidParams,
    body: { type: "object", required: ["hostname"], properties: {
      hostname: { type: "string", maxLength: 300 },
      redirectWww: { type: "boolean" },
    } },
  } }, async (req, reply) => {
    let hostname: string;
    try {
      hostname = normalizeCustomDomain(req.body.hostname);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
    const reserved = await db.query("SELECT 1 FROM servers WHERE $1 LIKE '%.' || domain", [hostname]);
    if (reserved.rowCount) return reply.code(409).send({ error: "This domain belongs to a Runix server." });
    const { rows: claims } = await db.query(
      "SELECT project_id, verified_at FROM domains WHERE hostname = $1 AND (verified_at IS NOT NULL OR project_id = $2)",
      [hostname, req.params.id]);
    if (claims.some(claim => claim.project_id === req.params.id)) return reply.code(409).send({ error: `${hostname} is already added` });
    if (claims.length) return reply.code(409).send({ error: `${hostname} is already used by another project` });
    const redirectWww = Boolean(req.body.redirectWww);
    const problem = redirectWww && await redirectProblem(hostname);
    if (problem) return reply.code(problem.code).send({ error: problem.error });

    // Admins run the server, so their domains go live straight away. Other accounts prove
    // ownership first, or they could take over a domain that someone else points here.
    const trusted = req.caller.admin;
    const token = trusted ? null : randomBytes(16).toString("hex");
    try {
      await db.query("INSERT INTO domains (hostname, project_id, verification_token, redirect_www) VALUES ($1, $2, $3, $4)",
        [hostname, req.params.id, token, redirectWww]);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: `${hostname} is already added` });
      throw error;
    }
    if (trusted && !await markVerified(hostname, req.params.id)) {
      await db.query("DELETE FROM domains WHERE hostname = $1 AND project_id = $2", [hostname, req.params.id]);
      return reply.code(409).send({ error: `${hostname} is already used by another project` });
    }
    return reply.code(201).send({
      hostname,
      verified: trusted,
      redirectWww,
      verification: token ? verificationRecord(hostname, token) : null,
    });
  });

  const domainParams = { type: "object", properties: { id: { type: "string", format: "uuid" }, hostname: { type: "string" } } };

  app.patch<{ Params: { id: string; hostname: string }; Body: { redirectWww: boolean } }>("/projects/:id/domains/:hostname", { schema: {
    params: domainParams,
    body: { type: "object", required: ["redirectWww"], properties: { redirectWww: { type: "boolean" } } },
  } }, async (req, reply) => {
    const hostname = req.params.hostname.toLowerCase();
    const { rowCount } = await db.query("SELECT 1 FROM domains WHERE hostname = $1 AND project_id = $2", [hostname, req.params.id]);
    if (!rowCount) return reply.code(404).send({ error: "Domain not found" });
    const problem = req.body.redirectWww && await redirectProblem(hostname);
    if (problem) return reply.code(problem.code).send({ error: problem.error });
    await db.query("UPDATE domains SET redirect_www = $1 WHERE hostname = $2 AND project_id = $3",
      [req.body.redirectWww, hostname, req.params.id]);
    await forget(hostname);
    return { hostname, redirectWww: req.body.redirectWww };
  });

  app.delete<{ Params: { id: string; hostname: string } }>("/projects/:id/domains/:hostname", { schema: {
    params: domainParams,
  } }, async (req, reply) => {
    const hostname = req.params.hostname.toLowerCase();
    const result = await db.query("DELETE FROM domains WHERE hostname = $1 AND project_id = $2", [hostname, req.params.id]);
    if (!result.rowCount) return reply.code(404).send({ error: "Domain not found" });
    await forget(hostname);
    return reply.code(204).send();
  });
}
