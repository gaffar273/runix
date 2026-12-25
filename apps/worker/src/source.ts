import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { sourcePath } from "@runix/shared/source";

/** A folder of the checkout from the project's settings, never one outside it. */
export async function sourceDirectory(checkout: string, root: string, setting = "Root directory") {
  if (!root) return checkout;
  if (!sourcePath.test(root)) throw new Error(setting + " is not a valid folder: " + root);
  let dir = checkout;
  for (const segment of root.split("/")) {
    dir = path.join(dir, segment);
    const info = await lstat(dir).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      throw new Error(setting + " is missing or contains a symbolic link: " + root);
    }
  }
  return dir;
}

export async function missingVariables(dir: string, vars: Record<string, string>) {
  const file = path.join(dir, ".env.example");
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > 1024 * 1024) return [];
  const sample = parseEnv(await readFile(file, "utf8"));
  return Object.keys(sample).filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
    name !== "PORT" && !Object.hasOwn(vars, name));
}
