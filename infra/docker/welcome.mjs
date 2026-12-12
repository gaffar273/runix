// Run via stdin in the healthy API container, including on older published images.
import { execFileSync } from "node:child_process";

import { existsSync, readFileSync } from "node:fs";

let { RUNIX_MODE: mode, RUNIX_BASE_DOMAIN: domain, RUNIX_HTTP_PORT: port } = process.env;
if (existsSync("/runix-network/dashboard")) {
  [mode, domain] = readFileSync("/runix-network/dashboard", "utf8").split("\n");
}
const http = host => `http://${host}${port === "80" ? "" : ":" + port}`;
console.log("Runix dashboard: " + (mode === "lan" ? http(domain) : "https://" + domain));
if (mode === "tunnel" || (mode === "lan" && domain !== "localhost")) {
  console.log("On this machine: " + http("127.0.0.1"));
}

const response = await fetch("http://127.0.0.1:4000/auth/config", { signal: AbortSignal.timeout(10000) });
if (!response.ok) throw new Error("Could not check first-run setup (HTTP " + response.status + ")");
const config = await response.json();
if (config.localDashboard) console.log("First signup on this machine: " + config.localDashboard);
if (config.needsSetup === true) {
  const key = execFileSync("setup-key", { encoding: "utf8" }).trim();
  if (!key) throw new Error("Missing setup key");
  console.log("Setup key (copy this into the dashboard): " + key);
  console.log("Keep this root key private. Never paste it in chat or share your terminal output.");
}
