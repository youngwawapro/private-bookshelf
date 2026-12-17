import { createHash } from "node:crypto";
import { isIP } from "node:net";

/**
 * Login throttling for the one unauthenticated credential endpoint.
 *
 * Failures are counted on three dimensions at once — (IP, username) pair,
 * username across IPs, and IP across usernames — so neither password spraying
 * from one address nor a distributed guess at one account gets unlimited
 * attempts. Once a dimension crosses its threshold, further attempts are
 * refused before any password work happens, for a delay that doubles with
 * each additional failure (capped per dimension). A successful login clears
 * the pair and username counters, so a legitimate user who mistyped a few
 * times is not punished afterwards. The username-only cap is deliberately
 * short: an attacker must not be able to lock the real owner out for long
 * just by guessing their name from elsewhere.
 *
 * State is in memory only and bounded: entries expire with the window and
 * the map evicts oldest-first past a fixed size, so rotating usernames or
 * source addresses cannot grow it without limit. A restart clearing the
 * counters is acceptable for a private deployment; the audit trail is the
 * durable record. This guard never deletes audit history: how long the
 * trail is retained is a separate deployment policy, not decided here.
 */

export type LoginGuardOptions = {
  /** Failures are counted inside this rolling window. */
  windowMs?: number;
  pairThreshold?: number;
  usernameThreshold?: number;
  ipThreshold?: number;
  /** First refusal delay once a threshold is crossed; doubles per failure. */
  baseDelayMs?: number;
  pairMaxDelayMs?: number;
  usernameMaxDelayMs?: number;
  ipMaxDelayMs?: number;
  maxEntries?: number;
  now?: () => number;
};

type Bucket = {
  failures: number;
  windowStart: number;
  blockedUntil: number;
};

type Dimension = {
  key: string;
  threshold: number;
  maxDelayMs: number;
};

const DEFAULTS = {
  windowMs: 15 * 60 * 1000,
  pairThreshold: 5,
  usernameThreshold: 15,
  ipThreshold: 30,
  baseDelayMs: 2_000,
  pairMaxDelayMs: 15 * 60 * 1000,
  usernameMaxDelayMs: 2 * 60 * 1000,
  ipMaxDelayMs: 15 * 60 * 1000,
  maxEntries: 10_000,
} as const;

export class LoginGuard {
  private readonly buckets = new Map<string, Bucket>();
  private readonly options: Required<Omit<LoginGuardOptions, "now">>;
  private readonly now: () => number;

  constructor(options: LoginGuardOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.now = options.now ?? Date.now;
  }

  /** Milliseconds the caller must wait, or 0 when the attempt may proceed. */
  retryAfterMs(ip: string, username: string): number {
    const now = this.now();
    let wait = 0;
    for (const dimension of this.dimensions(ip, username)) {
      const bucket = this.liveBucket(dimension.key, now);
      if (bucket && bucket.blockedUntil > now) {
        wait = Math.max(wait, bucket.blockedUntil - now);
      }
    }
    return wait;
  }

  recordFailure(ip: string, username: string): void {
    const now = this.now();
    for (const dimension of this.dimensions(ip, username)) {
      let bucket = this.liveBucket(dimension.key, now);
      if (!bucket) {
        bucket = { failures: 0, windowStart: now, blockedUntil: 0 };
        this.buckets.set(dimension.key, bucket);
        this.evictOverflow();
      }
      bucket.failures += 1;
      if (bucket.failures >= dimension.threshold) {
        const exponent = Math.min(bucket.failures - dimension.threshold, 20);
        const delay = Math.min(this.options.baseDelayMs * 2 ** exponent, dimension.maxDelayMs);
        bucket.blockedUntil = Math.max(bucket.blockedUntil, now + delay);
      }
    }
  }

