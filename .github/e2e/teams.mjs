import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Called only from the disposable previews test installation.
export async function checkTeams(api, setupKey, openPreview) {
  async function signup(name, setupKey) {
    const { user, token } = await api("/auth/signup", "POST",
      { name, email: name + "@example.com", password: randomUUID(), setupKey }, 201);
    return { ...user, call: (path, method, data, expected) =>
      api(path, method, data, expected, { Authorization: "Bearer " + token }) };
  }
  const outsider = await signup("server", setupKey);
  await outsider.call("/admin/settings", "PATCH", { signupOpen: true });
  const owner = await signup("owner"), admin = await signup("admin"), dev = await signup("dev"), viewer = await signup("viewer");
  const team = await owner.call("/teams", "POST", { name: "Studio" }, 201);
  const base = "/teams/" + team.id, members = base + "/members";
  await owner.call(members, "POST", { email: admin.email, role: "admin" }, 201);
  await admin.call(members, "POST", { email: dev.email, role: "developer" }, 201);
  await admin.call(members, "POST", { email: viewer.email, role: "viewer" }, 201);
  await admin.call(members + "/" + dev.id, "PATCH", { role: "admin" }, 403);
  await owner.call(members + "/" + owner.id, "DELETE", undefined, 403);
  await dev.call(members + "/" + viewer.id, "DELETE", undefined, 403);
  await outsider.call(members, "GET", undefined, 404);
  await admin.call("/admin/users", "GET", undefined, 403);
  await admin.call("/admin/network", "GET", undefined, 403);
  await admin.call("/admin/network", "PUT", { mode: "lan", baseDomain: "other.test" }, 403);
  await admin.call("/admin/network", "DELETE", undefined, 403);
  assert.equal((await outsider.call("/admin/network")).editable, false);
  const notice = "/admin/pause-notice";
  await api("/hosting/warnings", "GET", undefined, 401, { Authorization: "" });
  await admin.call(notice, "PUT", undefined, 403);
  const { pauseInMs } = await outsider.call(notice, "PUT");
  assert(pauseInMs > 110000 && pauseInMs <= 120000);
  const warning = await viewer.call("/hosting/warnings");
  assert(warning.pauseInMs > 0 && warning.pauseInMs <= pauseInMs && !("power" in warning));
  await viewer.call(notice, "DELETE", undefined, 403);
  assert((await outsider.call(notice, "PUT")).pauseInMs < pauseInMs);
  assert("power" in await outsider.call("/hosting/warnings"));
  await outsider.call(notice, "DELETE");
  assert.deepEqual(await viewer.call("/hosting/warnings"), { pauseInMs: 0 });
  console.log("PASS: planned pause notice, admin permissions, countdown and cancellation");
  assert.equal((await viewer.call(members)).length, 4);

  const body = { name: "Shared", slug: "shared", teamId: team.id };
  await dev.call("/projects", "POST", body, 403);
  const shared = await admin.call("/projects", "POST", body, 201);
  const route = "/projects/" + shared.id;
  await viewer.call(route + "/logs/access", "GET", undefined, 403);
  await viewer.call(route + "/logs/proxy", "GET", undefined, 403);
  await outsider.call(route + "/logs/access", "GET", undefined, 404);
  await admin.call(route + "/logs/server", "GET", undefined, 403);
  await admin.call("/admin/host-metrics", "GET", undefined, 403);
  const hardware = await outsider.call("/admin/host-metrics");
  assert(hardware.memory.total > 0 && hardware.cpu.perCore.length > 0);
  await admin.call(route + "/config", "PATCH", { envVars: { SECRET: "team" } });
  await dev.call(route + "/config", "GET", undefined, 403);
  await dev.call(route + "/env", "PATCH", { set: { BAD: "value" } }, 403);
  await admin.call(route + "/share", "PUT", undefined, 403);
  await outsider.call(route + "/share", "PUT", undefined, 404);
  await viewer.call(route + "/config", "PATCH", { previewsEnabled: true }, 403);
  await dev.call(route, "DELETE", undefined, 403);
  await owner.call(base, "DELETE", undefined, 409);
  const personal = await owner.call("/projects", "POST", { name: "Personal", slug: "personal" }, 201);
  assert.deepEqual((await viewer.call("/projects")).map(p => p.id), [shared.id]);
  const move = "/projects/" + personal.id + "/team";
  await owner.call(move, "PATCH", { teamId: team.id }, 204);
  assert.equal((await dev.call("/projects")).length, 2);
  await admin.call(move, "PATCH", { teamId: null }, 403);
  await owner.call(move, "PATCH", { teamId: null }, 204);
  assert.equal((await dev.call("/projects")).length, 1);
  await viewer.call("/deployments", "POST", { projectId: shared.id }, 404);
  const deployment = await dev.call("/deployments", "POST", { projectId: shared.id }, 201);
  const path = "/deployments/" + deployment.id;
  await dev.call(path + "/logs");
  await viewer.call(path + "/logs", "GET", undefined, 403);
  await viewer.call(path + "/runtime-logs", "GET", undefined, 403);
  await viewer.call(path + "/cancel", "POST", undefined, 403);
  assert.equal((await viewer.call(route + "/deployments"))[0].id, deployment.id);
  await outsider.call(path, "GET", undefined, 404);
  // The server admin can configure Funnel but cannot publish another team's app.
  await outsider.call("/admin/tailscale", "PUT", { authKey: "tskey-auth-test-only-placeholder" }, 204);
  await outsider.call("/admin/tailscale/funnels", "POST", { projectId: shared.id }, 404);
  await viewer.call("/admin/tailscale", "GET", undefined, 403);
  await viewer.call("/admin/tunnel", "GET", undefined, 403);
  await outsider.call("/admin/tailscale", "DELETE", undefined, 204);
  assert(!(await outsider.call("/projects")).some(p => p.id === shared.id));
  // The first account adopted the mock GitHub installation. A preview follows
  // its parent when it moves, including a preview created after the move.
  const studio = await outsider.call("/teams", "POST", { name: "Preview team" }, 201);
  await outsider.call("/teams/" + studio.id + "/members", "POST", { email: viewer.email, role: "viewer" }, 201);
  const site = await outsider.call("/projects", "POST", {
    name: "Preview site", slug: "team-site", deploymentMode: "static", repoUrl: "https://github.com/test/site", teamId: studio.id
  }, 201);
  await outsider.call("/projects/" + site.id + "/config", "PATCH", { previewsEnabled: true });
  await openPreview();
  const child = (await viewer.call("/projects")).find(p => p.preview_parent_id === site.id);
  assert.equal(child.team_id, studio.id);
  assert.equal(child.role, "viewer");
  await viewer.call("/projects/" + child.id + "/config", "GET", undefined, 403);
  await outsider.call("/projects/" + site.id + "/team", "PATCH", { teamId: null }, 204);
  assert(!(await viewer.call("/projects")).some(p => p.id === child.id || p.id === site.id));

  const key = await dev.call("/api-keys", "POST", { name: "test" }, 201);
  await owner.call(members + "/" + dev.id, "PATCH", { role: "viewer" }, 204);
  await api(path + "/logs", "GET", undefined, 403, { Authorization: "Bearer " + key.key });
  await owner.call(members + "/" + admin.id, "DELETE", undefined, 204);
  assert.equal((await admin.call("/projects")).length, 0);
  await admin.call(route + "/deployments", "GET", undefined, 404);
  await owner.call(route, "DELETE", undefined, 204);
  await owner.call(base, "DELETE", undefined, 204);
  assert.deepEqual(await dev.call("/teams"), []);
  console.log("PASS: team roles, private projects, membership changes, API key revocation and project transfers");
}
