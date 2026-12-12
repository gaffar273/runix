import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { affectsProject } from "@runix/shared/source";
import { parseVariables } from "../../cli/src/env.js";
import { parseShareLog } from "../../api/src/share.js";
import { sourceDirectory, missingVariables } from "../src/source.js";
import { generateDockerfile } from "../src/dockerfile.js";

test("dotenv handles quoted, empty, multiline and literal values without exposing malformed input", () => {
  const input = 'export FIRST = "a # b" # comment\r\nSECOND=\nTHIRD=\'a\nb\'\nREF=$FIRST';
  assert.deepEqual({ ...parseVariables(input) }, { FIRST: "a # b", SECOND: "", THIRD: "a\nb", REF: "$FIRST" });
  for (const text of ['A="private', 'A=ok\nA=private', 'NO VALUE private', '__proto__=private']) {
    assert.throws(() => parseVariables(text), error => error instanceof Error && !error.message.includes("private"));
  }
});

test("Git watches whole path segments, handles deletions and fails open for incomplete pushes", () => {
  const commit = { added: [], modified: [], removed: ["apps/api-v2/old"] };
  const affects = (changes: object) => affectsProject({ commits: [commit], ...changes }, "apps/api", ["packages/shared"]);
  assert(!affects({}));
  assert(affects({ commits: [{ ...commit, removed: ["apps/api/src/app.ts"] }] }));
  assert(affects({ commits: [{ ...commit, added: ["packages/shared/a"] }] }));
  assert(affects({ size: 2 }));
  assert(affects({ forced: true }));
  assert(affects({ commits: [] }));
});

test("root and sample file checks reject links, traversal and outside files", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "runix-root-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "apps", "api"), { recursive: true });
  await symlink(path.join(dir, "apps"), path.join(dir, "alias"), "junction");
  for (const root of ["../apps", "/apps", "apps/../apps", "C:/apps", "alias/api", "apps/missing"]) {
    await assert.rejects(sourceDirectory(dir, root));
  }
  const root = await sourceDirectory(dir, "apps/api");
  await writeFile(path.join(root, ".env.example"), "PORT=42\nTOKEN=sample\nHOST=example");
  assert.deepEqual(await missingVariables(root, { HOST: "" }), ["TOKEN"]);
});

test("quick links require a valid URL and a registered connection", () => {
  const url = "https://little-blue-fox.trycloudflare.com";
  const log = " | " + url + "  |\nRegistered tunnel connection";
  assert.deepEqual(parseShareLog(log), { status: "connected", url });
  assert.equal(parseShareLog(log.replace(url, url + ".invalid")).url, null);
  assert.equal(parseShareLog(url).status, "connecting");
  assert.equal(parseShareLog(log + "\nUnregistered tunnel connection").status, "error");
});

test("Node stages prune build tools but preserve custom start dependencies", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "runix-node-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function generate(start: string) {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({
      dependencies: { next: "16" }, devDependencies: { tsx: "4" }, scripts: { build: "next build", start },
    }));
    await generateDockerfile(dir, { mode: "server" });
    return readFile(path.join(dir, "Dockerfile"), "utf8");
  }
  assert.match(await generate("next start"), /\.next\/standalone\/server.js/);
  assert.match(await generate("node index.js"), /npm prune --omit=dev/);
  assert.doesNotMatch(await generate("tsx index.ts"), /npm prune/);
});
