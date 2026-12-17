import assert from "node:assert/strict";
import { test } from "node:test";
import { AUDIT_ACTIONS } from "../src/audit.ts";
import { Sessions } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDatabase, hashPassword, verifyPassword } from "../src/db.ts";
import { attemptedUsernameFingerprint, clientIp, LoginGuard } from "../src/login-guard.ts";
import { jsonBody, startTestServer } from "./helpers.ts";

test("login guard blocks a pair after the threshold with doubling delays", () => {
  let now = 1_000_000;
  const guard = new LoginGuard({ now: () => now });
  for (let i = 0; i < 4; i++) guard.recordFailure("203.0.113.9", "admin");
  assert.equal(guard.retryAfterMs("203.0.113.9", "admin"), 0, "below threshold stays open");

  guard.recordFailure("203.0.113.9", "admin");
  assert.equal(guard.retryAfterMs("203.0.113.9", "admin"), 2_000);
  // Case/space variants of the same name share the counters.
  assert.equal(guard.retryAfterMs("203.0.113.9", " Admin "), 2_000);
  // A different account from the same address is not blocked yet.
  assert.equal(guard.retryAfterMs("203.0.113.9", "kid"), 0);
  // The same account from another address is not blocked by the pair rule.
  assert.equal(guard.retryAfterMs("198.51.100.4", "admin"), 0);

  now += 2_000;
  assert.equal(guard.retryAfterMs("203.0.113.9", "admin"), 0, "delay expires");
  guard.recordFailure("203.0.113.9", "admin");
  assert.equal(guard.retryAfterMs("203.0.113.9", "admin"), 4_000, "next failure doubles the delay");
});

test("login guard success clears pair and username counters; window expiry resets", () => {
  let now = 5_000_000;
  const guard = new LoginGuard({ now: () => now, windowMs: 60_000 });
  for (let i = 0; i < 4; i++) guard.recordFailure("203.0.113.9", "admin");
  guard.recordSuccess("203.0.113.9", "admin");
  for (let i = 0; i < 4; i++) guard.recordFailure("203.0.113.9", "admin");
  assert.equal(guard.retryAfterMs("203.0.113.9", "admin"), 0, "mistypes before a success do not accumulate");

  now += 61_000;
  for (let i = 0; i < 4; i++) guard.recordFailure("203.0.113.9", "admin");
  assert.equal(guard.retryAfterMs("203.0.113.9", "admin"), 0, "failures outside the window are forgotten");
});

test("login guard also limits username-wide and IP-wide guessing, with bounded state", () => {
  let now = 9_000_000;
  const guard = new LoginGuard({ now: () => now, maxEntries: 50 });
  // Distributed guessing at one account: no single pair trips, the username does.
  for (let i = 0; i < 15; i++) guard.recordFailure(`203.0.113.${i}`, "admin");
  assert.ok(guard.retryAfterMs("198.51.100.99", "admin") > 0);
  assert.ok(guard.retryAfterMs("198.51.100.99", "admin") <= 2_000);
  assert.equal(guard.retryAfterMs("198.51.100.99", "kid"), 0);

  // Password spraying from one address across many accounts trips the IP rule.
  const spray = new LoginGuard({ now: () => now });
  for (let i = 0; i < 30; i++) spray.recordFailure("203.0.113.200", `user-${i}`);
  assert.ok(spray.retryAfterMs("203.0.113.200", "never-tried") > 0);
  assert.equal(spray.retryAfterMs("198.51.100.1", "never-tried"), 0);

  // Rotating identities cannot grow the state without limit.
  for (let i = 0; i < 500; i++) guard.recordFailure(`192.0.2.${i % 250}`, `rotating-${i}`);
  assert.ok(guard.size <= 50);
  void now;
});

