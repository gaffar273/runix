import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);

export async function cloneRepo(
  deploymentId: string,
  repoUrl: string,
  branch: string,
  commit?: string
) {
  const buildDir = path.join(process.cwd(), "tmp", "builds", deploymentId);

  await rm(buildDir, { recursive: true, force: true });
  await mkdir(buildDir, { recursive: true });

  try {
    if (commit) {
      await execFileAsync("git", ["init", buildDir]);
      await execFileAsync("git", ["-C", buildDir, "remote", "add", "origin", repoUrl]);
      await execFileAsync("git", ["-C", buildDir, "fetch", "--depth", "1", "origin", commit]);
      await execFileAsync("git", ["-C", buildDir, "checkout", "--detach", commit]);
    } else {
      await execFileAsync("git", ["clone", "--depth", "1", "--branch", branch, "--", repoUrl, buildDir]);
    }
  } catch (error) {
    await rm(buildDir, { recursive: true, force: true });
    throw error;
  }

  return buildDir;
}
