import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { verifyProject, verifyPublic } from "../src/verify.js";

test("verify requires the right connector, public ingress, Runix process and page", async t => {
  const project = { id: randomUUID(), slug: "shop", active_deployment_id: randomUUID() };
  const instance = randomUUID();
  const tunnel = { status: "connected" };
  const node = { project, status: "connected", hostname: "shop.test.ts.net" };
  const get = async (path: string) => {
    switch (path) {
      case "/projects": return Response.json([project]);
      case "/internal/instance": return new Response(instance);
      case "/admin/tunnel": return Response.json({ tunnel, baseDomain: "example.org" });
      case "/admin/tailscale": return Response.json({ funnels: [node] });
      default: throw new Error("Unexpected API request");
    }
  };
  let ingress = "cloudflare", appId = instance;
  const probe = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.protocol, "https:");
    assert.equal(options.redirect, "error");
    assert(!new Headers(options.headers).has("authorization"));
    if (url.pathname === "/api/health") return Response.json({ postgres: "ok", redis: "ok" });
    if (url.pathname === "/.well-known/runix-instance") {
      return new Response(url.hostname === "example.org" ? instance : appId, { headers: { "X-Runix-Ingress": ingress } });
    }
    return new Response("<title>Test shop</title>");
  });
  const check = (provider: string, marker = "Test shop") => verifyProject([provider, "shop", marker], get);
  tunnel.status = "stopped";
  await assert.rejects(check("cloudflare"), /named connector/);
  node.status = "error";
  await assert.rejects(check("funnel"), /node/);
  await assert.rejects(verifyPublic("funnel", "https://user:pass@shop.test.ts.net", "text"), /credentials/);
  await assert.rejects(verifyPublic("cloudflare", "https://shop.other.org", "text", "https://example.org"), /subdomain/);
  assert.equal(probe.mock.callCount(), 0);
  tunnel.status = node.status = "connected";
  assert.equal(await check("cloudflare"), "shop.example.org");
  appId = randomUUID();
  await assert.rejects(check("cloudflare"), /expected Runix/);
  appId = instance;
  ingress = "";
  await assert.rejects(check("funnel"), /outside the tailnet/);
  await assert.rejects(check("cloudflare"), /Cloudflare signal/);
  ingress = "funnel";
  await assert.rejects(check("funnel", "wrong page"), /text missing/);
  assert.equal(await check("funnel"), node.hostname);
});
