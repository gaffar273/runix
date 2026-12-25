// Run from the repo root with the four Compose images already present. No registry or real domain needed.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const project = "runix-start-" + randomUUID().slice(0, 8);
const tag = process.argv[2] || "latest";
assert(/^[\w][\w.-]{0,127}$/.test(tag), "Expected a Docker image tag");
const cwd = mkdtempSync(join(tmpdir(), "runix start "));
const file = name => join(cwd, name);
const env = { ...process.env, COMPOSE_PROJECT_NAME: project, RUNIX_MODE: "public", RUNIX_BASE_DOMAIN: "wrong.test" };
const win = process.platform === "win32";
const sh = win ? join(process.env.ProgramFiles, "Git/bin/sh.exe") : "sh";
const ps = win ? "powershell.exe" : "pwsh";
function run(command, ...args) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + " failed: " + result.stderr.replace(/[a-f0-9]{64}/g, "[hidden]"));
  return result.stdout;
}
const compose = (...args) => run("docker", "compose", "-p", project, "-f", "compose.yaml", "--env-file", "infra/docker/runix.env.example", ...args);
const shellOnly = process.argv.includes("--shell-only");
const current = tag === "source" || process.argv.includes("--current");
const cli = process.argv.includes("--cli") && resolve("apps/cli/dist/index.js");
const powershell = (...args) => shellOnly
  ? shell(...args.flatMap(arg => arg === "-Action" ? [] : arg === "-Mode" ? ["--mode"] : arg === "-Domain" ? ["--domain"] : [arg]))
  : run(ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "install.ps1", "-Offline", "-NoDesktopAlerts", ...args);
const shell = (...args) => run(sh, "install.sh", "--offline", ...args);

mkdirSync(file("infra/docker"), { recursive: true });
for (const name of ["install.sh", "install.ps1", "infra/docker/welcome.mjs", "infra/docker/entrypoint.sh", "infra/docker/local.caddy", "infra/docker/control.mjs", "infra/docker/pause.mjs"]) copyFileSync(name, file(name));
writeFileSync(file(".env"), "RUNIX_MODE=tunnel\nRUNIX_BASE_DOMAIN=dev.test\n");
writeFileSync(file("infra/docker/runix.env.example"), readFileSync("infra/docker/runix.env.example", "utf8")
  .replace("# RUNIX_VERSION=latest", "RUNIX_VERSION=" + tag)
  .replace("=4080", "=18983").replace("=80", "=18981").replace("=443", "=18982").replace("# RUNIX_JANITOR_INTERVAL_HOURS=6", "RUNIX_JANITOR_INTERVAL_HOURS=0"));
writeFileSync(file("compose.yaml"), readFileSync("compose.yaml", "utf8")
  .replaceAll("runix-apps", project + "-apps").replaceAll("runix-edge", project + "-edge")
  .replaceAll('"${RUNIX_HTTP_PORT:-80}:80"', '"127.0.0.1:${RUNIX_HTTP_PORT:-80}:80"')
  .replaceAll('"${RUNIX_HTTPS_PORT:-443}:443', '"127.0.0.1:${RUNIX_HTTPS_PORT:-443}:443')
  .replace('command: ["init"]', 'command: ["init"]\n    entrypoint: ["sh", "/test-init.sh"]')
  .replace("- secrets:/secrets\n", "- secrets:/secrets\n      - ./infra/docker/entrypoint.sh:/test-init.sh:ro\n"));
