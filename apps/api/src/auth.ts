import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db } from "@runix/db";
import { localSetup, localDashboard } from "./local.js";
import { Attempts, visitorKey } from "./throttle.js";

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const digest = (key: string) => createHash("sha256").update(key).digest();
const metadata = "id, name, prefix, kind, created_at, last_used_at, expires_at";
const SESSION_DAYS = 30;
// A CLI login ends after this long without use.
const CLI_DAYS = 90;
const RESET_HOURS = 24;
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

// An unknown email costs the same work as a known one, so timing does not tell them apart.
const decoy = hashPassword(randomBytes(32).toString("base64"));

type Client = { client?: string; clientName?: string };
/** Signs an account in: a dashboard session, or a CLI login that stays valid while it is used. */
async function signIn(userId: string, { client, clientName }: Client) {
  const cli = client === "cli";
  const key = "runix_" + randomBytes(32).toString("base64url");
  await db.query("DELETE FROM api_keys WHERE expires_at < NOW()");
  await db.query(
    `INSERT INTO api_keys (name, key_hash, prefix, user_id, kind, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(days => $6))`,
    [clientName || (cli ? "CLI" : "Dashboard"), digest(key).toString("hex"), key.slice(0, 14), userId,
      cli ? "cli" : "session", cli ? CLI_DAYS : SESSION_DAYS]);
  return key;
}

const bearer = (req: FastifyRequest) => /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];

/** A new password signs out the dashboard and CLI everywhere else. API keys stay until revoked. */
async function setPassword(client: Pick<typeof db, "query">, userId: string, password: string, keep = "") {
  await client.query("UPDATE users SET password_hash = $1 WHERE id = $2", [await hashPassword(password), userId]);
  await client.query("DELETE FROM password_resets WHERE user_id = $1", [userId]);
  await client.query("DELETE FROM api_keys WHERE user_id = $1 AND kind IN ('session', 'cli') AND key_hash <> $2",
    [userId, digest(keep).toString("hex")]);
}

async function signupOpen() {
  const { rows: [row] } = await db.query("SELECT value FROM settings WHERE key = 'signup'");
  return Boolean(row?.value?.open);
}

// Per visitor and account, so guessing one password does not lock out its owner or anyone else.
const attempts = new Attempts(10);
// Per visitor over all accounts: each guess costs a slow hash, and one address can try many emails.
const visitorAttempts = new Attempts(100);
const TOO_MANY = { error: "Too many attempts. Wait 15 minutes and try again." };
function allowed(req: FastifyRequest, account: string) {
  const visitor = visitorKey(req.ip);
  return visitorAttempts.allow(visitor) && attempts.allow(visitor + " " + account.trim().toLowerCase());
}
const succeeded = (req: FastifyRequest, account: string) =>
  attempts.clear(visitorKey(req.ip) + " " + account.trim().toLowerCase());

const PUBLIC = new Set(["GET /health", "POST /webhooks/github", "GET /auth/config", "POST /auth/login", "POST /auth/signup",
  "POST /auth/reset", "GET /internal/instance"]);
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

