import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

/**
 * A small S3 client for backups: PUT (streamed from a file), GET (streamed), DELETE. Works with any
 * S3-compatible storage (AWS, MinIO, Cloudflare R2, Backblaze B2, Wasabi, ...). Requests are signed
 * with AWS Signature Version 4; bodies are sent as UNSIGNED-PAYLOAD so large files stream once.
 */

export type S3Config = {
  endpoint: string;          // https://s3.eu-central-1.amazonaws.com, http://minio:9000, ...
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;   // MinIO and most self-hosted storage need path-style URLs
};

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding, as SigV4 wants it; "/" stays in object keys. */
const encodeKey = (key: string) => key.split("/").map(part =>
  encodeURIComponent(part).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())).join("/");

function objectUrl(config: S3Config, key: string) {
  const endpoint = new URL(config.endpoint);
  const base = endpoint.pathname.replace(/\/$/, "");
  if (config.forcePathStyle) {
    endpoint.pathname = `${base}/${encodeKey(config.bucket)}/${encodeKey(key)}`;
  } else {
    endpoint.hostname = `${config.bucket}.${endpoint.hostname}`;
    endpoint.pathname = `${base}/${encodeKey(key)}`;
  }
  return endpoint;
}

function sign(config: S3Config, method: string, url: URL, headers: Record<string, string>) {
  const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = now.slice(0, 8);
  const all: Record<string, string> = { ...headers, host: url.host, "x-amz-date": now, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" };
  const names = Object.keys(all).map(name => name.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([key, value]) => [key.toLowerCase(), String(value).trim()]));
  const query = [...url.searchParams.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
  const canonical = [method, url.pathname, query, names.map(name => `${name}:${lower[name]}\n`).join(""), names.join(";"),
    "UNSIGNED-PAYLOAD"].join("\n");
  const scope = `${date}/${config.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", now, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac("AWS4" + config.secretAccessKey, date), config.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return {
    ...lower,
    authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

/** S3's own error code and message from an XML error body. */
function s3Error(status: number, body: string, action: string) {
  const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
  const message = /<Message>([^<]*)<\/Message>/.exec(body)?.[1];
  return new Error(`S3 ${action} failed (HTTP ${status}${code ? `, ${code}` : ""})${message ? `: ${message}` : ""}`);
}

function request(config: S3Config, method: string, key: string, options: { body?: Readable | Buffer; length?: number } = {}) {
  const url = objectUrl(config, key);
  const headers = sign(config, method, url, options.length !== undefined ? { "content-length": String(options.length) } : {});
  const client = url.protocol === "https:" ? https : http;
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = client.request(url, { method, headers, timeout: 60_000 }, resolve);
    req.on("timeout", () => req.destroy(new Error("S3 request timed out")));
    req.on("error", error => reject(new Error(`S3 ${method} ${url.host}: ${error.message}`)));
    if (options.body && !Buffer.isBuffer(options.body)) {
      options.body.on("error", error => req.destroy(error));
      options.body.pipe(req);
    } else {
      req.end(options.body);
    }
  });
}

async function readBody(response: http.IncomingMessage) {
  let body = "";
  for await (const chunk of response) body = (body + chunk).slice(0, 16_384);
  return body;
}

export async function putObject(config: S3Config, key: string, body: Readable | Buffer, length: number) {
  const response = await request(config, "PUT", key, { body, length });
  const text = await readBody(response);
  if ((response.statusCode ?? 0) >= 300) throw s3Error(response.statusCode ?? 0, text, "upload");
}

/** The object's body as a stream; throws on a missing object or an error answer. */
export async function getObject(config: S3Config, key: string) {
  const response = await request(config, "GET", key);
  if ((response.statusCode ?? 0) >= 300) throw s3Error(response.statusCode ?? 0, await readBody(response), "download");
  return response;
}

export async function deleteObject(config: S3Config, key: string) {
  const response = await request(config, "DELETE", key);
  const text = await readBody(response);
  if ((response.statusCode ?? 0) >= 300 && response.statusCode !== 404) throw s3Error(response.statusCode ?? 0, text, "delete");
}
