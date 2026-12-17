import assert from "node:assert/strict";
import { test } from "node:test";
import { Sessions } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDatabase, hashPassword, verifyPassword } from "../src/db.ts";

test("password verification is async and malformed hashes never match", async () => {
  const stored = hashPassword("correct horse battery staple");
  const pending = verifyPassword("correct horse battery staple", stored);
  assert.ok(pending instanceof Promise, "verification does not run synchronously");
  assert.equal(await pending, true);
  assert.equal(await verifyPassword("wrong", stored), false);
  assert.equal(await verifyPassword("correct horse battery staple", "not-a-hash"), false);
  assert.equal(await verifyPassword("correct horse battery staple", "scrypt$zz$zz"), false);
  assert.equal(await verifyPassword("correct horse battery staple", "scrypt$salt$"), false);
});

test("concurrent logins succeed without serializing on the event loop", async (t) => {
  const config = loadConfig({ PBS_DB_PATH: ":memory:", PBS_TTS_PROVIDER: "mock" });
  const db = createDatabase(config);
  t.after(() => db.close());
  const sessions = new Sessions(db);

  // A timer scheduled while several verifications are in flight must fire
  // before they all finish: async scrypt yields the event loop, the old
  // scryptSync path would have blocked it for every attempt in sequence.
  let timerFired = false;
  const logins = Array.from({ length: 8 }, () =>
    sessions.login(config.adminUsername, config.adminPassword));
  setTimeout(() => { timerFired = true; }, 0);
  const issued = await Promise.all(logins);
  assert.ok(timerFired, "event loop stayed responsive during password verification");
  for (const session of issued) {
    assert.ok(session);
    assert.ok(sessions.authenticate(session.accessToken));
  }

  assert.equal(await sessions.login(config.adminUsername, "wrong-password"), null);
  assert.equal(await sessions.login("no-such-user", config.adminPassword), null);
});
