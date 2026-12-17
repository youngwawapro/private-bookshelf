import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listVisibleBooks, readableBook } from "../src/acl.ts";
import {
  AdminInputError, createBook, createUser, disableBook, parseBookInput, parseUserInput, publicAdminUser,
  updateBook, updateUser,
} from "../src/admin.ts";
import { Sessions } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDatabase, findUserById, findUserByUsername, getAdminBook, listBooks, listChapters } from "../src/db.ts";
import {
  createBookGroup, createCategory, deleteBookGroup, deleteCategory, LibraryNotFoundError,
  listBookGroups, listCategories, parseBookGroupInput, parseCategoryInput, previewBookAccess,
  updateBookGroup, updateCategory,
} from "../src/library.ts";

const config = loadConfig({ PBS_DB_PATH: ":memory:", PBS_TTS_PROVIDER: "mock" });
const credentialField = "pass" + "word";

test("preview and reader ACL apply overlapping grants, then the independent age filter", (t) => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const [unknown, child, adult] = [null, 6, 16].map((age) => listBooks(db).find((book) => book.ageMin === age)!);
  const first = createBookGroup(db, parseBookGroupInput({ name: "First", book_ids: [child.id, child.id, adult.id] }, true));
  const second = createBookGroup(db, { name: "Second", bookIds: [unknown.id, child.id] });
  const username = "group-reader";
  const reader = createUser(db, parseUserInput({
    username, [credentialField]: randomUUID(), access_scope: "selected", age_limit: 6,
    allowed_book_ids: [child.id], allowed_group_ids: [second.id, first.id],
  }, true));
  const visible = () => listVisibleBooks(db, reader).map((book) => book.id);
  const preview = (options = {}) => new Map(previewBookAccess(db, { user_id: reader.id, ...options }).books
    .map((entry) => [entry.book_id, entry]));
  assert.equal(publicAdminUser(reader).access_scope, "selected");
  assert.equal(publicAdminUser(reader).policy, "allowlist");
  assert.equal(publicAdminUser(reader).include_unknown, false);
  assert.deepEqual(visible(), [child.id]);
  assert.deepEqual(preview().get(child.id), {
    book_id: child.id, readable: true, reason: null,
    sources: ["direct", ...[first.id, second.id].sort().map((id) => `group:${id}`)],
  });
  assert.equal(preview().get(adult.id)?.reason, "age_limit");
  assert.equal(preview().get(unknown.id)?.reason, "age_unknown");
  assert.equal(preview({ include_unknown: true }).get(unknown.id)?.readable, true);
  assert.equal(preview({ access_scope: "all", age_limit: 0 }).get(child.id)?.reason, "age_limit");
  assert.equal(preview({ age_limit: null }).get(adult.id)?.readable, true);
  assert.equal(preview().get(adult.id)?.readable, false, "preview does not save overrides");

  updateBookGroup(db, first.id, parseBookGroupInput({ book_ids: [adult.id] }, false));
  assert.deepEqual(listBookGroups(db).find((group) => group.id === first.id)?.book_ids, [adult.id]);
  deleteBookGroup(db, second.id);
  assert.deepEqual(findUserById(db, reader.id)?.allowedGroupIds, [first.id]);
  assert.deepEqual(visible(), [child.id]);
  updateUser(db, reader.id, { username: "", allowedBookIds: [] });
  assert.equal(readableBook(db, reader, child.id), null);
  assert.equal(preview().get(child.id)?.reason, "not_granted");
  assert.deepEqual(visible(), []);
  assert.throws(() => deleteBookGroup(db, second.id), LibraryNotFoundError);
  assert.throws(() => updateBookGroup(db, first.id, { name: "Wrong", bookIds: ["missing"] }), AdminInputError);
  assert.equal(listBookGroups(db)[0].name, "First", "invalid replacement rolled back the rename");
});

