import path from "node:path";
import { cp, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { runCommandStream } from "./docker.js";

async function statIfExists(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

export async function buildStaticSite(
  slug: string,
  deploymentId: string,
  buildDir: string,
  options?: {
    envVars?: Record<string, string>;
    onLog?: (chunk: string) => void;
  }
) {
  const shortId = deploymentId.slice(0, 8);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) || !/^[a-f0-9]{8}$/i.test(shortId)) {
    throw new Error("Invalid slug or deployment ID for a static site");
  }

  const { envVars = {}, onLog } = options ?? {};
  const absBuildDir = path.resolve(buildDir);
  const pkgPath = path.join(absBuildDir, "package.json");
  const pkg = (await statIfExists(pkgPath))?.isFile()
    ? JSON.parse(await readFile(pkgPath, "utf8"))
    : null;

  if (pkg?.scripts?.build) {
    onLog?.("\n--- Running static build in temporary Node container ---\n");
    const envFlags = Object.entries(envVars).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
    await runCommandStream("docker", [
      "run", "--rm", "--memory=512m", "--cpus=1",
      "-v", `${absBuildDir}:/app`,
      "-w", "/app",
      ...envFlags,
      "node:20-alpine", "sh", "-c", "npm install && npm run build",
    ], onLog).catch((error) => {
      // Spawn errors can contain the full argument list, including environment values.
      throw new Error(`Static build failed: ${error.code ?? error.message}`);
    });
  } else {
    onLog?.("\n--- No build script found, publishing static files directly ---\n");
  }

  let sourceDir: string | undefined;
  for (const candidate of ["dist", "build", "out", "public", "."]) {
    const candidatePath = path.resolve(absBuildDir, candidate);
    if (!(await statIfExists(candidatePath))?.isDirectory()) continue;
    if ((await statIfExists(path.join(candidatePath, "index.html")))?.isFile()) {
      sourceDir = candidatePath;
      break;
    }
  }
  if (!sourceDir) throw new Error("Static build output must contain an index.html file");

  const projectDir = path.resolve("data", "static", slug);
  const staticDir = path.join(projectDir, shortId);
  await mkdir(projectDir, { recursive: true });
  await mkdir(staticDir);
  try {
    await cp(sourceDir, staticDir, {
      recursive: true,
      filter: async (src) => {
        const name = path.basename(src).toLowerCase();
        if (src === sourceDir) return true;
        if (name === "node_modules" || (name.startsWith(".") && name !== ".well-known")) return false;
        const info = await lstat(src);
        return info.isFile() || info.isDirectory();
      },
    });
  } catch (error) {
    await rm(staticDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  onLog?.(`\n--- Static assets published to ${staticDir} ---\n`);
  return { staticDir };
}
