import { isIPv6 } from "node:net";

/**
 * Only Caddy talks to the API, over loopback or a private Docker network, and it reports the
 * visitor's address in X-Forwarded-For. Without this every visitor would seem to come from Caddy,
 * and one person's wrong passwords would lock everyone out. A visitor cannot pick an address:
 * Caddy replaces the header, or keeps only what a tunnel connector on a private network reported.
 */
export const TRUSTED_PROXIES = ["loopback", "linklocal", "uniquelocal"];

/** One key per visitor. A home or server usually holds a whole IPv6 /64, so its addresses count as one. */
export function visitorKey(ip: string) {
  const address = ip.replace(/^::ffff:(?=\d+\.)/i, "").split("%")[0];
  if (!isIPv6(address)) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/** An in-memory brake on guessing: `limit` attempts per key in each window. */
export class Attempts {
  private entries = new Map<string, { count: number; until: number }>();
  constructor(private limit = 10, private windowMs = 15 * 60_000, private maxEntries = 10_000, private now = Date.now) {}

  /** Counts an attempt before it is checked, so parallel guesses count too. False: over the limit. */
  allow(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.until > this.now()) return ++entry.count <= this.limit;
    this.entries.delete(key);
    // Forget the oldest entry, never all of them: a flood of new keys must not reset everyone.
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { count: 1, until: this.now() + this.windowMs });
    return true;
  }

  /** The right password: earlier typing mistakes no longer count. */
  clear(key: string) { this.entries.delete(key); }
}
