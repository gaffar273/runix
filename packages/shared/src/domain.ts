import { readFileSync, watchFile } from "node:fs";
import path from "node:path";

const defaultDomain = (process.env.RUNIX_BASE_DOMAIN || "localhost").toLowerCase();

/**
 * How visitors reach this server:
 * - public: it has a public IP; Caddy gets HTTPS certificates itself.
 * - lan:    plain HTTP on the local network (home server, laptop), no certificates.
 * - tunnel: no public IP; a Cloudflare Tunnel carries traffic and HTTPS ends at Cloudflare.
 */
export type RunixMode = "public" | "lan" | "tunnel";
const defaultMode: RunixMode = (["public", "lan", "tunnel"] as const)
  .find(mode => mode === process.env.RUNIX_MODE?.trim().toLowerCase()) ?? "public";

export const networkDefaults = { mode: defaultMode, baseDomain: defaultDomain };
export let baseDomain = defaultDomain;
export let runixMode: RunixMode = defaultMode;
export const networkFile = process.env.RUNIX_NETWORK_DIR && path.join(process.env.RUNIX_NETWORK_DIR, "dashboard");

export function validNetwork(mode: string, domain: string) {
  return ["lan", "public", "tunnel"].includes(mode) && domain.length <= 253 &&
    domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    !/^[\d.]+$/.test(domain) && (mode === "lan" || (domain.includes(".") && !domain.endsWith(".localhost")));
}

// API, proxy and worker share an atomically replaced two-line file in Compose.
export function refreshNetwork() {
  if (!networkFile) return;
  try {
    const [mode, domain] = readFileSync(networkFile, "utf8").split("\n");
    if (!domain || !validNetwork(mode, domain)) throw new Error("Invalid saved network settings");
    baseDomain = domain;
    runixMode = mode as RunixMode;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    baseDomain = defaultDomain;
    runixMode = defaultMode;
  }
}
if (networkFile) {
  refreshNetwork();
  watchFile(networkFile, { interval: 500, persistent: false }, () => {
    try { refreshNetwork(); } catch (err) { console.error("Network settings:", (err as Error).message); }
  });
}

/** The port Caddy serves plain HTTP on, for URLs in LAN mode. */
const httpPort = Number(process.env.RUNIX_HTTP_PORT) || 80;

/** The scheme and optional port visitors use, for URLs of hostnames this server answers. */
export function publicOrigin(hostname: string) {
  return runixMode === "lan" ? `http://${hostname}${httpPort === 80 ? "" : `:${httpPort}`}` : `https://${hostname}`;
}

export function projectUrl(slug: string, server?: { domain?: string; https?: boolean; http_port?: number }) {
  if (server?.domain) return `${server.https ? "https" : "http"}://${slug}.${server.domain}${server.http_port && server.http_port !== 80 ? ":" + server.http_port : ""}`;
  // Local development: the proxy answers *.localhost directly, with no Caddy in front.
  if (baseDomain === "localhost" && runixMode === "public") return `http://${slug}.localhost:${process.env.PROXY_PORT || 8080}`;
  return publicOrigin(`${slug}.${baseDomain}`);
}

/** Redis key caching which project a custom domain serves ("" = not a custom domain). */
export const domainKey = (hostname: string) => `runix:domain:${hostname}`;

/**
 * Checks a custom domain typed by a user and returns it lowercased, without a scheme, path,
 * port or trailing dot. Throws a message for the user when it cannot be used.
 */
export function normalizeCustomDomain(input: string, allowSubdomain = false) {
  let hostname = input.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").split(/[/?#]/, 1)[0].replace(/\.$/, "");
  if (/:\d+$/.test(hostname)) hostname = hostname.replace(/:\d+$/, "");
  if (!hostname) throw new Error("Enter a domain, for example app.example.com");
  if (hostname.length > 253) throw new Error("A domain can be at most 253 characters long");
  if (/^[\d.]+$/.test(hostname) || hostname.includes(":")) throw new Error("Use a domain name, not an IP address");
  const labels = hostname.split(".");
  if (labels.length < 2) throw new Error("Use a full domain, for example app.example.com");
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("A domain may only contain letters, digits, hyphens and dots (use the xn-- form for other letters)");
  }
  if (hostname === baseDomain || (!allowSubdomain && hostname.endsWith(`.${baseDomain}`))) {
    throw new Error(`Hostnames under ${baseDomain} belong to Runix itself`);
  }
  return hostname;
}

/**
 * The www/apex counterpart of a custom domain: www.example.com for example.com and the other way
 * round. Null when there is none that could be used (www.com has no apex to redirect).
 */
export function wwwCounterpart(hostname: string) {
  const counterpart = hostname.startsWith("www.") ? hostname.slice(4) : `www.${hostname}`;
  try {
    return normalizeCustomDomain(counterpart);
  } catch {
    return null;
  }
}

/** Cached proxy answer for a hostname that redirects to `target` (slugs never contain ":"). */
export const redirectEntry = (target: string) => `redirect:${target}`;

export function projectSlug(hostname: string) {
  if (!hostname.endsWith(`.${baseDomain}`)) return null;
  const slug = hostname.slice(0, -(baseDomain.length + 1));
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) ? slug : null;
}
