import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Sessions, revokeUserSessions } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDatabase } from "../src/db.ts";

const config = loadConfig({ PBS_DB_PATH: ":memory:", PBS_TTS_PROVIDER: "mock" });

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function setup(t: { after: (fn: () => void) => void }) {
  const db = createDatabase(config);
  t.after(() => db.close());
  return db;
}

function adminLogin(sessions: Sessions) {
  const issued = sessions.login(config.adminUsername, config.adminPassword);
  assert.ok(issued);
  return issued;
}

function familyRows(db: ReturnType<typeof createDatabase>, family: string) {
  return {
    sessions: (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE family = ?").get(family) as { n: number }).n,
    consumed: (db.prepare("SELECT COUNT(*) AS n FROM session_consumed_refresh WHERE family = ?").get(family) as { n: number }).n,
    registered: (db.prepare("SELECT COUNT(*) AS n FROM session_families WHERE family = ?").get(family) as { n: number }).n,
  };
}

test("new logins persist consumed refresh hashes without plaintext tokens", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const firstMedia = sessions.authenticateSession(first.accessToken);
  assert.ok(firstMedia);
  assert.equal(firstMedia.user.id, sessions.authenticate(first.accessToken)?.id);
  assert.match(firstMedia.family, /^[a-f0-9]{64}$/);
  assert.equal(sessions.authenticateSession(undefined), null);
  assert.equal(sessions.authenticateSession("not-a-token"), null);
  assert.equal(sessions.authenticateSession(first.refreshToken), null);
  assert.equal(sessions.authenticate(first.refreshToken), null);

  const second = sessions.rotate(first.refreshToken);
  assert.ok(second);
  const third = sessions.rotate(second.refreshToken);
  assert.ok(third);
  assert.equal(sessions.authenticateSession(third.accessToken)?.family, firstMedia.family);
  assert.equal(sessions.authenticateSession(first.accessToken)?.family, firstMedia.family);

  const consumed = db.prepare(`SELECT token_hash, family, user_id FROM session_consumed_refresh
    ORDER BY consumed_at, token_hash`).all() as Array<{ token_hash: string; family: string; user_id: string }>;
  assert.equal(consumed.length, 2);
  assert.deepEqual(new Set(consumed.map((row) => row.token_hash)), new Set([
    sha256(first.refreshToken), sha256(second.refreshToken),
  ]));
  for (const row of consumed) {
    assert.equal(row.family, firstMedia.family);
    assert.equal(row.user_id, firstMedia.user.id);
  }
  assert.equal(familyRows(db, firstMedia.family).registered, 1);

  const dump = JSON.stringify({
    sessions: db.prepare("SELECT token_hash, rotated_from, family FROM sessions").all(),
    consumed: db.prepare("SELECT token_hash, family, user_id FROM session_consumed_refresh").all(),
    loginFamilies: db.prepare("SELECT family, user_id FROM session_families").all(),
  });
  for (const token of [first.accessToken, first.refreshToken, second.accessToken, second.refreshToken,
    third.accessToken, third.refreshToken]) {
    assert.ok(!dump.includes(token), "plaintext token must never be stored");
  }
});

test("replaying the earliest refresh token after multiple rotations revokes its family only", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const rotatedOnce = sessions.rotate(first.refreshToken)!;
  const rotatedTwice = sessions.rotate(rotatedOnce.refreshToken)!;
  const firstFamily = sessions.authenticateSession(rotatedTwice.accessToken)!.family;

  const independent = adminLogin(sessions);
  const independentRotated = sessions.rotate(independent.refreshToken)!;
  const independentFamily = sessions.authenticateSession(independentRotated.accessToken)!.family;
  assert.notEqual(independentFamily, firstFamily);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (family) => revoked.push(family);

  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.deepEqual(revoked, [firstFamily]);
  assert.equal(sessions.authenticate(rotatedTwice.accessToken), null);
  assert.equal(sessions.authenticateSession(rotatedTwice.accessToken), null);
  assert.equal(sessions.authenticate(rotatedOnce.accessToken), null);
  assert.equal(sessions.rotate(rotatedTwice.refreshToken), null);
  assert.deepEqual(familyRows(db, firstFamily), { sessions: 0, consumed: 0, registered: 0 });

  // A repeat replay is already revoked and must not fire the callback again.
  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.deepEqual(revoked, [firstFamily]);

  assert.ok(sessions.authenticate(independentRotated.accessToken));
  assert.equal(sessions.authenticateSession(independentRotated.accessToken)?.family, independentFamily);
  const nextIndependent = sessions.rotate(independentRotated.refreshToken);
  assert.ok(nextIndependent);
  assert.equal(sessions.authenticateSession(nextIndependent.accessToken)?.family, independentFamily);
  assert.equal(familyRows(db, independentFamily).registered, 1);
});

