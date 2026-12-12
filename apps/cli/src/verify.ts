import assert from "node:assert/strict";

type Provider = "cloudflare" | "funnel";
type Project = { id: string; slug: string; server_id?: string; active_deployment_id?: string };
type Node = { project: Project | null; hostname: string | null; status: string };

function origin(value: string) {
  const url = new URL(value);
  assert(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/",
    "Use an HTTPS origin without credentials, query, fragment or path");
  return url;
}

// Public probes must never inherit a Runix bearer token or follow redirects.
async function read(url: URL, path: string, provider?: Provider) {
  const target = new URL(path, url);
  let response;
  try {
    response = await fetch(target, { redirect: "error", signal: AbortSignal.timeout(15000), cache: "no-store" });
  } catch {
    throw new Error("Cannot reach " + target.href + ". Check DNS, TLS and redirects.");
  }
  assert(response.status === 200, target.href + " returned HTTP " + response.status);
  if (provider) {
    assert(response.headers.get("x-runix-ingress") === provider, provider === "funnel"
      ? "No public Funnel signal. Test from outside the tailnet and check the Runix Caddy version."
      : "No Cloudflare signal at " + url.hostname + ". Check the tunnel origin on port 8081 and the Runix Caddy version.");
  }
  return response.text();
}

export async function verifyPublic(provider: string, target: string, marker: string, base?: string, expectedId?: string) {
  assert((provider === "cloudflare" || provider === "funnel") && target && marker?.trim(),
    "Expected cloudflare <app-url> <page-text> <dashboard-url> or funnel <app-url> <page-text>");
  const app = origin(target);
  const path = "/.well-known/runix-instance";
  if (provider === "cloudflare") {
    assert(base, "Supply the Cloudflare dashboard URL");
    const dashboard = origin(base);
    assert(app.hostname.endsWith("." + dashboard.hostname), "Use the app's subdomain under the dashboard domain");
    const health = JSON.parse(await read(dashboard, "/api/health"));
    assert(health.postgres === "ok" && health.redis === "ok", "Runix health check failed");
    const id = await read(dashboard, path, provider);
    assert(!expectedId || id === expectedId, "Dashboard does not reach the selected Runix server");
    expectedId = id;
  } else {
    assert(!base && app.hostname.endsWith(".ts.net"), "Expected the app's Funnel hostname only");
  }
  const id = await read(app, path, provider);
  assert(/^[0-9a-f-]{36}$/.test(id) && (!expectedId || id === expectedId), "App does not reach the expected Runix server");
  assert((await read(app, "/")).includes(marker), "Expected public text missing from app HTML");
  return app.hostname;
}

export async function verifyProject(args: string[], get: (route: string) => Promise<Response>) {
  const [provider, slug, marker] = args;
  assert(args.length === 3 && ["cloudflare", "funnel"].includes(provider) && slug && marker.trim(),
    "Usage: runix verify cloudflare|funnel <slug> <page-text>");
  const projects = await (await get("/projects")).json() as Project[];
  const project = projects.find(p => p.slug === slug);
  assert(project && !project.server_id && project.active_deployment_id, "Choose a deployed project on this Runix host");
  const id = await (await get("/internal/instance")).text();
  assert(/^[0-9a-f-]{36}$/.test(id), "Cannot identify the selected Runix server");
  if (provider === "cloudflare") {
    const { tunnel, baseDomain } = await (await get("/admin/tunnel")).json() as {
      tunnel: { status: string } | null; baseDomain: string;
    };
    assert(tunnel?.status === "connected", "Check the named connector in Settings → Cloudflare Tunnel");
    assert(baseDomain.includes("."), "Set a public base domain in Settings → Network");
    return verifyPublic(provider, "https://" + slug + "." + baseDomain, marker, "https://" + baseDomain, id);
  }
  const { funnels } = await (await get("/admin/tailscale")).json() as { funnels: Node[] };
  const node = funnels.find(n => n.project?.id === project.id);
  assert(node?.status === "connected" && node.hostname, "Check this app's node in Settings → Tailscale Funnel");
  return verifyPublic(provider, "https://" + node.hostname, marker, undefined, id);
}