test("client IP honors forwarding headers only from loopback or trusted proxies", () => {
  // Direct peer: forwarding headers are attacker-controlled and ignored.
  assert.equal(clientIp("203.0.113.9", { "x-forwarded-for": "198.51.100.1" }), "203.0.113.9");
  assert.equal(clientIp("203.0.113.9", { "x-real-ip": "198.51.100.1" }), "203.0.113.9");
  // Loopback proxy: X-Real-IP (overwritten by the proxy) wins.
  assert.equal(
    clientIp("127.0.0.1", { "x-real-ip": "198.51.100.1", "x-forwarded-for": "192.0.2.1, 198.51.100.1" }),
    "198.51.100.1",
  );
  // Without X-Real-IP, the last forwarded entry is the one the proxy appended;
  // earlier entries may be client-supplied.
  assert.equal(clientIp("::1", { "x-forwarded-for": "192.0.2.1, 198.51.100.7" }), "198.51.100.7");
  assert.equal(clientIp("::ffff:127.0.0.1", { "x-forwarded-for": "198.51.100.7" }), "198.51.100.7");
  // Garbage entries never become the throttling key.
  assert.equal(clientIp("127.0.0.1", { "x-forwarded-for": "not-an-ip" }), "127.0.0.1");
  assert.equal(clientIp("127.0.0.1", {}), "127.0.0.1");
  assert.equal(clientIp(undefined, { "x-forwarded-for": "198.51.100.7" }), "unknown");
  // Explicitly trusted non-loopback proxy (e.g. a container bridge address).
  assert.equal(clientIp("172.18.0.2", { "x-forwarded-for": "198.51.100.7" }, ["172.18.0.2"]), "198.51.100.7");
  assert.equal(clientIp("172.18.0.3", { "x-forwarded-for": "198.51.100.7" }, ["172.18.0.2"]), "172.18.0.3");
});

test("trusted proxies config accepts only literal IP addresses", () => {
  assert.deepEqual(loadConfig({ PBS_TRUSTED_PROXIES: "172.18.0.2, ::1" }).trustedProxies, ["172.18.0.2", "::1"]);
  assert.deepEqual(loadConfig({}).trustedProxies, []);
  assert.throws(() => loadConfig({ PBS_TRUSTED_PROXIES: "proxy.example.org" }), /PBS_TRUSTED_PROXIES/);
  assert.throws(() => loadConfig({ PBS_TRUSTED_PROXIES: "10.0.0.0/8" }), /PBS_TRUSTED_PROXIES/);
});

test("password verification is async and malformed hashes never match", async () => {
  const stored = hashPassword("correct horse battery staple");
  assert.equal(await verifyPassword("correct horse battery staple", stored), true);
  assert.equal(await verifyPassword("wrong", stored), false);
  assert.equal(await verifyPassword("correct horse battery staple", "not-a-hash"), false);
  assert.equal(await verifyPassword("correct horse battery staple", "scrypt$zz$zz"), false);
});

test("unknown, disabled and wrong-password logins all pay the scrypt cost", async (t) => {
  const config = loadConfig({ PBS_DB_PATH: ":memory:", PBS_TTS_PROVIDER: "mock" });
  const db = createDatabase(config);
  t.after(() => db.close());
  const sessions = new Sessions(db);
  db.prepare("UPDATE users SET disabled = 1 WHERE username = 'kid'").run();

  async function timed(username: string, password: string) {
    const started = performance.now();
    const result = await sessions.login(username, password);
    return { result, elapsedMs: performance.now() - started };
  }

  const unknown = await timed("no-such-user", "whatever-password");
  const wrong = await timed("admin", "wrong-password");
  const disabled = await timed("kid", "dev-password");
  assert.equal(unknown.result, null);
  assert.equal(wrong.result, null);
  assert.equal(disabled.result, null);
  // A dummy verification runs for unknown users, so none of these return
  // near-instantly the way a skipped scrypt would.
  for (const attempt of [unknown, wrong, disabled]) {
    assert.ok(attempt.elapsedMs >= 5, `login returned too fast (${attempt.elapsedMs}ms)`);
  }

  const issued = await sessions.login("admin", config.adminPassword);
  assert.ok(issued, "normal async login still succeeds");
  assert.ok(sessions.authenticate(issued.accessToken));
});

test("failed logins are indistinguishable and audited without the guessed name", async () => {
  const app = await startTestServer();
  try {
    const marker = "guessed-name-marker";
    const unknown = await app.request("/api/auth/login", jsonBody({ username: marker, password: "wrong" }));
    const wrong = await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }));
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.deepEqual(await unknown.json(), await wrong.json());

    const rows = app.db.prepare(
      "SELECT actor_id, actor_username, detail FROM audit_log WHERE action = ? AND outcome = 'failure' ORDER BY rowid",
    ).all(AUDIT_ACTIONS.login) as Array<{ actor_id: string | null; actor_username: string | null; detail: string | null }>;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.actor_id, null, "failure is never attributed to an account");
      assert.equal(row.actor_username, null);
      assert.match(row.detail ?? "", /^attempted_username_sha256=[0-9a-f]{16}$/);
    }
    assert.equal(rows[0].detail, `attempted_username_sha256=${attemptedUsernameFingerprint(marker)}`);
    const dump = JSON.stringify(app.db.prepare("SELECT * FROM audit_log").all());
    assert.ok(!dump.includes(marker), "guessed username is not stored in plaintext");
  } finally {
    await app.close();
  }
});

