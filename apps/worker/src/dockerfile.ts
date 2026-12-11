import path from "node:path";
import { access, readFile, writeFile } from "node:fs/promises";
import type { BuildCommands, BuildInfo } from "./railpack.js";

const DEFAULT_NODE_MAJOR = 24;

const exists = (file: string) => access(file).then(() => true, () => false);

type PackageJson = {
  main?: string;
  scripts?: Record<string, string>;
  engines?: { node?: string };
  workspaces?: unknown;
};

export async function readPackageJson(dir: string): Promise<PackageJson | null> {
  try {
    return JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`package.json is not valid JSON: ${(error as Error).message}`);
  }
}

async function nodeMajor(dir: string, pkg: PackageJson) {
  for (const file of [".nvmrc", ".node-version"]) {
    const match = /(\d+)/.exec(await readFile(path.join(dir, file), "utf8").catch(() => ""));
    if (match) return Number(match[1]);
  }
  const range = pkg.engines?.node?.trim();
  const major = range && /(\d+)/.exec(range);
  if (!major) return DEFAULT_NODE_MAJOR;
  // ">=18" means "at least": the default is fine when it satisfies the range.
  if (/^>=?\s*\d/.test(range!)) return Math.max(DEFAULT_NODE_MAJOR, Number(major[1]));
  return Number(major[1]);
}

type Manager = { name: "npm" | "pnpm" | "yarn" | "bun"; lockfile: string | null };

async function packageManager(dir: string): Promise<Manager> {
  const found = async (...files: string[]) => {
    for (const file of files) if (await exists(path.join(dir, file))) return file;
    return null;
  };
  let lockfile;
  if ((lockfile = await found("pnpm-lock.yaml"))) return { name: "pnpm", lockfile };
  if ((lockfile = await found("yarn.lock"))) return { name: "yarn", lockfile };
  if ((lockfile = await found("bun.lock", "bun.lockb"))) return { name: "bun", lockfile };
  return { name: "npm", lockfile: await found("package-lock.json", "npm-shrinkwrap.json") };
}

function installCommand({ name, lockfile }: Manager) {
  const npmCache = "--mount=type=cache,target=/home/node/.npm,uid=1000,gid=1000";
  switch (name) {
    case "pnpm": return `RUN --mount=type=cache,target=/home/node/.local/share/pnpm/store,uid=1000,gid=1000 pnpm install --frozen-lockfile`;
    case "yarn": return `RUN --mount=type=cache,target=/home/node/.cache/yarn,uid=1000,gid=1000 yarn install --frozen-lockfile`;
    case "bun": return `RUN bun install --frozen-lockfile`;
    default: return `RUN ${npmCache} ${lockfile ? "npm ci" : "npm install"} --no-audit --no-fund`;
  }
}

const runScript = (manager: Manager, script: string) =>
  manager.name === "npm" ? `npm run ${script}` : `${manager.name} run ${script}`;

// Frameworks inline these into client bundles at build time, so they are public by design.
const PUBLIC_BUILD_VARS = /^(NEXT_PUBLIC_|VITE_|REACT_APP_|PUBLIC_|NUXT_PUBLIC_|EXPO_PUBLIC_|GATSBY_|VUE_APP_|NG_APP_|NODE_ENV$)/;

/**
 * Which env vars the build step sees. Build args are recorded in the image history, so a
 * server image only gets the public framework variables; secrets reach it at runtime only.
 * A static build image is deleted right after the build, so it gets everything.
 * Dockerfile ARG names must be plain identifiers.
 */
export const buildArgNames = (env: Record<string, string>, mode: "server" | "static") =>
  Object.keys(env).filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && key !== "PORT" &&
    (mode === "static" || PUBLIC_BUILD_VARS.test(key)));

async function startCommand(dir: string, pkg: PackageJson, manager: Manager) {
  if (pkg.scripts?.start) return manager.name === "bun" ? `["bun", "run", "start"]` : `["npm", "start"]`;
  for (const file of [pkg.main, "server.js", "index.js", "src/index.js", "dist/index.js", "app.js"]) {
    if (file && await exists(path.join(dir, file))) return JSON.stringify([manager.name === "bun" ? "bun" : "node", file]);
  }
  throw new Error('No way to start the app: add a "start" script to package.json, or a Dockerfile to the repository');
}

