export const baseDomain = (process.env.RUNIX_BASE_DOMAIN || "localhost").toLowerCase();

export function projectUrl(slug: string) {
  return baseDomain === "localhost"
    ? `http://${slug}.localhost:${process.env.PROXY_PORT || 8080}`
    : `https://${slug}.${baseDomain}`;
}

export function projectSlug(hostname: string) {
  if (!hostname.endsWith(`.${baseDomain}`)) return null;
  const slug = hostname.slice(0, -(baseDomain.length + 1));
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) ? slug : null;
}
