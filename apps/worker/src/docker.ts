import { spawn } from "node:child_process";
import { runContainer, mappedPort, type ResourceLimits } from "@runix/shared/container";
import path from "node:path";
import { access, readFile, writeFile } from "node:fs/promises";


export function runCommandStream(
  cmd: string,
  args: string[],
  onLog?: (chunk: string) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);

    child.stdout.on("data", (data) => {
      const text = data.toString();
      process.stdout.write(text);
      onLog?.(text);
    });

    child.stderr.on("data", (data) => {
      const text = data.toString();
      process.stderr.write(text);
      onLog?.(text);
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args[0]} exited with code ${code}`));
    });
  });
}

async function ensureDockerfile(buildDir: string, containerPort: number) {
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
EXPOSE ${containerPort}
CMD ${cmd}
`;
    await writeFile(dockerfilePath, defaultDockerfile);
  }
}

export async function buildAndRunContainer(
  slug: string,
  deploymentId: string,
  buildDir: string,
  options: {
    limits: ResourceLimits;
    containerPort?: number;
    envVars?: Record<string, string>;
    onLog?: (chunk: string) => void;
  }
) {
  const { containerPort = 3000, envVars = {}, onLog } = options;
  await ensureDockerfile(buildDir, containerPort);

  const imageTag = `runix-${slug}:${deploymentId}`;
  const containerName = `runix-${slug}-${deploymentId}`;

  onLog?.(`\n--- Building Docker image: ${imageTag} ---\n`);
  await runCommandStream(
    "docker",
    ["build", "--progress=plain", "-t", imageTag, buildDir],
    onLog
  );

  onLog?.(`\n--- Starting container: ${containerName} (port ${containerPort}) ---\n`);
  await runContainer(containerName, imageTag, containerPort, envVars, options.limits);
  const port = await mappedPort(containerName, containerPort);

  return {
    imageTag,
    containerName,
    port,
    url: `http://localhost:${port}`,
  };
}
