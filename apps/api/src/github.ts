import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { db } from "@runix/db";
import { enqueueDeployment, createRedisClient } from "@runix/queue";

type Push = {
  ref?: string;
  deleted?: boolean;
  after?: string;
  repository?: { full_name?: string };
};

function githubName(url: string) {
  return /^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/i
    .exec(url)?.[1].replace(/\.git$/i, "").toLowerCase();
}

export function registerGithub(app: FastifyInstance, redis: ReturnType<typeof createRedisClient>) {
  app.register(async (hooks) => {
    hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

    hooks.post<{ Body: Buffer }>("/webhooks/github", async (req, reply) => {
      const secret = process.env.GITHUB_WEBHOOK_SECRET;
      if (!secret) return reply.code(503).send({ error: "Webhook secret is missing" });
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: "Expected application/json" });

      const signature = req.headers["x-hub-signature-256"];
      const expected = createHmac("sha256", secret).update(req.body).digest();
      if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature) ||
          !timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) {
        return reply.code(401).send({ error: "Invalid signature" });
      }
      if (req.headers["x-github-event"] !== "push") return reply.code(204).send();

      let push: Push;
      try {
        push = JSON.parse(req.body.toString("utf8"));
      } catch {
        return reply.code(400).send({ error: "Invalid JSON" });
      }
      if (typeof push?.ref !== "string") return reply.code(400).send({ error: "Missing ref" });
      if (push.deleted || !push.ref.startsWith("refs/heads/")) return reply.code(204).send();
      const delivery = req.headers["x-github-delivery"];
      const name = push.repository?.full_name;
      if (typeof delivery !== "string" || !delivery || typeof name !== "string" ||
          !/^[a-f0-9]{40}$/.test(push.after ?? "")) {
        return reply.code(400).send({ error: "Invalid push delivery" });
      }

      const projects = await db.query("SELECT id, repo_url FROM projects WHERE branch = $1", [push.ref.slice(11)]);
      for (const project of projects.rows) {
        if (githubName(project.repo_url) !== name.toLowerCase()) continue;
        const result = await db.query(
          `INSERT INTO deployments (project_id, github_delivery, commit_sha) VALUES ($1, $2, $3)
           ON CONFLICT (project_id, github_delivery) DO UPDATE SET github_delivery = EXCLUDED.github_delivery
           RETURNING id, enqueued_at`,
          [project.id, delivery, push.after]
        );
        const deployment = result.rows[0];
        if (!deployment.enqueued_at) {
          await enqueueDeployment(redis, deployment.id);
          await db.query("UPDATE deployments SET enqueued_at = NOW() WHERE id = $1", [deployment.id]);
        }
      }
      return reply.code(202).send({ accepted: true });
    });
  });
}
