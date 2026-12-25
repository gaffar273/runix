// node --import tsx --test apps/worker/test/compose.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setInstanceId } from "@runix/shared/container";
import { templates } from "@runix/shared/compose";
import { composePlan, type StackProject } from "../src/compose-plan.js";

setInstanceId("test");
const base: StackProject = {
  id: "release", project_id: "project", slug: "demo", compose_template: null, compose_secret: null,
  compose_service: null, compose_auto_port: true, container_port: 3000, health_check_path: null,
  memory_limit_mb: 512, cpu_limit: 1, pids_limit: 128,
};
const url = "https://demo.example.com";

for (const template of templates) {
  test(template.name + " keeps its volumes and secrets across releases", async () => {
    const project = { ...base, compose_template: template.id, compose_service: template.service,
      compose_secret: "project-secret", container_port: template.port, compose_auto_port: false,
      memory_limit_mb: template.memory, pids_limit: template.pids, cpu_limit: template.cpu };
    const a = await composePlan("", project, {}, url, false);
    const b = await composePlan("", { ...project, id: "second" }, {}, url, true);
    assert.equal(a.name, template.service);
    assert.equal(a.port, template.port);
    assert(a.volumeNames.length);
    assert.deepEqual(a.volumeNames, b.volumeNames);
    assert(!a.input.includes(project.compose_secret));
    const local = JSON.parse(a.input).services;
    const remote = JSON.parse(b.input).services;
    for (const name of a.services) {
      assert.deepEqual(local[name].environment, remote[name].environment);
      assert.deepEqual(local[name].ports, name === a.name ? [`127.0.0.1::${a.port}`] : undefined);
      assert.equal(remote[name].ports, undefined);
      assert.notEqual(local[name].container_name, remote[name].container_name);
    }
  });
}

test("Compose reads only project variables and does not grant host access", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "compose-plan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plan = async (yaml: string) => {
    await writeFile(path.join(dir, "compose.yaml"), yaml);
    return composePlan(dir, base, { MESSAGE: "hello" }, url, false);
  };
  const file = `services:
  web:
    image: node:20-alpine
    ports: ["8080:\${PORT:-8081}"]
    environment: [MESSAGE, PATH, "OTHER=\${PATH:-fallback}"]
  cache:
    image: redis:7-alpine
    ports: ["6379:6379"]
`;
  const stack = await plan(file);
  const { web, cache } = JSON.parse(stack.input).services;
  assert.deepEqual(web.ports, ["127.0.0.1::8081"]);
  assert.deepEqual(web.environment, { MESSAGE: "hello", PORT: "8081", OTHER: "fallback" });
  assert.deepEqual(cache.environment, {});
  assert.equal(cache.ports, undefined);
  assert.deepEqual([web, cache].map(service => [service.labels["runix.managed"], service.labels["runix.port"]]), [["false", "8081"], ["false", undefined]]);
  assert.equal(cache.mem_limit, "256m");
  assert.equal(cache.cpus, 0.5);
  assert.equal(cache.pids_limit, 64);
  for (const option of ["privileged: true", "network_mode: host", "volumes: ['/tmp:/tmp']", "env_file: .env",
    "build: ../outside", "devices: [/dev/null]", "extends: another", "cap_add: [ALL]"]) {
    await assert.rejects(plan(file + "    " + option + "\n"), /Unsupported|named volumes|inside the project/);
  }
  await assert.rejects(plan(file + "volumes:\n  state: {external: true}\n"), /external/);
  await assert.rejects(plan(file.replace("web:", "other:")), /Choose a public service/);
});
