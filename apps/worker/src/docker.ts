import { execFile } from "node:child_process";
import { promisify } from "node:util";

import path from "node:path";
import { access, readFile, writeFile } from "node:fs/promises";

const execFileAsync = promisify(execFile);

async function ensureDockerfile(buildDir: string) {
  const dockerfilePath = path.join(buildDir, "Dockerfile");
  try {
    await access(dockerfilePath);
  } catch {
    let cmd = `["npm", "start"]`;
    try {
      const pkg = JSON.parse(
        await readFile(path.join(buildDir, "package.json"), "utf8")
      );
      if (!pkg.scripts?.start) {
        const candidates = [pkg.main, "src/index.js", "index.js", "server.js"].filter(Boolean);
        let entry = "src/index.js";
        for (const file of candidates) {
          try {
            await access(path.join(buildDir, file));
            entry = file;
            break;
          } catch {}
        }
        cmd = `["node", "${entry}"]`;
      }
    } catch {}

    const defaultDockerfile = `FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
EXPOSE 3000
CMD ${cmd}
`;
    await writeFile(dockerfilePath, defaultDockerfile);
  }
}

export async function buildAndRunContainer(
  slug: string,
  deploymentId: string,
  buildDir: string
) {
  await ensureDockerfile(buildDir);

  const shortId = deploymentId.slice(0, 8);
  const imageTag = `runix-${slug}:${shortId}`;
  const containerName = `runix-${slug}-${shortId}`;

  console.log(`Building Docker image: ${imageTag}...`);
  await execFileAsync("docker", ["build", "-t", imageTag, buildDir]);

  console.log(`Starting container: ${containerName}...`);
  await execFileAsync("docker", [
    "run",
    "-d",
    "-p",
    "0:3000",
    "--name",
    containerName,
    imageTag,
  ]);

  const { stdout } = await execFileAsync("docker", [
    "port",
    containerName,
    "3000",
  ]);
  const port = stdout.trim().split("\n")[0].split(":").pop();

  return {
    imageTag,
    containerName,
    port,
    url: `http://localhost:${port}`,
  };
}