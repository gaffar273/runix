import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const gunzipAsync = promisify(gunzip);
const MAX_UNPACKED_BYTES = (Number(process.env.RUNIX_UPLOAD_MAX_UNPACKED_MB) || 512) * 1024 * 1024;

const text = (block: Buffer, start: number, length: number) =>
  block.toString("utf8", start, start + length).replace(/\0.*$/s, "");
const octal = (block: Buffer, start: number, length: number) => parseInt(text(block, start, length).trim() || "0", 8);

/** Reads the "path" record of a PAX extended header ("<length> path=<value>\n" records). */
function paxPath(body: Buffer) {
  let offset = 0;
  let found: string | undefined;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    const length = Number(body.toString("utf8", offset, space));
    if (space < 0 || !Number.isInteger(length) || length <= 0) throw new Error("Corrupt upload: bad PAX header");
    const record = body.toString("utf8", space + 1, offset + length - 1);
    if (record.startsWith("path=")) found = record.slice(5);
    offset += length;
  }
  return found;
}

/**
 * Unpacks a .tar.gz made by `runix deploy` into an empty directory. Only regular files and
 * directories are accepted: links, devices and any path that would leave the directory are
 * refused, so an upload can never write outside its build folder.
 */
export async function extractUpload(archive: string, dest: string) {
  const data = await gunzipAsync(await readFile(archive), { maxOutputLength: MAX_UNPACKED_BYTES }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
      throw new Error(`The upload unpacks to more than ${MAX_UNPACKED_BYTES / 1024 / 1024} MB`);
    throw new Error(`The upload is not a valid .tar.gz: ${(error as Error).message}`);
  });
  const root = path.resolve(dest);
  await mkdir(root, { recursive: true });
  let offset = 0;
  let longName: string | undefined;
  let files = 0;
  while (offset + 512 <= data.length) {
    const block = data.subarray(offset, offset + 512);
    offset += 512;
    if (block.every(byte => byte === 0)) break;

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
    if (sum !== octal(block, 148, 8)) throw new Error("Corrupt upload: header checksum mismatch");
    const size = octal(block, 124, 12);
    const type = block[156] === 0 ? "0" : String.fromCharCode(block[156]);
    const body = data.subarray(offset, offset + size);
    if (body.length !== size) throw new Error("Corrupt upload: truncated file");
    offset += Math.ceil(size / 512) * 512;

    if (type === "x") { longName = paxPath(body); continue; }
    if (type === "g") continue;
    const prefix = text(block, 345, 155);
    const name = longName ?? (prefix ? prefix + "/" : "") + text(block, 0, 100);
    longName = undefined;

    const relative = name.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const target = path.resolve(root, relative);
    const inside = path.relative(root, target);
    if (!relative || relative.split("/").includes("..") || path.isAbsolute(relative) || /^[a-z]:/i.test(relative) ||
        !inside || inside.startsWith("..") || path.isAbsolute(inside)) {
      throw new Error(`The upload contains an unsafe path: ${name}`);
    }
    if (type === "5") {
      await mkdir(target, { recursive: true });
    } else if (type === "0") {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body, { mode: octal(block, 100, 8) & 0o111 ? 0o755 : 0o644, flag: "wx" });
      files++;
    } else {
      throw new Error(`The upload contains an unsupported entry (type ${type}): ${name}`);
    }
  }
  return files;
}
