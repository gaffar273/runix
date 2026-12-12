import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import { readFile, statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

function ticks() {
  return cpus().map(({ times }) => ({
    idle: times.idle, total: times.user + times.nice + times.sys + times.idle + times.irq,
  }));
}

export function cpuUsage(before: ReturnType<typeof ticks>, after: ReturnType<typeof ticks>) {
  const perCore = after.map(({ total, idle }, index) => {
    const first = before[index];
    if (!first || total <= first.total) return null;
    return Math.max(0, Math.min(100, 100 * (1 - (idle - first.idle) / (total - first.total))));
  });
  const measured = perCore.filter(n => n !== null);
  return { perCore, percent: measured.length ? measured.reduce((sum, n) => sum + n, 0) / measured.length : null };
}

export function memoryStats(info: string) {
  const kb = (field: string) => Number(new RegExp("^" + field + ":\\s+(\\d+)", "m").exec(info)?.[1]) * 1024;
  const total = kb("MemTotal") || totalmem();
  const available = kb("MemAvailable");
  const swap = kb("SwapTotal") || 0;
  return { total, used: total - (Number.isFinite(available) ? available : freemem()),
    swap, swapUsed: swap - (kb("SwapFree") || 0) };
}

async function measure() {
  const before = ticks();
  const [, info, disk] = await Promise.all([
    delay(500), readFile("/proc/meminfo", "utf8").catch(() => ""),
    statfs(process.cwd()).catch(() => null),
  ]);
  return {
    time: Date.now(), cpu: cpuUsage(before, ticks()), memory: memoryStats(info),
    load: process.platform === "win32" ? null : loadavg(), uptime: uptime(),
    disk: disk ? { total: disk.blocks * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize,
      available: disk.bavail * disk.bsize } : null,
    compose: Boolean(process.env.RUNIX_COMPOSE_PROJECT),
  };
}

// Use a fresh interval even if the dashboard was closed for hours.
let sample: ReturnType<typeof measure> | undefined;
let sampledAt = 0;
export function hostMetrics() {
  if (!sample || Date.now() - sampledAt > 2000) {
    sampledAt = Date.now();
    sample = measure();
  }
  return sample;
}
