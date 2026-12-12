import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";
import { enqueueDeployment, type createRedisClient } from "@runix/queue";

const MAX_UPLOAD_BYTES = (Number(process.env.RUNIX_UPLOAD_MAX_MB) || 100) * 1024 * 1024;
/** Uploaded folders kept per project; the newest one is what "Deploy" in the dashboard rebuilds. */
const KEEP_UPLOADS = 3;
export const UPLOADS_ROOT = path.resolve("data", "uploads");

class TooLarge extends Error {}

export function registerUploads(app: FastifyInstance, redis: ReturnType<typeof createRedisClient>,
  canAccess: (req: any, projectId: string) => Promise<boolean>) {
  app.register(async (scope) => {
    // The body is streamed to disk, not buffered: Fastify's body limit does not apply here.
    scope.addContentTypeParser("application/gzip", (_req, payload, done) => done(null, payload));

    /** `runix deploy`: a .tar.gz of the project folder becomes a new deployment. */
    scope.post<{ Params: { id: string }; Body: Readable }>("/projects/:id/uploads", {
      schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } }
    }, async (req, reply) => {
      if (!await canAccess(req, req.params.id)) return reply.code(404).send({ error: "Project not found" });
      const project = await db.query("SELECT compose_template FROM projects WHERE id=$1", [req.params.id]);
      if (project.rows[0]?.compose_template) return reply.code(400).send({ error: "Template projects do not accept uploads" });
      const declared = Number(req.headers["content-length"]);
      if (declared > MAX_UPLOAD_BYTES) {
        return reply.code(413).send({ error: `Uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB (RUNIX_UPLOAD_MAX_MB)` });
      }
      if (!req.body || typeof (req.body as Readable).pipe !== "function") {
        return reply.code(415).send({ error: "Send the folder as application/gzip" });
      }

      const id = randomUUID();
      const dir = path.join(UPLOADS_ROOT, req.params.id);
      const file = path.join(dir, id + ".tar.gz");
      await mkdir(dir, { recursive: true });
      let size = 0;
      try {
        await pipeline(req.body, new Transform({
          transform(chunk, _encoding, callback) {
            size += chunk.length;
            callback(size > MAX_UPLOAD_BYTES ? new TooLarge() : null, chunk);
          },
        }), createWriteStream(file + ".part", { flags: "wx" }));
        await rename(file + ".part", file);
      } catch (error) {
        await rm(file + ".part", { force: true });
        if (error instanceof TooLarge) {
          return reply.code(413).send({ error: `Uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB (RUNIX_UPLOAD_MAX_MB)` });
        }
        throw error;
      }

      const { rows: [deployment] } = await db.query(
        `INSERT INTO deployments (id, project_id, source_archive) SELECT $1, id, $2 FROM projects WHERE id = $3
         RETURNING id, project_id, status, created_at`,
        [id, path.relative(process.cwd(), file), req.params.id]);
      if (!deployment) {
        await rm(file, { force: true });
        return reply.code(404).send({ error: "Project not found" });
      }
      try {
        await enqueueDeployment(redis, id);
        await db.query("UPDATE deployments SET enqueued_at = NOW() WHERE id = $1", [id]);
      } catch (error) {
        req.log.warn({ err: error }, "Could not enqueue deployment; the worker will pick it up");
      }

      // Older uploads are only needed while their deployments might still be rebuilt.
      const { rows: stale } = await db.query(
        `SELECT DISTINCT ON (source_archive) source_archive, created_at FROM deployments
         WHERE project_id = $1 AND source_archive IS NOT NULL ORDER BY source_archive, created_at DESC`, [req.params.id]);
      stale.sort((a, b) => b.created_at - a.created_at);
      for (const { source_archive } of stale.slice(KEEP_UPLOADS)) {
        const target = path.resolve(source_archive);
        if (path.dirname(target) === dir) await rm(target, { force: true }).catch(() => {});
      }
      return reply.code(201).send({ ...deployment, bytes: size });
    });
  });
}
