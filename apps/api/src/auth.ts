import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db } from "@runix/db";
import { localSetup, localDashboard } from "./local.js";

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const digest = (key: string) => createHash("sha256").update(key).digest();
const metadata = "id, name, prefix, created_at, last_used_at";
const SESSION_DAYS = 30;
/** Limits for accounts that are not admins: a shared server must not be taken over by one user. */
export const USER_LIMITS = {
  projects: Number(process.env.RUNIX_USER_MAX_PROJECTS) || 10,
  memoryLimitMb: Number(process.env.RUNIX_USER_MAX_MEMORY_MB) || 1024,
  cpuLimit: Number(process.env.RUNIX_USER_MAX_CPU) || 1,
};

/**
 * Who is calling. `id` is null for the root key (RUNIX_API_KEY), which the server itself uses and
 * which sees every project. Accounts see personal and team projects, including server admins.
 */
export type Caller = { id: string | null; admin: boolean; root: boolean };

declare module "fastify" {
  interface FastifyRequest { caller: Caller; projectRole?: Role; credentialHash?: string }
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${(await scrypt(password, salt, 32)).toString("base64")}`;
}

async function checkPassword(password: string, stored: string) {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  return timingSafeEqual(expected, await scrypt(password, Buffer.from(salt, "base64"), expected.length));
}

async function issueToken(userId: string, kind: "session" | "key", name: string) {
  const key = "runix_" + randomBytes(32).toString("base64url");
  await db.query(
    `INSERT INTO api_keys (name, key_hash, prefix, user_id, kind, expires_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 = 'session' THEN NOW() + make_interval(days => $6) END)`,
    [name, digest(key).toString("hex"), key.slice(0, 14), userId, kind, SESSION_DAYS]);
  return key;
}

async function signupOpen() {
  const { rows: [row] } = await db.query("SELECT value FROM settings WHERE key = 'signup'");
  return Boolean(row?.value?.open);
}

/** In-memory brake on password guessing: 10 failures per address and email in 15 minutes. */
const failures = new Map<string, { count: number; until: number }>();
function tooManyFailures(key: string) {
  const entry = failures.get(key);
  return Boolean(entry && entry.until > Date.now() && entry.count >= 10);
}
function recordFailure(key: string) {
  const entry = failures.get(key);
  const fresh = !entry || entry.until <= Date.now();
  failures.set(key, { count: fresh ? 1 : entry.count + 1, until: fresh ? Date.now() + 15 * 60_000 : entry.until });
  if (failures.size > 10_000) failures.clear();
}

const PUBLIC = new Set(["GET /health", "POST /webhooks/github", "GET /auth/config", "POST /auth/login", "POST /auth/signup",
  "GET /internal/instance"]);
const PROJECT_ROUTES = new Set(["/projects/:id", "/projects/:id/logs/:source", "/projects/:id/rollback", "/projects/:id/config", "/projects/:id/deployments",
  "/projects/:id/metrics", "/projects/:id/uploads", "/projects/:id/domains", "/projects/:id/domains/:hostname",
  "/projects/:id/databases", "/projects/:id/team", "/projects/:id/share", "/projects/:id/env"]);
const DEPLOYMENT_ROUTES = new Set(["/deployments/:id", "/deployments/:id/logs", "/deployments/:id/cancel", "/deployments/:id/runtime-logs"]);
const ROOT_ONLY = new Set(["/internal/tls"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const rank = { viewer: 0, developer: 1, admin: 2, owner: 3 };
export type Role = keyof typeof rank;
export function permits(role: Role | undefined, minimum: Role) {
  return role !== undefined && rank[role] >= rank[minimum];
}

// Read the membership on every request so existing sessions and keys follow role changes.
export async function accessFor(caller: Caller, id: string, deployment = false) {
  if (!uuid.test(id)) return;
  const { rows: [project] } = await db.query<{ role: Role; preview_number: number | null }>(
    `SELECT CASE WHEN $3 THEN 'owner' ELSE a.role END AS role, p.preview_number
     FROM projects p LEFT JOIN project_access a ON a.project_id=p.id AND a.user_id=$2
     ${deployment ? "JOIN deployments d ON d.project_id=p.id WHERE d.id=$1" : "WHERE p.id=$1"}
     AND ($3 OR a.role IS NOT NULL)`, [id, caller.id, caller.root]);
  return project;
}

// Body-based project references (database links, deploy and upload) also require write access.
export async function canAccessProject(caller: Caller, projectId: string, minimum: Role = "admin") {
  const project = await accessFor(caller, projectId);
  return Boolean(project && !project.preview_number && permits(project.role, minimum));
}

/** An error message when a non-admin asks for more than USER_LIMITS allows, otherwise null. */
export function checkUserLimits(caller: Caller, requested: { memoryLimitMb?: number; cpuLimit?: number }) {
  if (caller.admin) return null;
  if (requested.memoryLimitMb !== undefined && requested.memoryLimitMb > USER_LIMITS.memoryLimitMb)
    return `Accounts can use up to ${USER_LIMITS.memoryLimitMb} MB of memory per project`;
  if (requested.cpuLimit !== undefined && requested.cpuLimit > USER_LIMITS.cpuLimit)
    return `Accounts can use up to ${USER_LIMITS.cpuLimit} CPU cores per project`;
  return null;
}

export function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (req.caller.admin) return true;
  reply.code(403).send({ error: "Only an admin can do this" });
  return false;
}

const credentials = { type: "object", required: ["email", "password"], properties: {
  email: { type: "string", format: "email", maxLength: 254 },
  password: { type: "string", minLength: 8, maxLength: 200 },
  name: { type: "string", maxLength: 120 },
  setupKey: { type: "string", maxLength: 500 },
  client: { enum: ["dashboard", "cli"] },
  clientName: { type: "string", maxLength: 120 },
} };

export function registerAuth(app: FastifyInstance) {
  const root = process.env.RUNIX_API_KEY && digest(process.env.RUNIX_API_KEY);
  app.decorateRequest("caller", null as unknown as Caller);

  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if (!route || PUBLIC.has(`${req.method} ${route}`)) return;

    const header = req.headers.authorization;
    let token = header && /^Bearer ([^\s]+)$/i.exec(header)?.[1];
    if (!token && req.method === "GET" && route === "/deployments/:id/runtime-logs") {
      const { token: queryToken } = req.query as { token?: unknown };
      if (typeof queryToken === "string") token = queryToken;
    }
    if (token) {
      const hash = digest(token);
      req.credentialHash = hash.toString("hex");
      if (root && timingSafeEqual(root, hash)) {
        req.caller = { id: null, admin: true, root: true };
      } else {
        const { rows: [key] } = await db.query(
          `UPDATE api_keys SET last_used_at = NOW()
           WHERE key_hash = $1 AND (expires_at IS NULL OR expires_at > NOW())
           RETURNING user_id, (SELECT is_admin FROM users WHERE id = api_keys.user_id) AS is_admin`, [hash.toString("hex")]);
        // Keys made before accounts existed act for the server owner until the first admin adopts them.
        if (key) req.caller = key.user_id ? { id: key.user_id, admin: key.is_admin, root: false } : { id: null, admin: true, root: true };
      }
    }
    if (!req.caller) return reply.header("WWW-Authenticate", "Bearer").code(401).send({ error: "Sign in first" });

    if (ROOT_ONLY.has(route) && !req.caller.root) return reply.code(403).send({ error: "Forbidden" });
    const { id } = (req.params ?? {}) as { id?: string };
    const deployment = DEPLOYMENT_ROUTES.has(route);
    if (id && (deployment || PROJECT_ROUTES.has(route))) {
      const project = await accessFor(req.caller, id, deployment);
      if (!project || (!deployment && project.preview_number && req.method !== "GET")) {
        return reply.code(404).send({ error: deployment ? "Deployment not found" : "Project not found" });
      }
      const minimum = ["/projects/:id/metrics", "/projects/:id/deployments", "/deployments/:id"].includes(route)
        ? "viewer" : deployment || ["/projects/:id/logs/:source", "/projects/:id/rollback", "/projects/:id/uploads"].includes(route)
          ? "developer" : "admin";
      if (!permits(project.role, minimum)) return reply.code(403).send({ error: "Your team role does not allow this action" });
      req.projectRole = project.role;
    }
  });

  // ---------------------------------------------------------------------------------------------
  // Accounts

  app.get("/auth/config", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const { rows: [{ count }] } = await db.query("SELECT COUNT(*)::int AS count FROM users");
    return { needsSetup: count === 0, signupOpen: count > 0 && await signupOpen(),
      ...(count === 0 && localDashboard && { localDashboard, localSetup: localSetup(req) }) };
  });

  /**
   * First signup requires the key or the isolated host-only dashboard. Later accounts
   * need sign-ups to be open, even when created through the local dashboard.
   */
  app.post<{ Body: { email: string; password: string; name?: string; setupKey?: string; client?: string; clientName?: string } }>(
    "/auth/signup", { schema: { body: credentials } }, async (req, reply) => {
      const { email, password, name = "", setupKey = "", client, clientName } = req.body;
      const connection = await db.connect();
      let user;
      try {
        await connection.query("BEGIN");
        await connection.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
        const { rows: [{ count }] } = await connection.query("SELECT COUNT(*)::int AS count FROM users");
        const first = count === 0;
        if (first) {
          if (!localSetup(req) && (!root || !timingSafeEqual(root, digest(setupKey)))) {
            await connection.query("ROLLBACK");
            return reply.code(403).send({ error: "The setup key is wrong. Check the Compose launcher output or the server's /root/runix-credentials.txt for a host install." });
          }
        } else if (!await signupOpen()) {
          await connection.query("ROLLBACK");
          return reply.code(403).send({ error: "Sign-ups are closed on this server. Ask its admin to open them." });
        }
        const inserted = await connection.query(
          `INSERT INTO users (email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4)
           ON CONFLICT ((lower(email))) DO NOTHING RETURNING id, email, name, is_admin`,
          [email.trim(), name.trim(), await hashPassword(password), first]);
        user = inserted.rows[0];
        if (!user) {
          await connection.query("ROLLBACK");
          return reply.code(409).send({ error: "An account with this email already exists" });
        }
        if (first) {
          // Everything made before accounts existed belongs to the server owner.
          await connection.query("UPDATE projects SET user_id = $1 WHERE user_id IS NULL", [user.id]);
          await connection.query("UPDATE api_keys SET user_id = $1 WHERE user_id IS NULL", [user.id]);
          await connection.query(
            `INSERT INTO github_installation_users (installation_id, user_id)
             SELECT id, $1 FROM github_installations ON CONFLICT DO NOTHING`, [user.id]);
        }
        await connection.query("COMMIT");
      } catch (error) {
        await connection.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
      const token = await issueToken(user.id, client === "cli" ? "key" : "session", clientName || (client === "cli" ? "CLI" : "Dashboard"));
      return reply.code(201).header("Cache-Control", "no-store").send({ token, user });
    });

  app.post<{ Body: { email: string; password: string; client?: string; clientName?: string } }>(
    "/auth/login", { schema: { body: credentials } }, async (req, reply) => {
      const { email, password, client, clientName } = req.body;
      const throttle = req.ip + " " + email.trim().toLowerCase();
      if (tooManyFailures(throttle)) return reply.code(429).send({ error: "Too many failed sign-ins. Wait 15 minutes." });
      const { rows: [user] } = await db.query(
        "SELECT id, email, name, is_admin, password_hash FROM users WHERE lower(email) = lower($1)", [email.trim()]);
      if (!user || !await checkPassword(password, user.password_hash)) {
        recordFailure(throttle);
        return reply.code(401).send({ error: "Wrong email or password" });
      }
      const token = await issueToken(user.id, client === "cli" ? "key" : "session", clientName || (client === "cli" ? "CLI" : "Dashboard"));
      const { password_hash: _, ...profile } = user;
      return reply.header("Cache-Control", "no-store").send({ token, user: profile });
    });

  app.post("/auth/logout", async (req, reply) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (token) await db.query("DELETE FROM api_keys WHERE key_hash = $1 AND kind = 'session'", [digest(token).toString("hex")]);
    return reply.code(204).send();
  });

  app.get("/auth/me", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!req.caller.id) return { root: true, admin: true, email: null, name: "Server key" };
    const { rows: [user] } = await db.query("SELECT id, email, name, is_admin AS admin, created_at FROM users WHERE id = $1", [req.caller.id]);
    return { ...user, root: false, limits: user.admin ? null : USER_LIMITS };
  });

  app.post<{ Body: { currentPassword: string; newPassword: string } }>("/auth/password", { schema: { body: {
    type: "object", required: ["currentPassword", "newPassword"], properties: {
      currentPassword: { type: "string", maxLength: 200 }, newPassword: { type: "string", minLength: 8, maxLength: 200 },
    } } } }, async (req, reply) => {
    if (!req.caller.id) return reply.code(400).send({ error: "The server key has no password" });
    const { rows: [user] } = await db.query("SELECT password_hash FROM users WHERE id = $1", [req.caller.id]);
    if (!await checkPassword(req.body.currentPassword, user.password_hash)) return reply.code(403).send({ error: "The current password is wrong" });
    await db.query("UPDATE users SET password_hash = $1 WHERE id = $2", [await hashPassword(req.body.newPassword), req.caller.id]);
    // Sign out every other dashboard session.
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    await db.query("DELETE FROM api_keys WHERE user_id = $1 AND kind = 'session' AND key_hash <> $2",
      [req.caller.id, digest(token).toString("hex")]);
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------------------------------------
  // Admin

  app.get("/admin/users", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    reply.header("Cache-Control", "no-store");
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.name, u.is_admin, u.created_at, COUNT(p.id)::int AS projects
       FROM users u LEFT JOIN projects p ON p.user_id = u.id GROUP BY u.id ORDER BY u.created_at`);
    return { users: rows, signupOpen: await signupOpen() };
  });

  app.patch<{ Body: { signupOpen: boolean } }>("/admin/settings", { schema: { body: {
    type: "object", required: ["signupOpen"], properties: { signupOpen: { type: "boolean" } } } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('signup', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify({ open: req.body.signupOpen })]);
    return { signupOpen: req.body.signupOpen };
  });

  app.patch<{ Params: { id: string }; Body: { admin: boolean } }>("/admin/users/:id", { schema: {
    params: { type: "object", properties: { id: { type: "string", format: "uuid" } } },
    body: { type: "object", required: ["admin"], properties: { admin: { type: "boolean" } } } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (req.params.id === req.caller.id && !req.body.admin) return reply.code(400).send({ error: "You cannot remove your own admin role" });
    const updated = await db.query("UPDATE users SET is_admin = $1 WHERE id = $2 RETURNING id", [req.body.admin, req.params.id]);
    return updated.rowCount ? reply.code(204).send() : reply.code(404).send({ error: "User not found" });
  });

  // ---------------------------------------------------------------------------------------------
  // API keys (each account manages its own; sessions are not listed)

  app.get("/api-keys", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return (await db.query(
      `SELECT ${metadata} FROM api_keys WHERE kind = 'key' AND user_id IS NOT DISTINCT FROM $1 ORDER BY created_at DESC, id`,
      [req.caller.id])).rows;
  });
  app.post<{ Body: { name: string } }>("/api-keys", {
    schema: { body: { type: "object", required: ["name"], properties: {
      name: { type: "string", pattern: "\\S", maxLength: 160 }
    } } }
  }, async (req, reply) => {
    const key = "runix_" + randomBytes(32).toString("base64url");
    const result = await db.query(
      `INSERT INTO api_keys (name, key_hash, prefix, user_id) VALUES ($1, $2, $3, $4) RETURNING ${metadata}`,
      [req.body.name.trim(), digest(key).toString("hex"), key.slice(0, 14), req.caller.id]
    );
    return reply.header("Cache-Control", "no-store").code(201).send({ ...result.rows[0], key });
  });
  app.delete<{ Params: { id: string } }>("/api-keys/:id", {
    schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } }
  }, async (req, reply) => {
    const removed = await db.query("DELETE FROM api_keys WHERE id = $1 AND user_id IS NOT DISTINCT FROM $2", [req.params.id, req.caller.id]);
    if (!removed.rowCount) return reply.code(404).send({ error: "API key not found" });
    return reply.code(204).send();
  });
}
