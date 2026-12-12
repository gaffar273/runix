import { createSign } from "node:crypto";
import { db } from "./client.js";

/** The GitHub App this Runix instance created from the dashboard (GitHub's manifest flow). */
export type GithubApp = {
  id: number;
  slug: string;
  name: string;
  htmlUrl: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  webhookSecret: string;
};

export class GithubError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** "owner/repo" in lower case for a github.com repository URL, otherwise undefined. */
export function githubRepo(url: string) {
  return /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/i
    .exec(url.trim())?.[1].replace(/\.git$/i, "").toLowerCase();
}

let cached: { app: GithubApp | null; at: number } | null = null;

export async function getGithubApp(): Promise<GithubApp | null> {
  if (cached && Date.now() - cached.at < 30_000) return cached.app;
  const { rows: [row] } = await db.query("SELECT value FROM settings WHERE key = 'github_app'");
  cached = { app: row?.value ?? null, at: Date.now() };
  return cached.app;
}

export async function saveGithubApp(app: GithubApp | null) {
  if (app) {
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('github_app', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify(app)]);
  } else {
    await db.query("DELETE FROM settings WHERE key = 'github_app'");
    await db.query("DELETE FROM github_installations");
  }
  cached = null;
  tokens.clear();
}

/** Calls the GitHub REST API. `token` is an app JWT, an installation token or a user token. */
export async function github<T = any>(route: string, options: { token?: string; method?: string; body?: object } = {}): Promise<T> {
  const { token, method = "GET", body } = options;
  const response = await fetch(route.startsWith("https://") ? route : "https://api.github.com" + route, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Runix",
      ...(token && { Authorization: "Bearer " + token }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as { message?: string };
    throw new GithubError(response.status,
      `GitHub returned ${response.status} for ${method} ${route.split("?")[0]}${detail.message ? ": " + detail.message : ""}`);
  }
  return (response.status === 204 ? null : await response.json()) as T;
}

async function requireApp() {
  const app = await getGithubApp();
  if (!app) throw new GithubError(409, "GitHub is not connected. Set it up under Settings → GitHub.");
  return app;
}

/** A short-lived JWT that authenticates as the GitHub App itself. */
export async function appJwt() {
  const app = await requireApp();
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // iat is backdated against clock drift; GitHub allows at most 10 minutes.
  const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 60, exp: now + 540, iss: String(app.id) });
  return unsigned + "." + createSign("RSA-SHA256").update(unsigned).sign(app.privateKey, "base64url");
}

const tokens = new Map<number, { token: string; expires: number }>();

/** An installation access token (valid for an hour) that can read that installation's repositories. */
export async function installationToken(installationId: number) {
  const hit = tokens.get(installationId);
  if (hit && hit.expires - Date.now() > 5 * 60_000) return hit.token;
  const result = await github<{ token: string; expires_at: string }>(
    `/app/installations/${installationId}/access_tokens`, { method: "POST", token: await appJwt() });
  tokens.set(installationId, { token: result.token, expires: Date.parse(result.expires_at) });
  return result.token;
}

/**
 * The token to clone a GitHub repository with: one from the installation on the repository's
 * owner. Null when GitHub is not connected or no installation covers that owner (public repos
 * still clone without one).
 */
export async function repoToken(repoUrl: string, userId: string | null, projectId: string) {
  const name = githubRepo(repoUrl);
  if (!name || !await getGithubApp()) return null;
  // Stop borrowing the creator's installation if they no longer manage the project.
  // Unowned projects created with the root key can use any matching installation.
  const { rows } = await db.query(
    `SELECT i.id FROM github_installations i
     WHERE lower(i.account_login) = $1 AND ($2::uuid IS NULL OR EXISTS (
       SELECT 1 FROM github_installation_users u
       JOIN project_access a ON a.user_id=u.user_id AND a.project_id=$3
       WHERE u.installation_id=i.id AND u.user_id=$2 AND a.role IN ('owner','admin')))
     ORDER BY i.created_at`, [name.split("/")[0], userId, projectId]);
  for (const { id } of rows) {
    try {
      return await installationToken(Number(id));
    } catch (error) {
      // An uninstalled app answers 404: forget the installation and try the next one.
      if (error instanceof GithubError && error.status === 404) {
        await db.query("DELETE FROM github_installations WHERE id = $1", [id]);
        continue;
      }
      throw error;
    }
  }
  return null;
}
