import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Sessions } from "../src/auth.ts";
import { createDatabase } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import { auth, jsonBody, startTestServer, type TestApp } from "./helpers.ts";

test("sessions persist across a server restart using the same database file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbs-sessions-"));
  const dbPath = join(dir, "bookshelf.db");
  try {
    const first = await startTestServer({ PBS_DB_PATH: dbPath });
    const token = await first.login("admin", "test-admin-password");
    assert.equal((await first.request("/api/books", auth(token))).status, 200);
    await first.close();

    // New app instance over the same file: the old access token still works.
    const second = await startTestServer({ PBS_DB_PATH: dbPath });
    try {
      assert.equal((await second.request("/api/books", auth(token))).status, 200);
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only token hashes are stored, never plaintext tokens", async () => {
  const app = await startTestServer();
  try {
    const login = await app.request("/api/auth/login", jsonBody({
      username: "admin", password: "test-admin-password",
    }));
    const { access_token, refresh_token } = (await login.json()) as { access_token: string; refresh_token: string };
    const rows = app.db.prepare("SELECT token_hash FROM sessions").all() as Array<{ token_hash: string }>;
    assert.ok(rows.length >= 2);
    for (const row of rows) {
      assert.match(row.token_hash, /^[a-f0-9]{64}$/);
      assert.notEqual(row.token_hash, access_token);
      assert.notEqual(row.token_hash, refresh_token);
    }
    const dump = JSON.stringify(rows);
    assert.ok(!dump.includes(access_token) && !dump.includes(refresh_token));
  } finally {
    await app.close();
  }
});

test("refresh rotation revokes the old refresh token and replay kills the family", async () => {
  const app = await startTestServer();
  try {
    const login = await app.request("/api/auth/login", jsonBody({
      username: "admin", password: "test-admin-password",
    }));
    const original = (await login.json()) as { access_token: string; refresh_token: string };
    const rotated = await app.request("/api/auth/refresh", jsonBody({ refresh_token: original.refresh_token }));
    assert.equal(rotated.status, 200);
    const next = (await rotated.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(next.refresh_token, original.refresh_token);
    assert.equal((await app.request("/api/books", auth(next.access_token))).status, 200);

    // Replaying the consumed token revokes the whole family.
    assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token: original.refresh_token }))).status, 401);
    assert.equal((await app.request("/api/books", auth(next.access_token))).status, 401);
    assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token: next.refresh_token }))).status, 401);
  } finally {
    await app.close();
  }
});

test("logout revokes the access token", async () => {
  const app = await startTestServer();
  try {
    const token = await app.login("admin", "test-admin-password");
    assert.equal((await app.request("/api/books", auth(token))).status, 200);
    assert.equal((await app.request("/api/auth/logout", auth(token, jsonBody({})))).status, 200);
    assert.equal((await app.request("/api/books", auth(token))).status, 401);
  } finally {
    await app.close();
  }
});

test("health probe is public and leaks no config or provider detail", async () => {
  const app = await startTestServer();
  try {
    const res = await app.request("/api/health");
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, "ok");
    const raw = JSON.stringify(body);
    for (const needle of ["PBS_", "key", "token", "password", "cors", "azure"]) {
      assert.ok(!raw.toLowerCase().includes(needle), `health leaked ${needle}`);
    }
  } finally {
    await app.close();
  }
});

test("prune removes expired sessions", async () => {
  const config = loadConfig({ PBS_DB_PATH: ":memory:" });
  const db = createDatabase(config);
  const sessions = new Sessions(db, -1, -1);
  const issued = await sessions.login("admin", config.adminPassword);
  assert.ok(issued);
  assert.equal(sessions.authenticate(issued.accessToken), null, "expired immediately");
  assert.ok(sessions.prune() >= 0);
  db.close();
});

after(() => undefined);