test("logout revokes the whole family, including all rotated successors, atomically", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const rotatedOnce = sessions.rotate(first.refreshToken)!;
  const rotatedTwice = sessions.rotate(rotatedOnce.refreshToken)!;
  const family = sessions.authenticateSession(rotatedTwice.accessToken)!.family;

  const independent = adminLogin(sessions);
  const independentFamily = sessions.authenticateSession(independent.accessToken)!.family;
  assert.notEqual(independentFamily, family);

  const revoked: string[] = [];
  let rowsGoneDuringCallback = false;
  sessions.onFamilyRevoked = (revokedFamily) => {
    revoked.push(revokedFamily);
    if (revokedFamily === family) {
      rowsGoneDuringCallback = familyRows(db, revokedFamily).sessions === 0;
    }
  };

  sessions.logout(first.accessToken);
  assert.deepEqual(revoked, [family]);
  assert.equal(rowsGoneDuringCallback, true, "callback runs after deletes inside the revocation transaction");
  assert.equal(sessions.authenticate(first.accessToken), null);
  assert.equal(sessions.authenticate(rotatedTwice.accessToken), null);
  assert.equal(sessions.authenticateSession(rotatedTwice.accessToken), null);
  assert.equal(sessions.rotate(rotatedTwice.refreshToken), null);
  assert.deepEqual(familyRows(db, family), { sessions: 0, consumed: 0, registered: 0 });

  // Invalid logout tokens and the other login are untouched.
  sessions.logout("not-a-token");
  sessions.logout(undefined);
  assert.deepEqual(revoked, [family]);
  assert.ok(sessions.authenticate(independent.accessToken));
  assert.equal(sessions.authenticateSession(independent.accessToken)?.family, independentFamily);
  assert.equal(familyRows(db, independentFamily).sessions, 2);
});

test("onFamilyRevoked failures roll back logout and replay revocation", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const second = sessions.rotate(first.refreshToken)!;
  const family = sessions.authenticateSession(second.accessToken)!.family;

  sessions.onFamilyRevoked = () => {
    throw new Error("media cleanup failed");
  };
  assert.throws(() => sessions.logout(second.accessToken), /media cleanup failed/);
  assert.equal(sessions.authenticateSession(second.accessToken)?.family, family);
  assert.ok(familyRows(db, family).sessions > 0);
  assert.equal(familyRows(db, family).registered, 1);

  const third = sessions.rotate(second.refreshToken);
  assert.ok(third);
  assert.throws(() => sessions.rotate(first.refreshToken), /media cleanup failed/);
  assert.equal(sessions.authenticateSession(third.accessToken)?.family, family);
  assert.equal(sessions.rotate(third.refreshToken)?.accessToken !== undefined, true);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (revokedFamily) => revoked.push(revokedFamily);
  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.deepEqual(revoked, [family]);
  assert.equal(sessions.authenticateSession(third.accessToken), null);
});

test("prune cleans expired families and consumed rows while keeping active logins usable", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const expired = adminLogin(sessions);
  const expiredNext = sessions.rotate(expired.refreshToken)!;
  const expiredFamily = sessions.authenticateSession(expiredNext.accessToken)!.family;

  const active = adminLogin(sessions);
  const activeNext = sessions.rotate(active.refreshToken)!;
  const activeFamily = sessions.authenticateSession(activeNext.accessToken)!.family;
  assert.notEqual(activeFamily, expiredFamily);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (family) => revoked.push(family);
  const past = Date.now() - 1000;
  db.prepare("UPDATE sessions SET expires_at = ? WHERE family = ?").run(past, expiredFamily);
  db.prepare("UPDATE session_consumed_refresh SET expires_at = ? WHERE family = ?").run(past, expiredFamily);

  assert.ok(sessions.prune() > 0);
  assert.deepEqual(revoked, [expiredFamily]);
  assert.deepEqual(familyRows(db, expiredFamily), { sessions: 0, consumed: 0, registered: 0 });
  assert.equal(sessions.authenticateSession(expiredNext.accessToken), null);
  assert.equal(sessions.rotate(expiredNext.refreshToken), null);

  assert.equal(sessions.authenticateSession(activeNext.accessToken)?.family, activeFamily);
  assert.equal(sessions.authenticateSession(active.accessToken)?.family, activeFamily);

  // Expired consumed rows are cleaned even while the family still authenticates.
  db.prepare("UPDATE session_consumed_refresh SET expires_at = ? WHERE family = ?").run(past, activeFamily);
  assert.ok(sessions.prune() >= 0);
  assert.equal(familyRows(db, activeFamily).consumed, 0);
  assert.equal(sessions.authenticateSession(activeNext.accessToken)?.family, activeFamily);

  const future = Date.now() + 8 * 24 * 60 * 60 * 1000;
  assert.ok(sessions.prune(future) > 0);
  assert.ok(revoked.includes(activeFamily));
  assert.deepEqual(familyRows(db, activeFamily), { sessions: 0, consumed: 0, registered: 0 });
  assert.equal(sessions.authenticate(activeNext.accessToken), null);
  assert.equal(sessions.authenticateSession(activeNext.accessToken), null);
});

