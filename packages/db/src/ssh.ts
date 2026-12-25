import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import ssh2 from "ssh2";
import { remoteEngine } from "@runix/shared/engine";
import { db } from "./client.js";
import { unseal } from "./secrets.js";

export function serverKey() {
  return ssh2.utils.generateKeyPairSync("ed25519");
}

type Server = {
  id: string; host: string; port: number; username: string; private_key: string; fingerprint: string;
};

async function connect(server: Server) {
  const client = new ssh2.Client();
  let mismatch = false;
  // A disconnect after authentication closes the forwarded sockets as well.
  client.on("error", () => client.destroy());
  try {
    const ready = new Promise<void>((resolve, reject) => {
      client.once("ready", resolve);
      client.once("error", reject);
      client.once("close", () => reject(new Error("Connection closed")));
    });
    client.connect({
      host: server.host, port: server.port, username: server.username, privateKey: unseal(server.private_key),
      readyTimeout: 12_000, keepaliveInterval: 10_000, keepaliveCountMax: 3,
      hostVerifier(key: Buffer) {
        const fingerprint = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
        mismatch = fingerprint !== server.fingerprint;
        return !mismatch;
      },
    });
    await ready;
    return client;
  } catch (error) {
    client.destroy();
    throw new Error(mismatch ? "SSH host key mismatch. Check the server's fingerprint." :
      "SSH connection failed: " + (error as Error).message);
  }
}

// Docker's ordinary SSH transport, with a per-operation local pipe so no private key, SSH
// config or global Docker context has to be written. Only the pipe name reaches child processes.
function bridge(client: ssh2.Client, socket: Socket) {
  socket.on("error", () => socket.destroy());
  try {
    client.exec("docker system dial-stdio", (error, channel) => {
      if (error) return socket.destroy();
      channel.stderr.resume();
      channel.on("error", () => socket.destroy());
      channel.on("close", () => socket.destroy());
      socket.on("close", () => channel.close());
      if (socket.destroyed) return channel.close();
      channel.pipe(socket).pipe(channel);
    });
  } catch {
    // A CLI can reconnect after the SSH transport has already dropped.
    socket.destroy();
  }
}

export async function withServer<T>(id: string | null, work: (client?: ssh2.Client) => Promise<T>): Promise<T> {
  if (!id) return work();
  const { rows: [server] } = await db.query<Server>(
    "SELECT id, host, port, username, private_key, fingerprint FROM servers WHERE id = $1", [id]);
  if (!server) throw new Error("Deployment server no longer exists");
  const client = await connect(server);
  const listener = createServer(socket => bridge(client, socket));
  listener.on("error", () => client.destroy());
  let dir: string | undefined;
  try {
    const windows = process.platform === "win32";
    if (!windows) dir = await mkdtemp(path.join(tmpdir(), "runix-"));
    const pipe = windows ? "//./pipe/runix-" + randomUUID() : path.join(dir!, "docker.sock");
    listener.listen(windows ? pipe.replaceAll("/", "\\") : pipe);
    await once(listener, "listening");
    const endpoint = (windows ? "npipe://" : "unix://") + pipe;
    return await remoteEngine.run({ id, endpoint, proxy: "runix-caddy-" + id }, () => work(client));
  } finally {
    listener.close();
    client.destroy();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export function diskUsage(client: ssh2.Client) {
  return new Promise<{ total: number; available: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Disk check timed out")), 10_000);
    timer.unref();
    client.exec("LC_ALL=C df -Pk /", (error, stream) => {
      if (error) return reject(error);
      let data = "";
      stream.on("data", (chunk: Buffer) => { if (data.length < 4096) data += chunk; });
      stream.stderr.resume();
      stream.on("error", reject);
      stream.on("close", () => {
        clearTimeout(timer);
        const fields = data.trim().split("\n").pop()!.split(/\s+/);
        const total = Number(fields.at(-5)) * 1024;
        const available = Number(fields.at(-3)) * 1024;
        if (!(total > 0 && available >= 0)) return reject(new Error("Cannot read disk usage for /"));
        resolve({ total, available });
      });
    });
  });
}
