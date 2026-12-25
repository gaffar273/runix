import type http from "node:http";
import path from "node:path";
import { open, realpath } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

const MIME_TYPES: Record<string, string> = {
  // Text. Caddy compresses these (see infra/runix-common.caddy).
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".csv": "text/csv; charset=utf-8",
  ".ics": "text/calendar; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  // Images and fonts.
  ".png": "image/png",
  ".apng": "image/apng",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  // Media and downloads.
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

// A byte range of a file is useless once Caddy compresses the response, so only types it leaves
// alone offer ranges. Browsers need them to seek in video and to resume downloads.
const RANGEABLE = /^(?:video|audio)\/|^image\/(?!svg)|^application\/(?:pdf|zip|gzip|octet-stream)$|^model\/gltf-binary$/;

function withinRoot(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Opens a regular file inside `root`. The caller closes the handle. */
async function openFile(root: string, filePath: string) {
  try {
    const resolved = await realpath(filePath);
    if (!withinRoot(root, resolved)) return null;
    const handle = await open(resolved, "r");
    try {
      const info = await handle.stat();
      if (info.isFile()) return { handle, size: info.size, mtimeMs: info.mtimeMs };
    } catch (error) {
      await handle.close();
      throw error;
    }
    await handle.close();
    return null;
  } catch (error) {
    // EISDIR: Windows refuses to open a folder; Linux opens it and isFile() rejects it.
    if (["ENOENT", "ENOTDIR", "EISDIR", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/**
 * One byte range of a file: undefined to send all of it (no range, several ranges, or a header
 * that is not a byte range, which servers may ignore), null when nothing of it can be sent.
 */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() ?? "");
  if (!match || (!match[1] && !match[2])) return undefined;
  const last = size - 1;
  if (!match[1]) {
    // The final N bytes.
    const length = Number(match[2]);
    return length && size ? { start: Math.max(0, size - length), end: last } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : last;
  if (match[2] && end < start) return undefined;
  return start < size ? { start, end: Math.min(end, last) } : null;
}

const matchesEtag = (header: string | undefined, etag: string) =>
  header !== undefined && header.split(",").some(tag => tag.trim() === etag || tag.trim() === "*");

/** Serves a static site's files from disk. */
export async function serveStatic(staticDir: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const refuse = (status: number, text: string, headers: http.OutgoingHttpHeaders = {}) => {
    res.writeHead(status, { ...headers, "Content-Type": "text/plain" });
    res.end(text);
  };
  if (req.method !== "GET" && req.method !== "HEAD") return refuse(405, "Method Not Allowed", { Allow: "GET, HEAD" });

  let urlPath: string;
  try {
    urlPath = decodeURIComponent((req.url ?? "/").split("?", 1)[0]);
  } catch {
    return refuse(400, "Invalid URL encoding");
  }

  const root = await realpath(staticDir);
  const filePath = path.resolve(root, `.${urlPath}`);
  const privatePath = urlPath.toLowerCase().split("/").some((name) =>
    name === "node_modules" || (name.startsWith(".") && name !== ".well-known")
  );
  if (!urlPath.startsWith("/") || /[\\:\u0000]/.test(urlPath) || privatePath || !withinRoot(root, filePath)) {
    return refuse(403, "Forbidden");
  }

  const candidates = [filePath, path.join(filePath, "index.html")];
  if (filePath !== root && !path.extname(filePath)) {
    candidates.push(`${filePath}.html`, path.join(root, "index.html"));
  }

  for (const candidate of candidates) {
    const file = await openFile(root, candidate);
    if (!file) continue;
    try {
      const { size } = file;
      const type = MIME_TYPES[path.extname(candidate).toLowerCase()] ?? "application/octet-stream";
      // Bundlers put a content hash in asset names (app.3f9a1c.js): those never change.
      const fingerprinted = /[.-](?=[a-z0-9_-]*\d)[a-z0-9_-]{8,}\.(?:js|mjs|css|woff2?|png|jpe?g|gif|svg|webp|avif|wasm)$/i.test(candidate)
        && !candidate.endsWith(".html");
      const etag = `W/"${size.toString(16)}-${Math.floor(file.mtimeMs).toString(16)}"`;
      const headers: http.OutgoingHttpHeaders = {
        "Content-Type": type,
        "Cache-Control": fingerprinted ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate",
        ETag: etag,
        "X-Content-Type-Options": "nosniff",
      };
      const rangeable = RANGEABLE.test(type);
      const modified = new Date(file.mtimeMs).toUTCString();
      if (rangeable) {
        headers["Accept-Ranges"] = "bytes";
        // Resuming a download needs a strong validator, which the weak ETag is not.
        headers["Last-Modified"] = modified;
      }
      if (matchesEtag(req.headers["if-none-match"], etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }

      const ifRange = req.headers["if-range"];
      const range = rangeable && req.method === "GET" && (ifRange === undefined || ifRange === modified)
        ? parseRange(req.headers.range, size) : undefined;
      if (range === null) return refuse(416, "Range Not Satisfiable", { "Content-Range": `bytes */${size}` });
      const { start, end } = range ?? { start: 0, end: size - 1 };
      if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      res.writeHead(range ? 206 : 200, { ...headers, "Content-Length": end - start + 1 });
      if (req.method === "HEAD" || !size) {
        res.end();
        return;
      }
      // Streamed, so a large video does not have to fit in memory for every visitor.
      await pipeline(file.handle.createReadStream({ start, end, autoClose: false }), res).catch(error => {
        // The visitor left (or skipped ahead in a video); the response is already closed.
        if ((error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
      });
      return;
    } finally {
      await file.handle.close().catch(() => {});
    }
  }

  refuse(404, "Not Found");
}