test("upgrading keeps tracked logins and rejects incomplete login chains consistently", (t) => {
  const db = setup(t);
  const initial = new Sessions(db);
  const good = adminLogin(initial);
  const current = initial.rotate(good.refreshToken)!;
  const untracked = adminLogin(initial);
  const old = initial.rotate(untracked.refreshToken)!;
  const family = initial.authenticateSession(current.accessToken)!.family;
  db.prepare('DELETE FROM session_families WHERE family=?').run(sha256(untracked.refreshToken));
  db.exec('ALTER TABLE session_families RENAME TO session_media_families');

  const sessions = new Sessions(db);
  assert.equal(sessions.authenticate(old.accessToken), null);
  assert.equal(sessions.authenticateSession(old.accessToken), null);
  assert.equal(sessions.rotate(old.refreshToken), null);
  assert.equal(sessions.authenticateSession(current.accessToken)?.family, family);
  assert.ok(sessions.authenticate(current.accessToken));
  const next = sessions.rotate(current.refreshToken)!;
  assert.equal(sessions.authenticateSession(next.accessToken)?.family, family);
  assert.equal(sessions.rotate(good.refreshToken), null);
  assert.equal(sessions.authenticate(next.accessToken), null);
  const signedIn = adminLogin(sessions);
  assert.ok(sessions.authenticateSession(signedIn.accessToken));
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test("account-wide revocation deletes every family and invokes the callback", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const firstNext = sessions.rotate(first.refreshToken)!;
  const second = adminLogin(sessions);
  const firstFamily = sessions.authenticateSession(firstNext.accessToken)!.family;
  const secondFamily = sessions.authenticateSession(second.accessToken)!.family;
  assert.notEqual(firstFamily, secondFamily);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (family) => revoked.push(family);
  const user = sessions.authenticate(firstNext.accessToken)!;
  revokeUserSessions(db, user.id);

  assert.deepEqual(new Set(revoked), new Set([firstFamily, secondFamily]));
  assert.deepEqual(familyRows(db, firstFamily), { sessions: 0, consumed: 0, registered: 0 });
  assert.deepEqual(familyRows(db, secondFamily), { sessions: 0, consumed: 0, registered: 0 });
  assert.equal(sessions.authenticate(firstNext.accessToken), null);
  assert.equal(sessions.authenticateSession(second.accessToken), null);
  assert.equal(sessions.rotate(firstNext.refreshToken), null);
});

test("a write failure mid-rotation rolls back: old refresh stays usable, replay still revokes", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const family = sessions.authenticateSession(first.accessToken)!.family;

  // Fail the insert of the newly issued refresh token, after the old token
  // has been recorded as consumed and deleted inside rotate(). The client
  // counterpart of this guarantee is the single-entry session storage: a
  // rotation either lands completely on both sides or not at all.
  db.exec(`CREATE TRIGGER fail_refresh_insert BEFORE INSERT ON sessions
    WHEN NEW.kind = 'refresh' AND NEW.rotated_from IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
  assert.throws(() => sessions.rotate(first.refreshToken), /simulated write failure/);
  db.exec("DROP TRIGGER fail_refresh_insert");

  // Nothing was consumed and the family is intact: retrying with the same
  // refresh token succeeds instead of being treated as a replay.
  assert.deepEqual(familyRows(db, family), { sessions: 2, consumed: 0, registered: 1 });
  const second = sessions.rotate(first.refreshToken);
  assert.ok(second);
  assert.equal(sessions.authenticateSession(second.accessToken)?.family, family);

  // A genuine replay of the now-consumed token still revokes the family.
  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.equal(sessions.authenticate(second.accessToken), null);
  assert.deepEqual(familyRows(db, family), { sessions: 0, consumed: 0, registered: 0 });
});
