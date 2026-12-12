import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyRequest } from "fastify";
import { docker } from "@runix/shared/engine";

const port = Number(process.env.RUNIX_LOCAL_PORT);
export const localDashboard = port ? "http://127.0.0.1:" + port : null;
let capability: Buffer | undefined;

export async function enableLocalSetup() {
  if (!localDashboard) return;
  try {
    // Before Docker 28, localhost-published ports could also be reachable on the same LAN.
    const version = await docker(["version", "--format", "{{.Server.Version}}"], { timeout: 5000 });
    if (!(parseInt(version.stdout, 10) >= 28)) throw new Error("Docker 28 or newer required");
    capability = createHash("sha256").update(await readFile("/secrets/runix.env")).digest();
  } catch {
    console.warn("Local setup unavailable. Use the setup key.");
  }
}

// Only the loopback-published sidecar on the private setup network adds this capability.
// Neither a Host header nor forwarded client addresses prove local access through Docker.
export function localSetup(req: FastifyRequest) {
  const proof = req.headers["x-runix-local-setup"];
  const host = req.headers.host;
  if (!capability || typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof) ||
      !timingSafeEqual(capability, Buffer.from(proof, "hex")) ||
      (host !== "127.0.0.1:" + port && host !== "localhost:" + port)) return false;
  return req.method === "GET" || (req.method === "POST" && req.headers.origin === "http://" + host &&
    (!req.headers["sec-fetch-site"] || req.headers["sec-fetch-site"] === "same-origin"));
}
