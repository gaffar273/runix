import type { RedisClient } from "./redis.js";

export type LogEntry = {
  time: number;
  source: string;
  level: "info" | "warn" | "error";
  text: string;
  status?: number;
  method?: string;
  latency?: number;
};

// Never store query parameters, headers, client addresses or common credentials in URLs.
export function requestPath(url: string) {
  return url.split(/[?#]/, 1)[0].slice(0, 512)
    .replace(/(\/(?:reset-password|reset|token|invite|verify|auth|magic-link)\/)[^/]+/gi, "$1[redacted]")
    .replace(/[a-z0-9_.%-]{32,}/gi, "[redacted]").replace(/[\x00-\x1f\x7f]/g, "");
}

export function logKey(projectId: string, channel: "access" | "proxy") {
  return "runix:logs:" + projectId + ":" + channel;
}

// A slug can be reused by a different owner. Only the immutable project ID scopes logs.
export function recordEvent(redis: RedisClient, projectId: string, channel: "access" | "proxy", entry: LogEntry) {
  if (!projectId || !redis.isReady) return;
  const key = logKey(projectId, channel);
  void redis.multi().xAdd(key, "*", { entry: JSON.stringify(entry) },
    { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: 500 } })
    .expire(key, 86400).exec().catch(() => {});
}