test("repeated failures get 429 with Retry-After, even with the right password", async () => {
  const app = await startTestServer();
  try {
    for (let i = 0; i < 5; i++) {
      const res = await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }));
      assert.equal(res.status, 401);
    }
    const failuresBefore = (app.db.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND outcome = 'failure'",
    ).get(AUDIT_ACTIONS.login) as { n: number }).n;

    const blocked = await app.request(
      "/api/auth/login",
      jsonBody({ username: "admin", password: "test-admin-password" }),
    );
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    assert.deepEqual(await blocked.json(), { error: "too many login attempts" });

    // Refused attempts write no audit rows, so a flood cannot grow the trail.
    const failuresAfter = (app.db.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND outcome = 'failure'",
    ).get(AUDIT_ACTIONS.login) as { n: number }).n;
    assert.equal(failuresAfter, failuresBefore);

    // Another account from the same address can still sign in.
    const kid = await app.request("/api/auth/login", jsonBody({ username: "kid", password: "dev-password" }));
    assert.equal(kid.status, 200);
  } finally {
    await app.close();
  }
});

test("a successful login clears earlier mistypes for that account", async () => {
  const app = await startTestServer();
  try {
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) {
        const res = await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }));
        assert.equal(res.status, 401);
      }
      const ok = await app.request(
        "/api/auth/login",
        jsonBody({ username: "admin", password: "test-admin-password" }),
      );
      assert.equal(ok.status, 200, `round ${round} login succeeds`);
    }
  } finally {
    await app.close();
  }
});

test("readers behind one trusted proxy do not share the pair limit", async () => {
  // The test server peer is loopback, i.e. the documented deployment where
  // the API sits behind a local TLS reverse proxy: X-Real-IP is what the
  // proxy overwrote with each reader's real address.
  const app = await startTestServer();
  try {
    const asReader = (ip: string, username: string, password: string) =>
      app.request("/api/auth/login", jsonBody({ username, password }, { headers: { "x-real-ip": ip } }));
    const readerA = "198.51.100.10";
    const readerB = "198.51.100.11";

    for (let i = 0; i < 5; i++) {
      assert.equal((await asReader(readerA, "admin", "wrong")).status, 401);
    }
    // Reader A is now throttled for admin, even with the right password...
    assert.equal((await asReader(readerA, "admin", "test-admin-password")).status, 429);
    // ...but reader B, behind the same proxy, has an independent pair
    // counter: a wrong password is a plain 401 and the right one succeeds.
    assert.equal((await asReader(readerB, "admin", "wrong")).status, 401);
    assert.equal((await asReader(readerB, "admin", "test-admin-password")).status, 200);
    // And a different account from reader A's address was never blocked.
    assert.equal((await asReader(readerA, "kid", "dev-password")).status, 200);
  } finally {
    await app.close();
  }
});

test("login throttling never deletes existing audit history", async () => {
  const app = await startTestServer();
  try {
    // A pre-existing audit row from long before this change. Retention is a
    // separate, undecided policy: neither startup, nor failures, nor 429
    // refusals may trim it.
    app.db.prepare(
      "INSERT INTO audit_log (id, at, actor_id, actor_username, action, outcome) VALUES (?, ?, NULL, NULL, ?, 'failure')",
    ).run("sentinel-old-row", "2020-01-01T00:00:00.000Z", AUDIT_ACTIONS.login);
    const before = (app.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;

    for (let i = 0; i < 5; i++) {
      assert.equal(
        (await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }))).status,
        401,
      );
    }
    assert.equal(
      (await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }))).status,
      429,
    );

    const sentinel = app.db.prepare("SELECT id FROM audit_log WHERE id = 'sentinel-old-row'").get();
    assert.ok(sentinel, "existing audit history is untouched");
    const after = (app.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
    assert.equal(after, before + 5, "only the five verified failures were appended; the 429 added none");
  } finally {
    await app.close();
  }
});
