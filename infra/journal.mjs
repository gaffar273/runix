// This small, isolated reader is installed next to service-events.ts. The API
// gets a bounded, sanitized snapshot, never permission to read the journal.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { renameSync, writeFileSync } from "node:fs";
import { serviceEvent } from "./service-events.ts";

const file = "/run/runix-journal/events.json";
const events = new Map();
let dirty = true;
function flush() {
  if (!dirty) return;
  const rows = [...events.values()].flat().sort((a, b) => a.time - b.time);
  writeFileSync(file + ".tmp", JSON.stringify(rows), { mode: 0o640 });
  renameSync(file + ".tmp", file);
  dirty = false;
}
function collect(line) {
  let row;
  try { row = JSON.parse(line); } catch { return; }
  if (typeof row.MESSAGE !== "string") return;
  const unit = row.UNIT || row._SYSTEMD_UNIT || "";
  const source = unit.replace(/^runix@/, "").replace(/\.service$/, "");
  const event = serviceEvent(source, Math.floor(Number(row.__REALTIME_TIMESTAMP) / 1000), row.MESSAGE, Number(row.PRIORITY));
  if (!event) return;
  const buffer = events.get(source) || [];
  buffer.push(event);
  if (buffer.length > 150) buffer.shift();
  events.set(source, buffer);
  dirty = true;
}
// A busy API would otherwise displace infrequent certificate and worker events.
for (const unit of ["runix@api", "runix@worker", "runix@proxy", "caddy", "docker"]) {
  const child = spawn("/usr/bin/journalctl", ["--no-pager", "-o", "json", "-n", "300", "-f", "-u", unit],
    { stdio: ["ignore", "pipe", "inherit"] });
  createInterface({ input: child.stdout }).on("line", collect);
  child.once("close", () => process.exit(1));
}
setInterval(flush, 1000);
