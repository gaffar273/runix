import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { appJwt, db, getGithubApp, github, GithubError, githubRepo, installationToken, saveGithubApp } from "@runix/db";
import { enqueueDeployment, createRedisClient } from "@runix/queue";
import { pullRequest } from "./previews.js";
import { requireAdmin, type Caller } from "./auth.js";
import { affectsProject, type PushChanges } from "@runix/shared/source";

type Push = PushChanges & {
  ref?: string;
  deleted?: boolean;
  after?: string;
  repository?: { full_name?: string };
};

type Installation = { id: number; account: { login: string; type: string } | null };
type Repo = { full_name: string; private: boolean; default_branch: string; html_url: string; pushed_at: string | null };

function signedBy(secret: string | undefined, body: Buffer, signature: unknown) {
  if (!secret || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  return timingSafeEqual(createHmac("sha256", secret).update(body).digest(), Buffer.from(signature.slice(7), "hex"));
}

async function saveInstallation(installation: Installation, userId: string | null) {
  if (!installation.account) return;
  await db.query(
    `INSERT INTO github_installations (id, account_login, account_type) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET account_login = EXCLUDED.account_login, account_type = EXCLUDED.account_type`,
    [installation.id, installation.account.login, installation.account.type]);
  if (userId) {
    await db.query("INSERT INTO github_installation_users (installation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [installation.id, userId]);
  }
}

/** The installations a caller may deploy from: the ones they proved access to (the root key: all). */
async function installationsOf(caller: Caller) {
  const { rows } = caller.root
    ? await db.query("SELECT id, account_login, account_type, created_at FROM github_installations ORDER BY lower(account_login)")
    : await db.query(
        `SELECT i.id, i.account_login, i.account_type, i.created_at FROM github_installations i
         JOIN github_installation_users u ON u.installation_id = i.id WHERE u.user_id = $1 ORDER BY lower(i.account_login)`,
        [caller.id]);
  return rows;
}

export function registerGithub(app: FastifyInstance, redis: ReturnType<typeof createRedisClient>) {
  app.register(async (hooks) => {
    hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

    // One endpoint serves both repository webhooks (GITHUB_WEBHOOK_SECRET) and the GitHub App.
    hooks.post<{ Body: Buffer }>("/webhooks/github", async (req, reply) => {
      const githubApp = await getGithubApp();
      if (!process.env.GITHUB_WEBHOOK_SECRET && !githubApp) return reply.code(503).send({ error: "Webhook secret is missing" });
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: "Expected application/json" });

      const signature = req.headers["x-hub-signature-256"];
      if (!signedBy(process.env.GITHUB_WEBHOOK_SECRET, req.body, signature) &&
          !signedBy(githubApp?.webhookSecret, req.body, signature)) {
        return reply.code(401).send({ error: "Invalid signature" });
      }
      const event = req.headers["x-github-event"];
      if (event === "installation") {
        let payload: { action?: string; installation?: { id?: number } };
        try { payload = JSON.parse(req.body.toString("utf8")); } catch { return reply.code(400).send({ error: "Invalid JSON" }); }
        const { action, installation } = payload;
        if (action === "deleted" && installation?.id) await db.query("DELETE FROM github_installations WHERE id = $1", [installation.id]);
        return reply.code(204).send();
      }
      if (event === "pull_request") {
        const status = await pullRequest(req.body, req.headers["x-github-delivery"],
          signedBy(githubApp?.webhookSecret, req.body, signature), redis, req.log);
        if (status === 400) return reply.code(400).send({ error: "Invalid pull request delivery" });
        return reply.code(status).send(status === 202 ? { accepted: true } : undefined);
      }
      if (event !== "push") return reply.code(204).send();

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

      const projects = await db.query("SELECT id, repo_url, root_directory, watch_paths FROM projects WHERE branch = $1 AND preview_number IS NULL", [push.ref.slice(11)]);
      for (const project of projects.rows) {
        if (githubRepo(project.repo_url) !== name.toLowerCase()) continue;
        if (!affectsProject(push, project.root_directory, project.watch_paths)) continue;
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

  /** The GitHub App and the accounts that installed it. */
  app.get("/github", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const githubApp = await getGithubApp();
    if (!githubApp) return { app: null, installations: [], canManageApp: req.caller.admin };
    const rows = await installationsOf(req.caller);
    return {
      canManageApp: req.caller.admin,
      app: { name: githubApp.name, slug: githubApp.slug, htmlUrl: githubApp.htmlUrl, clientId: githubApp.clientId },
      installations: rows.map(row => ({
        ...row,
        manageUrl: row.account_type === "Organization"
          ? `https://github.com/organizations/${row.account_login}/settings/installations/${row.id}`
          : `https://github.com/settings/installations/${row.id}`,
      })),
    };
  });

  /** Step 2 of GitHub's manifest flow: trade the one-time code for the new app's credentials. */
  app.post<{ Body: { code: string } }>("/github/app", {
    schema: { body: { type: "object", required: ["code"], properties: { code: { type: "string", pattern: "^[\\w-]{1,200}$" } } } }
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (await getGithubApp()) return reply.code(409).send({ error: "A GitHub App is already connected. Remove it first." });
    const created = await github(`/app-manifests/${req.body.code}/conversions`, { method: "POST" });
    await saveGithubApp({
      id: created.id, slug: created.slug, name: created.name, htmlUrl: created.html_url,
      clientId: created.client_id, clientSecret: created.client_secret,
      privateKey: created.pem, webhookSecret: created.webhook_secret,
    });
    return reply.code(201).send({ slug: created.slug, name: created.name });
  });

  /** Forgets the GitHub App. Delete it on GitHub as well (its settings page) to revoke it there. */
  app.delete("/github/app", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await saveGithubApp(null);
    return reply.code(204).send();
  });

  /**
   * After someone installs the app (or signs in with it), GitHub sends them back with an OAuth
   * code. Its user token lists exactly the installations that person can access, so nobody can
   * attach an installation they do not control.
   */
  app.post<{ Body: { code: string } }>("/github/installations", {
    schema: { body: { type: "object", required: ["code"], properties: { code: { type: "string", pattern: "^[\\w-]{1,200}$" } } } }
  }, async (req, reply) => {
    const githubApp = await getGithubApp();
    if (!githubApp) return reply.code(409).send({ error: "GitHub is not connected" });
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Runix" },
      body: JSON.stringify({ client_id: githubApp.clientId, client_secret: githubApp.clientSecret, code: req.body.code }),
      signal: AbortSignal.timeout(15_000),
    });
    const grant = await response.json().catch(() => ({})) as { access_token?: string; error_description?: string };
    if (!grant.access_token) return reply.code(400).send({ error: grant.error_description || "GitHub did not accept the sign-in code" });

    const installations: Installation[] = [];
    for (let page = 1; page <= 10; page++) {
      const result = await github<{ installations: Installation[] }>(`/user/installations?per_page=100&page=${page}`,
        { token: grant.access_token });
      installations.push(...result.installations);
      if (result.installations.length < 100) break;
    }
    for (const installation of installations) await saveInstallation(installation, req.caller.id);
    return { installations: installations.length };
  });

  app.delete<{ Params: { id: string } }>("/github/installations/:id", {
    schema: { params: { type: "object", properties: { id: { type: "string", pattern: "^\\d{1,19}$" } } } }
  }, async (req, reply) => {
    // An account only drops its own link; the root key forgets the installation for everyone.
    const removed = req.caller.root
      ? await db.query("DELETE FROM github_installations WHERE id = $1", [req.params.id])
      : await db.query("DELETE FROM github_installation_users WHERE installation_id = $1 AND user_id = $2", [req.params.id, req.caller.id]);
    return reply.code(removed.rowCount ? 204 : 404).send();
  });

  /** Every repository the connected installations can read, most recently pushed first. */
  app.get("/github/repos", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!await getGithubApp()) return [];
    const rows = await installationsOf(req.caller);
    const repos: (Repo & { installation_id: number })[] = [];
    await Promise.all(rows.map(async ({ id, account_login }) => {
      try {
        const token = await installationToken(Number(id));
        for (let page = 1; page <= 5; page++) {
          const result = await github<{ repositories: Repo[] }>(`/installation/repositories?per_page=100&page=${page}`, { token });
          repos.push(...result.repositories.map(repo => ({ ...repo, installation_id: Number(id) })));
          if (result.repositories.length < 100) break;
        }
      } catch (error) {
        if (error instanceof GithubError && error.status === 404) {
          await db.query("DELETE FROM github_installations WHERE id = $1", [id]);
        } else {
          req.log.warn({ err: error, account: account_login }, "Could not list repositories");
        }
      }
    }));
    repos.sort((a, b) => (b.pushed_at ?? "").localeCompare(a.pushed_at ?? ""));
    return repos.map(repo => ({
      fullName: repo.full_name, private: repo.private, defaultBranch: repo.default_branch,
      url: repo.html_url, pushedAt: repo.pushed_at,
    }));
  });

  /** Confirms GitHub still accepts the app's credentials (for example after it was deleted on GitHub). */
  app.get("/github/app/check", async () => {
    const result = await github<{ slug: string }>("/app", { token: await appJwt() });
    return { ok: true, slug: result.slug };
  });
}