const local = "http://127.0.0.1:18983";
const network = "http://127.0.0.1:18981";
const fixtures = [];
try {
  const model = "/proc/device-tree/model";
  const hardware = process.platform === "linux" && existsSync(model) ? readFileSync(model, "utf8").replaceAll("\0", "") : "";
  console.log("Host", process.platform, process.arch, hardware, "Docker",
    run("docker", "info", "--format", "{{.OperatingSystem}} {{.Architecture}} {{.ServerVersion}}").trim());
  assert.throws(() => powershell("-Mode", "public"), /full domain/);
  assert.throws(() => shell("--domain", "bad.example/slug"), /lowercase hostname/);
  const url = "http://laptop.test:18981";
  const first = powershell("-Mode", "lan", "-Domain", "laptop.test");
  assert(first.includes(url));
  const setupKey = first.match(/copy this into the dashboard\): ([0-9a-f]{64})/)?.[1];
  assert(setupKey);
  assert(!compose("logs", "init").includes(setupKey), "Key leaked to Docker logs");
  const signup = (url, origin, key) => fetch(url + "/api/auth/signup", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin,
      "X-Forwarded-For": "127.0.0.1", "X-Runix-Local-Setup": "a".repeat(64) },
    body: JSON.stringify({ email: "admin@example.test", password: randomUUID(), setupKey: key }),
  });
  assert.equal((await signup(network, local)).status, 403);
  const config = await (await fetch(network + "/api/auth/config")).json();
  if (config.localDashboard || current) {
    assert.equal(config.localDashboard, local);
    assert.equal(config.localSetup, false);
    const keyless = parseInt(run("docker", "version", "--format", "{{.Server.Version}}"), 10) >= 28;
    assert.equal((await (await fetch(local + "/api/auth/config")).json()).localSetup, keyless);
    assert.equal((await signup(local, "https://other.test")).status, 403);
    if (keyless) {
      assert.equal((await signup(local, local)).status, 201);
    } else {
      assert.equal((await signup(local, local)).status, 403);
      assert.equal((await signup(network, network, setupKey)).status, 201);
    }
    assert.equal((await signup(local, local)).status, 403);
    console.log("Loopback signup, origin check and remote key enforcement passed");

    const settings = async (method, data, expected = 200) => {
      const response = await fetch(local + "/api/admin/network", { method,
        // Synchronous launcher calls block Node's event loop while Docker closes the old sockets.
        headers: { Connection: "close", Authorization: "Bearer " + setupKey, ...(data && { "Content-Type": "application/json" }) },
        body: JSON.stringify(data) });
      assert.equal(response.status, expected, "Network " + method);
      return response.json();
    };
    assert.equal((await settings("GET")).baseDomain, "laptop.test");
    await settings("PUT", { mode: "public", baseDomain: "localhost" }, 400);
    await settings("PUT", { mode: "lan", baseDomain: "bad/path" }, 400);
    const changed = await settings("PUT", { mode: "tunnel", baseDomain: "second.test" });
    assert.equal(changed.url, "https://second.test");
    const probe = host => run("docker", "compose", "-p", project, "--env-file", "runix.env", "exec", "-T", "api",
      "node", "-e", "require('http').get({host:'caddy',path:'/api/health',headers:{host:process.argv[1]}},r=>{console.log(r.statusCode);process.exit(0)});setTimeout(()=>process.exit(1),8000)", host).trim();
    assert.equal(probe("second.test"), "200");
    assert.notEqual(probe("laptop.test"), "200");
    if (current) {
      // Simulate only the final hop, including a private tailnet request and a direct LAN request.
      const checkOrigins = `
        const http = require("node:http"), assert = require("node:assert/strict");
        const probe = (port, headers, path = "/.well-known/runix-instance") => new Promise((resolve, reject) => {
          http.get({host:"caddy", port, path, headers, signal:AbortSignal.timeout(8000)}, r => {
            let body = "";
            r.on("data", c => body += c);
            r.on("end", () => resolve({body, status:r.statusCode, via:r.headers["x-runix-ingress"]}));
          }).on("error", reject);
        });
        (async () => {
          const cf = {host:"second.test", "cf-ray":"fixture"};
          const ts = {host:"shop.fixture.ts.net"};
          const dashboard = await probe(8081, cf);
          assert.equal(dashboard.via, "cloudflare");
          assert.match(dashboard.body, /^[a-f0-9-]{36}$/);
          assert.deepEqual(await probe(8081, {...cf, host:"shop.second.test"}), dashboard);
          assert.deepEqual(await probe(8081, {...ts, "tailscale-funnel-request":"?1"}), {...dashboard, via:"funnel"});
          assert.equal((await probe(8081, ts)).via, undefined);
          assert.equal((await probe(80, cf)).via, undefined);
          assert.equal((await probe(8082, ts, "/api/health")).status, 200);
        })().catch(e => {console.error(e); process.exitCode = 1});
      `;
      compose("exec", "-T", "api", "node", "-e", checkOrigins);
      console.log("Caddy tunnel and dashboard origins passed");
    }
    compose("stop", "caddy");
    await settings("PUT", { mode: "lan", baseDomain: "broken.test" }, 503);
    assert.equal((await settings("GET")).baseDomain, "second.test");
    compose("start", "caddy");
    const instance = compose("exec", "-T", "api", "cat", "/runix-network/instance").trim();
    const fixture = (name, owner, kind, active) => {
      const id = run("docker", active ? "run" : "create", ...(active ? ["-d"] : []), "--name", project + "-" + name,
        "--stop-timeout", "1", "--label", "runix.instance=" + owner, "--label", "runix.system=" + kind, "--network", "none",
        "redis:7-alpine", "sleep", "1800").trim();
      fixtures.push(id);
      return () => run("docker", "inspect", "--format", "{{.State.Running}}", id).trim() === "true";
    };
    const app = fixture("app", instance, "", true);
    const connector = fixture("named", instance, "tunnel", true);
    const paused = fixture("inactive", instance, "", false);
    const other = fixture("other", randomUUID(), "", true);
    const listed = powershell("-Action", "status");
    if (cli) {
      assert(run(process.execPath, cli, "status").includes(project + "-app"));
      mkdirSync(file("shop"));
      writeFileSync(file("shop/index.html"), project);
      mkdirSync(file(".runix"));
      writeFileSync(file(".runix/config.json"), JSON.stringify({ apiKey: setupKey, apiUrl: local + "/api" }), { mode: 0o600 });
      const result = spawnSync(process.execPath, [cli, "deploy", "shop"], {
        cwd, env: { ...env, HOME: cwd, USERPROFILE: cwd }, encoding: "utf8", timeout: 90000, windowsHide: true,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stderr.replaceAll(setupKey, "[hidden]"));
    }
    const checkSite = domain => new Promise((resolve, reject) => {
      get(network, { headers: { Host: "shop." + domain }, signal: AbortSignal.timeout(10000) }, response => {
        let body = "";
        response.on("data", chunk => body += chunk);
        response.on("end", () => resolve(response.statusCode === 200 ? body : response.statusCode));
      }).on("error", reject);
    });
    if (cli) assert.equal(await checkSite("second.test"), project);
    assert(listed.includes(project + "-app") && !listed.includes(project + "-other"));
    if (current) {
      const launch = shellOnly ? [sh, "install.sh", "pause"] :
        [ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "install.ps1", "-Action", "pause"];
      const cancelled = promisify(execFile)(launch[0], launch.slice(1), { cwd, env, windowsHide: true, timeout: 45000 })
        .catch(error => ({ stdout: error.message }));
      const warning = async (method = "GET") => {
        const response = await fetch(local + "/api/" + (method === "GET" ? "hosting/warnings" : "admin/pause-notice"),
          { method, headers: { Authorization: "Bearer " + setupKey, Connection: "close" } });
        assert.equal(response.status, 200);
        return response.json();
      };
      let state;
      for (let i = 0; i < 100; i++) {
        state = await warning();
        if (state.automatic) break;
        await sleep(200);
      }
      assert(state.automatic && state.pauseInMs > 100000 && state.pauseInMs <= 120000);
      assert.throws(() => shell("pause"), /already active/);
      assert.equal((await warning("DELETE")).pauseInMs, 0);
      assert.match((await cancelled).stdout, /Pause cancelled/);
      assert(app() && connector() && other());
      console.log("Automatic warning, duplicate prevention and cancellation passed");
      const before = Date.now();
      shell("pause");
      assert(Date.now() - before >= 120000, "Stopped before users had two minutes");
      console.log("Two-minute warning before local stop passed");
    } else shell("stop");
    assert(!app() && !connector() && !paused() && other());
    assert(shell("status").includes(project + "-named"));
    assert(powershell("-Action", "start").includes("https://second.test"));
    assert(app() && connector() && !paused() && other());
    console.log("Workload selection passed, checking network persistence after restart");
    assert.equal((await settings("GET")).mode, "tunnel");
    assert.equal(probe("second.test"), "200");
    if (cli) assert.equal(await checkSite("second.test"), project);
    assert.equal((await settings("DELETE")).baseDomain, "laptop.test");
    assert.equal(probe("laptop.test"), "200");
    if (cli) {
      assert.equal(await checkSite("laptop.test"), project);
      console.log("CLI upload and app routing across restart and domain change passed");
    }
    console.log("Network reload, persistence, reset and instance-scoped lifecycle passed");
  } else {
    // Compatibility with previously published server images.
    assert.equal((await signup(network, network, setupKey)).status, 201);
  }
  console.log("Fresh install and first admin signup passed");
  compose("stop");
  rmSync(file("runix.env"));
  const second = shell();
  assert(second.includes(url) && !second.includes(setupKey), "Shell migration or key suppression failed");
  const settings = readFileSync(file("runix.env"), "utf8");
  assert(settings.includes("RUNIX_HTTPS_PORT=18982") && settings.includes("RUNIX_LOCAL_PORT=18983"));
  const third = powershell();
  assert(third.includes(url) && !third.includes(setupKey), "PowerShell restart failed");
  assert.equal(readFileSync(file("runix.env"), "utf8"), settings);
  assert.throws(() => shell("--mode", "tunnel"), /Edit RUNIX_MODE/);
  assert.throws(() => powershell("-Domain", "other.test"), /Edit (runix.env|RUNIX_BASE_DOMAIN)/);
  rmSync(file("runix.env"));
  assert(powershell().includes(url), "PowerShell migration failed");
  writeFileSync(file("runix.env"), settings.replace("RUNIX_MODE=lan", "RUNIX_MODE=tunnel"));
  const tunnel = shell();
  assert(tunnel.includes("https://laptop.test") && tunnel.includes("http://127.0.0.1:18981"));
  assert(!tunnel.includes(setupKey));
  console.log((shellOnly ? "Shell launcher" : "Both launchers") + " preserved settings and suppressed the key after setup");
} finally {
  if (fixtures.length) run("docker", "rm", "-fv", ...fixtures);
  // Runix creates the networks of apps itself, so Compose does not know them.
  const joined = run("docker", "ps", "-a", "--filter", "label=com.docker.compose.project=" + project,
    "--filter", "label=com.docker.compose.service=proxy", "--format", "{{.Networks}}").trim().split(",").filter(name => name.startsWith("runix-apps-"));
  compose("down", "--volumes");
  if (joined.length) run("docker", "network", "rm", ...joined);
  assert(dirname(resolve(cwd)) === resolve(tmpdir()) && basename(cwd).startsWith("runix start "));
  rmSync(cwd, { recursive: true, force: true });
}
