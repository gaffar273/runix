// Also runs in a disposable Compose container while the API is stopped.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const directory = "/runix-network/";
const action = process.argv[2];
if (!existsSync(directory + "instance")) {
  if (action === "resume") process.exit(0);
  throw new Error("Update Runix using the current installer before managing workloads.");
}
const instance = readFileSync(directory + "instance", "utf8").trim();
if (!/^[a-f0-9-]{36}$/.test(instance)) throw new Error("Missing Runix instance ID");
const journal = directory + "stopped-" + instance;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 180000 }).trim();
const containers = docker("ps", "-a", "--no-trunc", "--filter", "label=runix.instance=" + instance,
  "--format", '{{.ID}} {{.Names}} {{.State}} {{.Label "runix.system"}}').split("\n").filter(Boolean)
  .map(line => {
    const [id, name, state, kind] = line.split(" ");
    return { id, name, state, kind: kind || "app", running: ["running", "restarting"].includes(state) };
  });
const previous = new Set(existsSync(journal) ? JSON.parse(readFileSync(journal, "utf8")) : []);
function save() {
  writeFileSync(journal + ".tmp", JSON.stringify([...previous]));
  renameSync(journal + ".tmp", journal);
}
if (action === "status") {
  console.log("Local apps, databases and connectors");
  if (!containers.length) console.log("No managed containers.");
  for (const item of containers) console.log(item.name, item.kind, item.state);
} else if (action === "stop" || action === "resume") {
  const stopping = action === "stop";
  const order = ["database", "app", "tunnel", "share", "funnel"];
  if (stopping) {
    // Preserve the snapshot across repeated stops and partial Docker failures.
    for (const item of containers) if (item.running) previous.add(item.id);
    save();
    order.reverse();
  }
  const failed = [];
  for (const kind of order) {
    const ids = containers.filter(c => c.kind === kind && (stopping ? c.running : !c.running && previous.has(c.id))).map(c => c.id);
    if (!ids.length) continue;
    console.log(stopping ? "Stopping" : "Starting", ids.length, kind);
    try { docker(stopping ? "stop" : "start", ...ids); }
    catch { failed.push(kind); }
  }
  if (failed.length) throw new Error("Check Docker and retry for " + failed.join(", "));
  if (!stopping && previous.size) { previous.clear(); save(); }
} else if (action !== "check") throw new Error("Unknown control operation");
