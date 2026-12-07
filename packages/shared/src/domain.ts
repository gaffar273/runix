export const baseDomain = (process.env.RUNIX_BASE_DOMAIN || "localhost").toLowerCase();

export function projectUrl(slug: string) {
  return baseDomain === "localhost"
    ? `http://${slug}.localhost:${process.env.PROXY_PORT || 8080}`
    : `https://${slug}.${baseDomain}`;
}

/** Redis key caching which project a custom domain serves ("" = not a custom domain). */
export const domainKey = (hostname: string) => `runix:domain:${hostname}`;

/**
 * Checks a custom domain typed by a user and returns it lowercased, without a scheme, path,
 * port or trailing dot. Throws a message for the user when it cannot be used.
 */
export function normalizeCustomDomain(input: string) {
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
  if (hostname === baseDomain || hostname.endsWith(`.${baseDomain}`)) {
    throw new Error(`Hostnames under ${baseDomain} belong to Runix itself`);
  }
  return hostname;
}

export function projectSlug(hostname: string) {
  if (!hostname.endsWith(`.${baseDomain}`)) return null;
  const slug = hostname.slice(0, -(baseDomain.length + 1));
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) ? slug : null;
}
