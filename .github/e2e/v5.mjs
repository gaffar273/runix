import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

// The caller provides a disposable API, worker, test Git repo and proxy.
export async function checkV5({ api, env, key, dir, git, site, until, webhook, docker }) {
  const folder = path.join(dir, "site/apps/store");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "index.html"), "store");
  await writeFile(path.join(folder, ".env.example"), "REQUIRED=never-print-example");
  await writeFile(path.join(folder, ".env.local"), 'GREETING="Hello #1"\nEMPTY=\n');
  git("-C", "site", "add", "apps/store/index.html");
  git("-C", "site", "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "add app");
  const sha = git("-C", "site", "rev-parse", "HEAD");
  const gitApp = await api("/projects", "POST", { name: "Git app", slug: "git-app", deploymentMode: "static",
    rootDirectory: "apps/store", repoUrl: "https://github.com/test/site" }, 201);
  const base = "/projects/" + gitApp.id;
  await api(base + "/config", "PATCH", { rootDirectory: "../outside" }, 400);
  await api(base + "/config", "PATCH", { watchPaths: ["shared"] });
  const push = file => webhook({ repository: { full_name: "test/site" }, ref: "refs/heads/main", after: sha,
    commits: [{ added: [file], removed: [], modified: [] }] }, 202, randomUUID(), "push");
  await push("apps/storefront/index.html");
  assert.equal((await api(base + "/deployments")).length, 0);
  await push("shared/config");
  await until(async () => await site("git-app").catch(() => null) === "store");
  const [release] = await api(base + "/deployments");
  async function packet(source, field) {
    const response = await fetch("http://127.0.0.1:" + env.API_PORT + base + "/logs/" + source, {
      headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    let text = "";
    for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
      text += part;
      const frames = text.split("\n\n");
      text = frames.pop();
      for (const frame of frames) {
        if (!frame.startsWith("data: ")) continue;
        const data = JSON.parse(frame.slice(6));
        assert(!data.error, data.error);
        if (data[field]) return data[field];
      }
    }
    assert.fail("Missing " + source + " logs");
  }
  await until(async () => (await api("/deployments/" + release.id + "/logs")).build_logs.includes("Static assets published"));
  assert.match(await packet("build?deployment=" + release.id, "chunk"), /Static assets published/);
  const requests = await packet("access", "events");
  assert(requests.some(event => event.method === "GET" && event.status === 200 && event.latency >= 0));
  await api("/internal/tls?domain=git-app.localhost");
  const routing = await packet("proxy", "events");
  assert(routing.some(event => event.source === "route"));
  assert(routing.some(event => event.source === "tls"));
  console.log("PASS: live build, HTTP access, proxy routing and TLS log streams");
  await api(base, "DELETE", undefined, 204);

  const url = "http://127.0.0.1:" + env.API_PORT;
  const home = path.join(dir, "home");
  const cli = (...args) => {
    const child = spawnSync(process.execPath, [path.resolve("apps/cli/dist/index.js"), ...args], {
      cwd: folder, env: { ...env, HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 60000, windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout + child.stderr;
  };
  await mkdir(path.join(home, ".runix"), { recursive: true });
  await writeFile(path.join(home, ".runix/config.json"), JSON.stringify({ apiUrl: "http://127.0.0.1:1", apiKey: "legacy" }));
  cli("login", "--profile", "laptop", "--url", url, "--key", key);
  assert.match(cli("profiles"), /default.*127.0.0.1:1/);
  const logs = cli("deploy");
  assert.match(logs, /not set: REQUIRED/);
  assert(!logs.includes("never-print-example"));
  const link = JSON.parse(await readFile(path.join(folder, ".runix/project.json"), "utf8"));
  assert.equal(link.profile, "laptop");
  const route = "/projects/" + link.projectId;
  assert.equal((await api(route + "/config")).root_directory, "apps/store");
  assert.equal(await site("store"), "store");
  cli("use", "default");
  assert.match(cli("deploy"), /Server laptop/);
  const summary = cli("env", "push", "--yes");
  assert(summary.includes("GREETING") && !summary.includes("Hello"));
  cli("env", "set", "KEY=private");
  const keys = cli("env", "list");
  assert(keys.includes("KEY") && !keys.includes("private"));
  assert.deepEqual(await api(route + "/env"), ["EMPTY", "GREETING", "KEY"]);
  cli("env", "unset", "EMPTY");
  assert.deepEqual((await api(route + "/config")).env_vars, { GREETING: "Hello #1", KEY: "private" });
  cli("use", "laptop");

  // A networkless stand-in exercises Docker lifecycle and log parsing without publishing anything.
  assert.equal(env.RUNIX_TUNNEL_NETWORK, "none");
  const image = env.RUNIX_CLOUDFLARED_IMAGE;
  assert(image.startsWith("runix-test-share-"));
  assert.equal(env.RUNIX_TAILSCALE_IMAGE, image);
  const fakeStatus = `#!/bin/sh
[ "$1" = logout ] && exit 0
if [ -f /tmp/caps ]; then caps=$(cat /tmp/caps); else caps='{"https":[],"funnel":[]}'; fi
printf '{"BackendState":"Running","Self":{"DNSName":"%s.fixture.ts.net.","CapMap":%s}}' "$TS_HOSTNAME" "$caps"
`;
  execFileSync("docker", ["build", "-q", "-t", image, "-"], {
    input: "FROM redis:7-alpine\n" +
      "RUN echo '" + Buffer.from("#!/bin/sh\nexec sleep 600\n").toString("base64") +
      "' | base64 -d > /usr/local/bin/containerboot && echo '" + Buffer.from(fakeStatus).toString("base64") +
      "' | base64 -d > /usr/local/bin/tailscale && chmod +x /usr/local/bin/containerboot /usr/local/bin/tailscale\n" +
      "ENTRYPOINT [\"sh\",\"-c\",\"echo https://$(cat /proc/sys/kernel/random/uuid).trycloudflare.com; echo Registered tunnel connection; exec sleep 600\"]\n",
  });
  try {
    const tunnel = "/admin/tunnel";
    const tailscale = "/admin/tailscale";
    try {
      const tunnelId = randomUUID();
      for (const secret of ["first", "rotated"]) {
        const token = Buffer.from(JSON.stringify({ a: "fixture", t: tunnelId, s: secret })).toString("base64");
        await api(tunnel, "PUT", { token }, 201);
        const named = await api(tunnel);
        assert.equal(named.tunnel.id, tunnelId);
        assert.equal(named.tunnel.status, "connected");
        assert(!JSON.stringify(named).includes(token));
      }
      await api(tailscale, "PUT", { authKey: "tskey-auth-test-only-placeholder" }, 204);
      await api(tailscale + "/funnels", "POST", { projectId: link.projectId }, 201);
      await api(tailscale + "/funnels", "POST", {}, 201);
      const nodes = (await api(tailscale)).funnels;
      assert.equal(nodes.length, 2);
      assert(nodes.every(node => node.status === "connected"));
      assert.equal(nodes.find(node => node.project).url, "https://store.fixture.ts.net");
      assert.equal(await site("store", "store.fixture.ts.net"), "store");
      for (const node of nodes) {
        const id = docker("ps", "-q", "--filter", "ancestor=" + image, "--filter", "label=runix.funnel=" + node.name);
        const config = JSON.parse(docker("exec", id, "cat", "/run/runix/serve.json"));
        assert.equal(Object.values(config.AllowFunnel)[0], true);
        assert.equal(Object.values(config.Web)[0].Handlers["/"].Proxy, "http://localhost:" + (node.project ? 8081 : 8082));
        if (node.project) {
          for (const [caps, message] of [[{ https: [] }, /does not allow Funnel/], [{ funnel: [] }, /HTTPS certificates are off/]]) {
            docker("exec", id, "sh", "-c", 'echo "$1" > /tmp/caps', "sh", JSON.stringify(caps));
            const denied = (await api(tailscale)).funnels.find(n => n.name === node.name);
            assert.equal(denied.status, "error");
            assert.match(denied.detail, message);
          }
          docker("exec", id, "rm", "/tmp/caps");
          assert.equal((await api(tailscale)).funnels.find(n => n.name === node.name).status, "connected");
        }
      }
    } finally {
      await api(tailscale, "DELETE", undefined, 204);
      await api(tunnel, "DELETE", undefined, 204);
    }
    assert.equal(docker("ps", "-aq", "--filter", "ancestor=" + image), "");
    console.log("PASS: offline named tunnel rotation, Funnel routing, dashboard origin and removal");
    const first = cli("share", "store");
    const status = () => api(route + "/share");
    const original = (await status()).url;
    assert(original && first.includes(original));
    const container = docker("ps", "-q", "--filter", "label=runix.share=" + link.projectId);
    assert.match(docker("inspect", "-f", "{{json .Config.Cmd}}", container), /store\.localhost/);
    cli("deploy");
    assert.equal((await status()).url, original);
    docker("restart", "-t", "1", container);
    await until(async () => { const current = await status(); return current.url && current.url !== original; });
    assert(cli("share", "store").includes((await status()).url));
    const hosted = (await api("/admin/hosting")).projects.find(p => p.id === link.projectId);
    assert.equal(hosted.share.status, "connected");
    cli("share", "store", "--stop");
    assert.equal((await status()).status, "off");
    cli("share", "store");
    await api(route, "DELETE", undefined, 204);
    assert.equal(docker("ps", "-aq", "--filter", "label=runix.share=" + link.projectId), "");
  } finally {
    const id = docker("ps", "-aq", "--filter", "label=runix.share=" + link.projectId);
    if (id) docker("rm", "-f", id);
    docker("image", "rm", image);
  }
  console.log("PASS: monorepo Git pushes and CLI uploads, profiles, env, hosting and offline link lifecycle");
}
