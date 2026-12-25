import { randomBytes } from "node:crypto";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  databaseNames, databaseState, db, deleteBackup, ENGINES, internalUrl, isEngine, openDatabase, publicUrl, redact,
  removeDatabaseContainer, seal, startDatabaseContainer, testDestination, type DatabaseRow, type Destination,
} from "@runix/db";
import { baseDomain, runixMode } from "@runix/shared/domain";
import { canAccessProject, USER_LIMITS, type Caller } from "./auth.js";

/**
 * One-click databases (Postgres, MySQL, MariaDB, Redis, MongoDB), links that put their connection
 * URL into a project's environment, and backups. Every account sees and changes only its own
 * databases and backup destinations; the root key sees all.
 */

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ENV_NAME = "^[A-Za-z_][A-Za-z0-9_]*$";
const uuidParams = { type: "object", properties: { id: { type: "string", format: "uuid" } } };
const MAX_DATABASES = Number(process.env.RUNIX_USER_MAX_DATABASES) || 5;

/** SQL condition for rows the caller owns; `alias` names a table with user_id. */
function owned(caller: Caller, alias: string, params: unknown[]) {
  if (caller.root) return "TRUE";
  params.push(caller.id);
  return `${alias}.user_id = $${params.length}`;
}

async function ownDatabase(caller: Caller, id: string) {
  const params: unknown[] = [id];
  const { rows: [row] } = await db.query<DatabaseRow & { status: string; status_message: string | null }>(
    `SELECT * FROM databases d WHERE d.id = $1 AND ${owned(caller, "d", params)}`, params);
  return row ? openDatabase(row) : null;
}

async function ownDestination(caller: Caller, id: string) {
  const params: unknown[] = [id];
  const { rows: [row] } = await db.query<Destination & { name: string; user_id: string | null }>(
    `SELECT * FROM backup_destinations b WHERE b.id = $1 AND ${owned(caller, "b", params)}`, params);
  return row ?? null;
}

/**
 * When a project variable would collide with a linked database's variable, the reason; otherwise
 * null. A link owns its variable, so the app never sees two values for one name.
 */
export async function linkedVariable(projectId: string, names: string[]) {
  if (!names.length) return null;
  const { rows: [row] } = await db.query(
    `SELECT l.env_var, d.name FROM database_links l JOIN databases d ON d.id = l.database_id
     WHERE l.project_id = $1 AND l.env_var = ANY($2) LIMIT 1`, [projectId, names]);
  return row ? `${row.env_var} comes from the linked database ${row.name}. Unlink it, or link it under another name.` : null;
}

/** Brings a database's container up and records how it went, for the dashboard. */
function provision(database: DatabaseRow, log: (message: string) => void) {
  return startDatabaseContainer(database, message => log(`${database.name}: ${message}`)).then(
    () => db.query("UPDATE databases SET status = 'running', status_message = NULL WHERE id = $1", [database.id]),
    (error: Error) => db.query("UPDATE databases SET status = 'error', status_message = $2 WHERE id = $1",
      [database.id, redact(error.message, database).slice(0, 2000)]));
}

const destinationView = (row: Destination & { name: string }) => ({
  id: row.id, name: row.name, kind: row.kind, path: row.path,
  endpoint: row.endpoint, region: row.region, bucket: row.bucket, prefix: row.prefix,
  accessKeyId: row.access_key_id, forcePathStyle: row.force_path_style,
  // The secret is never sent back; the dashboard only needs to know there is one.
  hasSecret: Boolean(row.secret_access_key),
});

/** Finishes provisioning that an API restart interrupted. */
export async function resumeDatabases(log: (message: string) => void) {
  const { rows } = await db.query<DatabaseRow>("SELECT * FROM databases WHERE status = 'creating'");
  for (const row of rows) await provision(openDatabase(row), log);
}

