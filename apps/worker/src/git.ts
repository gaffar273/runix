import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);

// Never wait for a username/password prompt: a private repo without credentials fails at once.
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", GCM_INTERACTIVE: "never" };

async function git(args: string[], signal?: AbortSignal, env: NodeJS.ProcessEnv = gitEnv) {
  try {
    return await execFileAsync("git", args, { env, signal, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    // Hide credentials embedded in repository URLs (https://token@host/...).
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim().replace(/\/\/[^/@\s]+@/g, "//***@");
    // Report git's own explanation (bad URL, missing branch, auth) rather than the command line.
    // "fatal:" lines carry the cause; the lines after them are generic advice.
    const lines = stderr.split("\n").map(line => line.trim()).filter(Boolean);
    const causes = lines.filter(line => /^(fatal|error):/i.test(line));
    const detail = (causes.length ? causes : lines.slice(-3)).join(" ");
    throw new Error(`git ${args[0] === "-C" ? args[2] : args[0]} failed${detail ? `: ${detail}` : ""}`);
  }
}

export async function cloneRepo(
  deploymentId: string,
  repoUrl: string,
  branch: string,
  commit?: string,
  signal?: AbortSignal,
  token?: string | null
) {
  // A GitHub token travels as an HTTP header set through the environment: it never appears in
  // the command line, the remote URL or the checkout's .git/config.
  const env = token ? {
    ...gitEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64"),
  } : gitEnv;
  const buildDir = path.join(process.cwd(), "tmp", "builds", deploymentId);

  await rm(buildDir, { recursive: true, force: true });
  await mkdir(buildDir, { recursive: true });

  try {
    if (commit) {
      await git(["init", "--quiet", buildDir], signal);
      await git(["-C", buildDir, "remote", "add", "origin", repoUrl], signal);
      await git(["-C", buildDir, "fetch", "--quiet", "--depth", "1", "origin", commit], signal, env);
      await git(["-C", buildDir, "checkout", "--quiet", "--detach", commit], signal);
    } else {
      await git(["clone", "--quiet", "--depth", "1", "--branch", branch, "--", repoUrl, buildDir], signal, env);
    }
    const { stdout } = await git(["-C", buildDir, "rev-parse", "HEAD"], signal);
    return { buildDir, commitSha: stdout.trim() };
  } catch (error) {
    await rm(buildDir, { recursive: true, force: true });
    throw error;
  }
}
