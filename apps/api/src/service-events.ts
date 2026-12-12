// Shared with the standalone journal reader. Only emit known fields. Caddy startup
// output can contain its full environment and worker stdout includes user builds.
export type ServiceEvent = { time: number; source: string; text: string; level: "info" | "warn" | "error" };
const caddyMessages = new Set([
  "server running", "load complete", "serving initial configuration", "obtaining certificate",
  "certificate obtained successfully", "certificate renewed successfully", "renewing certificate",
  "could not get certificate from issuer", "could not get certificate", "will retry",
  "challenge failed", "authorization failed", "validations succeeded; finalizing order",
  "certificate expires soon; queuing for renewal", "enabling automatic TLS certificate management",
]);

export function serviceEvent(source: string, time: number, raw: string, priority = 6): ServiceEvent | undefined {
  if (!Number.isFinite(time) || !["api", "worker", "proxy", "caddy", "docker", "postgres", "redis", "system"].includes(source)) return;
  let data: Record<string, unknown> = {};
  if (raw.startsWith("{")) {
    try { data = JSON.parse(raw); } catch { return; }
  }
  const msg = typeof data.msg === "string" ? data.msg : raw;
  const level = priority <= 3 || data.level === "error" || Number(data.level) >= 50 ? "error" :
    priority === 4 || data.level === "warn" || data.level === 40 ? "warn" : "info";
  const event = (text: string): ServiceEvent => ({ time, source, level, text });
  if (source === "caddy" && caddyMessages.has(msg)) {
    const name = typeof data.identifier === "string" && /^[a-z0-9.-]{1,253}$/i.test(data.identifier) ? data.identifier : "";
    return event(name ? msg + " · " + name : msg);
  }
  if (source === "api" && msg === "request completed") {
    const code = (data.res as { statusCode?: number })?.statusCode;
    if (!Number.isInteger(code) || !code) return;
    const latency = typeof data.responseTime === "number" ? " · " + data.responseTime.toFixed(2) + " ms" : "";
    return { time, source, level: code >= 500 ? "error" : code >= 400 ? "warn" : "info", text: "HTTP " + code + latency };
  }
  if (source === "worker") {
    if (/^Worker .+ listening for deployments\.\.\.$/.test(msg)) return event("Worker listening for deployments");
    if (msg === "Worker stopped.") return event(msg);
    if (/^LIVE (STATIC SITE )?AT: /.test(msg)) return event("Deployment is live");
    const build = /^Building deployment: ([a-f0-9-]{36})$/.exec(msg);
    if (build) return event("Building deployment " + build[1].slice(0, 8));
    if (/^Deployment [a-f0-9-]{36} failed:/.test(msg)) return { ...event("Deployment failed"), level: "error" };
  }
  if (/^(Started|Stopped|Starting|Stopping) (runix@(worker|api|proxy)|caddy|docker)\.service\b/.test(msg))
    return event(msg.split(" ").slice(0, 2).join(" ").split(".service")[0]);
  if (msg.startsWith("Runix Proxy listening")) return event("Proxy listening");
  if (msg.startsWith("Server listening at")) return event("API listening");
  if (msg.startsWith("SIGTERM received")) return event("SIGTERM received, shutting down");
  if (msg.includes("database system is ready to accept connections")) return event("Database ready");
  if (msg.includes("Ready to accept connections")) return event("Ready to accept connections");
  if (msg.includes("Docker daemon") || msg.includes("Daemon has completed initialization")) return event("Docker daemon started");
  if (msg.startsWith("Proxy error for ") || msg.startsWith("Proxy lookup failed:"))
    return { ...event("Proxy could not reach an upstream"), level: "error" };
  if (level !== "info") return event("Service " + level + " · details withheld from the dashboard");
}