export function registerDatabases(app: FastifyInstance) {
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "Database not found" });
  const load = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const database = await ownDatabase(req.caller, req.params.id);
    if (!database) notFound(reply);
    return database;
  };

  app.get("/databases/engines", async () => Object.entries(ENGINES).map(([id, spec]) => ({
    id, label: spec.label, versions: spec.versions, envVar: spec.envVar, port: spec.port,
  })));

  app.get("/databases", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params: unknown[] = [];
    const { rows } = await db.query(
      `SELECT d.id, d.name, d.engine, d.version, d.status, d.public, d.public_port, d.created_at, d.backup_interval_hours,
              d.container_name,
              (SELECT COUNT(*)::int FROM database_links l WHERE l.database_id = d.id) AS links,
              (SELECT json_build_object('status', b.status, 'finished_at', b.finished_at, 'error_message', b.error_message)
               FROM database_backups b WHERE b.database_id = d.id ORDER BY b.created_at DESC LIMIT 1) AS last_backup
       FROM databases d WHERE ${owned(req.caller, "d", params)} ORDER BY d.created_at DESC`, params);
    return Promise.all(rows.map(async ({ container_name, ...row }) => ({ ...row, state: await databaseState({ container_name }) })));
  });

  app.post<{ Body: { name: string; engine: string; version?: string; memoryLimitMb?: number } }>("/databases", { schema: { body: {
    type: "object", required: ["name", "engine"], properties: {
      name: { type: "string", maxLength: 63 },
      engine: { type: "string" },
      version: { type: "string", maxLength: 20 },
      memoryLimitMb: { type: "integer", minimum: 128, maximum: 16384 },
    },
  } } }, async (req, reply) => {
    const { engine, memoryLimitMb = 512 } = req.body;
    const name = req.body.name.trim().toLowerCase();
    if (!NAME.test(name)) return reply.code(400).send({ error: "The name may use lowercase letters, digits and dashes, not starting or ending with a dash." });
    if (!isEngine(engine)) return reply.code(400).send({ error: `Unknown engine. Choose one of: ${Object.keys(ENGINES).join(", ")}` });
    const spec = ENGINES[engine];
    const version = req.body.version || spec.versions[0];
    if (!spec.versions.includes(version)) return reply.code(400).send({ error: `${spec.label} versions: ${spec.versions.join(", ")}` });
    if (!req.caller.admin) {
      if (memoryLimitMb > USER_LIMITS.memoryLimitMb) return reply.code(403).send({ error: `Accounts can use up to ${USER_LIMITS.memoryLimitMb} MB of memory per database` });
      const { rows: [{ count }] } = await db.query("SELECT COUNT(*)::int AS count FROM databases WHERE user_id = $1", [req.caller.id]);
      if (count >= MAX_DATABASES) return reply.code(403).send({ error: `Accounts can have up to ${MAX_DATABASES} databases. Delete one or ask an admin.` });
    }
    const id = (await db.query("SELECT gen_random_uuid() AS id")).rows[0].id as string;
    const names = databaseNames(id);
    const dbName = name.replace(/-/g, "_");
    let database: DatabaseRow;
    try {
      ({ rows: [database] } = await db.query<DatabaseRow>(
        `INSERT INTO databases (id, user_id, name, engine, version, container_name, volume_name, db_name, username, password, memory_limit_mb)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [id, req.caller.id, name, engine, version, names.container, names.volume, dbName,
          engine === "redis" ? "default" : "runix", await seal(randomBytes(24).toString("hex")), memoryLimitMb]));
      database = openDatabase(database);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: `You already have a database named ${name}` });
      throw error;
    }
    // Pulling the image and the first start can take a while; the dashboard polls the status.
    provision(database, message => req.log.info(message));
    return reply.code(201).send({ id: database.id, name, engine, version, status: "creating" });
  });

  app.get<{ Params: { id: string } }>("/databases/:id", { schema: { params: uuidParams } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    reply.header("Cache-Control", "no-store");
    const spec = ENGINES[database.engine];
    const [links, backups, restores, state] = await Promise.all([
      db.query(`SELECT l.project_id, l.env_var, p.name AS project_name, p.slug FROM database_links l
                JOIN projects p ON p.id = l.project_id WHERE l.database_id = $1 ORDER BY p.name`, [database.id]),
      db.query(`SELECT b.id, b.status, b.trigger, b.location, b.size_bytes, b.error_message, b.created_at, b.started_at, b.finished_at,
                       b.destination_id, bd.name AS destination_name, bd.kind AS destination_kind
                FROM database_backups b LEFT JOIN backup_destinations bd ON bd.id = b.destination_id
                WHERE b.database_id = $1 ORDER BY b.created_at DESC LIMIT 50`, [database.id]),
      db.query(`SELECT r.id, r.status, r.error_message, r.created_at, r.finished_at, r.backup_id, b.created_at AS backup_created_at,
                       src.name AS source_name
                FROM database_restores r LEFT JOIN database_backups b ON b.id = r.backup_id
                LEFT JOIN databases src ON src.id = b.database_id
                WHERE r.database_id = $1 ORDER BY r.created_at DESC LIMIT 20`, [database.id]),
      databaseState(database),
    ]);
    return {
      id: database.id, name: database.name, engine: database.engine, engineLabel: spec.label, version: database.version,
      status: (database as { status: string }).status, statusMessage: (database as { status_message: string | null }).status_message,
      state, containerName: database.container_name, volumeName: database.volume_name, memoryLimitMb: database.memory_limit_mb,
      dbName: database.db_name, username: database.username, password: database.password,
      port: spec.port, defaultEnvVar: spec.envVar,
      internalUrl: internalUrl(database),
      public: database.public, publicPort: database.public_port, publicHost: baseDomain, mode: runixMode,
      publicUrl: publicUrl(database, baseDomain),
      backup: {
        destinationId: (database as { backup_destination_id?: string | null }).backup_destination_id ?? null,
        intervalHours: (database as { backup_interval_hours?: number }).backup_interval_hours ?? 0,
        keep: (database as { backup_keep?: number }).backup_keep ?? 7,
        nextAt: (database as { next_backup_at?: string | null }).next_backup_at ?? null,
      },
      links: links.rows, backups: backups.rows, restores: restores.rows,
    };
  });

  app.patch<{ Params: { id: string }; Body: {
    public?: boolean; publicPort?: number | null; backupDestinationId?: string | null; backupIntervalHours?: number; backupKeep?: number;
  } }>("/databases/:id", { schema: { params: uuidParams, body: { type: "object", properties: {
    public: { type: "boolean" },
    publicPort: { anyOf: [{ type: "integer", minimum: 1024, maximum: 65535 }, { type: "null" }] },
    backupDestinationId: { anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] },
    backupIntervalHours: { type: "integer", minimum: 0, maximum: 720 },
    backupKeep: { type: "integer", minimum: 1, maximum: 365 },
  } } } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    const { body } = req;
    if (body.backupDestinationId && !await ownDestination(req.caller, body.backupDestinationId)) {
      return reply.code(404).send({ error: "Backup destination not found" });
    }
    const destination = body.backupDestinationId !== undefined ? body.backupDestinationId
      : (database as { backup_destination_id?: string | null }).backup_destination_id ?? null;
    if ((body.backupIntervalHours ?? 0) > 0 && !destination) {
      return reply.code(400).send({ error: "Choose where backups go before scheduling them." });
    }
    await db.query(
      `UPDATE databases SET
         backup_destination_id = CASE WHEN $2 THEN $3::uuid ELSE backup_destination_id END,
         backup_interval_hours = COALESCE($4, backup_interval_hours),
         backup_keep = COALESCE($5, backup_keep),
         -- A new schedule starts with a backup one interval from now.
         next_backup_at = CASE WHEN $4::int IS NULL THEN next_backup_at WHEN $4 = 0 THEN NULL
                               ELSE NOW() + make_interval(hours => $4) END
       WHERE id = $1`,
      [database.id, body.backupDestinationId !== undefined, body.backupDestinationId ?? null, body.backupIntervalHours ?? null,
        body.backupKeep ?? null]);

    const publicChange = body.public !== undefined && (body.public !== database.public ||
      (body.public && body.publicPort !== undefined && body.publicPort !== database.public_port));
    if (publicChange) {
      // Docker cannot add or remove a published port on a running container: recreate it on its volume.
      const publicPort = body.public ? body.publicPort ?? null : null;
      try {
        await db.query("UPDATE databases SET public = $2, public_port = $3, status = 'creating', status_message = NULL WHERE id = $1",
          [database.id, body.public, publicPort]);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: `Port ${publicPort} is used by another database` });
        throw error;
      }
      const updated = { ...database, public: body.public!, public_port: publicPort };
      await provision(updated, message => req.log.info(message));
      const { rows: [after] } = await db.query("SELECT status, status_message FROM databases WHERE id = $1", [database.id]);
      if (after.status === "error") {
        // Usually the port is taken. Go back to how it was, so the database is not left stopped.
        await db.query("UPDATE databases SET public = $2, public_port = $3, status = 'creating', status_message = NULL WHERE id = $1",
          [database.id, database.public, database.public_port]);
        await provision(database, message => req.log.info(message));
        return reply.code(502).send({ error: `${String(after.status_message).replace(/\.$/, "")}. The database runs as before (${database.public ? `public on port ${database.public_port}` : "private"}).` });
      }
    }
    const { rows: [row] } = await db.query("SELECT status, status_message, public, public_port FROM databases WHERE id = $1", [database.id]);
    if (row.status === "error") return reply.code(502).send({ error: row.status_message });
    return { public: row.public, publicPort: row.public_port };
  });

  app.post<{ Params: { id: string } }>("/databases/:id/restart", { schema: { params: uuidParams } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    await db.query("UPDATE databases SET status = 'creating', status_message = NULL WHERE id = $1", [database.id]);
    // A new container on the same volume: the data stays.
    await provision(database, message => req.log.info(message));
    const { rows: [row] } = await db.query("SELECT status, status_message FROM databases WHERE id = $1", [database.id]);
    return row.status === "error" ? reply.code(502).send({ error: row.status_message }) : reply.code(204).send();
  });

  app.delete<{ Params: { id: string } }>("/databases/:id", { schema: { params: uuidParams } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    await db.query("DELETE FROM databases WHERE id = $1", [database.id]);
    await removeDatabaseContainer(database, true);
    // Backup files stay in their destination: they may be the only copy someone still needs.
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------------------------------------
  // Links

  app.post<{ Params: { id: string }; Body: { projectId: string; envVar?: string } }>("/databases/:id/links", { schema: {
    params: uuidParams,
    body: { type: "object", required: ["projectId"], properties: {
      projectId: { type: "string", format: "uuid" }, envVar: { type: "string", pattern: ENV_NAME, maxLength: 128 },
    } },
  } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    // Only link to projects the caller manages. The app receives the database password.
    if (!await canAccessProject(req.caller, req.body.projectId)) return reply.code(404).send({ error: "Project not found" });
    const envVar = req.body.envVar || ENGINES[database.engine].envVar;
    const { rows: [project] } = await db.query("SELECT env_vars, server_id FROM projects WHERE id = $1", [req.body.projectId]);
    if (project?.server_id) return reply.code(409).send({ error: "Private databases can only link to local projects." });
    if (project.env_vars?.[envVar] !== undefined) {
      return reply.code(409).send({ error: `The project already has a variable named ${envVar}. Remove it first, or link under another name.` });
    }
    try {
      await db.query("INSERT INTO database_links (database_id, project_id, env_var) VALUES ($1, $2, $3)",
        [database.id, req.body.projectId, envVar]);
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      const constraint = (error as { constraint?: string }).constraint ?? "";
      return reply.code(409).send({ error: constraint === "database_links_pkey"
        ? "This database is already linked to that project."
        : `Another linked database already provides ${envVar} to that project. Choose another variable name.` });
    }
    return reply.code(201).send({ projectId: req.body.projectId, envVar });
  });

  app.delete<{ Params: { id: string; projectId: string } }>("/databases/:id/links/:projectId", { schema: {
    params: { type: "object", properties: { id: { type: "string", format: "uuid" }, projectId: { type: "string", format: "uuid" } } },
  } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    const removed = await db.query("DELETE FROM database_links WHERE database_id = $1 AND project_id = $2", [database.id, req.params.projectId]);
    return removed.rowCount ? reply.code(204).send() : reply.code(404).send({ error: "Link not found" });
  });

  // The databases a project reads, for its Environment variables page (names only, no secrets).
  app.get<{ Params: { id: string } }>("/projects/:id/databases", { schema: { params: uuidParams } }, async (req) => {
    const { rows } = await db.query(
      `SELECT d.id, d.name, d.engine, l.env_var FROM database_links l JOIN databases d ON d.id = l.database_id
       WHERE l.project_id = $1 ORDER BY l.env_var`, [req.params.id]);
    return rows;
  });

  // ---------------------------------------------------------------------------------------------
  // Backups and restores (the worker runs them)

  app.post<{ Params: { id: string }; Body: { destinationId?: string } }>("/databases/:id/backups", { schema: {
    params: uuidParams, body: { type: "object", nullable: true, properties: { destinationId: { type: "string", format: "uuid" } } },
  } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    const destinationId = req.body?.destinationId ?? (database as { backup_destination_id?: string | null }).backup_destination_id;
    if (!destinationId) return reply.code(400).send({ error: "Choose where backups go first." });
    if (!await ownDestination(req.caller, destinationId)) return reply.code(404).send({ error: "Backup destination not found" });
    const { rows: [backup] } = await db.query(
      `INSERT INTO database_backups (database_id, destination_id, engine, version, source_db_name, trigger)
       VALUES ($1, $2, $3, $4, $5, 'manual') RETURNING id, status, created_at`,
      [database.id, destinationId, database.engine, database.version, database.db_name]);
    return reply.code(202).send(backup);
  });

  app.delete<{ Params: { id: string; backupId: string } }>("/databases/:id/backups/:backupId", { schema: {
    params: { type: "object", properties: { id: { type: "string", format: "uuid" }, backupId: { type: "string", format: "uuid" } } },
  } }, async (req, reply) => {
    const database = await load(req, reply);
    if (!database) return;
    const { rows: [backup] } = await db.query(
      "SELECT * FROM database_backups WHERE id = $1 AND database_id = $2 AND status IN ('succeeded', 'failed')", [req.params.backupId, database.id]);
    if (!backup) return reply.code(404).send({ error: "Backup not found (or still running)" });
    if (backup.location && backup.destination_id) {
      const { rows: [destination] } = await db.query<Destination>("SELECT * FROM backup_destinations WHERE id = $1", [backup.destination_id]);
      if (destination) await deleteBackup(destination, backup.location).catch(error => {
        throw Object.assign(new Error(`Could not delete the backup file: ${error.message}`), { statusCode: 502 });
      });
    }
    await db.query("DELETE FROM database_backups WHERE id = $1", [backup.id]);
    return reply.code(204).send();
  });

  /** :id is the target, whose data is replaced; the backup may come from any of the caller's databases of that engine. */
  app.post<{ Params: { id: string }; Body: { backupId: string; confirm: string } }>("/databases/:id/restore", { schema: {
    params: uuidParams,
    body: { type: "object", required: ["backupId", "confirm"], properties: {
      backupId: { type: "string", format: "uuid" }, confirm: { type: "string", maxLength: 100 },
    } },
  } }, async (req, reply) => {
    const target = await load(req, reply);
    if (!target) return;
    // The client must name the database it is about to overwrite.
    if (req.body.confirm !== target.name) return reply.code(400).send({ error: `Type the target database's name (${target.name}) to confirm.` });
    const params: unknown[] = [req.body.backupId];
    const { rows: [backup] } = await db.query(
      `SELECT b.id, b.engine, b.status FROM database_backups b JOIN databases d ON d.id = b.database_id
       WHERE b.id = $1 AND ${owned(req.caller, "d", params)}`, params);
    if (!backup) return reply.code(404).send({ error: "Backup not found" });
    if (backup.status !== "succeeded") return reply.code(409).send({ error: "Only a finished backup can be restored" });
    if (backup.engine !== target.engine) {
      return reply.code(400).send({ error: `This is a ${backup.engine} backup; ${target.name} is ${target.engine}.` });
    }
    const { rows: [busy] } = await db.query(
      "SELECT 1 FROM database_restores WHERE database_id = $1 AND status IN ('queued', 'running')", [target.id]);
    if (busy) return reply.code(409).send({ error: "A restore into this database is already running" });
    const { rows: [restore] } = await db.query(
      "INSERT INTO database_restores (database_id, backup_id) VALUES ($1, $2) RETURNING id, status, created_at", [target.id, backup.id]);
    return reply.code(202).send(restore);
  });

  // ---------------------------------------------------------------------------------------------
  // Backup destinations

  app.get("/backup-destinations", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params: unknown[] = [];
    const { rows } = await db.query(`SELECT * FROM backup_destinations b WHERE ${owned(req.caller, "b", params)} ORDER BY b.created_at`, params);
    return rows.map(destinationView);
  });

  app.post<{ Body: {
    name: string; kind: "local" | "s3"; path?: string; endpoint?: string; region?: string; bucket?: string; prefix?: string;
    accessKeyId?: string; secretAccessKey?: string; forcePathStyle?: boolean;
  } }>("/backup-destinations", { schema: { body: {
    type: "object", required: ["name", "kind"], properties: {
      name: { type: "string", minLength: 1, maxLength: 100 }, kind: { enum: ["local", "s3"] },
      path: { type: "string", maxLength: 1000 }, endpoint: { type: "string", maxLength: 500 }, region: { type: "string", maxLength: 100 },
      bucket: { type: "string", maxLength: 255 }, prefix: { type: "string", maxLength: 500 },
      accessKeyId: { type: "string", maxLength: 500 }, secretAccessKey: { type: "string", maxLength: 1000 },
      forcePathStyle: { type: "boolean" },
    },
  } } }, async (req, reply) => {
    const body = req.body;
    let folder: string | null = null;
    if (body.kind === "local") {
      folder = body.path?.trim() || null;
      // Any folder on the server is root-equivalent; accounts that are not admins use data/backups.
      if (folder && !req.caller.admin) return reply.code(403).send({ error: "Only an admin can choose a folder; leave it empty to use the default." });
      if (folder && !path.isAbsolute(folder)) return reply.code(400).send({ error: "Give an absolute folder path." });
    } else {
      for (const field of ["endpoint", "bucket", "accessKeyId", "secretAccessKey"] as const) {
        if (!body[field]?.trim()) return reply.code(400).send({ error: `${field} is required for S3 storage` });
      }
      try {
        if (!/^https?:$/.test(new URL(body.endpoint!).protocol)) throw new Error();
      } catch {
        return reply.code(400).send({ error: "The endpoint must be an http(s) URL, for example https://s3.eu-central-1.amazonaws.com" });
      }
    }
    const { rows: [row] } = await db.query(
      `INSERT INTO backup_destinations (user_id, name, kind, path, endpoint, region, bucket, prefix, access_key_id, secret_access_key, force_path_style)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [req.caller.id, body.name.trim(), body.kind, folder,
        body.kind === "s3" ? body.endpoint!.trim().replace(/\/+$/, "") : null, body.kind === "s3" ? body.region?.trim() || "us-east-1" : null,
        body.kind === "s3" ? body.bucket!.trim() : null, body.prefix?.trim() ?? "",
        body.kind === "s3" ? body.accessKeyId!.trim() : null, body.kind === "s3" ? await seal(body.secretAccessKey!) : null,
        body.forcePathStyle ?? true]);
    return reply.code(201).header("Cache-Control", "no-store").send(destinationView(row));
  });

  app.post<{ Params: { id: string } }>("/backup-destinations/:id/test", { schema: { params: uuidParams } }, async (req, reply) => {
    const destination = await ownDestination(req.caller, req.params.id);
    if (!destination) return reply.code(404).send({ error: "Backup destination not found" });
    try {
      await testDestination(destination);
      return { ok: true };
    } catch (error) {
      return reply.code(502).send({ error: `The test failed: ${(error as Error).message}` });
    }
  });

  app.delete<{ Params: { id: string } }>("/backup-destinations/:id", { schema: { params: uuidParams } }, async (req, reply) => {
    const destination = await ownDestination(req.caller, req.params.id);
    if (!destination) return reply.code(404).send({ error: "Backup destination not found" });
    // Schedules that used it stop; stored files stay where they are.
    await db.query("UPDATE databases SET backup_interval_hours = 0, next_backup_at = NULL WHERE backup_destination_id = $1", [destination.id]);
    await db.query("DELETE FROM backup_destinations WHERE id = $1", [destination.id]);
    return reply.code(204).send();
  });
}
