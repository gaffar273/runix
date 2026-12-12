import type { FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { docker } from "@runix/shared/engine";
import { baseDomain, networkDefaults, networkFile, publicOrigin, refreshNetwork, runixMode, validNetwork } from "@runix/shared/domain";
import { requireAdmin } from "./auth.js";
import { enableLocalSetup, localDashboard } from "./local.js";
import { reconcileShares } from "./share.js";

const project = process.env.RUNIX_COMPOSE_PROJECT;
export async function prepareNetwork(instance: string) {
  if (!networkFile) return;
  await writeFile(path.join(path.dirname(networkFile), "instance"), instance);
  await enableLocalSetup();
}

function settings() {
  return { mode: runixMode, baseDomain, url: publicOrigin(baseDomain), localDashboard,
    editable: Boolean(networkFile && project), override: Boolean(networkFile && existsSync(networkFile)),
    defaults: networkDefaults };
}

async function reloadCaddy() {
  const { stdout } = await docker(["ps", "--no-trunc", "--quiet",
    "--filter", "label=com.docker.compose.project=" + project, "--filter", "label=com.docker.compose.service=caddy"]);
  const id = stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Caddy is not running");
  await docker(["exec", id, "runix-caddy", "reload"], { timeout: 30000 });
}

async function save(file: string, value: typeof networkDefaults | null) {
  if (!value) await rm(file, { force: true });
  else {
    await writeFile(file + ".tmp", value.mode + "\n" + value.baseDomain + "\n");
    await rename(file + ".tmp", file);
  }
  refreshNetwork();
}

let updating = false;
export function registerNetwork(app: FastifyInstance) {
  app.get("/admin/network", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return settings();
  });

  app.route<{ Body: typeof networkDefaults }>({
    method: ["PUT", "DELETE"], url: "/admin/network",
    async handler(req, reply) {
      if (!requireAdmin(req, reply)) return;
      if (!networkFile || !project) return reply.code(409).send({ error: "Network changes require the Compose installation." });
      const next = req.method === "DELETE" ? null : req.body;
      if (req.method === "PUT" && (!next || typeof next.baseDomain !== "string" || !validNetwork(next.mode, next.baseDomain))) {
        return reply.code(400).send({ error: "Choose a network mode and a lowercase hostname. Public and tunnel modes need a full domain." });
      }
      if (updating) return reply.code(409).send({ error: "Another network change is in progress." });
      updating = true;
      const before = existsSync(networkFile) ? { mode: runixMode, baseDomain } : null;
      try {
        await save(networkFile, next);
        await reloadCaddy();
        reconcileShares();
        return settings();
      } catch {
        await save(networkFile, before);
        await reloadCaddy().catch(() => req.log.warn("Caddy reload failed during network rollback"));
        return reply.code(503).send({ error: "Could not reload Caddy. Previous settings restored. Check the Caddy service and image version." });
      } finally { updating = false; }
    }
  });
}