const userParams = { type: "object", properties: { id: { type: "string", format: "uuid" } } };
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
          `UPDATE api_keys SET last_used_at = NOW(),
             expires_at = CASE WHEN kind = 'cli' THEN NOW() + make_interval(days => $2) ELSE expires_at END
           WHERE key_hash = $1 AND (expires_at IS NULL OR expires_at > NOW())
           RETURNING user_id, (SELECT is_admin FROM users WHERE id = api_keys.user_id) AS is_admin`, [hash.toString("hex"), CLI_DAYS]);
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
  app.post<{ Body: { email: string; password: string; name?: string; setupKey?: string } & Client }>(
    "/auth/signup", { schema: { body: credentials } }, async (req, reply) => {
      const { email, password, name = "", setupKey = "" } = req.body;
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
      const token = await signIn(user.id, req.body);
      return reply.code(201).header("Cache-Control", "no-store").send({ token, user });
    });

  app.post<{ Body: { email: string; password: string } & Client }>(
    "/auth/login", { schema: { body: credentials } }, async (req, reply) => {
      const { email, password } = req.body;
      if (!allowed(req, email)) return reply.code(429).send(TOO_MANY);
      const { rows: [user] } = await db.query(
        "SELECT id, email, name, is_admin, password_hash FROM users WHERE lower(email) = lower($1)", [email.trim()]);
      if (!await checkPassword(password, user?.password_hash ?? await decoy) || !user) {
        return reply.code(401).send({ error: "Wrong email or password" });
      }
      succeeded(req, email);
      const token = await signIn(user.id, req.body);
      const { password_hash: _, ...profile } = user;
      return reply.header("Cache-Control", "no-store").send({ token, user: profile });
    });

  /**
   * Sets a new password with a one-time code from an admin. The setup key works too, so the only
   * admin can get back in from the server itself.
   */
  app.post<{ Body: { email: string; code: string; newPassword: string } & Client }>("/auth/reset", { schema: { body: {
    type: "object", required: ["email", "code", "newPassword"], properties: {
      email: credentials.properties.email, code: { type: "string", minLength: 1, maxLength: 500 },
      newPassword: credentials.properties.password, client: credentials.properties.client, clientName: credentials.properties.clientName,
    } } } }, async (req, reply) => {
    const { email, code, newPassword } = req.body;
    // Shares the login's count, so a reset is not a second set of guesses.
    if (!allowed(req, email)) return reply.code(429).send(TOO_MANY);
    const hash = digest(code.trim());
    const client = await db.connect();
    let user;
    try {
      await client.query("BEGIN");
      ({ rows: [user] } = await client.query(
        `SELECT u.id, u.email, u.name, u.is_admin FROM users u LEFT JOIN password_resets r ON r.user_id = u.id
         WHERE lower(u.email) = lower($1) AND ($3 OR (r.code_hash = $2 AND r.expires_at > NOW())) FOR UPDATE OF u`,
        [email.trim(), hash.toString("hex"), Boolean(root && timingSafeEqual(root, hash))]));
      // Two requests can hold the same code: the second waited for the first and must not use it again.
      const usable = user && (root && timingSafeEqual(root, hash) || (await client.query(
        "SELECT 1 FROM password_resets WHERE user_id = $1 AND code_hash = $2", [user.id, hash.toString("hex")])).rowCount);
      if (!usable) {
        await client.query("ROLLBACK");
        return reply.code(403).send({ error: "The email or reset code is wrong, or the code has expired. Ask an admin for a new one." });
      }
      await setPassword(client, user.id, newPassword);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    succeeded(req, email);
    return reply.header("Cache-Control", "no-store").send({ token: await signIn(user.id, req.body), user });
  });

  app.post("/auth/logout", async (req, reply) => {
    const token = bearer(req);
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
    if (!allowed(req, "id:" + req.caller.id)) return reply.code(429).send(TOO_MANY);
    const { rows: [user] } = await db.query("SELECT password_hash FROM users WHERE id = $1", [req.caller.id]);
    if (!await checkPassword(req.body.currentPassword, user.password_hash)) return reply.code(403).send({ error: "The current password is wrong" });
    succeeded(req, "id:" + req.caller.id);
    await setPassword(db, req.caller.id, req.body.newPassword, bearer(req));
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------------------------------------
  // Admin

  app.get("/admin/users", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    reply.header("Cache-Control", "no-store");
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.name, u.is_admin, u.created_at,
              (SELECT COUNT(*)::int FROM projects p WHERE p.user_id = u.id AND p.preview_number IS NULL) AS projects,
              (SELECT COUNT(*)::int FROM databases d WHERE d.user_id = u.id) AS databases,
              (SELECT COUNT(*)::int FROM team_members m WHERE m.user_id = u.id AND m.role = 'owner') AS teams
       FROM users u ORDER BY u.created_at`);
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
    params: userParams,
    body: { type: "object", required: ["admin"], properties: { admin: { type: "boolean" } } } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (req.params.id === req.caller.id && !req.body.admin) return reply.code(400).send({ error: "You cannot remove your own admin role" });
    const updated = await db.query("UPDATE users SET is_admin = $1 WHERE id = $2 RETURNING id", [req.body.admin, req.params.id]);
    return updated.rowCount ? reply.code(204).send() : reply.code(404).send({ error: "User not found" });
  });

  /** A one-time code an admin gives to someone who forgot their password. Runix sends no email. */
  app.post<{ Params: { id: string } }>("/admin/users/:id/reset", { schema: { params: userParams } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const code = randomBytes(18).toString("base64url");
    const { rows: [saved] } = await db.query(
      `INSERT INTO password_resets (user_id, code_hash, expires_at)
       SELECT id, $2, NOW() + make_interval(hours => $3) FROM users WHERE id = $1
       ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at
       RETURNING expires_at`, [req.params.id, digest(code).toString("hex"), RESET_HOURS]);
    if (!saved) return reply.code(404).send({ error: "User not found" });
    return reply.header("Cache-Control", "no-store").code(201).send({ code, expiresAt: saved.expires_at });
  });

  /**
   * Deletes an account. What it owns keeps running: with ?transfer=true it moves to the calling
   * admin (a team's projects to that team's owner), otherwise the account must own nothing.
   */
  app.delete<{ Params: { id: string }; Querystring: { transfer?: boolean } }>("/admin/users/:id", { schema: { params: userParams,
    querystring: { type: "object", properties: { transfer: { type: "boolean" } } } } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params, { transfer } = req.query, admin = req.caller.id;
    if (id === admin) return reply.code(400).send({ error: "You cannot delete your own account" });
    if (transfer && !admin) return reply.code(400).send({ error: "Sign in with an admin account to take over this account's projects" });
    const client = await db.connect();
    const refuse = async (status: number, body: object) => {
      await client.query("ROLLBACK");
      return reply.code(status).send(body);
    };
    try {
      await client.query("BEGIN");
      // Nobody can sign up, change roles or take ownership of something until this is decided.
      await client.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
      const { rows: [user] } = await client.query(
        `SELECT is_admin, NOT EXISTS (SELECT 1 FROM users o WHERE o.is_admin AND o.id <> u.id) AS last_admin
         FROM users u WHERE id = $1 FOR UPDATE`, [id]);
      if (!user) return await refuse(404, { error: "User not found" });
      if (user.last_admin) return await refuse(409, { error: "This is the only admin. Make another account an admin first." });
      const { rows: [owned] } = await client.query(
        `SELECT (SELECT COUNT(*)::int FROM projects WHERE user_id = $1 AND preview_number IS NULL) AS projects,
                (SELECT COUNT(*)::int FROM databases WHERE user_id = $1) AS databases,
                (SELECT COUNT(*)::int FROM team_members WHERE user_id = $1 AND role = 'owner') AS teams`, [id]);
      const list = Object.entries(owned as Record<string, number>).filter(([, count]) => count)
        .map(([name, count]) => `${count} ${count === 1 ? name.slice(0, -1) : name}`);
      if (list.length && !transfer) {
        return await refuse(409, { code: "owns", owned,
          error: `This account still owns ${list.join(", ")}. Take them over or delete them first.` });
      }
      if (transfer) {
        await client.query(
          `UPDATE projects p SET user_id = COALESCE((SELECT m.user_id FROM team_members m
             WHERE m.team_id = p.team_id AND m.role = 'owner' AND m.user_id <> $1), $2) WHERE user_id = $1`, [id, admin]);
        // Both accounts can have a database with this name.
        await client.query(
          `UPDATE databases d SET user_id = $2, name = CASE WHEN EXISTS (SELECT 1 FROM databases o WHERE o.user_id = $2 AND o.name = d.name)
             THEN rtrim(left(d.name, 54), '-') || '-' || left(d.id::text, 8) ELSE d.name END WHERE user_id = $1`, [id, admin]);
        // Backups need their storage; storage nobody uses goes with the account.
        await client.query(
          `UPDATE backup_destinations b SET user_id = $2 WHERE user_id = $1 AND
             (EXISTS (SELECT 1 FROM databases WHERE backup_destination_id = b.id) OR
              EXISTS (SELECT 1 FROM database_backups WHERE destination_id = b.id))`, [id, admin]);
        const { rows: teams } = await client.query("DELETE FROM team_members WHERE user_id = $1 AND role = 'owner' RETURNING team_id", [id]);
        for (const { team_id } of teams) {
          await client.query(
            `INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')
             ON CONFLICT (team_id, user_id) DO UPDATE SET role = 'owner'`, [team_id, admin]);
        }
      }
      await client.query("DELETE FROM team_members WHERE user_id = $1", [id]);
      await client.query("DELETE FROM users WHERE id = $1", [id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      // Only previews of a deleted project are not counted above. They remove themselves.
      if ((error as { code?: string }).code === "23503") {
        return reply.code(409).send({ error: "Runix is still cleaning up this account's pull request previews. Try again in a few minutes." });
      }
      throw error;
    } finally {
      client.release();
    }
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------------------------------------
  // API keys and CLI logins (each account manages its own; dashboard sessions are not listed)

  app.get("/api-keys", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return (await db.query(
      `SELECT ${metadata} FROM api_keys WHERE kind IN ('key', 'cli') AND (expires_at IS NULL OR expires_at > NOW()) AND user_id IS NOT DISTINCT FROM $1 ORDER BY created_at DESC, id`,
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
    schema: { params: userParams }
  }, async (req, reply) => {
    const removed = await db.query("DELETE FROM api_keys WHERE id = $1 AND user_id IS NOT DISTINCT FROM $2", [req.params.id, req.caller.id]);
    if (!removed.rowCount) return reply.code(404).send({ error: "API key not found" });
    return reply.code(204).send();
  });
}