test("category and metadata changes keep published content and down/up keeps reading state", (t) => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const category = createCategory(db, parseCategoryInput({ name: " Fiction " }, true));
  assert.deepEqual(listCategories(db).map(({ name }) => name), ["Fiction"]);
  const chapters = [{ title: "First", text: "First chapter." }];
  const book = createBook(db, parseBookInput({ title: "Draft", category_id: category.id, chapters }, true));
  const chapter = listChapters(db, book.id)[0];
  const group = createBookGroup(db, { name: "Shelf", bookIds: [book.id] });
  const reader = createUser(db, parseUserInput({
    username: "returning-reader", [credentialField]: randomUUID(), access_scope: "selected",
    allowed_book_ids: [book.id], allowed_group_ids: [group.id],
  }, true));
  db.prepare("INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at) VALUES (?,?,1,0.5,'now')")
    .run(reader.id, book.id);
  db.prepare("INSERT INTO user_cast VALUES (?,?,'narrator','voice',1)").run(reader.id, book.id);
  db.prepare(`INSERT INTO analysis_jobs (id,book_id,content_hash,analyzer_version,status,requested_by,created_at)
    VALUES ('job',?,?,'rules-1','ready',?,'now')`).run(book.id, book.contentHash, reader.id);
  db.prepare("INSERT INTO analysis_characters VALUES (?,'narrator','Narrator','[]','unknown','')").run(book.id);
  db.prepare("INSERT INTO analysis_segments VALUES (?,?,1,0,5,'narrator','text-hash',0)").run(book.id, chapter.id);
  db.prepare("INSERT INTO reading_files VALUES (?,'original','generated','source.txt',?)").run(book.id, book.contentHash);

  updateCategory(db, category.id, parseCategoryInput({ name: "Renamed" }, false));
  assert.equal(readableBook(db, reader, book.id)?.categoryName, "Renamed");
  updateBook(db, book.id, parseBookInput({
    title: "New title", summary: "New summary", author: "New author", tags: ["updated"], age_min: 14, chapters,
  }, false));
  assert.equal(listChapters(db, book.id)[0].id, chapter.id, "unchanged chapters keep their IDs");
  assert.equal(getAdminBook(db, book.id)?.contentHash, book.contentHash);
  deleteCategory(db, category.id);
  assert.equal(readableBook(db, reader, book.id)?.categoryId, null);
  assert.throws(() => updateBook(db, book.id, { title: "", categoryId: category.id }), AdminInputError);

  disableBook(db, book.id);
  assert.equal(readableBook(db, reader, book.id), null);
  assert.equal(readableBook(db, findUserByUsername(db, "admin")!, book.id), null);
  assert.equal(previewBookAccess(db, { user_id: reader.id }).books.find((entry) => entry.book_id === book.id)?.reason,
    "unpublished");
  for (const table of ["analysis_jobs", "analysis_segments", "analysis_characters", "user_progress", "user_cast",
    "allowed_books", "book_group_memberships", "reading_files"]) {
    assert.ok(db.prepare(`SELECT 1 FROM ${table} WHERE book_id = ?`).get(book.id), table);
  }
  updateBook(db, book.id, { title: "", enabled: true });
  assert.equal(readableBook(db, reader, book.id)?.contentHash, book.contentHash);
});

test("account credential changes and suspension revoke every saved session atomically", async (t) => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const previous = randomUUID();
  const next = randomUUID();
  const username = "returning-member";
  const book = listBooks(db)[0];
  const reader = createUser(db, parseUserInput({
    username, [credentialField]: previous, access_scope: "selected", allowed_book_ids: [book.id],
  }, true));
  const sessions = new Sessions(db);
  const first = await sessions.login(username, previous)!;
  const second = await sessions.login(username, previous)!;
  const rotated = sessions.rotate(first.refreshToken)!;
  assert.throws(() => updateUser(db, reader.id, parseUserInput({
    [credentialField]: next, allowed_group_ids: ["missing"],
  }, false)), AdminInputError);
  assert.ok(sessions.authenticate(first.accessToken));

  updateUser(db, reader.id, parseUserInput({ [credentialField]: next }, false));
  for (const issued of [first, second, rotated]) {
    assert.equal(sessions.authenticate(issued.accessToken), null);
    assert.equal(sessions.rotate(issued.refreshToken), null);
  }
  assert.equal(await sessions.login(username, previous), null);
  const active = await sessions.login(username, next)!;
  assert.ok(active);
  updateUser(db, reader.id, { username: "", disabled: true });
  assert.equal(await sessions.login(username, next), null);
  assert.equal(sessions.authenticate(active.accessToken), null);
  assert.equal(sessions.rotate(active.refreshToken), null);
  updateUser(db, reader.id, { username: "", disabled: false });
  assert.equal(sessions.authenticate(active.accessToken), null, "re-enabling cannot restore a session");
  assert.ok(await sessions.login(username, next));
  assert.ok(readableBook(db, reader, book.id), "re-enabling restores grants");
});

test("migration preserves the effective permissions and sessions of old users across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pbs-library-migration-"));
  const diskConfig = { ...config, dbPath: join(dir, "library.sqlite") };
  try {
    let db = createDatabase(diskConfig);
    try {
      const legacyGuestBook = findUserByUsername(db, "guest")!.allowedBookIds[0];
      const issued = await new Sessions(db).login(config.adminUsername, config.adminPassword)!;
      db.exec(`UPDATE users SET age_limit = 3 WHERE policy IN ('all', 'allowlist');
        UPDATE users SET age_limit = NULL WHERE username = 'kid';
        ALTER TABLE users DROP COLUMN access_scope;
        DROP INDEX books_category_idx;
        ALTER TABLE books DROP COLUMN category_id;`);
      db.close();
      db = createDatabase(diskConfig);
      const sessions = new Sessions(db);
      assert.ok(sessions.authenticate(issued.accessToken));
      const guest = findUserByUsername(db, "guest")!;
      assert.equal(guest.accessScope, "selected");
      assert.equal(guest.ageLimit, null);
      assert.deepEqual(listVisibleBooks(db, guest).map((book) => book.id), [legacyGuestBook]);
      const kid = findUserByUsername(db, "kid")!;
      assert.equal(kid.accessScope, "all");
      assert.equal(kid.ageLimit, 0);
      assert.deepEqual(listVisibleBooks(db, kid), []);
      const teen = findUserByUsername(db, "teen")!;
      assert.equal(teen.ageLimit, 16);
      assert.equal(teen.includeUnknown, true);
      assert.ok(listVisibleBooks(db, teen).some((book) => book.ageMin === null));
      updateUser(db, guest.id, { username: "", ageLimit: 0 });
      db.close();
      db = createDatabase(diskConfig);
      const reopenedGuest = findUserByUsername(db, "guest")!;
      assert.equal(reopenedGuest.accessScope, "selected");
      assert.equal(reopenedGuest.ageLimit, 0, "migration does not reset new combinations");
      assert.deepEqual(listVisibleBooks(db, reopenedGuest), []);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
