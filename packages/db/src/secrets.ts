import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { db } from "./client.js";

/**
 * Secrets in Postgres (environment variables, database passwords, SSH keys, tokens) are encrypted
 * with RUNIX_SECRET_KEY, which is kept outside the database: a copy of the database alone does not
 * reveal them. Without a key, as in a development setup, they stay plain text.
 *
 * Both forms can be read at any time. Values are written encrypted only once the worker has
 * switched that on, because during an update services of the previous version may still run and
 * could not read them.
 */

const PREFIX = "enc:v1:";
const SEALED = /^enc:v1:[A-Za-z0-9+/]{38,}={0,2}$/;
type Client = Pick<PoolClient, "query">;
type Values = Record<string, string>;

function secretKey() {
  const hex = process.env.RUNIX_SECRET_KEY?.trim();
  if (!hex) return null;
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("RUNIX_SECRET_KEY must be 64 hexadecimal characters (openssl rand -hex 32)");
  return Buffer.from(hex, "hex");
}

function encrypt(value: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const text = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), text]).toString("base64");
}

/** The plain text of a stored secret, whether it is encrypted or not. */
export function unseal(value: string) {
  if (!SEALED.test(value)) return value;
  const key = secretKey();
  if (!key) throw new Error("This secret is encrypted, but RUNIX_SECRET_KEY is not set");
  const data = Buffer.from(value.slice(PREFIX.length), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(data.subarray(12, 28));
  try {
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("A stored secret could not be decrypted: RUNIX_SECRET_KEY is not the key it was encrypted with");
  }
}

/** Environment variables as stored: the names stay readable, the values may be encrypted. */
export function unsealValues(values: Values | null | undefined): Values {
  return Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, unseal(String(value))]));
}

let enabled = false;
/** The key to write with, once the worker has switched encryption on. */
async function writeKey(client: Client) {
  const key = secretKey();
  if (key && !enabled) enabled = Boolean((await client.query("SELECT 1 FROM settings WHERE key = 'encryption'")).rowCount);
  return enabled ? key : null;
}

/** What to store for a secret. Inside a transaction, pass its client. */
export async function seal(value: string, client: Client = db) {
  const key = await writeKey(client);
  return key ? encrypt(value, key) : value;
}

export async function sealValues(values: Values, client: Client = db): Promise<Values> {
  const key = await writeKey(client);
  return key ? Object.fromEntries(Object.entries(values).map(([name, value]) => [name, encrypt(value, key)])) : values;
}

/** Settings that hold credentials, and which of their fields are secret. */
const SECRET_SETTINGS = {
  github_app: ["clientSecret", "privateKey", "webhookSecret"],
  tunnel: ["token"],
  tailscale: ["authKey"],
} as const;
type SecretSetting = keyof typeof SECRET_SETTINGS;

const mapFields = (value: object, fields: readonly string[], change: (text: string) => string) =>
  Object.fromEntries(Object.entries(value).map(([name, field]) =>
    [name, fields.includes(name) && typeof field === "string" ? change(field) : field]));

export async function readSecretSetting<T extends object>(name: SecretSetting): Promise<T | null> {
  const { rows: [row] } = await db.query("SELECT value FROM settings WHERE key = $1", [name]);
  return row?.value && typeof row.value === "object" ? mapFields(row.value, SECRET_SETTINGS[name], unseal) as T : null;
}

export async function saveSecretSetting(name: SecretSetting, value: object) {
  const key = await writeKey(db);
  const stored = key ? mapFields(value, SECRET_SETTINGS[name], text => encrypt(text, key)) : value;
  await db.query(`INSERT INTO settings (key, value) VALUES ($1, $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [name, JSON.stringify(stored)]);
}

/** Every service calls this at startup: with a missing or wrong key it must not run. */
export async function checkSecretKey() {
  const key = secretKey();
  const { rows: [row] } = await db.query("SELECT value->>'check' AS check FROM settings WHERE key = 'encryption'");
  if (!row) return;
  const help = "Put back the RUNIX_SECRET_KEY this installation was set up with (see docs/compose.md, Backups).";
  if (!key) throw new Error("The secrets in the database are encrypted, but RUNIX_SECRET_KEY is not set. " + help);
  try {
    unseal(row.check);
  } catch {
    throw new Error("RUNIX_SECRET_KEY is not the key the secrets in the database were encrypted with. " + help);
  }
}

/** Switches encryption on and encrypts what is still plain text. Returns how many rows it changed. */
export async function encryptSecrets() {
  const key = secretKey();
  if (!key) return 0;
  await db.query("INSERT INTO settings (key, value) VALUES ('encryption', $1) ON CONFLICT (key) DO NOTHING",
    [JSON.stringify({ check: encrypt("runix", key) })]);
  await checkSecretKey();
  let changed = 0;
  // Each update names the value it replaces, so a change made meanwhile is never overwritten.
  const update = async (sql: string, values: unknown[]) => { changed += (await db.query(sql, values)).rowCount ?? 0; };

  for (const [table, column] of [["projects", "compose_secret"], ["servers", "private_key"], ["databases", "password"],
    ["backup_destinations", "secret_access_key"]]) {
    const { rows } = await db.query(`SELECT id, ${column} AS value FROM ${table} WHERE ${column} NOT LIKE '${PREFIX}%'`);
    for (const { id, value } of rows) {
      await update(`UPDATE ${table} SET ${column} = $2 WHERE id = $1 AND ${column} = $3`, [id, encrypt(value, key), value]);
    }
  }

  for (const [table, env, assign] of [
    ["projects", "env_vars", "env_vars = $2::jsonb"],
    ["deployments", "runtime_config->'env'", "runtime_config = jsonb_set(runtime_config, '{env}', $2::jsonb)"],
  ]) {
    const { rows } = await db.query(`SELECT id, ${env} AS env FROM ${table} WHERE CASE WHEN jsonb_typeof(${env}) = 'object'
      THEN EXISTS (SELECT 1 FROM jsonb_each_text(${env}) WHERE value NOT LIKE '${PREFIX}%') END`);
    for (const row of rows) {
      const sealed = mapFields(row.env, Object.keys(row.env), text => SEALED.test(text) ? text : encrypt(text, key));
      await update(`UPDATE ${table} SET ${assign} WHERE id = $1 AND ${env} = $3::jsonb`, [row.id, JSON.stringify(sealed), JSON.stringify(row.env)]);
    }
  }

  const { rows } = await db.query("SELECT key AS name, value FROM settings WHERE key = ANY($1)", [Object.keys(SECRET_SETTINGS)]);
  for (const { name, value } of rows) {
    const sealed = mapFields(value, SECRET_SETTINGS[name as SecretSetting], text => SEALED.test(text) ? text : encrypt(text, key));
    if (JSON.stringify(sealed) !== JSON.stringify(value)) {
      await update("UPDATE settings SET value = $2 WHERE key = $1 AND value = $3::jsonb", [name, JSON.stringify(sealed), JSON.stringify(value)]);
    }
  }
  return changed;
}
