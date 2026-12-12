// Executed in the local Compose API container. Only the calling launcher can stop hosting.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "redis";

const instance = readFileSync("/runix-network/instance", "utf8").trim();
const key = "hosting:pause:" + instance;
const redis = createClient({ url: "redis://redis:6379", socket: { reconnectStrategy: false } });
const duration = 120000;
const deadline = Date.now() + duration;
const token = "launcher:" + deadline + ":" + randomUUID();
// Never delete another launcher's countdown or a newer manual warning.
const release = () => redis.eval(
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
  { keys: [key], arguments: [token] });

async function countdown() {
  await redis.connect();
  if (!await redis.set(key, token, { NX: true, PX: duration + 15000 })) {
    throw new Error("A warning is already active. Cancel it in Hosting status first.");
  }
  let released = false;
  try {
    // Refuse to schedule a stop on an older installation that cannot display the warning.
    const response = await fetch("http://127.0.0.1:4000/hosting/warnings", {
      headers: { Authorization: "Bearer " + execFileSync("setup-key", { encoding: "utf8" }).trim() },
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !(await response.json()).automatic) throw new Error("Update Runix to enable automatic pause warnings.");
    console.error("Runix will stop hosting in two minutes. Cancel in Settings > Hosting status or press Ctrl+C.");
    while (Date.now() < deadline) {
      await sleep(Math.min(2000, deadline - Date.now()));
      if (await redis.get(key) !== token) return false;
    }
    released = (await release()) === 1;
    return released;
  } finally {
    if (!released && redis.isReady) await release();
  }
}

try {
  console.log(await countdown() ? "ready" : "cancelled");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (redis.isOpen) redis.destroy();
}
