import path from "node:path";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { unseal } from "./secrets.js";
import { deleteObject, getObject, putObject, type S3Config } from "@runix/shared/s3";

/** Where database backups are kept: a folder on this server, or S3-compatible storage. */
export type Destination = {
  id: string; kind: "local" | "s3"; path: string | null;
  endpoint: string | null; region: string | null; bucket: string | null; prefix: string;
  access_key_id: string | null; force_path_style: boolean;
  /** As stored, so perhaps encrypted. */
  secret_access_key: string | null;
};

/** The default local folder, relative to the Runix checkout (the data volume in Docker Compose). */
export const LOCAL_BACKUP_ROOT = path.resolve("data", "backups");

const localRoot = (destination: Destination) => path.resolve(destination.path || LOCAL_BACKUP_ROOT);

function s3Config(destination: Destination): S3Config {
  return {
    endpoint: destination.endpoint!, region: destination.region || "us-east-1", bucket: destination.bucket!,
    accessKeyId: destination.access_key_id!, secretAccessKey: unseal(destination.secret_access_key!),
    forcePathStyle: destination.force_path_style,
  };
}

/** A stored backup's path inside a local destination; refuses anything outside it. */
function localFile(destination: Destination, location: string) {
  const root = localRoot(destination);
  const file = path.resolve(root, location);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Backup location is outside its destination");
  return file;
}

/** Puts a finished backup file at `key` (relative, with "/"). Returns the location to store. */
export async function storeBackup(destination: Destination, key: string, file: string) {
  if (destination.kind === "local") {
    const target = localFile(destination, key);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    // A rename fails across file systems (a backup folder on another disk); copy then.
    await rename(file, target).catch(async () => { await copyFile(file, target); await rm(file, { force: true }); });
    return key;
  }
  const objectKey = [destination.prefix.replace(/^\/+|\/+$/g, ""), key].filter(Boolean).join("/");
  const { size } = await stat(file);
  await putObject(s3Config(destination), objectKey, createReadStream(file), size);
  return objectKey;
}

/** A stored backup's content. */
export async function openBackup(destination: Destination, location: string): Promise<Readable> {
  if (destination.kind === "local") {
    const file = localFile(destination, location);
    await stat(file).catch(() => { throw new Error(`The backup file is missing from ${localRoot(destination)}`); });
    return createReadStream(file);
  }
  return getObject(s3Config(destination), location);
}

export async function deleteBackup(destination: Destination, location: string) {
  if (destination.kind === "local") await rm(localFile(destination, location), { force: true });
  else await deleteObject(s3Config(destination), location);
}

/** Writes, reads back and deletes a small file, so a wrong folder or key shows up straight away. */
export async function testDestination(destination: Destination) {
  const key = `.runix-test-${Date.now()}`;
  const body = Buffer.from("runix backup destination test\n");
  if (destination.kind === "local") {
    const file = localFile(destination, key);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, body);
    const back = await readFile(file);
    await rm(file, { force: true });
    if (!back.equals(body)) throw new Error("The test file read back differently");
    return;
  }
  const config = s3Config(destination);
  const objectKey = [destination.prefix.replace(/^\/+|\/+$/g, ""), key].filter(Boolean).join("/");
  await putObject(config, objectKey, body, body.length);
  const response = await getObject(config, objectKey);
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  await deleteObject(config, objectKey);
  if (!Buffer.concat(chunks).equals(body)) throw new Error("The test object read back differently");
}