  recordSuccess(ip: string, username: string): void {
    const [pair, byUsername] = this.dimensions(ip, username);
    this.buckets.delete(pair.key);
    this.buckets.delete(byUsername.key);
    // The IP bucket is kept: other accounts failing from the same address
    // should still count toward the spraying limit.
  }

  /** Exposed for tests and operational sanity checks. */
  get size(): number {
    return this.buckets.size;
  }

  private dimensions(ip: string, username: string): [Dimension, Dimension, Dimension] {
    // Usernames are matched exactly at login, but throttling normalizes case
    // and surrounding space so trivial variants cannot reset the counters.
    const name = username.trim().toLowerCase().slice(0, 128);
    const address = ip || "unknown";
    return [
      { key: `pair:${address}\n${name}`, threshold: this.options.pairThreshold, maxDelayMs: this.options.pairMaxDelayMs },
      { key: `user:${name}`, threshold: this.options.usernameThreshold, maxDelayMs: this.options.usernameMaxDelayMs },
      { key: `ip:${address}`, threshold: this.options.ipThreshold, maxDelayMs: this.options.ipMaxDelayMs },
    ];
  }

  private liveBucket(key: string, now: number): Bucket | undefined {
    const bucket = this.buckets.get(key);
    if (!bucket) return undefined;
    if (bucket.blockedUntil <= now && now - bucket.windowStart >= this.options.windowMs) {
      this.buckets.delete(key);
      return undefined;
    }
    return bucket;
  }

  private evictOverflow(): void {
    while (this.buckets.size > this.options.maxEntries) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) return;
      this.buckets.delete(oldest);
    }
  }
}

function normalizeIp(value: string): string {
  const trimmed = value.trim().toLowerCase();
  // Node reports IPv4 peers on a dual-stack socket as ::ffff:a.b.c.d.
  return trimmed.startsWith("::ffff:") && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed;
}

function isLoopback(ip: string): boolean {
  return ip === "::1" || ip.startsWith("127.");
}

/**
 * Resolves the client address for throttling, respecting the reverse-proxy
 * trust boundary. Forwarding headers are honored only when the direct peer
 * is loopback (the documented deployment: API bound to loopback behind a
 * TLS reverse proxy) or an explicitly configured trusted proxy. From any
 * other peer they are attacker-controlled and ignored.
 *
 * When trusted, X-Real-IP wins because the proxy overwrites it with the
 * peer it saw. Otherwise the LAST X-Forwarded-For entry is used: the proxy
 * appends the address it saw, while earlier entries may be client-supplied.
 */
export function clientIp(
  peerAddress: string | undefined,
  headers: { "x-real-ip"?: string | string[]; "x-forwarded-for"?: string | string[] },
  trustedProxies: readonly string[] = [],
): string {
  const peer = normalizeIp(peerAddress ?? "");
  if (!peer || !isIP(peer)) return "unknown";
  const trusted = isLoopback(peer) || trustedProxies.some((proxy) => normalizeIp(proxy) === peer);
  if (!trusted) return peer;

  const realIp = Array.isArray(headers["x-real-ip"]) ? headers["x-real-ip"][0] : headers["x-real-ip"];
  if (realIp && isIP(normalizeIp(realIp))) return normalizeIp(realIp);

  const forwarded = Array.isArray(headers["x-forwarded-for"])
    ? headers["x-forwarded-for"].join(",")
    : headers["x-forwarded-for"];
  if (forwarded) {
    const entries = forwarded.split(",").map((entry) => normalizeIp(entry)).filter((entry) => isIP(entry));
    const last = entries.at(-1);
    if (last) return last;
  }
  return peer;
}

/**
 * Short, stable fingerprint of an attempted username for the audit trail.
 * Lets an admin correlate repeated guesses at the same name without storing
 * the guessed name itself, so a failed login can never be attributed to —
 * or framed as — a real account.
 */
export function attemptedUsernameFingerprint(username: string): string {
  return createHash("sha256").update(username.trim().toLowerCase()).digest("hex").slice(0, 16);
}
