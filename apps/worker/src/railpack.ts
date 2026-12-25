import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, readFile, rm, writeFile } from "node:fs/promises";

/**
 * Railpack (https://railpack.com) builds repositories that have no Dockerfile and no package.json:
 * Python, Go, PHP, Ruby, Java and more. `railpack prepare` detects the language and writes a build
 * plan; Docker's own BuildKit then builds the plan through Railpack's frontend image, so the worker
 * needs no BuildKit daemon of its own (only the buildx plugin, which Node builds need too).
 */

const run = promisify(execFile);
const BIN = process.env.RUNIX_RAILPACK_BIN || "railpack";
/** Build command overrides set per project. Empty or missing keeps the detected command. */
export type BuildCommands = { install?: string | null; build?: string | null; start?: string | null };
/**
 * What a build detected, logged and saved so the dashboard can show the defaults.
 * The commands are the detected ones, whether or not the project overrides them.
 */
export type BuildInfo = {
  builder: "railpack" | "node" | "dockerfile" | "static";
  language: string;
  install: string | null;
  build: string | null;
  start: string | null;
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Railpack installs its helper (mise) on first use. Builds run side by side, so take turns.
let turn: Promise<unknown> = Promise.resolve();
function prepare(args: string[], signal?: AbortSignal) {
  const work = () => run(BIN, args, { signal, maxBuffer: 8 * 1024 * 1024, timeout: 5 * 60_000 });
  const next = turn.then(work, work);
  turn = next;
  return next;
}

let version: Promise<string> | undefined;
/** The installed CLI's version; the frontend image must match the CLI that wrote the plan. */
function railpackVersion() {
  version ??= run(BIN, ["--version"]).then(({ stdout }) => {
    const match = /(\d+\.\d+\.\d+)/.exec(stdout);
    if (!match) throw new Error(`Unexpected output from railpack --version: ${stdout.trim()}`);
    return match[1];
  }, (error) => {
    version = undefined;
    throw (error as NodeJS.ErrnoException).code === "ENOENT"
      ? new Error("Railpack is not installed on this server, so only repositories with a Dockerfile or package.json can be " +
        "built. Install it (see infra/hosting.md) or set RUNIX_RAILPACK_BIN, or add a Dockerfile to the repository.")
      : error;
  });
  return version;
}

/** One instruction of a plan step: run a command, copy files in, extend PATH or write a file. */
type Command = Record<string, unknown>;
type Step = { name: string; commands?: Command[]; secrets?: string[] };
type Plan = {
  deploy?: { startCommand?: string; variables?: Record<string, string> };
  steps?: Step[];
  secrets?: string[];
};
type Info = {
  success?: boolean;
  detectedProviders?: string[];
  resolvedPackages?: Record<string, { name: string; resolvedVersion?: string }>;
  metadata?: Record<string, string>;
  logs?: { Level: string; Msg: string }[];
};

const LANGUAGES: Record<string, string> = {
  python: "Python", golang: "Go", php: "PHP", ruby: "Ruby", java: "Java", node: "Node.js", rust: "Rust",
  elixir: "Elixir", deno: "Deno", dotnet: ".NET", gleam: "Gleam", cpp: "C/C++", zig: "Zig", staticfile: "Static files",
  shell: "Shell script",
};

const isExec = (command: Command) => typeof command.cmd === "string";
/** Copies files of the app into the step (not a tool copied out of another image). */
const isAppCopy = (command: Command) => typeof command.src === "string" && typeof command.dest === "string" && !command.image;

/**
 * Where a step's work on the app begins. Railpack's install steps set up the toolchain first (create
 * a virtualenv, install the package manager), then copy the manifests in and install from them.
 * Whatever runs before the first copy cannot depend on the app, so a project's install command keeps
 * it and replaces only what follows. A build step is replaced whole.
 */
function workStart(step: Step) {
  if (step.name === "build") return 0;
  return Math.max(0, (step.commands ?? []).findIndex(isAppCopy));
}

/** The commands a project setting would replace, as they appear to the user. */
function work(step: Step | undefined) {
  if (!step) return null;
  const commands = (step.commands ?? []).slice(workStart(step)).filter(isExec)
    .map(command => String(command.customName ?? command.cmd));
  return commands.length ? commands.join(" && ") : null;
}

/** The step that installs the main language's dependencies. Some languages have none (Java builds in one step). */
const installStep = (plan: Plan) => plan.steps?.find(step => step.name === "install") ??
  plan.steps?.find(step => step.name.startsWith("install:") && work(step));
const buildStep = (plan: Plan) => plan.steps?.find(step => step.name === "build");

/** The command as one argument for Railpack's shell-style command line; the build log shows the command itself. */
const custom = (command: string): Command[] => [
  // The command may read any file of the repository, not only the manifests Railpack copies in.
  { src: ".", dest: "." },
  { cmd: `sh -c '${command.replaceAll("'", "'\\''")}'`, customName: command },
];

/** Replaces a step's work with the project's command, keeping its toolchain setup, PATH entries and generated files. */
function replaceWork(step: Step, command: string) {
  const commands = step.commands ?? [];
  const start = workStart(step);
  step.commands = [
    ...commands.slice(0, start),
    ...commands.slice(start).filter(command => !isExec(command) && !isAppCopy(command)),
    ...custom(command),
  ];
  // Like Railpack's own steps that run user commands: the project's variables are readable as secrets.
  step.secrets = ["*"];
}

/** Applies the project's commands to the plan. Each is independent: the others keep what Railpack detected. */
function applyCommands(plan: Plan, commands: BuildCommands) {
  const build = buildStep(plan);
  if (commands.build) {
    if (!build) throw new Error("This app has no build step that a build command could replace. Add a Dockerfile to control the build.");
    replaceWork(build, commands.build);
  }
  if (commands.install) {
    const install = installStep(plan);
    if (install) replaceWork(install, commands.install);
    // No separate install step (Java, plain PHP): run the command before the build, on the same files.
    else if (build) { build.commands = [...custom(commands.install), ...(build.commands ?? [])]; build.secrets = ["*"]; }
    else throw new Error("This app has no install step that an install command could replace. Add a Dockerfile to control the build.");
  }
  if (commands.start) (plan.deploy ??= {}).startCommand = commands.start;
}

function describe(info: Info, plan: Plan): BuildInfo {
  const providers = info.detectedProviders ?? [];
  const versions = Object.values(info.resolvedPackages ?? {})
    .filter(pkg => pkg.resolvedVersion).map(pkg => `${pkg.name} ${pkg.resolvedVersion}`);
  const extras = Object.entries(info.metadata ?? {})
    .filter(([key]) => /PackageManager$|Runtime$|Framework$/.test(key)).map(([, value]) => value);
  const language = providers.map(provider => LANGUAGES[provider] ?? provider).join(", ") || "unknown";
  return {
    builder: "railpack",
    language: [language, versions.length ? `(${versions.join(", ")}${extras.length ? `; ${extras.join(", ")}` : ""})` : ""]
      .filter(Boolean).join(" "),
    install: work(installStep(plan)),
    build: work(buildStep(plan)),
    start: plan.deploy?.startCommand?.trim() || null,
  };
}

const COMMANDS_HINT = "Configuration → General → Build and start commands";

/** Turns Railpack's failure to recognise the repository into what the user can change. */
function explainFailure(info: Info | null, stderr: string) {
  const errors = (info?.logs ?? []).filter(log => log.Level === "error").map(log => log.Msg.trim());
  const reason = errors.length ? errors.join("\n") : stderr.trim().split("\n").slice(-5).join("\n") || "Railpack failed";
  return new Error(`${reason}\n\n` +
    "Runix could not tell what kind of app this is, so install, build and start commands alone are not enough. " +
    "Add the usual project file for your language to the repository root (package.json, requirements.txt or " +
    "pyproject.toml, go.mod, composer.json or index.php, Gemfile, pom.xml or build.gradle), or a start.sh script " +
    "that starts the app, or a Dockerfile.");
}

export type RailpackBuild = {
  /** Plan file, outside the build context. Delete with cleanup(). */
  planFile: string;
  /** Extra `docker build` arguments: the frontend, the secrets and their hash. */
  args: string[];
  /** Environment for the Docker CLI: secret values travel here, never in arguments. */
  env: Record<string, string>;
  info: BuildInfo;
  cleanup: () => Promise<void>;
};

/**
 * Detects the language and prepares a Railpack build plan for `buildDir`.
 * Every project variable is offered to the build as a BuildKit secret: install and build steps can
 * read it, but its value never lands in the image or its history.
 */
export async function prepareRailpack(buildDir: string, options: {
  envVars: Record<string, string>; commands: BuildCommands; containerPort: number;
  onLog?: (chunk: string) => void; signal?: AbortSignal;
}): Promise<RailpackBuild> {
  const { envVars, commands, onLog, signal } = options;
  const railpack = await railpackVersion();
  const base = path.join(path.dirname(buildDir), path.basename(buildDir) + ".railpack");
  const planFile = base + "-plan.json";
  const infoFile = base + "-info.json";
  const cleanup = async () => { await rm(planFile, { force: true }); await rm(infoFile, { force: true }); };

  // Names only: Railpack records them in the plan as secrets; values are handed to BuildKit later.
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(envVars)) {
    if (ENV_NAME.test(key) && !key.startsWith("RAILPACK_")) secrets[key] = value;
  }
  // Values stay out of the arguments: an empty value is enough for Railpack to list the name.
  // The project's commands are applied to the plan below, not passed here: Railpack's own install
  // override drops the language's setup (the virtualenv, PATH), and detection stays visible this way.
  const args = ["prepare", buildDir, "--plan-out", planFile, "--info-out", infoFile, "--hide-pretty-plan",
    ...Object.keys(secrets).flatMap(key => ["--env", `${key}=`])];

  onLog?.(`\n--- Detecting the language with Railpack ${railpack} ---\n`);
  let stderr = "";
  let ok = false;
  for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
    try {
      await prepare(args, signal);
      ok = true;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const failure = error as { code?: number | string; stderr?: string };
      stderr = String(failure.stderr ?? (error as Error).message);
      // 75: a temporary problem (fetching package versions); try once more.
      if (failure.code !== 75) break;
      onLog?.("Railpack hit a temporary error, trying again...\n");
    }
  }
  const info: Info | null = JSON.parse(await readFile(infoFile, "utf8").catch(() => "null"));
  if (!ok || !info?.success) {
    await cleanup();
    throw explainFailure(info, stderr);
  }

  const plan: Plan = JSON.parse(await readFile(planFile, "utf8"));
  const detected = describe(info, plan);
  try {
    // Railpack's Ruby build installs from the lockfile and fails deep in the build without one.
    if (info.detectedProviders?.includes("ruby") && !commands.install &&
        !await access(path.join(buildDir, "Gemfile.lock")).then(() => true, () => false)) {
      throw new Error("This Ruby app has no Gemfile.lock. Run `bundle lock` (or `bundle install`) and commit Gemfile.lock, " +
        `or set an install command under ${COMMANDS_HINT}.`);
    }
    // Railpack would build an image that cannot start.
    if (!detected.start && !commands.start) {
      throw new Error(`Runix detected ${detected.language} but not how to start the app. Set a start command for this ` +
        `project under ${COMMANDS_HINT} (for example "python main.py" or "./server"), or add a Dockerfile to the repository.`);
    }
    applyCommands(plan, commands);
  } catch (error) {
    await cleanup();
    throw error;
  }
  // FrankenPHP (Railpack's PHP image) listens on SERVER_NAME, not PORT: serve the project's port.
  if (info.detectedProviders?.includes("php") && plan.deploy?.variables?.SERVER_NAME && !envVars.SERVER_NAME) {
    plan.deploy.variables.SERVER_NAME = `:${options.containerPort}`;
  }
  await writeFile(planFile, JSON.stringify(plan));
  for (const log of info.logs ?? []) {
    if (log.Level === "warn" && !(commands.start && /start command/i.test(log.Msg))) onLog?.(`Railpack warning: ${log.Msg}\n`);
  }

  // Every secret the plan names must be provided; Railpack includes the override variables too.
  const values: Record<string, string> = {};
  for (const name of plan.secrets ?? []) values[name] = secrets[name] ?? "";
  const names = Object.keys(values).sort();
  // Changing a value must rebuild the steps that can read it.
  const hash = createHash("sha256").update(names.map(name => `${name}=${values[name]}`).join("\n")).digest("hex");
  const frontend = process.env.RUNIX_RAILPACK_FRONTEND || `ghcr.io/railwayapp/railpack-frontend:v${railpack}`;
  // BuildKit reads a secret from the Docker CLI's environment. A name that already means something
  // to the CLI (PATH, HOME, DOCKER_HOST, ...) goes through a private file instead.
  const env: Record<string, string> = {};
  const secretArgs: string[] = [];
  const files: string[] = [];
  for (const name of names) {
    if (process.env[name] !== undefined || /^DOCKER_|^BUILDKIT_/i.test(name)) {
      const file = `${base}-secret-${files.length}`;
      await writeFile(file, values[name], { mode: 0o600 });
      files.push(file);
      secretArgs.push("--secret", `id=${name},src=${file}`);
    } else {
      env[name] = values[name];
      secretArgs.push("--secret", `id=${name},env=${name}`);
    }
  }
  return {
    planFile,
    args: ["--build-arg", `BUILDKIT_SYNTAX=${frontend}`, "--build-arg", `secrets-hash=${hash}`, ...secretArgs],
    env,
    info: detected,
    cleanup: async () => {
      await cleanup();
      for (const file of files) await rm(file, { force: true });
    },
  };
}