/**
 * Writes a Dockerfile for a Node.js (or Bun) repository that does not ship one.
 * mode "server" ends in a runnable image; mode "static" only installs and builds, so the
 * worker can copy the build output out of the image.
 */
export async function generateDockerfile(dir: string, options: {
  mode: "server" | "static"; containerPort?: number; buildEnv?: Record<string, string>; fileName?: string;
  commands?: BuildCommands;
}) {
  const pkg = await readPackageJson(dir);
  if (!pkg) {
    throw new Error("This repository has no Dockerfile and no package.json, so there is nothing to build a " +
      "static site from. Add a package.json with a build script, or switch the project to server mode.");
  }
  const commands = options.commands ?? {};
  const manager = await packageManager(dir);
  const workspace = Boolean(pkg.workspaces) || await exists(path.join(dir, "pnpm-workspace.yaml"));
  const args = buildArgNames(options.buildEnv ?? {}, options.mode);
  // Both official images ship an unprivileged user with uid 1000.
  const user = manager.name === "bun" ? "bun" : "node";
  const base = manager.name === "bun" ? "oven/bun:1-alpine" : `node:${await nodeMajor(dir, pkg)}-alpine`;

  // Copy manifests first so dependency installs are cached until they change.
  const manifests = ["package.json", manager.lockfile, ".npmrc", ".yarnrc.yml", "pnpm-workspace.yaml"];
  const present: string[] = [];
  for (const file of manifests) if (file && await exists(path.join(dir, file))) present.push(file);

  const lines = [
    `FROM ${base}`,
    manager.name === "pnpm" || manager.name === "yarn"
      ? "RUN npm install -g corepack@latest --no-audit --no-fund && corepack enable" : "",
    "WORKDIR /app",
    `RUN chown ${user}:${user} /app`,
    `USER ${user}`,
    ...args.map(name => `ARG ${name}`),
    // A custom install command may read any file, so it gets the whole checkout.
    workspace || commands.install ? `COPY --chown=${user}:${user} . .` : `COPY --chown=${user}:${user} ${present.join(" ")} ./`,
    commands.install ? `RUN ${commands.install}` : installCommand(manager),
    workspace || commands.install ? "" : `COPY --chown=${user}:${user} . .`,
    commands.build ? `RUN ${commands.build}` : pkg.scripts?.build ? `RUN ${runScript(manager, "build")}` : "",
  ];
  let start: string | null = null;
  if (options.mode === "server") {
    // With a start command set, nothing detectable is not an error.
    const detected = await startCommand(dir, pkg, manager).catch(error => { if (!commands.start) throw error; return null; });
    start = detected && (JSON.parse(detected) as string[]).join(" ");
    lines.push(
      "ENV NODE_ENV=production",
      `EXPOSE ${options.containerPort ?? 3000}`,
      `CMD ${commands.start ? JSON.stringify(["/bin/sh", "-c", commands.start]) : detected}`,
    );
  }
  const fileName = options.fileName ?? "Dockerfile";
  await writeFile(path.join(dir, fileName), lines.filter(Boolean).join("\n") + "\n");

  const ignore = path.join(dir, ".dockerignore");
  if (!await exists(ignore)) await writeFile(ignore, "node_modules\n.git\n");
  const info: BuildInfo = {
    builder: "node",
    language: manager.name === "bun" ? "Bun" : `Node.js ${base.split(":")[1].split("-")[0]} (${manager.name})`,
    // The detected commands, also when the project overrides them.
    install: installCommand(manager).replace(/^RUN (--mount=\S+ )*/, ""),
    build: pkg.scripts?.build ? runScript(manager, "build") : null,
    start,
  };
  return { fileName, buildScript: Boolean(commands.build || pkg.scripts?.build), args, info };
}
