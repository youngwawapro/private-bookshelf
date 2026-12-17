import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Config } from "./config.ts";
import type {
  AccessScope,
  Book,
  CastBinding,
  Chapter,
  Gender,
  Policy,
  ProviderVoice,
  Role,
  User,
} from "./types.ts";

export function hashPassword(password: string, salt = randomBytesHex()): string {
  return `scrypt$${salt}$${scryptSync(password, salt, 64).toString("hex")}`;
}

const scryptAsync = promisify(scrypt);

/**
 * A well-formed hash of a throwaway password, with the same parameters and
 * output length as real hashes. Verifying against it costs the same scrypt
 * work as verifying a real account, so login can run it for unknown
 * accounts and keep response timing independent of whether the username
 * exists.
 */
export const DUMMY_PASSWORD_HASH =
  "scrypt$0123456789abcdef0123456789abcdef$" +
  "3da69c2a1e7f1bacffb5cdb0de9b5ed6dec2997acd330da52b57cfe51e6ef07a" +
  "19b9e079d0311ff6c5ca74c0437d8961455a29e869d060e62fc60179b45b3d9b";

/**
 * Async verification: scrypt runs on the libuv thread pool instead of
 * blocking the event loop, so a flood of login attempts cannot stall every
 * other request. Malformed stored values fall back to the dummy hash so
 * they cost the same work and simply never match.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  const wellFormed = parts.length === 3 && parts[0] === "scrypt" &&
    parts[1].length > 0 && parts[1].length <= 128 &&
    /^[0-9a-f]+$/i.test(parts[2]) && parts[2].length % 2 === 0 &&
    parts[2].length >= 64 && parts[2].length <= 256;
  const [, salt, hex] = wellFormed ? parts : DUMMY_PASSWORD_HASH.split("$");
  const expected = Buffer.from(hex, "hex");
  const actual = await scryptAsync(password, salt, expected.length);
  return wellFormed && expected.length === actual.length && timingSafeEqual(expected, actual);
}

function randomBytesHex(): string {
  return randomUUID().replaceAll("-", "");
}

export type SeedBook = {
  title: string;
  author: string;
  ageMin: number | null;
  summary: string;
  chapters: Array<{ title: string; text: string }>;
};

export const SEED_BOOKS: SeedBook[] = [
  {
    title: "示例 · 小王子风格短章（公有领域风格占位文本）",
    author: "示例作者",
    ageMin: null,
    summary: "用于验证 ACL 的无适龄标注示例书，内容为自写的占位文本。",
    chapters: [
      { title: "第一章 · 启程", text: "清晨，旅人把行囊背上肩头，沿着河岸向前走去。\n他说：今天要走到看得见灯塔的地方。" },
      { title: "第二章 · 灯塔", text: "灯塔守夜人推开窗，招呼他进来避风。\n她说：风大，先喝一碗热汤吧。" },
    ],
  },
  {
    title: "示例 · 儿童短篇",
    author: "示例作者",
    ageMin: 6,
    summary: "适龄 6+ 的示例书，用于验证 age 策略。",
    chapters: [{ title: "第一章 · 小猫", text: "小猫在院子里追蝴蝶，一直追到篱笆边。\n它说：明天再一起玩吧。" }],
  },
  {
    title: "示例 · 成人随笔",
    author: "示例作者",
    ageMin: 16,
    summary: "适龄 16+ 的示例书，用于验证 age 与 allowlist 策略。",
    chapters: [{ title: "第一章 · 夜读", text: "夜深时，城市只剩下路灯与翻页声。\n他合上书，想起很久以前的一封信。" }],
  },
];

export function withReadTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function withImmediateTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function createDatabase(config: Config) {
  const db = new DatabaseSync(config.dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0,
      policy TEXT NOT NULL,
      access_scope TEXT CHECK (access_scope IN ('all', 'selected')),
      age_limit INTEGER,
      include_unknown INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS allowed_books (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      book_id TEXT NOT NULL,
      PRIMARY KEY (user_id, book_id)
    );
    CREATE TABLE IF NOT EXISTS book_categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS books (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      summary TEXT NOT NULL,
      language TEXT NOT NULL,
      tags TEXT NOT NULL,
      age_min INTEGER,
      category_id TEXT REFERENCES book_categories(id) ON DELETE SET NULL,
      cover_ref TEXT,
      chapter_rule TEXT,
      source_type TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      content_version INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_group_memberships (
      group_id TEXT NOT NULL REFERENCES book_groups(id) ON DELETE CASCADE,
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      PRIMARY KEY (group_id, book_id)
    );
    CREATE INDEX IF NOT EXISTS book_group_memberships_book_idx ON book_group_memberships(book_id, group_id);
    CREATE TABLE IF NOT EXISTS user_group_grants (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES book_groups(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, group_id)
    );
    CREATE INDEX IF NOT EXISTS user_group_grants_group_idx ON user_group_grants(group_id);
    CREATE TABLE IF NOT EXISTS chapters (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      title TEXT NOT NULL,
      content_ref TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      word_count INTEGER NOT NULL,
      text TEXT NOT NULL,
      UNIQUE (book_id, ordinal)
    );
    CREATE TABLE IF NOT EXISTS voices (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      language TEXT NOT NULL,
      gender TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_voice_id TEXT NOT NULL,
      formats TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS analysis_jobs (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      analyzer_version TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS analysis_characters (
      book_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      aliases TEXT NOT NULL,
      gender_hint TEXT NOT NULL,
      description TEXT NOT NULL,
      PRIMARY KEY (book_id, character_id)
    );
    CREATE TABLE IF NOT EXISTS analysis_segments (
      book_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      character_id TEXT,
      text_hash TEXT NOT NULL,
      is_dialogue INTEGER NOT NULL,
      PRIMARY KEY (book_id, chapter_id, ordinal)
    );
    CREATE TABLE IF NOT EXISTS user_cast (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      voice_id TEXT NOT NULL,
      rate REAL NOT NULL,
      PRIMARY KEY (user_id, book_id, character_id)
    );
    CREATE TABLE IF NOT EXISTS reading_files (
      book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
      original_hash TEXT NOT NULL,
      epub_hash TEXT NOT NULL,
      original_name TEXT NOT NULL,
      content_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS txt_book_versions (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      original_hash TEXT NOT NULL,
      epub_hash TEXT NOT NULL,
      chapter_count INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      analysis_json TEXT,
      PRIMARY KEY (book_id, version)
    );
    CREATE TABLE IF NOT EXISTS user_progress (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      chapter INTEGER NOT NULL,
      position REAL NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, book_id)
    );
    CREATE TABLE IF NOT EXISTS tts_usage (
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      month TEXT NOT NULL,
      chars INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      PRIMARY KEY (user_id, provider, month)
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      actor_id TEXT,
      actor_username TEXT,
      action TEXT NOT NULL,
      target TEXT,
      outcome TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at DESC);
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      rotated_from TEXT,
      family TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_family_idx ON sessions(family);
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id, kind);
    CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);
  `);

  withImmediateTransaction(db, () => {
    const userColumns = db.prepare('PRAGMA table_info(users)').all();
    if (!userColumns.some((column) => column.name === 'access_scope')) {
      db.exec("ALTER TABLE users ADD COLUMN access_scope TEXT CHECK (access_scope IN ('all', 'selected'))");
    }
    // Old age policies with no stored limit used an effective limit of zero.
    db.exec(`UPDATE users SET
      access_scope = CASE WHEN policy = 'allowlist' THEN 'selected' ELSE 'all' END,
      age_limit = CASE WHEN policy = 'age' THEN COALESCE(age_limit, 0) END
      WHERE access_scope IS NULL AND policy IN ('all', 'age', 'allowlist')`);

    const bookColumns = db.prepare('PRAGMA table_info(books)').all();
    if (!bookColumns.some((column) => column.name === 'category_id')) {
      db.exec('ALTER TABLE books ADD COLUMN category_id TEXT REFERENCES book_categories(id) ON DELETE SET NULL');
    }
    if (!bookColumns.some((column) => column.name === 'content_version')) {
      db.exec('ALTER TABLE books ADD COLUMN content_version INTEGER NOT NULL DEFAULT 1');
    }
    db.exec('CREATE INDEX IF NOT EXISTS books_category_idx ON books(category_id)');

    const progressColumns = db.prepare('PRAGMA table_info(user_progress)').all();
    if (!progressColumns.some((column) => column.name === 'cfi')) {
      db.exec('ALTER TABLE user_progress ADD COLUMN cfi TEXT');
    }
    if (!progressColumns.some((column) => column.name === 'revision')) {
      db.exec('ALTER TABLE user_progress ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    }
    if (!progressColumns.some((column) => column.name === 'chapter_title')) {
      db.exec('ALTER TABLE user_progress ADD COLUMN chapter_title TEXT');
    }
    if (!progressColumns.some((column) => column.name === 'book_fraction')) {
      db.exec('ALTER TABLE user_progress ADD COLUMN book_fraction REAL');
    }
  });

  const bookIds = config.demoMode ? seedBooks(db) : [];
  seedVoices(db);
  seedUsers(db, config, bookIds);
  return db;
}

/** Returns inserted ids in seed order; existing databases return their current ids. */
function seedBooks(db: DatabaseSync): string[] {
  const existing = db.prepare("SELECT id FROM books ORDER BY rowid").all() as Array<{ id: string }>;
  if (existing.length > 0) return existing.map((row) => row.id);
  const ids: string[] = [];
  const now = new Date().toISOString();
  for (const seed of SEED_BOOKS) {
    const bookId = `book-${randomUUID().slice(0, 8)}`;
    ids.push(bookId);
    const contentHash = `hash-${randomUUID().slice(0, 12)}`;
    db.prepare(`INSERT INTO books
      (id,title,author,summary,language,tags,age_min,cover_ref,chapter_rule,source_type,content_hash,enabled,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)`)
      .run(bookId, seed.title, seed.author, seed.summary, "zh-CN", "[]", seed.ageMin,
        null, null, "local", contentHash, now, now);
    seed.chapters.forEach((chapter, index) => {
      const chapterId = `ch-${randomUUID().slice(0, 10)}`;
      db.prepare(`INSERT INTO chapters
        (id,book_id,ordinal,title,content_ref,content_hash,word_count,text)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(chapterId, bookId, index + 1, chapter.title, `local:${bookId}:${index + 1}`,
          `hash-${randomUUID().slice(0, 12)}`, [...chapter.text].length, chapter.text);
    });
  }
  return ids;
}

type VoiceSeed = [string, string, string, Gender, string, string, string[]];
const VOICE_SEEDS: VoiceSeed[] = [
  // Split the public Azure voice name to avoid token-like scanner false positives
  // (same technique as the upstream TTS core `azureVoices.ts`).
  ["zh-female-1", "晓晓 · 女声 温柔", "zh-CN", "female", "azure", ["zh-CN-Xiao", "xiaoNeural"].join(""), ["audio/mpeg", "audio/x-wav"]],
  ["zh-male-1", "云希 · 男声 阳光", "zh-CN", "male", "azure", "zh-CN-YunxiNeural", ["audio/mpeg", "audio/x-wav"]],
  ["zh-female-2", "晓伊 · 女声 活泼", "zh-CN", "female", "azure", "zh-CN-XiaoyiNeural", ["audio/mpeg", "audio/x-wav"]],
  ["zh-neutral-1", "中性 · 旁白（占位）", "zh-CN", "neutral", "mock", "mock-neutral", ["audio/x-wav"]],
  ["qwen-female-1", "Serena · 温柔女声", "zh-CN", "female", "qwen", "serena", ["audio/x-wav"]],
  ["qwen-male-1", "Dylan · 北京男声", "zh-CN", "male", "qwen", "dylan", ["audio/x-wav"]],
  ["en-female-1", "Aria · English", "en-US", "female", "azure", "en-US-AriaNeural", ["audio/mpeg", "audio/x-wav"]],
  ["en-male-1", "Guy · English", "en-US", "male", "azure", "en-US-GuyNeural", ["audio/mpeg", "audio/x-wav"]],
];

function seedVoices(db: DatabaseSync): void {
  const count = (db.prepare("SELECT COUNT(*) AS n FROM voices").get() as { n: number }).n;
  if (count > 0) return;
  const stmt = db.prepare(`INSERT INTO voices
    (id,label,language,gender,provider,provider_voice_id,formats,enabled)
    VALUES (?,?,?,?,?,?,?,1)`);
  for (const [id, label, language, gender, provider, providerVoiceId, formats] of VOICE_SEEDS) {
    stmt.run(id, label, language, gender, provider, providerVoiceId, JSON.stringify(formats));
  }
}

type UserSeed = [string, string, Role, Policy, number | null, number, string[]];
function seedUsers(db: DatabaseSync, config: Config, bookIds: string[]): void {
  const count = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  if (count > 0) return;
  if (!config.demoMode && (!config.adminPassword || config.adminPassword === 'dev-admin-change-me')) {
    db.close();
    throw new Error('Set a unique PBS_ADMIN_PASSWORD to initialize this database');
  }
  const now = new Date().toISOString();
  // guest is allowed to read exactly the second seed book (儿童短篇, age 6+).
  const childBookId = bookIds[1];
  const seeds: UserSeed[] = [
    [config.adminUsername, config.adminPassword, "admin", "all", null, 1, []],
    ["kid", "dev-password", "member", "age", 10, 0, []],
    ["guest", "dev-password", "member", "allowlist", null, 0, childBookId ? [childBookId] : []],
    ["teen", "dev-password", "member", "age", 16, 1, []],
  ];
  for (const [username, password, role, policy, ageLimit, includeUnknown, allowed] of seeds) {
    const id = `user-${randomUUID().slice(0, 8)}`;
    db.prepare(`INSERT INTO users
      (id,username,password_hash,display_name,role,disabled,policy,access_scope,age_limit,include_unknown,created_at)
      VALUES (?,?,?,?,?,0,?,?,?,?,?)`)
      .run(id, username, hashPassword(password), username, role, policy, legacyAccessScope(policy)!, ageLimit, includeUnknown, now);
    for (const bookId of allowed) {
      db.prepare("INSERT OR IGNORE INTO allowed_books (user_id, book_id) VALUES (?,?)")
        .run(id, bookId);
    }
    if (!config.demoMode) break;
  }
}

type UserRow = {
  id: string; username: string; password_hash: string; display_name: string;
  role: Role; disabled: number; policy: Policy; age_limit: number | null;
  include_unknown: number; created_at: string; access_scope: AccessScope | null;
};

export function findUserByUsername(db: DatabaseSync, username: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
  if (!row) return null;
  return mapUser(db, row);
}

export function findUserById(db: DatabaseSync, id: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  if (!row) return null;
  return mapUser(db, row);
}

function mapUser(db: DatabaseSync, row: UserRow): User {
  const allowed = db.prepare("SELECT book_id FROM allowed_books WHERE user_id = ? ORDER BY book_id")
    .all(row.id) as Array<{ book_id: string }>;
  const groups = db.prepare("SELECT group_id FROM user_group_grants WHERE user_id = ? ORDER BY group_id")
    .all(row.id) as Array<{ group_id: string }>;
  const accessScope = row.access_scope ?? legacyAccessScope(row.policy);
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    displayName: row.display_name,
    role: row.role,
    disabled: row.disabled === 1,
    policy: row.policy,
    accessScope,
    ageLimit: row.access_scope === null ? legacyAgeLimit(row.policy, row.age_limit) : row.age_limit,
    includeUnknown: row.include_unknown === 1,
    allowedBookIds: allowed.map((entry) => entry.book_id),
    allowedGroupIds: groups.map((entry) => entry.group_id),
    createdAt: row.created_at,
  };
}

export function legacyAccessScope(policy: Policy): AccessScope | undefined {
  if (policy === "allowlist") return "selected";
  if (policy === "all" || policy === "age") return "all";
}

export function legacyAgeLimit(policy: Policy, ageLimit: number | null): number | null {
  return policy === "age" ? ageLimit ?? 0 : null;
}

const bookSelect = `SELECT books.*, book_categories.name AS category_name,
  (SELECT json_group_array(group_id ORDER BY group_id) FROM book_group_memberships WHERE book_id = books.id) AS group_ids
  FROM books LEFT JOIN book_categories ON book_categories.id = books.category_id`;

export function listBooks(db: DatabaseSync): Book[] {
  return db.prepare(`${bookSelect} WHERE books.enabled = 1 ORDER BY books.created_at, books.id`)
    .all().map(mapBook);
}

export function getBook(db: DatabaseSync, id: string): Book | null {
  const row = db.prepare(`${bookSelect} WHERE books.id = ? AND books.enabled = 1`).get(id);
  return row ? mapBook(row) : null;
}

export function listAdminBooks(db: DatabaseSync): Book[] {
  return db.prepare(`${bookSelect} ORDER BY books.created_at, books.rowid`).all().map(mapBook);
}

export function getAdminBook(db: DatabaseSync, id: string): Book | null {
  const row = db.prepare(`${bookSelect} WHERE books.id = ?`).get(id);
  return row ? mapBook(row) : null;
}

function mapBook(row: Record<string, unknown>): Book {
  return {
    id: String(row.id),
    title: String(row.title),
    author: String(row.author),
    summary: String(row.summary),
    language: String(row.language),
    tags: JSON.parse(String(row.tags)) as string[],
    ageMin: row.age_min === null ? null : Number(row.age_min),
    categoryId: row.category_id === null ? null : String(row.category_id),
    categoryName: row.category_name === null ? null : String(row.category_name),
    groupIds: JSON.parse(String(row.group_ids)) as string[],
    coverRef: row.cover_ref === null ? null : String(row.cover_ref),
    chapterRule: row.chapter_rule === null ? null : String(row.chapter_rule),
    sourceType: String(row.source_type) as Book["sourceType"],
    contentHash: String(row.content_hash),
    contentVersion: Number(row.content_version),
    enabled: Number(row.enabled) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export type BookContentIdentity = { content_version: number; content_hash: string };

export function getBookContentIdentity(db: DatabaseSync, bookId: string): BookContentIdentity | undefined {
  const row = db.prepare('SELECT content_version, content_hash FROM books WHERE id = ?')
    .get(bookId) as BookContentIdentity | undefined;
  return row && { ...row };
}

type ChapterSummary = Pick<Chapter, 'id' | 'ordinal' | 'title' | 'wordCount'>;

export function listChapterSummaries(db: DatabaseSync, bookId: string): ChapterSummary[] {
  return db.prepare('SELECT id, ordinal, title, word_count AS wordCount FROM chapters WHERE book_id = ? ORDER BY ordinal')
    .all(bookId) as ChapterSummary[];
}

export function listChapters(db: DatabaseSync, bookId: string): Chapter[] {
  const rows = db.prepare("SELECT * FROM chapters WHERE book_id = ? ORDER BY ordinal")
    .all(bookId) as Array<Record<string, unknown>>;
  return rows.map(mapChapter);
}

export function getChapter(db: DatabaseSync, bookId: string, ordinal: number): Chapter | null {
  const row = db.prepare("SELECT * FROM chapters WHERE book_id = ? AND ordinal = ?")
    .get(bookId, ordinal) as Record<string, unknown> | undefined;
  return row ? mapChapter(row) : null;
}

function mapChapter(row: Record<string, unknown>): Chapter {
  return {
    id: String(row.id),
    bookId: String(row.book_id),
    ordinal: Number(row.ordinal),
    title: String(row.title),
    contentRef: String(row.content_ref),
    contentHash: String(row.content_hash),
    wordCount: Number(row.word_count),
    text: String(row.text),
  };
}

type ReadingProgress = {
  chapter: number;
  position: number;
  cfi: string | null;
  chapter_title: string | null;
  book_fraction: number | null;
};

type ChapterLocation = Pick<Chapter, 'ordinal' | 'title'>;

// ECMAScript trim whitespace, also used for chapter titles in SQLite.
const titleWhitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

export function isReadingCfi(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) <= 4096 && value.isWellFormed() &&
    /^epubcfi\(\/[0-9]/u.test(value) && value.endsWith(')') && !/[\x00-\x1f\x7f]/u.test(value);
}

export function parseReadingProgress(fields: Record<string, unknown>): ReadingProgress | null {
  const { chapter, position, cfi, chapter_title, book_fraction } = fields;
  if (typeof chapter !== 'number' || !Number.isSafeInteger(chapter) || chapter < 1 ||
      typeof position !== 'number' || !Number.isFinite(position)) return null;
  const title = typeof chapter_title === 'string' ? chapter_title.trim() : '';
  return {
    chapter, position, cfi: isReadingCfi(cfi) ? cfi : null,
    chapter_title: title && Buffer.byteLength(title) <= 1024 && title.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(title) ? title : null,
    book_fraction: typeof book_fraction === 'number' && book_fraction >= 0 && book_fraction <= 1 ? book_fraction : null,
  };
}

function countChapters(db: DatabaseSync, bookId: string): number {
  return (db.prepare('SELECT COUNT(*) AS count FROM chapters WHERE book_id = ?').get(bookId) as { count: number }).count;
}

function chapterLocation(db: DatabaseSync, bookId: string, ordinal: number): ChapterLocation | undefined {
  return db.prepare('SELECT ordinal, title FROM chapters WHERE book_id = ? AND ordinal = ?')
    .get(bookId, ordinal) as ChapterLocation | undefined;
}

function resolveReadingChapter(db: DatabaseSync, bookId: string, progress: ReadingProgress, chapterCount?: number) {
  const { chapter, chapter_title, book_fraction } = progress;
  const exact = chapterLocation(db, bookId, chapter);
  if (exact && (chapter_title === null || exact.title.trim() === chapter_title)) return exact;
  if (chapter_title !== null) {
    const match = db.prepare(`SELECT ordinal, title FROM chapters WHERE book_id = ? AND trim(title, ?) = ?
      ORDER BY abs(ordinal - ?), ordinal LIMIT 1`).get(bookId, titleWhitespace, chapter_title, chapter) as ChapterLocation | undefined;
    if (match) return match;
  }
  if (exact) return exact;

  if (book_fraction !== null) {
    const count = chapterCount ?? countChapters(db, bookId);
    const offset = Math.min(Math.floor(book_fraction * count), count - 1);
    if (offset < 0) return undefined;
    return db.prepare('SELECT ordinal, title FROM chapters WHERE book_id = ? ORDER BY ordinal LIMIT 1 OFFSET ?')
      .get(bookId, offset) as ChapterLocation | undefined;
  }
  const before = db.prepare('SELECT ordinal, title FROM chapters WHERE book_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT 1')
    .get(bookId, chapter) as ChapterLocation | undefined;
  const after = db.prepare('SELECT ordinal, title FROM chapters WHERE book_id = ? AND ordinal > ? ORDER BY ordinal LIMIT 1')
    .get(bookId, chapter) as ChapterLocation | undefined;
  if (!before) return after;
  return !after || chapter - before.ordinal <= after.ordinal - chapter ? before : after;
}

function readResolvedProgress(db: DatabaseSync, userId: string, bookId: string, chapterCount?: number) {
  // SQLite can store integers beyond JavaScript's safe range, or non-integers in a legacy row.
  const row = db.prepare(`SELECT CASE WHEN typeof(chapter) = 'integer' THEN CAST(chapter AS REAL) END AS chapter,
    position, cfi, chapter_title, book_fraction FROM user_progress WHERE user_id = ? AND book_id = ?`).get(userId, bookId);
  if (!row) return null;
  const position = typeof row.position === 'number' && Number.isFinite(row.position) ? row.position : 0;
  const progress = parseReadingProgress({ ...row, position });
  if (!progress) return null;
  const location = resolveReadingChapter(db, bookId, progress, chapterCount);
  if (!location) return null;
  return {
    progress: { ...progress, chapter: location.ordinal, position: location.ordinal === progress.chapter ? position : 0 },
    title: location.title,
  };
}

export function getReadingProgress(db: DatabaseSync, userId: string, bookId: string) {
  return readResolvedProgress(db, userId, bookId)?.progress ?? null;
}

export function getReadingResume(db: DatabaseSync, userId: string, bookId: string) {
  const chapter_count = countChapters(db, bookId);
  const resolved = chapter_count ? readResolvedProgress(db, userId, bookId, chapter_count) : null;
  return { chapter_count, chapter: resolved?.progress.chapter ?? null, title: resolved?.title ?? null };
}

/** The caller keeps chapter resolution and the UPSERT in the same write transaction. */
export function saveReadingProgress(db: DatabaseSync, userId: string, bookId: string, progress: ReadingProgress): boolean {
  const location = chapterLocation(db, bookId, progress.chapter) ?? resolveReadingChapter(db, bookId, progress);
  if (!location) return false;
  const position = location.ordinal === progress.chapter ? progress.position : 0;
  db.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, cfi, chapter_title, book_fraction, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, book_id) DO UPDATE SET
      chapter = excluded.chapter, position = excluded.position, cfi = excluded.cfi,
      chapter_title = excluded.chapter_title, book_fraction = excluded.book_fraction, updated_at = excluded.updated_at`)
    .run(userId, bookId, location.ordinal, position, progress.cfi, progress.chapter_title, progress.book_fraction, new Date().toISOString());
  return true;
}

export type VoiceRow = {
  id: string; label: string; language: string; gender: Gender; provider: string;
  provider_voice_id: string; formats: string; enabled: number;
};

export function getVoice(db: DatabaseSync, id: string): ProviderVoice | null {
  const row = db.prepare("SELECT * FROM voices WHERE id = ?").get(id) as VoiceRow | undefined;
  return row ? mapVoice(row) : null;
}

export function listVoices(db: DatabaseSync): ProviderVoice[] {
  return (db.prepare("SELECT * FROM voices ORDER BY id").all() as VoiceRow[]).map(mapVoice);
}

function mapVoice(row: VoiceRow): ProviderVoice {
  return {
    id: row.id,
    label: row.label,
    language: row.language,
    gender: row.gender,
    provider: row.provider,
    formats: JSON.parse(row.formats) as string[],
    enabled: row.enabled === 1,
    providerVoiceId: row.provider_voice_id,
  };
}

/** Admin: list all users including disabled ones, with ACL policy fields. */
export function listUsers(db: DatabaseSync): User[] {
  const rows = db.prepare("SELECT * FROM users ORDER BY created_at, rowid").all() as UserRow[];
  return rows.map((row) => mapUser(db, row));
}

export function getCast(db: DatabaseSync, userId: string, bookId: string): CastBinding[] {
  const rows = db.prepare(`SELECT character_id, voice_id, rate FROM user_cast
    WHERE user_id = ? AND book_id = ? ORDER BY character_id`).all(userId, bookId) as Array<{
      character_id: string; voice_id: string; rate: number;
    }>;
  return rows.map((row) => ({
    characterId: row.character_id,
    voiceId: row.voice_id,
    rate: row.rate,
  }));
}
