import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);

export async function cloneRepo(
  deploymentId: string,
  repoUrl: string,
  branch: string
) {
  const buildDir = path.join(process.cwd(), "tmp", "builds", deploymentId);

  await rm(buildDir, { recursive: true, force: true });
  await mkdir(buildDir, { recursive: true });

  await execFileAsync("git", [
    "clone",
    "--depth",
    "1",
    "--branch",
    branch,
    repoUrl,
    buildDir,
  ]);

  return buildDir;
}