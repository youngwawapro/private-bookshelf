import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, statfsSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import { AUDIO_RECLAIM, recordReclaim } from '../task-reclaim-audit.ts';
import type { BookCastSource, BookCastToken } from './book-cast.ts';
import { activeAudioChapterId, audioTableExists, chapterId, isVersionedChapter, segmentId, SHARED_AUDIO_RATE } from './audio-identity.ts';
import {
  AUDIO_VALIDATION_VERSION, audioFileIdentity, createAudioMetadataTable, inspectAudio, saveAudioMetadata,
  type AudioMetadata, type AudioMetadataRow,
} from './audio-metadata.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import { MANAGED_TTS_PROVIDERS } from './managed-settings.ts';
import { commitTtsPlanWork, failTtsPlanWorkCommit, getTtsPlanWork, liveWorkKey } from './plan-work.ts';

export { SHARED_AUDIO_RATE } from './audio-identity.ts';
const DAY_MS = 86_400_000;
export const SHARED_AUDIO_ROLLBACK_PROTECTION_MS = 7 * DAY_MS;
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const OBJECT_NAME = /^[a-f0-9]{64}$/u;
const TEMP_NAME = /^\.[a-f0-9-]{36}\.tmp$/u;
const REGENERATION_ROLE = 'regeneration';
const STALE_WORK = Symbol('stale shared audio work');
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MEDIA_FIELDS = 'm.status AS media_status, m.file_identity, m.validation_version, m.data_offset, m.data_length';
const MEDIA_JOIN = 'LEFT JOIN shared_audio_media_metadata m ON m.hash = s.hash';

type DiskSpace = { capacityBytes: number; freeBytes: number };
export type SharedAudioOptions = {
  directory?: string;
  capacityBytes?: number;
  capacityFraction?: number;
  minimumFreeBytes?: number;
  highWatermark?: number;
  lowWatermark?: number;
  heartbeatMs?: number;
  pauseGraceMs?: number;
  readLeaseMs?: number;
  writeLeaseMs?: number;
  /** Durable staging lifetime between activity, independent of a segment writer's lease. */
  replacementLeaseMs?: number;
  now?: () => number;
  diskSpace?: () => DiskSpace | null;
};
export type SharedAudioRevision = BookCastToken & { book_id: string };
type ManifestIdentity = { plan_revision_id?: string; manifest_id?: string; format?: string };
export type SharedAudioChapter = SharedAudioRevision & ManifestIdentity & { chapter_ordinal: number };
type PlaybackRevision = BookCastToken & ManifestIdentity;
export type SharedAudioInheritanceScope = {
  chapter_start?: number;
  chapter_end?: number;
  /** When omitted, exclude all roles in the chapter range. Unclassified legacy clips are excluded for any nonempty role selection. */
  role_keys?: readonly string[];
  /** Receives the destination key for each distinct cached anchor inside the chapter range. */
  exclude?: (key: SharedAudioKey) => boolean;
} | {
  start: number;
  end: number;
  matches: (key: SharedAudioKey) => boolean;
};
export type SharedAudioKey = SharedAudioChapter & {
  source: BookCastSource;
  start: number;
  end: number;
  rate?: typeof SHARED_AUDIO_RATE;
};
export type SharedAudioRecord = Omit<SharedAudioKey, 'rate'> & {
  rate: typeof SHARED_AUDIO_RATE;
  bytes: number;
  content_type: string;
  actual_voice_id: string | null;
  provider: SharedAudioProvider | null;
  account_id: string | null;
  role_key?: string | null;
  inherited: boolean;
  /** A regenerated character can share the narration role without changing its chapter voice pin. */
  voice_independent?: true;
};
export type SharedAudioProvider = (typeof MANAGED_TTS_PROVIDERS)[number];
export type SharedAudioVoice = { actual_voice_id: string; provider: SharedAudioProvider; account_id: string | null };
export type SharedAudioReplacementStatus = 'staging' | 'committed';
export type SharedAudioLease = { id: string; renew(): boolean; release(): void };
export type SharedAudioRead = Omit<SharedAudioLease, 'id'> & {
  audio: Buffer;
  contentType: string;
  record: SharedAudioRecord;
};
export type SharedAudioInput = {
  audio: Uint8Array;
  contentType: string;
  cacheable?: boolean;
  actualVoiceId?: string;
  provider?: string;
  accountId?: string;
  roleKey?: string;
  characterId?: string | null;
  voiceIndependent?: boolean;
  renderDigest?: string;
  appliedDigest?: string;
  unresolvedCount?: number;
  modelKey?: string;
  attemptId?: string;
  beforeCommit?: () => void;
};
export type SharedAudioStore = Pick<SharedAudio,
  'lookup' | 'get' | 'reserve' | 'isWriting' | 'put' | 'putImmediate' | 'pin' | 'markComplete' | 'chapterVoice'>;
export type SharedAudioChapterUsage = SharedAudioChapter & {
  status: 'empty' | 'partial' | 'complete' | 'reclaimed';
  segments: number;
  expected_segments: number | null;
  bytes: number;
};
export type SharedAudioUsage = {
  storage_available: boolean;
  capacity_bytes: number;
  high_watermark_bytes: number;
  low_watermark_bytes: number;
  host_free_bytes: number | null;
  minimum_free_bytes: number;
  reserved_bytes: number;
  used_bytes: number;
  orphan_bytes: number;
  objects: number;
  needs_cleanup: boolean;
  playback_30_days: { shared_requests: number; live_requests: number };
  chapters: SharedAudioChapterUsage[];
};
export type SharedAudioCleanupCandidate = SharedAudioChapter & {
  reason: 'cold_book' | 'completed_chapter';
  bytes: number;
  reclaimable_bytes: number;
};
export type SharedAudioCleanupProtection = SharedAudioChapter & {
  reason: 'pinned' | 'read_lease' | 'write_reservation' | 'active_window' | 'playback_incomplete' | 'staging' | 'rollback' | 'inventory';
};
export type SharedAudioCleanupPreview = {
  usage: SharedAudioUsage;
  target_bytes: number;
  reclaimable_bytes: number;
  candidates: SharedAudioCleanupCandidate[];
  protected: SharedAudioCleanupProtection[];
};
export type SharedAudioCleanupResult = {
  reclaimed_bytes: number;
  remaining_target_bytes: number;
  reclaimed: SharedAudioChapter[];
  usage: SharedAudioUsage;
};

type SegmentRow = { id: string; chapter_id: string; source: BookCastSource; start: number; end: number;
  rate: typeof SHARED_AUDIO_RATE; hash: string; bytes: number; content_type: string;
  actual_voice_id: string | null; provider: SharedAudioProvider | null; account_id: string | null; role_key: string | null;
  inherited?: number; voice_independent?: number };
type MediaSegmentRow = SegmentRow & AudioMetadataRow;
type MediaObject = Pick<SegmentRow, 'hash' | 'bytes'> & AudioMetadataRow;
type ReplacementRow = { id: string; chapter_id: string; role_key: string; expected_voice: string;
  canonical_keys: string; state: SharedAudioReplacementStatus | 'discarded'; expires: number };
type ChapterRow = SharedAudioChapter & { id: string; expected: string | null; reclaimed: number };
type ManifestRow = { id: string; plan_id: string; storage_chapter_id: string;
  state: 'active' | 'staging' | 'retained' | 'retired'; protect_until: number | null };
type ManifestEntry = { manifest_id: string; position: number; character_id: string | null; part_digest: string;
  state: 'missing' | 'ready'; object_hash: string | null; render_digest: string | null; model_key: string | null;
  applied_digest: string | null; unresolved_count: number };
type LeaseRow = { id: string; kind: 'read' | 'write' | 'pin'; chapter_id: string; segment_id: string | null;
  hash: string | null; bytes: number; expires: number };
type SessionRow = { book_id: string; user_id: string; playback_id: string; ordinal: number;
  content_version: number | null; cast_revision_id: string | null; expires: number; paused: number };
type ChapterSnapshot = { row: ChapterRow; segments: SegmentRow[]; usage: SharedAudioChapterUsage };
type FileSnapshot = { objects: Map<string, number>; orphans: Map<string, number> };
type PreparedFile = { path: string; stat: BigIntStats; reservationId: string };

const memoryDirectories = new WeakMap<DatabaseSync, string>();
const temporaryDirectories = new Set<string>();

function audioDirectory(db: DatabaseSync, dbPath: string): string {
  if (dbPath !== ':memory:') return `${resolve(dbPath)}.audio`;
  const existing = memoryDirectories.get(db);
  if (existing) return existing;
  const directory = join(tmpdir(), `pbs-shared-audio-${randomUUID()}`);
  if (!temporaryDirectories.size) {
    process.once('exit', () => {
      for (const path of temporaryDirectories) {
        try { rmSync(path, { recursive: true, force: true }); }
        catch { /* The host can reclaim an unavailable temporary path later. */ }
      }
    });
  }
  memoryDirectories.set(db, directory);
  temporaryDirectories.add(directory);
  return directory;
}

function chapterFields(chapter: SharedAudioChapter): SharedAudioChapter {
  const { book_id, content_version, cast_revision_id, chapter_ordinal } = chapter;
  const base = { book_id, content_version, cast_revision_id, chapter_ordinal };
  if (!isVersionedChapter(chapter)) return base;
  const { plan_revision_id, manifest_id, format } = chapter;
  return { ...base, plan_revision_id, manifest_id, format };
}

function indexedChapter(row: ChapterRow): ChapterRow {
  const parts = JSON.parse(row.id);
  if (parts.length !== 8 || parts[0] !== 'rp2') return row;
  const [, , , , , plan_revision_id, manifest_id, format] = parts;
  return { ...row, plan_revision_id, manifest_id, format };
}

function integer(value: number, min = 0): boolean {
  return Number.isSafeInteger(value) && value >= min;
}

function record(chapter: SharedAudioChapter, row: SegmentRow): SharedAudioRecord {
  const { source, start, end, rate, bytes, content_type, actual_voice_id, provider, account_id } = row;
  return { ...chapterFields(chapter), source, start, end, rate, bytes, content_type, actual_voice_id, provider, account_id,
    ...(isVersionedChapter(chapter) && { role_key: row.role_key }),
    inherited: row.inherited === 1, ...(row.voice_independent === 1 && { voice_independent: true as const }) };
}

function voiceProvider(input: SharedAudioInput): SharedAudioProvider | null | false {
  if (input.cacheable === false || input.audio.byteLength === 0 || input.audio.byteLength > MAX_AUDIO_BYTES) return false;
  if (!/^audio\/[a-z0-9+.-]+(?:;[\x20-\x7e]+)?$/iu.test(input.contentType)) {
    throw new TypeError('invalid shared audio content type');
  }
  if (input.provider === undefined) return null;
  const provider = MANAGED_TTS_PROVIDERS.find((name) => name === input.provider);
  if (!provider) throw new TypeError('invalid shared audio provider');
  return provider;
}

function voicePin(voice: SharedAudioVoice | null): string {
  return JSON.stringify(voice && [voice.actual_voice_id, voice.provider, voice.account_id]);
}

function fileSize(path: string): number | null {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

/** Shared cache for authorized callers. Playback telemetry uses its own tables. */
export class SharedAudio {
  readonly #db: DatabaseSync;
  readonly #directory: string;
  readonly #now: () => number;
  readonly #diskSpace: () => DiskSpace | null;
  readonly #capacityBytes?: number;
  readonly #capacityFraction: number;
  readonly #minimumFreeBytes: number;
  readonly #highWatermark: number;
  readonly #lowWatermark: number;
  readonly #heartbeatMs: number;
  readonly #pauseGraceMs: number;
  readonly #readLeaseMs: number;
  readonly #writeLeaseMs: number;
  readonly #replacementLeaseMs: number;

  constructor(db: DatabaseSync, dbPath: string, options: SharedAudioOptions = {}) {
    this.#db = db;
    this.#directory = options.directory ? resolve(options.directory) : audioDirectory(db, dbPath);
    this.#now = options.now ?? Date.now;
    this.#diskSpace = options.diskSpace ?? (() => this.#volumeSpace());
    this.#capacityBytes = options.capacityBytes;
    this.#capacityFraction = options.capacityFraction ?? 0.1;
    this.#minimumFreeBytes = options.minimumFreeBytes ?? 512 * 1024 * 1024;
    this.#highWatermark = options.highWatermark ?? 0.85;
    this.#lowWatermark = options.lowWatermark ?? 0.7;
    this.#heartbeatMs = options.heartbeatMs ?? 60_000;
    this.#pauseGraceMs = options.pauseGraceMs ?? 5 * 60_000;
    this.#readLeaseMs = options.readLeaseMs ?? 2 * 60_000;
    this.#writeLeaseMs = options.writeLeaseMs ?? 5 * 60_000;
    this.#replacementLeaseMs = options.replacementLeaseMs ?? DAY_MS;
    if ((this.#capacityBytes !== undefined && !integer(this.#capacityBytes)) ||
        !integer(this.#minimumFreeBytes) || !integer(this.#heartbeatMs, 1) || !integer(this.#pauseGraceMs) ||
        !integer(this.#readLeaseMs, 1) || !integer(this.#writeLeaseMs, 1) || !integer(this.#replacementLeaseMs, 1) ||
        !(this.#capacityFraction > 0 && this.#capacityFraction <= 1) ||
        !(this.#lowWatermark >= 0 && this.#lowWatermark < this.#highWatermark && this.#highWatermark <= 1)) {
      throw new RangeError('invalid shared audio storage options');
    }
    if (!db.prepare('PRAGMA busy_timeout').get()?.timeout) db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`
      CREATE TABLE IF NOT EXISTS shared_audio_chapters (
        id TEXT PRIMARY KEY, book_id TEXT NOT NULL, content_version INTEGER NOT NULL,
        cast_revision_id TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
        expected TEXT, reclaimed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS shared_audio_objects (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS shared_audio_files (name TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS shared_audio_space (id INTEGER PRIMARY KEY CHECK (id = 1),
        bytes INTEGER NOT NULL, reclaim_to_low INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO shared_audio_space VALUES (1, 0, 0);
      CREATE TRIGGER IF NOT EXISTS shared_audio_file_added AFTER INSERT ON shared_audio_files BEGIN
        UPDATE shared_audio_space SET bytes = bytes + NEW.bytes WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS shared_audio_file_resized AFTER UPDATE ON shared_audio_files BEGIN
        UPDATE shared_audio_space SET bytes = bytes + NEW.bytes - OLD.bytes WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS shared_audio_file_removed AFTER DELETE ON shared_audio_files BEGIN
        UPDATE shared_audio_space SET bytes = bytes - OLD.bytes WHERE id = 1;
      END;
      CREATE TABLE IF NOT EXISTS shared_audio_segments (
        id TEXT PRIMARY KEY, chapter_id TEXT NOT NULL REFERENCES shared_audio_chapters(id),
        source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, rate INTEGER NOT NULL,
        hash TEXT NOT NULL REFERENCES shared_audio_objects(hash), bytes INTEGER NOT NULL, content_type TEXT NOT NULL,
        actual_voice_id TEXT, provider TEXT, account_id TEXT, role_key TEXT, inherited INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS shared_audio_chapter_revision ON shared_audio_chapters
        (book_id, content_version, cast_revision_id, chapter_ordinal);
      CREATE TABLE IF NOT EXISTS shared_audio_replacements (
        id TEXT PRIMARY KEY, chapter_id TEXT NOT NULL REFERENCES shared_audio_chapters(id), role_key TEXT NOT NULL,
        expected_voice TEXT NOT NULL, canonical_keys TEXT NOT NULL, state TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS shared_audio_replacement_role ON shared_audio_replacements(chapter_id, role_key)
        WHERE state = 'staging';
      CREATE INDEX IF NOT EXISTS shared_audio_replacement_expiry ON shared_audio_replacements(expires)
        WHERE state = 'staging';
      CREATE TABLE IF NOT EXISTS shared_audio_replacement_segments (
        replacement_id TEXT NOT NULL REFERENCES shared_audio_replacements(id),
        id TEXT NOT NULL, chapter_id TEXT NOT NULL REFERENCES shared_audio_chapters(id),
        source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, rate INTEGER NOT NULL,
        hash TEXT NOT NULL REFERENCES shared_audio_objects(hash), bytes INTEGER NOT NULL, content_type TEXT NOT NULL,
        actual_voice_id TEXT NOT NULL, provider TEXT NOT NULL, account_id TEXT, role_key TEXT NOT NULL,
        PRIMARY KEY (replacement_id, id)
      );
      CREATE INDEX IF NOT EXISTS shared_audio_replacement_hash ON shared_audio_replacement_segments(hash);
      CREATE TABLE IF NOT EXISTS shared_audio_chapter_voices (
        chapter_id TEXT NOT NULL REFERENCES shared_audio_chapters(id), role TEXT NOT NULL,
        actual_voice_id TEXT NOT NULL, provider TEXT NOT NULL, account_id TEXT,
        PRIMARY KEY (chapter_id, role)
      );
      CREATE INDEX IF NOT EXISTS shared_audio_segment_chapter ON shared_audio_segments(chapter_id);
      CREATE INDEX IF NOT EXISTS shared_audio_segment_hash ON shared_audio_segments(hash);
      CREATE TABLE IF NOT EXISTS shared_audio_leases (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, chapter_id TEXT NOT NULL,
        segment_id TEXT, hash TEXT, bytes INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, replacement_id TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS shared_audio_segment_writer ON shared_audio_leases(segment_id) WHERE kind = 'write';
      CREATE INDEX IF NOT EXISTS shared_audio_lease_expiry ON shared_audio_leases(expires);
      CREATE INDEX IF NOT EXISTS shared_audio_write_expiry ON shared_audio_leases(expires) WHERE kind = 'write';
      CREATE INDEX IF NOT EXISTS shared_audio_lease_hash ON shared_audio_leases(hash, expires) WHERE hash IS NOT NULL;
      CREATE TABLE IF NOT EXISTS shared_audio_sessions (
        book_id TEXT NOT NULL, user_id TEXT NOT NULL, playback_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL, expires INTEGER NOT NULL, content_version INTEGER, cast_revision_id TEXT,
        paused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (book_id, user_id, playback_id)
      );
      CREATE TABLE IF NOT EXISTS shared_audio_playback_snapshots (
        chapter_id TEXT PRIMARY KEY REFERENCES shared_audio_chapters(id), audio_revision_id TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS shared_audio_finished (
        book_id TEXT NOT NULL, user_id TEXT NOT NULL, playback_id TEXT NOT NULL,
        content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        PRIMARY KEY (book_id, user_id, playback_id, content_version, cast_revision_id, ordinal)
      );
      CREATE TABLE IF NOT EXISTS shared_audio_activity (
        book_id TEXT NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (book_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS shared_audio_playback_usage (
        book_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL, cache_hit INTEGER NOT NULL,
        plays INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
        PRIMARY KEY (book_id, user_id, day, cache_hit)
      );
    `);
    createAudioMetadataTable(db);
    withImmediateTransaction(db, () => {
      const segmentColumns = new Set(db.prepare('PRAGMA table_info(shared_audio_segments)').all().map((column) => column.name));
      if (!segmentColumns.has('role_key')) db.exec('ALTER TABLE shared_audio_segments ADD COLUMN role_key TEXT');
      if (!segmentColumns.has('inherited')) db.exec('ALTER TABLE shared_audio_segments ADD COLUMN inherited INTEGER NOT NULL DEFAULT 0');
      if (!segmentColumns.has('voice_independent')) {
        db.exec('ALTER TABLE shared_audio_segments ADD COLUMN voice_independent INTEGER NOT NULL DEFAULT 0');
      }
      if (!db.prepare('PRAGMA table_info(shared_audio_leases)').all().some((column) => column.name === 'replacement_id')) {
        db.exec('ALTER TABLE shared_audio_leases ADD COLUMN replacement_id TEXT');
      }
      if (!db.prepare('PRAGMA table_info(shared_audio_sessions)').all().some((column) => column.name === 'audio_revision_id')) {
        db.exec('ALTER TABLE shared_audio_sessions ADD COLUMN audio_revision_id TEXT');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS shared_audio_lease_replacement ON shared_audio_leases(replacement_id)
        WHERE replacement_id IS NOT NULL`);
      this.#reconcileFiles(this.#files([], []));
    });
  }

  #volumeSpace(): DiskSpace | null {
    try {
      const path = lstatSync(this.#directory);
      if (!path.isDirectory()) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      try { mkdirSync(this.#directory, { recursive: true, mode: 0o700 }); }
      catch { return null; }
    }
    try {
      const stat = statfsSync(this.#directory);
      return { capacityBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize };
    } catch {
      return null;
    }
  }

  #segment(id: string): MediaSegmentRow | undefined {
    return this.#db.prepare(`SELECT s.*, ${MEDIA_FIELDS} FROM shared_audio_segments s ${MEDIA_JOIN} WHERE s.id = ?`)
      .get(id) as MediaSegmentRow | undefined;
  }

  #objectStat(hash: string): BigIntStats | undefined {
    if (!OBJECT_NAME.test(hash)) throw new Error('audio_corrupt');
    try { return lstatSync(join(this.#directory, hash), { bigint: true, throwIfNoEntry: false }); }
    catch { throw new Error('audio_corrupt'); }
  }

  #presentFile(row: MediaObject): BigIntStats | undefined {
    const stat = this.#objectStat(row.hash);
    if (!stat) {
      this.#discardMissingObject(row.hash);
      return undefined;
    }
    const identity = audioFileIdentity(stat);
    if (row.file_identity === identity && row.validation_version === AUDIO_VALIDATION_VERSION) {
      if (row.media_status === 'corrupt' || !stat.isFile() || Number(stat.size) !== row.bytes) throw new Error('audio_corrupt');
      return stat;
    }
    let metadata: AudioMetadata = { status: 'corrupt' };
    if (stat.isFile() && Number(stat.size) === row.bytes && integer(row.bytes, 1) && row.bytes <= MAX_AUDIO_BYTES) {
      const bytes = this.#readVerified(row, stat);
      metadata = inspectAudio(bytes);
    }
    this.#saveRevalidated(row.hash, identity, metadata);
    if (metadata.status === 'corrupt') throw new Error('audio_corrupt');
    return stat;
  }

  #discardMissingObject(hash: string): void {
    this.#writeTransaction(() => {
      if (this.#objectStat(hash)) return;
      const references = this.#db.prepare('SELECT chapter_id, source, start, end FROM shared_audio_segments WHERE hash = ?')
        .all(hash) as Pick<SegmentRow, 'chapter_id' | 'source' | 'start' | 'end'>[];
      for (const row of references) this.#missingEntry(row.chapter_id, row, hash);
      this.#db.prepare('DELETE FROM shared_audio_segments WHERE hash = ?').run(hash);
      this.#db.prepare('DELETE FROM shared_audio_replacement_segments WHERE hash = ?').run(hash);
      this.#db.prepare('DELETE FROM shared_audio_objects WHERE hash = ?').run(hash);
      this.#db.prepare('DELETE FROM shared_audio_files WHERE name = ?').run(hash);
    });
  }

  #saveRevalidated(hash: string, identity: string, metadata: AudioMetadata): void {
    this.#writeTransaction(() => {
      const stat = this.#objectStat(hash);
      if (!stat || audioFileIdentity(stat) !== identity ||
          !this.#db.prepare('SELECT 1 FROM shared_audio_objects WHERE hash = ?').get(hash)) return;
      saveAudioMetadata(this.#db, hash, identity, metadata, this.#now());
      if (stat?.isFile()) this.#trackFile(hash, Number(stat.size));
    });
  }

  #present(row: MediaObject, rejectCorrupt = true): boolean {
    try { return this.#presentFile(row) !== undefined; }
    catch (error) {
      if (rejectCorrupt) throw error;
      return false;
    }
  }

  #manifest(chapter: SharedAudioChapter, id = chapterId(chapter)): ManifestRow | undefined {
    if (!audioTableExists(this.#db, 'tts_audio_manifests')) return undefined;
    return this.#db.prepare(`SELECT id, plan_id, storage_chapter_id, state, protect_until FROM tts_audio_manifests
      WHERE storage_chapter_id = ? AND book_id = ? AND content_version = ? AND cast_revision_id = ? AND chapter_ordinal = ?
        AND format = ? AND (? IS NULL OR (id = ? AND plan_id = ?))`)
      .get(id, chapter.book_id, chapter.content_version, chapter.cast_revision_id, chapter.chapter_ordinal,
        chapter.format ?? DEFAULT_FORMAT, chapter.manifest_id ?? null, chapter.manifest_id ?? null, chapter.plan_revision_id ?? null) as ManifestRow | undefined;
  }

  #entry(key: SharedAudioKey, manifest: ManifestRow | undefined): ManifestEntry | undefined {
    if (!manifest || !audioTableExists(this.#db, 'tts_manifest_entries')) return undefined;
    const joinPlan = isVersionedChapter(key) && audioTableExists(this.#db, 'tts_reading_parts');
    return this.#db.prepare(`SELECT e.* FROM tts_manifest_entries e
      ${joinPlan ? `JOIN tts_reading_parts p ON p.plan_id = ?1 AND p.position = e.position AND p.source = e.source
        AND p.start = e.start AND p.end = e.end AND p.part_digest = e.part_digest AND p.character_id IS e.character_id` : ''}
      WHERE e.manifest_id = ?2 AND e.source = ?3 AND e.start = ?4 AND e.end = ?5`)
      .get({ '?2': manifest.id, '?3': key.source, '?4': key.start, '?5': key.end, ...(joinPlan && { '?1': manifest.plan_id }) }) as
      ManifestEntry | undefined;
  }

  #writable(chapter: SharedAudioChapter, id: string, manifest = this.#manifest(chapter, id)): boolean {
    if (!audioTableExists(this.#db, 'tts_audio_manifests')) return true;
    if (!isVersionedChapter(chapter)) {
      const active = activeAudioChapterId(this.#db, '?1', '?2', '?3', '?4');
      return this.#db.prepare(`SELECT ${active} AS id`)
        .get(chapter.book_id, chapter.content_version, chapter.cast_revision_id, chapter.chapter_ordinal)?.id === id;
    }
    if (chapter.format !== DEFAULT_FORMAT || (manifest?.state !== 'active' && manifest?.state !== 'staging')) return false;
    return !audioTableExists(this.#db, 'books') || Boolean(this.#db.prepare(`SELECT 1 FROM tts_audio_manifests m
      JOIN books b ON b.id = m.book_id AND b.content_version = m.content_version AND b.content_hash = m.content_hash
      WHERE m.id = ?`).get(manifest.id));
  }

  #usable(key: SharedAudioKey, row: MediaSegmentRow | undefined): boolean {
    return row !== undefined && this.#matchesManifest(key, row) && this.#present(row);
  }

  #matchesManifest(key: SharedAudioKey, row: SegmentRow): boolean {
    if (!isVersionedChapter(key) || !audioTableExists(this.#db, 'tts_audio_manifests')) return true;
    const manifest = this.#manifest(key, row.chapter_id);
    const entry = this.#entry(key, manifest);
    return manifest?.state !== 'retired' && entry?.state === 'ready' && entry.object_hash === row.hash;
  }

  #readyEntry(entry: ManifestEntry | undefined, row: SegmentRow, input: Pick<SharedAudioInput,
    'renderDigest' | 'appliedDigest' | 'unresolvedCount' | 'modelKey'>): void {
    if (!entry) return;
    this.#db.prepare(`UPDATE tts_manifest_entries SET state = 'ready', object_hash = ?, actual_voice_id = ?, provider = ?,
      render_digest = ?, model_key = ?, applied_digest = ?, unresolved_count = ? WHERE manifest_id = ? AND position = ?`)
      .run(row.hash, row.actual_voice_id, row.provider, input.renderDigest ?? null, input.modelKey ?? null,
        input.appliedDigest ?? null, input.unresolvedCount ?? 0, entry.manifest_id, entry.position);
  }

  /** Copy a caller-verified compatible object reference. The default inherits the old cast voice. */
  copyPart(source: SharedAudioKey, target: SharedAudioKey, inherited = true): boolean {
    const sourceId = segmentId(source);
    const targetChapter = chapterId(target);
    const targetId = segmentId(target);
    if (source.book_id !== target.book_id || source.content_version !== target.content_version ||
        source.chapter_ordinal !== target.chapter_ordinal || source.source !== target.source ||
        source.start !== target.start || source.end !== target.end ||
        (source.format ?? DEFAULT_FORMAT) !== (target.format ?? DEFAULT_FORMAT)) return false;
    return this.#writeTransaction(() => {
      if (this.#usable(target, this.#segment(targetId))) return true;
      const row = this.#segment(sourceId);
      if (!row || !this.#usable(source, row)) return false;
      if (!this.#writable(target, targetChapter) || this.isWriting(target)) return false;
      const sourceEntry = this.#entry(source, this.#manifest(source, row.chapter_id));
      const targetEntry = this.#entry(target, this.#manifest(target, targetChapter));
      if (isVersionedChapter(target) && audioTableExists(this.#db, 'tts_audio_manifests') && !targetEntry) return false;
      if (sourceEntry && targetEntry && (sourceEntry.part_digest !== targetEntry.part_digest ||
          sourceEntry.character_id !== targetEntry.character_id)) return false;
      const pin = !inherited && row.role_key !== null && row.inherited !== 1 && row.voice_independent !== 1
        ? this.#chapterVoice(row.chapter_id, row.role_key) : null;
      const currentPin = pin && this.#chapterVoice(targetChapter, row.role_key!);
      if (pin && currentPin && (pin.actual_voice_id !== currentPin.actual_voice_id || pin.provider !== currentPin.provider)) return false;
      this.#ensureChapter(targetChapter, target);
      this.#db.prepare(`INSERT INTO shared_audio_segments
        (id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id,
          role_key, inherited, voice_independent)
        SELECT ?, ?, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id,
          role_key, CASE WHEN ? THEN 1 ELSE inherited END, voice_independent FROM shared_audio_segments WHERE id = ?
        ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, bytes = excluded.bytes, content_type = excluded.content_type,
          actual_voice_id = excluded.actual_voice_id, provider = excluded.provider, account_id = excluded.account_id,
          role_key = excluded.role_key, inherited = excluded.inherited, voice_independent = excluded.voice_independent`)
        .run(targetId, targetChapter, Number(inherited), sourceId);
      if (pin && !currentPin) this.#pinVoice(targetChapter, row.role_key!, pin);
      this.#readyEntry(targetEntry, row, {
        renderDigest: sourceEntry?.render_digest ?? undefined, modelKey: sourceEntry?.model_key ?? undefined,
        appliedDigest: sourceEntry?.applied_digest ?? undefined, unresolvedCount: sourceEntry?.unresolved_count,
      });
      this.#db.prepare('UPDATE shared_audio_chapters SET reclaimed = 0 WHERE id = ?').run(targetChapter);
      return true;
    });
  }

  /** Link available clips, taking the first usable copy of each range from caller-verified compatible sources, newest first. */
  inheritRevision(target: SharedAudioRevision, sources: readonly string[], exclude?: SharedAudioInheritanceScope): number {
    const identity = { ...target, chapter_ordinal: 1 };
    chapterId(identity);
    if (isVersionedChapter(identity)) return 0;
    const scope = exclude && ('matches' in exclude
      ? { chapter_start: exclude.start, chapter_end: exclude.end, exclude: exclude.matches }
      : exclude);
    const first = scope?.chapter_start ?? 1;
    const last = scope?.chapter_end ?? Number.MAX_SAFE_INTEGER;
    if (!integer(first, 1) || !integer(last, first)) throw new RangeError('invalid shared audio inheritance scope');
    const roles = scope?.role_keys === undefined ? undefined : new Set(scope.role_keys);
    const revisions = [...new Set(sources)].filter((source) => source !== target.cast_revision_id);
    if (revisions.length === 0) return 0;

    return this.#writeTransaction(() => {
      const now = this.#now();
      const findHistory = this.#db.prepare(`SELECT c.id, c.chapter_ordinal, c.expected IS NOT NULL AS has_expected
        FROM json_each(?) AS revisions CROSS JOIN shared_audio_chapters AS c
        WHERE c.book_id = ? AND c.content_version = ? AND c.cast_revision_id = revisions.value
          AND c.id = json_array(c.book_id, c.content_version, c.cast_revision_id, c.chapter_ordinal)
          ${audioTableExists(this.#db, 'tts_audio_manifests') ? `AND NOT EXISTS (
            SELECT 1 FROM tts_audio_manifests m WHERE m.book_id = c.book_id AND m.content_version = c.content_version
              AND m.cast_revision_id = c.cast_revision_id AND m.chapter_ordinal = c.chapter_ordinal
              AND m.format = '${DEFAULT_FORMAT}' AND m.state IN ('active', 'retained', 'retired') AND m.storage_chapter_id <> c.id
              AND NOT EXISTS (SELECT 1 FROM tts_audio_manifests legacy WHERE legacy.storage_chapter_id = c.id
                AND legacy.state = 'active'))` : ''}
        ORDER BY c.chapter_ordinal, revisions.key`);
      const history = findHistory.all(JSON.stringify(revisions), target.book_id, target.content_version) as
        Array<{ id: string; chapter_ordinal: number; has_expected: number }>;
      const segments = this.#db.prepare(`SELECT s.*, ${MEDIA_FIELDS} FROM shared_audio_segments s ${MEDIA_JOIN}
        WHERE s.chapter_id = ?`);
      const copy = this.#db.prepare(`INSERT INTO shared_audio_segments
        (id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key, inherited)
        SELECT ?, ?, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key, 1
        FROM shared_audio_segments WHERE id = ? AND NOT EXISTS (
          SELECT 1 FROM shared_audio_leases WHERE kind = 'write' AND segment_id = ? AND expires > ?
        )
        ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, bytes = excluded.bytes, content_type = excluded.content_type,
          actual_voice_id = excluded.actual_voice_id, provider = excluded.provider, account_id = excluded.account_id,
          role_key = excluded.role_key, inherited = excluded.inherited, voice_independent = 0`);
      const updateChapter = this.#db.prepare(`UPDATE shared_audio_chapters SET expected = COALESCE(expected, ?),
        reclaimed = CASE WHEN ? THEN 0 ELSE reclaimed END WHERE id = ?`);
      let inherited = 0;
      for (const [ordinal, chapters] of Map.groupBy(history, (row) => row.chapter_ordinal)) {
        const inScope = scope !== undefined && ordinal >= first && ordinal <= last;
        const predicate = inScope ? scope.exclude : undefined;
        if (inScope && predicate === undefined && roles === undefined) continue;
        const destination = { ...target, chapter_ordinal: ordinal };
        const id = chapterId(destination);
        if (!this.#writable(destination, id)) continue;
        const current = this.#chapterRow(id);
        const targetManifest = this.#manifest(destination, id);
        const availability = new Map<string, boolean>();
        const present = (row: MediaSegmentRow) => {
          if (!availability.has(row.hash)) availability.set(row.hash, this.#present(row));
          return availability.get(row.hash);
        };
        const available = new Set((segments.all(id) as MediaSegmentRow[]).filter(present).map((row) => row.id));
        const decisions = new Map<string, boolean>();
        let retainedAnchor = false;
        let copied = 0;
        let hasChapter = current !== undefined;
        for (const chapter of chapters) {
          for (const row of segments.all(chapter.id) as MediaSegmentRow[]) {
            const key = { ...destination, source: row.source, start: row.start, end: row.end, rate: row.rate };
            const segment = segmentId(key);
            const alreadyAvailable = available.has(segment);
            if ((predicate || !alreadyAvailable) && !present(row)) continue;
            if (predicate && !decisions.has(segment)) decisions.set(segment, predicate(key));
            if (decisions.get(segment) || (inScope && roles?.size && (row.role_key === null || roles.has(row.role_key)))) continue;
            retainedAnchor = true;
            if (alreadyAvailable) continue;
            if (!hasChapter) {
              this.#ensureChapter(id, destination);
              hasChapter = true;
            }
            if (!copy.run(segment, id, row.id, segment, now).changes) continue;
            this.#readyEntry(this.#entry(key, targetManifest), row, {});
            available.add(segment);
            copied += 1;
          }
        }
        const filtering = inScope && (predicate !== undefined || Boolean(roles?.size));
        const manifest = current?.expected == null && (!filtering || retainedAnchor)
          ? chapters.find((row) => row.has_expected) : undefined;
        // Keep the full roster for a retained chapter, including excluded or unavailable clips.
        const roster = manifest ? this.#chapterRow(manifest.id)?.expected : null;
        const expected = roster == null ? null : JSON.stringify((JSON.parse(roster) as string[]).map((segment) => {
          const [, ...range] = JSON.parse(segment) as [string, BookCastSource, number, number, number];
          return JSON.stringify([id, ...range]);
        }));
        if (expected !== null && !hasChapter) this.#ensureChapter(id, destination);
        if (expected !== null || copied) updateChapter.run(expected, copied, id);
        inherited += copied;
      }
      return inherited;
    });
  }

  /** Resolve the active physical target for a publication query. Playback uses its already bound chapter. */
  currentChapter(chapter: SharedAudioChapter): SharedAudioChapter | null {
    const base = { book_id: chapter.book_id, content_version: chapter.content_version,
      cast_revision_id: chapter.cast_revision_id, chapter_ordinal: chapter.chapter_ordinal };
    const active = activeAudioChapterId(this.#db, '?1', '?2', '?3', '?4');
    const id = this.#db.prepare(`SELECT ${active} AS id`).get(base.book_id, base.content_version,
      base.cast_revision_id, base.chapter_ordinal)?.id;
    return typeof id === 'string' ? chapterFields(indexedChapter({ ...base, id, expected: null, reclaimed: 0 })) : null;
  }

  #currentChapters(revision: SharedAudioRevision): ChapterRow[] {
    chapterId({ ...revision, chapter_ordinal: 1 });
    const active = activeAudioChapterId(this.#db, 'c.book_id', 'c.content_version', 'c.cast_revision_id', 'c.chapter_ordinal');
    return (this.#db.prepare(`SELECT c.* FROM shared_audio_chapters c
      WHERE c.book_id = ? AND c.content_version = ? AND c.cast_revision_id = ? AND c.id = ${active} ORDER BY c.chapter_ordinal`)
      .all(revision.book_id, revision.content_version, revision.cast_revision_id) as ChapterRow[]).map(indexedChapter);
  }

  #usableSegments(chapter: SharedAudioChapter, id = chapterId(chapter), rejectCorrupt = false,
    verified?: (row: MediaSegmentRow) => boolean): SegmentRow[] {
    const available = verified ?? ((row: MediaSegmentRow) => this.#present(row, rejectCorrupt));
    if (!isVersionedChapter(chapter) || !audioTableExists(this.#db, 'tts_audio_manifests')) {
      return this.#chapterSegments(id).filter(available);
    }
    const manifest = this.#manifest(chapter, id);
    if (!manifest || manifest.state === 'retired' || !audioTableExists(this.#db, 'tts_manifest_entries')) return [];
    const joinPlan = audioTableExists(this.#db, 'tts_reading_parts');
    const rows = this.#db.prepare(`SELECT s.*, ${MEDIA_FIELDS} FROM shared_audio_segments s ${MEDIA_JOIN} JOIN tts_manifest_entries e
      ON e.manifest_id = ? AND e.source = s.source AND e.start = s.start AND e.end = s.end
        AND e.state = 'ready' AND e.object_hash = s.hash
      ${joinPlan ? `JOIN tts_reading_parts p ON p.plan_id = ? AND p.position = e.position AND p.source = e.source
        AND p.start = e.start AND p.end = e.end AND p.part_digest = e.part_digest AND p.character_id IS e.character_id` : ''}
      WHERE s.chapter_id = ?`).all(manifest.id, ...(joinPlan ? [manifest.plan_id] : []), id) as MediaSegmentRow[];
    return rows.filter(available);
  }

  hasRevision(revision: SharedAudioRevision): boolean {
    return this.#writeTransaction(() => this.#currentChapters(revision)
      .some((chapter) => this.#usableSegments(chapter, chapter.id).length > 0));
  }

  allowsBackgroundWrite(waitForLowWatermark: boolean): boolean {
    const limits = this.#limits();
    const reserved = this.#reservedBytes(this.#now());
    const { bytes, reclaim_to_low } = this.#space();
    if (limits.host_free_bytes === null || limits.capacity_bytes === 0 ||
        limits.host_free_bytes - reserved <= limits.minimum_free_bytes) return false;
    const projected = bytes + reserved;
    if (projected > 0 && projected >= limits.high_watermark_bytes) {
      this.#db.exec('UPDATE shared_audio_space SET reclaim_to_low = 1 WHERE id = 1');
      return false;
    }
    return !(waitForLowWatermark || reclaim_to_low) || projected <= limits.low_watermark_bytes;
  }

  /** Total retained and newly allocatable audio, excluding reservations and unrelated host usage. */
  inventoryBudget(): number {
    const limits = this.#limits();
    if (limits.host_free_bytes === null) return 0;
    const { bytes, reclaim_to_low } = this.#space();
    const reserved = this.#reservedBytes(this.#now());
    const manifests = audioTableExists(this.#db, 'tts_audio_manifests');
    const unavailable = Number(this.#db.prepare(`SELECT COALESCE(SUM(f.bytes), 0) AS bytes FROM shared_audio_files f
      WHERE NOT EXISTS (SELECT 1 FROM shared_audio_segments s ${manifests ? `
        LEFT JOIN tts_audio_manifests m ON m.storage_chapter_id = s.chapter_id` : ''}
        WHERE s.hash = f.name ${manifests ? "AND (m.id IS NULL OR m.state = 'active')" : ''}
        AND NOT EXISTS (SELECT 1 FROM shared_audio_playback_snapshots p WHERE p.chapter_id = s.chapter_id))`).get()!.bytes);
    // Do not pin more inventory than cleanup can retain while draining to the low watermark.
    const target = reclaim_to_low ? limits.low_watermark_bytes : limits.high_watermark_bytes;
    return Math.max(0, Math.min(target, bytes + limits.host_free_bytes - limits.minimum_free_bytes) - reserved - unavailable);
  }

  getCompleteOrdinals(target: SharedAudioRevision): number[] {
    return this.#writeTransaction(() => this.#currentChapters(target)
      .filter((chapter) => this.#chapterUsage(chapter, this.#usableSegments(chapter, chapter.id), chapter).status === 'complete')
      .map(({ chapter_ordinal }) => chapter_ordinal));
  }

  getCachedOrdinals(target: SharedAudioRevision): number[] {
    return this.#writeTransaction(() => this.#currentChapters(target)
      .filter((chapter) => this.#usableSegments(chapter, chapter.id).length > 0)
      .map(({ chapter_ordinal }) => chapter_ordinal));
  }

  cachedRanges(key: SharedAudioKey): Array<{ start: number; end: number }> {
    if (isVersionedChapter(key)) return this.lookup(key) ? [{ start: key.start, end: key.end }] : [];
    const rows = this.#db.prepare(`SELECT s.start, s.end, s.hash, s.bytes, ${MEDIA_FIELDS} FROM shared_audio_segments s ${MEDIA_JOIN}
      WHERE s.chapter_id = ? AND s.source = ? AND s.rate = ? AND s.end > ? AND s.start < ?
      ORDER BY s.start, s.end DESC`).all(chapterId(key), key.source, key.rate ?? SHARED_AUDIO_RATE, key.start, key.end) as
      Array<MediaObject & Pick<SegmentRow, 'start' | 'end'>>;
    return rows.filter((row) => this.#present(row)).map(({ start, end }) => ({ start, end }));
  }

  lookup(key: SharedAudioKey): SharedAudioRecord | null {
    const row = this.#segment(segmentId(key));
    return row && this.#usable(key, row) ? record(key, row) : null;
  }

  #boundSegment(key: SharedAudioKey, id: string): MediaSegmentRow | undefined {
    const row = this.#segment(id);
    return row && this.#matchesManifest(key, row) ? row : undefined;
  }

  #sameFile(hash: string, identity: string): boolean {
    const stat = this.#objectStat(hash);
    return Boolean(stat?.isFile() && audioFileIdentity(stat) === identity);
  }

  #leaseRead(row: SegmentRow, now = this.#now()): SharedAudioLease {
    return this.#lease('read', row.chapter_id, row.id, row.hash, 0, this.#readLeaseMs, undefined, now);
  }

  /** Index one existing object so callers can prepare legacy clips in bounded batches. */
  async indexMedia(key: SharedAudioKey): Promise<{ hash: string; offset: number; length: number } | null> {
    const id = segmentId(key);
    const row = this.#boundSegment(key, id);
    if (!row) return null;
    const stat = this.#objectStat(row.hash);
    if (!stat) {
      this.#discardMissingObject(row.hash);
      return null;
    }
    const identity = audioFileIdentity(stat);
    if (stat.isFile() && Number(stat.size) === row.bytes && row.file_identity === identity) {
      if (row.media_status === 'corrupt') throw new Error('audio_corrupt');
      if (row.validation_version === AUDIO_VALIDATION_VERSION) {
        return row.media_status === 'ready' ? { hash: row.hash, offset: row.data_offset!, length: row.data_length! } : null;
      }
    }
    const { lease, expires } = this.#writeTransaction(() => {
      const current = this.#boundSegment(key, id);
      if (current?.hash !== row.hash || current.bytes !== row.bytes) throw new Error('audio_corrupt');
      const now = this.#now();
      return { lease: this.#leaseRead(row, now), expires: now + this.#readLeaseMs };
    });
    try {
      let metadata: AudioMetadata = { status: 'corrupt' };
      if (stat.isFile() && Number(stat.size) === row.bytes && integer(row.bytes, 1) && row.bytes <= MAX_AUDIO_BYTES) {
        const bytes = await this.#readObject(row.hash, identity, 0, row.bytes);
        if (createHash('sha256').update(bytes).digest('hex') === row.hash) metadata = inspectAudio(bytes);
      }
      const current = this.#writeTransaction(() => {
        const latest = this.#objectStat(row.hash);
        if (this.#now() >= expires || !latest || audioFileIdentity(latest) !== identity) throw new Error('audio_corrupt');
        if (!this.#db.prepare('SELECT 1 FROM shared_audio_objects WHERE hash = ?').get(row.hash)) return false;
        saveAudioMetadata(this.#db, row.hash, identity, metadata, this.#now());
        if (latest.isFile()) this.#trackFile(row.hash, Number(latest.size));
        const bound = this.#boundSegment(key, id);
        return bound?.hash === row.hash && bound.bytes === row.bytes;
      });
      if (!current || metadata.status === 'corrupt') throw new Error('audio_corrupt');
      return metadata.status === 'ready' ? { hash: row.hash, offset: metadata.data_offset!, length: metadata.data_length! } : null;
    } finally { lease.release(); }
  }

  #currentMedia(key: SharedAudioKey, id: string, hash: string): MediaSegmentRow | undefined {
    if (!OBJECT_NAME.test(hash)) return undefined;
    const row = this.#boundSegment(key, id);
    return row?.hash === hash && row.media_status === 'ready' && row.validation_version === AUDIO_VALIDATION_VERSION &&
      row.file_identity !== null ? row : undefined;
  }

  /** Check a fixed object binding inside the caller's short transaction. */
  mediaCurrent(key: SharedAudioKey, hash: string): boolean {
    const row = this.#currentMedia(key, segmentId(key), hash);
    if (!row) return false;
    // A frozen virtual WAV index must be rebuilt before using a new file identity.
    const stat = this.#objectStat(hash);
    if (!stat) this.#discardMissingObject(hash);
    return Boolean(stat?.isFile() && audioFileIdentity(stat) === row.file_identity);
  }

  /** Reserve the physical objects together. One transaction per response rather than two per 64 KiB.
   * Each individual read still checks the live binding, file identity and lease deadline. */
  async withMediaReader<T>(keys: SharedAudioKey[], parts: { hash: string }[],
    serve: (read: (index: number, start: number, end: number) => Promise<Buffer>) => Promise<T>): Promise<T> {
    const now = this.#now();
    const leases = this.#writeTransaction(() => keys.map((key, index) => {
      const id = segmentId(key);
      const hash = parts[index]!.hash;
      const row = this.#currentMedia(key, id, hash);
      if (!row) throw new Error('audio_corrupt');
      const lease = this.#leaseRead(row, now);
      this.#mediaReaders.set(lease, { id, hash, expires: now + this.#readLeaseMs, dbExpires: now + this.#readLeaseMs });
      return lease;
    }));
    // A slow download can outlive the read lease while the response is still
    // open (backpressure stalls between chunk reads). Renew every lease
    // until serving finishes so expiry never masquerades as corruption;
    // the leases are released in the finally below either way.
    const renew = setInterval(() => {
      const at = this.#now();
      for (const lease of leases) {
        const reservation = this.#mediaReaders.get(lease);
        if (!reservation || reservation.expires <= at) continue;
        try {
          if (lease.renew()) reservation.expires = reservation.dbExpires = at + this.#readLeaseMs;
        } catch { /* A failed renew surfaces as audio_corrupt on the next read. */ }
      }
    }, Math.max(1, Math.floor(this.#readLeaseMs / 3)));
    renew.unref?.();
    try {
      return await serve((index, start, end) => this.readMedia(keys[index]!, parts[index]!.hash, start, end, leases[index]));
    } finally {
      clearInterval(renew);
      this.#writeTransaction(() => {
        for (const lease of leases) {
          this.#mediaReaders.delete(lease);
          lease.release();
        }
      });
    }
  }

  readonly #mediaReaders = new WeakMap<SharedAudioLease, { id: string; hash: string; expires: number; dbExpires: number }>();

  /** Read an absolute, half-open source range under a short-lived physical object lease. */
  async readMedia(key: SharedAudioKey, hash: string, start: number, end: number, held?: SharedAudioLease): Promise<Buffer> {
    if (!integer(start) || !integer(end, start)) throw new RangeError('invalid shared audio byte range');
    const id = segmentId(key);
    const now = this.#now();
    const reservation = held && this.#mediaReaders.get(held);
    if (held && (!reservation || reservation.id !== id || reservation.hash !== hash || reservation.expires <= now)) {
      throw new Error('audio_corrupt');
    }
    if (reservation) {
      reservation.expires = now + this.#readLeaseMs;
      // Keep the durable lease ahead of expiry without a write per chunk:
      // renew only once half the lease has elapsed since the last renew.
      if (reservation.dbExpires - now <= this.#readLeaseMs / 2) {
        if (!held!.renew()) throw new Error('audio_corrupt');
        reservation.dbExpires = now + this.#readLeaseMs;
      }
    }
    const acquire = () => {
      const row = this.#currentMedia(key, id, hash);
      if (!row) throw new Error('audio_corrupt');
      if (end > row.bytes || end > MAX_AUDIO_BYTES) throw new RangeError('invalid shared audio byte range');
      return { row, lease: held ?? this.#leaseRead(row, now) };
    };
    const { row, lease } = held ? acquire() : this.#writeTransaction(acquire);
    const identity = row.file_identity!;
    try {
      const audio = await this.#readObject(hash, identity, start, end);
      const current = this.#currentMedia(key, id, hash);
      if (this.#now() >= (reservation?.expires ?? now + this.#readLeaseMs) || current?.file_identity !== identity || !this.#sameFile(hash, identity)) {
        throw new Error('audio_corrupt');
      }
      return audio;
    } finally { if (!held) lease.release(); }
  }

  async #readObject(hash: string, identity: string, start: number, end: number): Promise<Buffer> {
    let file: FileHandle | undefined;
    try {
      file = await open(join(this.#directory, hash), READ_FLAGS);
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || audioFileIdentity(before) !== identity) throw new Error('audio_corrupt');
      const buffer = Buffer.allocUnsafe(end - start);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
        if (bytesRead === 0) throw new Error('audio_corrupt');
        offset += bytesRead;
      }
      if (audioFileIdentity(await file.stat({ bigint: true })) !== identity) throw new Error('audio_corrupt');
      return buffer;
    } catch { throw new Error('audio_corrupt'); }
    finally {
      try { await file?.close(); }
      catch { throw new Error('audio_corrupt'); }
    }
  }

  #readVerified(row: MediaObject, stat: BigIntStats): Buffer {
    const identity = audioFileIdentity(stat);
    let audio: Buffer;
    let fd: number | undefined;
    try {
      fd = openSync(join(this.#directory, row.hash), READ_FLAGS);
      if (audioFileIdentity(fstatSync(fd, { bigint: true })) !== identity) throw new Error('audio_corrupt');
      audio = readFileSync(fd);
      if (audioFileIdentity(fstatSync(fd, { bigint: true })) !== identity) throw new Error('audio_corrupt');
    } catch { throw new Error('audio_corrupt'); }
    finally { if (fd !== undefined) closeSync(fd); }
    if (!this.#sameFile(row.hash, identity)) throw new Error('audio_corrupt');
    if (audio.length !== row.bytes || createHash('sha256').update(audio).digest('hex') !== row.hash ||
        (row.media_status === null && inspectAudio(audio).status === 'corrupt')) {
      this.#saveRevalidated(row.hash, identity, { status: 'corrupt' });
      throw new Error('audio_corrupt');
    }
    return audio;
  }

  /** Rehash the file when verifying a frozen rollback snapshot. */
  verifiedObjectHash(key: SharedAudioKey): string | null {
    const row = this.#boundSegment(key, segmentId(key));
    if (!row) return null;
    try {
      const stat = this.#presentFile(row);
      if (!stat) return null;
      this.#readVerified(row, stat);
      return row.hash;
    } catch (error) {
      if (error instanceof Error && error.message === 'audio_corrupt') return null;
      throw error;
    }
  }

  get(key: SharedAudioKey): SharedAudioRead | null {
    const id = segmentId(key);
    // Verify changed or legacy files before taking the lease, so quarantine survives a rejected read.
    const candidate = this.#boundSegment(key, id);
    if (!candidate || !this.#presentFile(candidate)) return null;
    const selected = this.#writeTransaction(() => {
      const row = this.#boundSegment(key, id);
      const stat = row && this.#presentFile(row);
      return row && stat ? { row, stat, lease: this.#leaseRead(row) } : null;
    });
    if (!selected) return null;
    const { row, stat, lease: { release, renew } } = selected;
    try {
      return { audio: this.#readVerified(row, stat), contentType: row.content_type, record: record(key, row), release, renew };
    } catch (error) {
      release();
      throw error;
    }
  }

  #lease(kind: LeaseRow['kind'], chapter: string, segment: string | null, hash: string | null,
    bytes: number, ttl: number, replacement?: string, now = this.#now()): SharedAudioLease {
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO shared_audio_leases
      (id, kind, chapter_id, segment_id, hash, bytes, expires, replacement_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, kind, chapter, segment, hash, bytes, now + ttl, replacement ?? null);
    return {
      id,
      renew: () => {
        const now = this.#now();
        const renewLease = () => this.#db.prepare('UPDATE shared_audio_leases SET expires = ? WHERE id = ? AND expires > ?')
          .run(now + ttl, id, now).changes === 1;
        if (replacement === undefined) return renewLease();
        return this.#writeTransaction(() => {
          if (!this.#activeReplacement(replacement, now) || !renewLease()) return false;
          return this.#renewReplacement(replacement, now);
        });
      },
      release: () => { this.#db.prepare('DELETE FROM shared_audio_leases WHERE id = ?').run(id); },
    };
  }

  pin(chapter: SharedAudioChapter): SharedAudioLease {
    return this.#lease('pin', chapterId(chapter), null, null, 0, this.#writeLeaseMs);
  }

  reserve(key: SharedAudioKey, estimatedBytes = 0): SharedAudioLease | null {
    const chapter = chapterId(key);
    const id = segmentId(key);
    if (!integer(estimatedBytes) || estimatedBytes > MAX_AUDIO_BYTES) throw new RangeError('invalid audio reservation size');
    if (this.lookup(key)) return null;
    return this.#writeTransaction(() => {
      const now = this.#now();
      const manifest = this.#manifest(key, chapter);
      if (!this.#writable(key, chapter, manifest) ||
          (isVersionedChapter(key) && manifest && !this.#entry(key, manifest))) return null;
      if (this.#usable(key, this.#segment(id))) return null;
      this.#db.prepare("DELETE FROM shared_audio_leases WHERE kind = 'write' AND segment_id = ? AND expires <= ?").run(id, now);
      if (this.#writer(id) || !this.#canWrite(estimatedBytes, now)) return null;
      return this.#lease('write', chapter, id, null, estimatedBytes, this.#writeLeaseMs);
    });
  }

  isWriting(key: SharedAudioKey): boolean {
    const writer = this.#writer(segmentId(key));
    return writer !== undefined && writer.expires > this.#now();
  }

  #writer(id: string): LeaseRow | undefined {
    return this.#db.prepare("SELECT * FROM shared_audio_leases WHERE kind = 'write' AND segment_id = ?")
      .get(id) as LeaseRow | undefined;
  }

  #limits() {
    const disk = this.#diskSpace();
    const capacity = this.#capacityBytes ?? Math.floor((disk?.capacityBytes ?? 0) * this.#capacityFraction);
    return {
      storage_available: disk !== null,
      capacity_bytes: capacity,
      high_watermark_bytes: Math.floor(capacity * this.#highWatermark),
      low_watermark_bytes: Math.floor(capacity * this.#lowWatermark),
      host_free_bytes: disk?.freeBytes ?? null,
      minimum_free_bytes: this.#minimumFreeBytes,
    };
  }

  #space(): { bytes: number; reclaim_to_low: number } {
    return this.#db.prepare('SELECT bytes, reclaim_to_low FROM shared_audio_space WHERE id = 1').get() as
      { bytes: number; reclaim_to_low: number };
  }

  #canWrite(bytes: number, now: number, reservationId = '', hash?: string, staged = false): boolean {
    const limits = this.#limits();
    if (limits.host_free_bytes === null) return false;
    const reserved = this.#reservedBytes(now, reservationId);
    // The host must have space for the entire temporary file before an existing object can be replaced.
    if ((staged ? 0 : bytes) + reserved > limits.host_free_bytes - limits.minimum_free_bytes) return false;
    const replaced = hash === undefined ? 0 : Number(this.#db.prepare('SELECT bytes FROM shared_audio_files WHERE name = ?').get(hash)?.bytes ?? 0);
    return this.#space().bytes + reserved + bytes - replaced <= limits.capacity_bytes;
  }

  #reservedBytes(now: number, exceptId = ''): number {
    return this.#db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM shared_audio_leases
      WHERE kind = 'write' AND expires > ? AND id <> ?`).get(now, exceptId)!.bytes as number;
  }

  chapterVoice(chapter: SharedAudioChapter, role: string): SharedAudioVoice | null {
    return this.#chapterVoice(chapterId(chapter), role);
  }

  #chapterVoice(id: string, role: string): SharedAudioVoice | null {
    return (this.#db.prepare(`SELECT actual_voice_id, provider, account_id FROM shared_audio_chapter_voices
      WHERE chapter_id = ? AND role = ?`).get(id, role) as SharedAudioVoice | undefined) ?? null;
  }

  #pinVoice(chapter: string, role: string, voice: SharedAudioVoice): void {
    this.#db.prepare(`INSERT INTO shared_audio_chapter_voices (chapter_id, role, actual_voice_id, provider, account_id)
      VALUES (?, ?, ?, ?, ?)`).run(chapter, role, voice.actual_voice_id, voice.provider, voice.account_id);
  }

  pendingWork(key: SharedAudioKey): 'capacity' | null {
    if (!audioTableExists(this.#db, 'tts_plan_work')) return null;
    const work = getTtsPlanWork(this.#db, segmentId(key));
    if (!work || work.state === 'completed' || work.state === 'ready') return null;
    return 'capacity';
  }

  failCommit(key: SharedAudioKey, attemptId: string | undefined, replacementId?: string, immediate?: boolean): void {
    if (attemptId && audioTableExists(this.#db, 'tts_plan_work')) {
      const workKey = immediate ? liveWorkKey(segmentId(key)) :
        segmentId(key, replacementId === undefined ? undefined : `replacement:${replacementId}`);
      failTtsPlanWorkCommit(this.#db, { workKey, attemptId }, this.#now());
    }
  }

  #commitAttempt(workKey: string, attemptId: string | undefined, hash: string, now: number, manifestId?: string): void {
    if (attemptId && audioTableExists(this.#db, 'tts_plan_work') &&
        !commitTtsPlanWork(this.#db, { workKey, attemptId, committedHash: hash, manifestId }, now)) throw STALE_WORK;
  }

  /** Call during publication when the old chapter stops accepting writes, including if it can be rolled back. */
  invalidateWriters(chapter: SharedAudioChapter): void {
    this.#db.prepare("DELETE FROM shared_audio_leases WHERE chapter_id = ? AND kind = 'write'").run(chapterId(chapter));
  }

  /** Release canceled staging references once the caller has retired the manifest. */
  releaseRetiredManifest(chapter: SharedAudioChapter): boolean {
    const id = chapterId(chapter);
    if (!isVersionedChapter(chapter)) return false;
    return this.#writeTransaction(() => {
      const manifest = this.#manifest(chapter, id);
      const now = this.#now();
      if (manifest?.state !== 'retired' || (manifest.protect_until ?? 0) > now) return false;
      if (audioTableExists(this.#db, 'tts_plan_sessions') && this.#db.prepare(`SELECT 1 FROM tts_plan_sessions
        WHERE manifest_id = ? AND mode = 'cast' AND expires > ?`).get(manifest.id, now)) return false;
      this.invalidateWriters(chapter);
      this.#missingEntry(id);
      this.#db.prepare('DELETE FROM shared_audio_segments WHERE chapter_id = ?').run(id);
      this.#db.prepare('DELETE FROM shared_audio_chapter_voices WHERE chapter_id = ?').run(id);
      this.#db.prepare('UPDATE shared_audio_chapters SET reclaimed = 1 WHERE id = ?').run(id);
      return true;
    });
  }

  canWritePart(key: SharedAudioKey, reservation?: SharedAudioLease): boolean {
    const chapter = chapterId(key);
    const writer = this.#writer(segmentId(key));
    const now = this.#now();
    if (reservation ? writer?.id !== reservation.id || writer.expires <= now : writer && writer.expires > now) return false;
    const manifest = this.#manifest(key, chapter);
    return this.#writable(key, chapter, manifest) && (!isVersionedChapter(key) ||
      (reservation !== undefined && (!manifest || this.#entry(key, manifest) !== undefined)));
  }

  putImmediate(key: SharedAudioKey, input: SharedAudioInput): SharedAudioRecord | null {
    return this.#put(key, input, undefined, true);
  }

  put(key: SharedAudioKey, input: SharedAudioInput, reservation?: SharedAudioLease): SharedAudioRecord | null {
    return this.#put(key, input, reservation, false);
  }

  #put(key: SharedAudioKey, input: SharedAudioInput, reservation: SharedAudioLease | undefined, immediate: boolean): SharedAudioRecord | null {
    const chapter = chapterId(key);
    const id = segmentId(key);
    const provider = voiceProvider(input);
    if (provider === false) return null;
    const { actualVoiceId, accountId, roleKey: role, voiceIndependent, attemptId } = input;
    if (role !== undefined && (!role || !actualVoiceId || !provider)) return null;
    const { audio, hash, metadata } = this.#prepareObject(input.audio);
    if (metadata.status === 'corrupt' || (isVersionedChapter(key) && metadata.status !== 'ready')) return null;
    const workKey = immediate ? liveWorkKey(id) : id;
    try {
      return this.#withPreparedFile(chapter, hash, audio, reservation, (file) => {
        input.beforeCommit?.();
        const manifest = this.#manifest(key, chapter);
        const entry = this.#entry(key, manifest);
        if (immediate ? (!this.#writable(key, chapter, manifest) || (manifest && (manifest.state !== 'active' || !entry))) :
          (!this.canWritePart(key, reservation) || (!attemptId && this.pendingWork(key)))) return null;
        if (entry && input.characterId !== undefined && entry.character_id !== input.characterId) return null;
        const existing = this.#segment(id);
        const now = this.#now();
        if (existing && this.#usable(key, existing)) {
          if (existing.actual_voice_id !== (actualVoiceId ?? null) || existing.provider !== provider ||
              existing.role_key !== (role ?? null) || Boolean(existing.voice_independent) !== Boolean(voiceIndependent) ||
              (entry && (entry.render_digest !== (input.renderDigest ?? null) ||
                entry.applied_digest !== (input.appliedDigest ?? null) || entry.model_key !== (input.modelKey ?? null)))) return null;
          this.#commitAttempt(workKey, attemptId, existing.hash, now, key.manifest_id);
          this.#consumeReservation(reservation);
          return record(key, existing);
        }
        const pinned = role === undefined || voiceIndependent ? null : this.#chapterVoice(chapter, role);
        if (pinned && (pinned.actual_voice_id !== actualVoiceId || pinned.provider !== provider)) return null;
        if (existing?.role_key != null && existing.role_key !== role) return null;
        this.#commitAttempt(workKey, attemptId, hash, now, key.manifest_id);
        if (!this.#writeObject(hash, audio.length, metadata, now, file)) throw STALE_WORK;
        this.#ensureChapter(chapter, key);
        this.#db.prepare(`INSERT INTO shared_audio_segments
          (id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key,
            voice_independent)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, bytes = excluded.bytes, content_type = excluded.content_type,
            actual_voice_id = excluded.actual_voice_id, provider = excluded.provider, account_id = excluded.account_id,
            role_key = excluded.role_key, inherited = 0, voice_independent = excluded.voice_independent`)
          .run(id, chapter, key.source, key.start, key.end, SHARED_AUDIO_RATE, hash, audio.length, input.contentType,
            actualVoiceId ?? null, provider, accountId ?? null, role ?? null, Number(Boolean(voiceIndependent)));
        if (!voiceIndependent && role !== undefined && actualVoiceId && provider && !pinned) {
          this.#pinVoice(chapter, role, { actual_voice_id: actualVoiceId, provider, account_id: accountId ?? null });
        }
        const saved = this.#segment(id)!;
        this.#readyEntry(entry, saved, input);
        this.#consumeReservation(reservation);
        this.#db.prepare('UPDATE shared_audio_chapters SET reclaimed = 0 WHERE id = ?').run(chapter);
        return record(key, saved);
      });
    } catch (error) {
      if (error === STALE_WORK) return null;
      throw error;
    }
  }

  #consumeReservation(reservation?: SharedAudioLease): void {
    if (reservation) this.#db.prepare('UPDATE shared_audio_leases SET bytes = 0 WHERE id = ?').run(reservation.id);
  }

  #writeTransaction<T>(work: () => T): T {
    if (!this.#db.isTransaction) return withImmediateTransaction(this.#db, work);
    this.#db.exec('SAVEPOINT shared_audio_write');
    try {
      const result = work();
      this.#db.exec('RELEASE shared_audio_write');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK TO shared_audio_write; RELEASE shared_audio_write');
      throw error;
    }
  }

  /** The caller owns the attempt ID and must use a fresh ID after cancellation or expiry. */
  beginReplacement(id: string, chapter: SharedAudioChapter, roleKey: string, expectedVoice: SharedAudioVoice | null,
    canonicalKeys: readonly SharedAudioKey[]): SharedAudioReplacementStatus | null {
    const chapterKey = chapterId(chapter);
    if (isVersionedChapter(chapter)) return null;
    const keys = this.#chapterKeySet(chapterKey, canonicalKeys);
    if (!id || !roleKey || keys.size === 0) throw new TypeError('invalid shared audio replacement');
    const canonical = JSON.stringify([...keys].sort());
    const expected = voicePin(expectedVoice);
    return this.#writeTransaction(() => {
      const now = this.#now();
      this.#expireReplacements(now);
      if (!this.#writable(chapter, chapterKey)) return null;
      const existing = this.#replacement(id);
      if (existing) {
        if (existing.chapter_id !== chapterKey || existing.role_key !== roleKey ||
            existing.expected_voice !== expected || existing.canonical_keys !== canonical || existing.state === 'discarded') return null;
        if (existing.state === 'staging') this.#renewReplacement(id, now);
        return existing.state;
      }
      if (voicePin(this.#chapterVoice(chapterKey, roleKey)) !== expected) return null;
      if (this.#db.prepare(`SELECT 1 FROM shared_audio_replacements WHERE chapter_id = ? AND state = 'staging'
        AND (role_key = ? OR ? = ?)`)
        .get(chapterKey, roleKey, roleKey, REGENERATION_ROLE)) return null;
      this.#ensureChapter(chapterKey, chapter);
      this.#db.prepare(`INSERT INTO shared_audio_replacements (id, chapter_id, role_key, expected_voice, canonical_keys, state, expires)
        VALUES (?, ?, ?, ?, ?, 'staging', ?)`)
        .run(id, chapterKey, roleKey, expected, canonical, now + this.#replacementLeaseMs);
      return 'staging';
    });
  }

  beginRegeneration(id: string, chapter: SharedAudioChapter, keys: readonly SharedAudioKey[]): boolean {
    return this.beginReplacement(id, chapter, REGENERATION_ROLE, null, keys) === 'staging';
  }

  cachedChapterKeys(chapter: SharedAudioChapter): SharedAudioKey[] {
    return this.#usableSegments(chapter, chapterId(chapter), true)
      .map(({ source, start, end, rate }) => ({ ...chapterFields(chapter), source, start, end, rate }));
  }

  regenerationVoice(id: string, role: string): string | undefined {
    return this.#db.prepare(`SELECT actual_voice_id FROM shared_audio_replacement_segments
      WHERE replacement_id = ? AND role_key = ? LIMIT 1`).get(id, role)?.actual_voice_id as string | undefined;
  }

  #chapterKeySet(chapter: string, keys: readonly SharedAudioKey[]): Set<string> {
    return new Set(keys.map((key) => {
      if (chapterId(key) !== chapter) throw new TypeError('shared audio segment belongs to a different chapter');
      return segmentId(key);
    }));
  }

  #replacement(id: string): ReplacementRow | undefined {
    return this.#db.prepare('SELECT * FROM shared_audio_replacements WHERE id = ?').get(id) as ReplacementRow | undefined;
  }

  #activeReplacement(id: string, now: number): ReplacementRow | undefined {
    const row = this.#replacement(id);
    return row?.state === 'staging' && row.expires > now ? row : undefined;
  }

  renewReplacement(id: string): boolean {
    return this.#renewReplacement(id, this.#now());
  }

  #renewReplacement(id: string, now: number): boolean {
    return this.#db.prepare(`UPDATE shared_audio_replacements SET expires = MAX(expires, ?)
      WHERE id = ? AND state = 'staging' AND expires > ?`).run(now + this.#replacementLeaseMs, id, now).changes === 1;
  }

  #stagedSegment(replacement: string, id: string): MediaSegmentRow | undefined {
    return this.#db.prepare(`SELECT s.*, ${MEDIA_FIELDS} FROM shared_audio_replacement_segments s ${MEDIA_JOIN}
      WHERE s.replacement_id = ? AND s.id = ?`).get(replacement, id) as MediaSegmentRow | undefined;
  }

  lookupReplacement(id: string, key: SharedAudioKey): SharedAudioRecord | null {
    const segment = segmentId(key);
    if (!this.#activeReplacement(id, this.#now())) return null;
    const row = this.#stagedSegment(id, segment);
    return row && this.#present(row) ? record(key, row) : null;
  }

  reserveReplacement(id: string, key: SharedAudioKey, estimatedBytes = 0): SharedAudioLease | null {
    const segment = segmentId(key);
    const writerKey = JSON.stringify([id, segment]);
    if (!integer(estimatedBytes) || estimatedBytes > MAX_AUDIO_BYTES) throw new RangeError('invalid audio reservation size');
    return this.#writeTransaction(() => {
      const now = this.#now();
      const replacement = this.#activeReplacement(id, now);
      if (!replacement || !this.#writable(key, chapterId(key)) ||
          !(JSON.parse(replacement.canonical_keys) as string[]).includes(segment)) return null;
      const row = this.#stagedSegment(id, segment);
      if (row && this.#present(row)) return null;
      this.#db.prepare("DELETE FROM shared_audio_leases WHERE kind = 'write' AND segment_id = ? AND expires <= ?")
        .run(writerKey, now);
      if (this.#writer(writerKey) || !this.#canWrite(estimatedBytes, now)) return null;
      this.#renewReplacement(id, now);
      return this.#lease('write', replacement.chapter_id, writerKey, null, estimatedBytes,
        Math.min(this.#writeLeaseMs, this.#replacementLeaseMs), id, now);
    });
  }

  putReplacement(id: string, key: SharedAudioKey, input: SharedAudioInput, reservation: SharedAudioLease): SharedAudioRecord | null {
    const segment = segmentId(key);
    const writerKey = JSON.stringify([id, segment]);
    const provider = voiceProvider(input);
    const { actualVoiceId, accountId, roleKey } = input;
    if (!provider || !actualVoiceId) return null;
    const { audio, hash, metadata } = this.#prepareObject(input.audio);
    if (metadata.status === 'corrupt') return null;
    try {
      return this.#withPreparedFile(chapterId(key), hash, audio, reservation, (file) => {
        input.beforeCommit?.();
        const now = this.#now();
        const replacement = this.#activeReplacement(id, now);
        const writer = this.#writer(writerKey);
        if (!replacement || !this.#writable(key, chapterId(key)) || writer?.id !== reservation.id || writer.expires <= now) return null;
        const role = roleKey ?? replacement.role_key;
        if (replacement.role_key === REGENERATION_ROLE ? roleKey === undefined : role !== replacement.role_key) return null;
        // Multiple accounts can serve the same provider voice.
        const candidate = this.#db.prepare(`SELECT actual_voice_id, provider FROM shared_audio_replacement_segments
          WHERE replacement_id = ? AND role_key = ? LIMIT 1`).get(id, role);
        if (candidate && (candidate.actual_voice_id !== actualVoiceId || candidate.provider !== provider)) return null;
        const existing = this.#stagedSegment(id, segment);
        if (existing && this.#present(existing)) return record(key, existing);
        this.#commitAttempt(segmentId(key, `replacement:${id}`), input.attemptId, hash, now);
        if (!this.#writeObject(hash, audio.length, metadata, now, file)) throw STALE_WORK;
        this.#db.prepare(`INSERT INTO shared_audio_replacement_segments
          (replacement_id, id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(replacement_id, id) DO UPDATE SET hash = excluded.hash, bytes = excluded.bytes,
            content_type = excluded.content_type, account_id = excluded.account_id`)
          .run(id, segment, replacement.chapter_id, key.source, key.start, key.end, SHARED_AUDIO_RATE,
            hash, audio.length, input.contentType, actualVoiceId, provider, accountId ?? null, role);
        this.#consumeReservation(reservation);
        this.#renewReplacement(id, this.#now());
        return record(key, this.#stagedSegment(id, segment)!);
      });
    } catch (error) {
      if (error === STALE_WORK) return null;
      throw error;
    }
  }

  listLegacyByChapter(chapter: SharedAudioChapter): SharedAudioRecord[] {
    const rows = this.#db.prepare(`SELECT * FROM shared_audio_segments WHERE chapter_id = ? AND role_key IS NULL
      ORDER BY source, start, end`).all(chapterId(chapter)) as SegmentRow[];
    return rows.map((row) => record(chapter, row));
  }

  /** The caller classifies legacy ranges from the source text. Known foreign roles are always retained. */
  commitReplacement(id: string, legacyInvalidationKeys: readonly SharedAudioKey[] = []): boolean {
    return this.#writeTransaction(() => {
      const replacement = this.#replacement(id);
      if (!replacement || replacement.role_key === REGENERATION_ROLE) return false;
      if (replacement.state === 'committed') return true;
      if (replacement.state !== 'staging' || replacement.expires <= this.#now()) return false;
      const { chapter_id: chapter, role_key: role } = replacement;
      const target = this.#chapterRow(chapter);
      if (!target || isVersionedChapter(target) || !this.#writable(target, chapter)) return false;
      if (voicePin(this.#chapterVoice(chapter, role)) !== replacement.expected_voice) return false;
      const manifest = this.#manifest(target, chapter);
      const required = new Set(JSON.parse(replacement.canonical_keys) as string[]);
      const legacy = this.#chapterKeySet(chapter, legacyInvalidationKeys);
      const staged = this.#db.prepare(`SELECT s.*, ${MEDIA_FIELDS} FROM shared_audio_replacement_segments s ${MEDIA_JOIN}
        WHERE s.replacement_id = ? ORDER BY s.source, s.start, s.end`).all(id) as MediaSegmentRow[];
      const first = staged[0];
      if (!first || staged.length !== required.size || staged.some((row) => !required.has(row.id) ||
          row.actual_voice_id !== first.actual_voice_id || row.provider !== first.provider || !this.#present(row))) return false;
      const published = this.#chapterSegments(chapter);
      if (published.some((row) => required.has(row.id) &&
        (row.voice_independent === 1 || (row.role_key !== null && row.role_key !== role)))) return false;
      const removed = new Set(published.filter((row) => row.voice_independent !== 1 &&
        (required.has(row.id) || (row.inherited !== 1 && (row.role_key === role ||
          (row.role_key === null && legacy.has(row.id)))))).map((row) => row.id));
      const deleteSegment = this.#db.prepare('DELETE FROM shared_audio_segments WHERE id = ?');
      if (manifest) {
        for (const row of published) {
          if (removed.has(row.id)) this.#missingEntry(chapter, row);
        }
      }
      for (const segment of removed) deleteSegment.run(segment);
      this.#db.prepare(`INSERT INTO shared_audio_segments
        (id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key)
        SELECT id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key
        FROM shared_audio_replacement_segments WHERE replacement_id = ?`).run(id);
      for (const row of staged) this.#readyEntry(this.#entry({ ...target, ...row }, manifest), row, {});
      this.#db.prepare(`INSERT INTO shared_audio_chapter_voices (chapter_id, role, actual_voice_id, provider, account_id)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(chapter_id, role) DO UPDATE SET actual_voice_id = excluded.actual_voice_id,
          provider = excluded.provider, account_id = excluded.account_id`)
        .run(chapter, role, first.actual_voice_id, first.provider, first.account_id);
      const expected = this.#chapterRow(chapter)?.expected ?? null;
      const updated = expected === null ? null : JSON.stringify([...new Set([
        ...(JSON.parse(expected) as string[]).filter((segment) => !removed.has(segment)), ...required,
      ])]);
      this.#db.prepare('UPDATE shared_audio_chapters SET expected = ?, reclaimed = 0 WHERE id = ?').run(updated, chapter);
      this.#finishReplacement(id, 'committed');
      return true;
    });
  }

  /** Switch exactly the verified anchors, keeping the old chapter for existing playback sessions. */
  commitRegeneration(id: string, chapter: SharedAudioChapter, keys: readonly SharedAudioKey[],
    { wholeChapter, preserveNarrationPin }: { wholeChapter: boolean; preserveNarrationPin: boolean }):
    'committed' | 'expired' | 'ranges_changed' | 'incomplete' | 'writing' {
    return this.#writeTransaction(() => {
      const now = this.#now();
      const chapterKey = chapterId(chapter);
      const replacement = this.#activeReplacement(id, now);
      if (isVersionedChapter(chapter) || !this.#writable(chapter, chapterKey) || !replacement ||
          replacement.role_key !== REGENERATION_ROLE || replacement.chapter_id !== chapterKey) return 'expired';
      const required = this.#chapterKeySet(chapterKey, keys);
      if (JSON.stringify([...required].sort()) !== replacement.canonical_keys) return 'ranges_changed';
      const writer = this.#db.prepare(`SELECT 1 FROM shared_audio_leases WHERE chapter_id = ? AND kind = 'write'
        AND replacement_id IS NULL AND expires > ?
        UNION ALL SELECT 1 FROM shared_audio_replacements WHERE id <> ? AND chapter_id = ? AND state = 'staging' AND expires > ?`)
        .get(chapterKey, now, id, chapterKey, now);
      if (writer) return 'writing';
      const staged = this.#db.prepare(`SELECT s.*, ${MEDIA_FIELDS} FROM shared_audio_replacement_segments s ${MEDIA_JOIN}
        WHERE s.replacement_id = ?`).all(id) as MediaSegmentRow[];
      if (staged.length !== required.size || staged.some((row) => !required.has(row.id) || !this.#present(row))) return 'incomplete';

      this.#snapshotPlaybackChapter(chapter, chapterKey, now);
      // In a partial replacement, the narration pin still belongs to all the other narration clips.
      const insert = this.#db.prepare(`INSERT INTO shared_audio_segments
        (id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key, voice_independent)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, bytes = excluded.bytes, content_type = excluded.content_type,
          actual_voice_id = excluded.actual_voice_id, provider = excluded.provider, account_id = excluded.account_id,
          role_key = excluded.role_key, inherited = 0, voice_independent = excluded.voice_independent`);
      const pin = this.#db.prepare(`INSERT INTO shared_audio_chapter_voices (chapter_id, role, actual_voice_id, provider, account_id)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(chapter_id, role) DO UPDATE SET actual_voice_id = excluded.actual_voice_id,
          provider = excluded.provider, account_id = excluded.account_id`);
      const pinned = new Set<string | null>();
      const manifest = this.#manifest(chapter, chapterKey);
      for (const row of staged) {
        const ownPin = !preserveNarrationPin || row.role_key !== 'null';
        insert.run(row.id, chapterKey, row.source, row.start, row.end, row.rate, row.hash, row.bytes, row.content_type,
          row.actual_voice_id, row.provider, row.account_id, row.role_key, Number(!ownPin));
        this.#readyEntry(this.#entry({ ...chapter, ...row }, manifest), row, {});
        if (ownPin && !pinned.has(row.role_key)) {
          pin.run(chapterKey, row.role_key, row.actual_voice_id, row.provider, row.account_id);
          pinned.add(row.role_key);
        }
      }
      const existing = this.#chapterRow(chapterKey)?.expected;
      const expected = wholeChapter || existing != null
        ? JSON.stringify([...new Set([...(JSON.parse(existing ?? '[]') as string[]), ...required])]) : null;
      this.#db.prepare('UPDATE shared_audio_chapters SET expected = ?, reclaimed = 0 WHERE id = ?').run(expected, chapterKey);
      this.#finishReplacement(id, 'committed');
      return 'committed';
    });
  }

  #snapshotPlaybackChapter(chapter: SharedAudioChapter, chapterKey: string, now: number): void {
    const audioRevisionId = randomUUID();
    const sessions = this.#db.prepare(`UPDATE shared_audio_sessions SET audio_revision_id = ?
      WHERE book_id = ? AND content_version = ? AND cast_revision_id = ? AND ordinal = ?
        AND expires > ? AND audio_revision_id IS NULL`)
      .run(audioRevisionId, chapter.book_id, chapter.content_version, chapter.cast_revision_id, chapter.chapter_ordinal, now);
    if (!sessions.changes) return;
    const snapshot = { ...chapter, cast_revision_id: audioRevisionId };
    const snapshotKey = chapterId(snapshot);
    this.#ensureChapter(snapshotKey, snapshot);
    this.#db.prepare('INSERT INTO shared_audio_playback_snapshots VALUES (?, ?)').run(snapshotKey, audioRevisionId);
    this.#db.prepare(`INSERT INTO shared_audio_segments
      (id, chapter_id, source, start, end, rate, hash, bytes, content_type, actual_voice_id, provider, account_id, role_key,
        inherited, voice_independent)
      SELECT json_array(?, source, start, end, rate), ?, source, start, end, rate, hash, bytes, content_type,
        actual_voice_id, provider, account_id, role_key, inherited, voice_independent FROM shared_audio_segments WHERE chapter_id = ?`)
      .run(snapshotKey, snapshotKey, chapterKey);
    this.#db.prepare(`INSERT INTO shared_audio_chapter_voices (chapter_id, role, actual_voice_id, provider, account_id)
      SELECT ?, role, actual_voice_id, provider, account_id FROM shared_audio_chapter_voices WHERE chapter_id = ?`)
      .run(snapshotKey, chapterKey);
  }

  /** Resolve only the storage key after the caller has authorized the public chapter token. */
  playbackChapter<T extends SharedAudioChapter>(chapter: T, userId: string, playbackId: string): T {
    if (isVersionedChapter(chapter)) return chapter;
    const row = this.#db.prepare(`SELECT audio_revision_id FROM shared_audio_sessions WHERE book_id = ? AND user_id = ?
      AND playback_id = ? AND ordinal = ? AND content_version = ? AND cast_revision_id = ? AND expires > ?`)
      .get(chapter.book_id, userId, playbackId, chapter.chapter_ordinal, chapter.content_version, chapter.cast_revision_id, this.#now());
    return typeof row?.audio_revision_id === 'string' ? { ...chapter, cast_revision_id: row.audio_revision_id } : chapter;
  }

  discardReplacement(id: string): void {
    this.#writeTransaction(() => { this.#finishReplacement(id, 'discarded'); });
  }

  #finishReplacement(id: string, state: 'committed' | 'discarded'): void {
    if (!this.#db.prepare("UPDATE shared_audio_replacements SET state = ? WHERE id = ? AND state = 'staging'")
      .run(state, id).changes) return;
    this.#db.prepare('DELETE FROM shared_audio_replacement_segments WHERE replacement_id = ?').run(id);
    this.#db.prepare('DELETE FROM shared_audio_leases WHERE replacement_id = ?').run(id);
  }

  #expireReplacements(now: number): void {
    const expired = this.#db.prepare("SELECT id FROM shared_audio_replacements WHERE state = 'staging' AND expires <= ?").all(now);
    for (const row of expired) this.#finishReplacement(row.id as string, 'discarded');
  }

  #prepareObject(input: Uint8Array) {
    // A caller's commit hook must not change the bytes after validation.
    const audio = Buffer.from(input);
    return { audio, hash: createHash('sha256').update(audio).digest('hex'), metadata: inspectAudio(audio) };
  }

  #withPreparedFile(chapter: string, hash: string, bytes: Buffer, reservation: SharedAudioLease | undefined,
    commit: (file?: PreparedFile) => SharedAudioRecord | null): SharedAudioRecord | null {
    let existing: BigIntStats | undefined;
    try { existing = this.#objectStat(hash); }
    catch (error) {
      if (!this.#limits().storage_available) return null;
      throw error;
    }
    const metadata = this.#db.prepare('SELECT file_identity FROM shared_audio_media_metadata WHERE hash = ?').get(hash);
    if (existing?.isFile() && Number(existing.size) === bytes.length && metadata?.file_identity === audioFileIdentity(existing)) {
      return this.#writeTransaction(() => commit());
    }
    // A separate disk reservation accounts for the temporary file even when the caller has no writer lease.
    const claim = this.#writeTransaction(() => {
      const now = this.#now();
      if (!this.#canWrite(bytes.length, now, reservation?.id, hash)) return;
      if (!reservation) return { lease: this.#lease('write', chapter, null, null, bytes.length, this.#writeLeaseMs) };
      const row = this.#db.prepare(`SELECT bytes FROM shared_audio_leases WHERE id = ? AND chapter_id = ?
        AND kind = 'write' AND expires > ?`).get(reservation.id, chapter, now);
      if (!row) return;
      this.#db.prepare('UPDATE shared_audio_leases SET bytes = ? WHERE id = ?').run(bytes.length, reservation.id);
      return { lease: reservation, previousBytes: Number(row.bytes) };
    });
    if (!claim) return this.#writeTransaction(() => commit());
    const path = join(this.#directory, `.${claim.lease.id}.tmp`);
    let fd: number | undefined;
    let ownsFile = false;
    let file: PreparedFile | undefined;
    let committed = false;
    try {
      try {
        mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
        fd = openSync(path, 'wx', 0o600);
        ownsFile = true;
        writeFileSync(fd, bytes, { flush: true });
        file = { path, stat: fstatSync(fd, { bigint: true }), reservationId: claim.lease.id };
      } catch { /* The commit can still adopt a concurrent winner. */ }
      finally { if (fd !== undefined) closeSync(fd); }
      const result = this.#writeTransaction(() => commit(file));
      committed = result != null;
      return result;
    } finally {
      if (ownsFile) {
        try { rmSync(path, { force: true }); }
        catch { /* Maintenance can reclaim an unavailable temporary file. */ }
      }
      if (!reservation) claim.lease.release();
      else if (!committed) this.#db.prepare('UPDATE shared_audio_leases SET bytes = ? WHERE id = ?')
        .run(claim.previousBytes!, reservation.id);
    }
  }

  #writeObject(hash: string, bytes: number, metadata: AudioMetadata, now: number, file?: PreparedFile): boolean {
    const destination = join(this.#directory, hash);
    const previous = this.#objectStat(hash);
    if (previous?.isFile()) {
      const saved = this.#db.prepare('SELECT file_identity, status, validation_version FROM shared_audio_media_metadata WHERE hash = ?').get(hash);
      if (Number(previous.size) === bytes && saved?.file_identity === audioFileIdentity(previous)) {
        if (saved.status === 'corrupt' && metadata.status !== 'corrupt') throw new Error('audio_corrupt');
        if (saved.validation_version !== AUDIO_VALIDATION_VERSION) {
          saveAudioMetadata(this.#db, hash, String(saved.file_identity), metadata, now);
        }
        this.#trackFile(hash, bytes);
        return true;
      }
    }
    if (!file || !this.#db.prepare('SELECT 1 FROM shared_audio_leases WHERE id = ? AND expires > ?').get(file.reservationId, now) ||
        !this.#canWrite(bytes, now, file.reservationId, hash, true)) return false;
    const identity = this.#publishFile(destination, file);
    if (!identity) return false;
    this.#db.prepare('INSERT INTO shared_audio_objects VALUES (?, ?) ON CONFLICT(hash) DO UPDATE SET bytes = excluded.bytes')
      .run(hash, bytes);
    saveAudioMetadata(this.#db, hash, identity, metadata, now);
    this.#trackFile(hash, bytes);
    return true;
  }

  #publishFile(destination: string, { path, stat: staged }: PreparedFile): string | null {
    try {
      const current = lstatSync(path, { bigint: true });
      if (!current.isFile() || audioFileIdentity(current) !== audioFileIdentity(staged)) return null;
      renameSync(path, destination);
      const stored = lstatSync(destination, { bigint: true });
      if (!stored.isFile() || stored.dev !== staged.dev || stored.ino !== staged.ino ||
          stored.size !== staged.size || stored.mtimeNs !== staged.mtimeNs) return null;
      if (process.platform !== 'win32') {
        syncDirectory(this.#directory);
        syncDirectory(dirname(this.#directory));
      }
      return audioFileIdentity(stored);
    } catch {
      return null;
    }
  }

  #ensureChapter(id: string, chapter: SharedAudioChapter): void {
    this.#db.prepare(`INSERT OR IGNORE INTO shared_audio_chapters
      (id, book_id, content_version, cast_revision_id, chapter_ordinal) VALUES (?, ?, ?, ?, ?)`)
      .run(id, chapter.book_id, chapter.content_version, chapter.cast_revision_id, chapter.chapter_ordinal);
  }

  markComplete(chapter: SharedAudioChapter, keys?: readonly SharedAudioKey[]): boolean {
    const id = chapterId(chapter);
    const expected = keys?.map((key) => {
      if (chapterId(key) !== id) throw new TypeError('shared audio segment belongs to a different chapter');
      return segmentId(key);
    });
    return this.#writeTransaction(() => {
      const manifest = this.#manifest(chapter, id);
      if (!this.#writable(chapter, id, manifest)) return false;
      const chapterRow = this.#chapterRow(id);
      const segments = this.#usableSegments(chapter, id);
      const present = new Set(segments.map((row) => row.id));
      const priorExpected = chapterRow?.expected == null ? undefined : JSON.parse(chapterRow.expected) as string[];
      const planned = manifest && isVersionedChapter(chapter) && audioTableExists(this.#db, 'tts_manifest_entries')
        ? (this.#db.prepare(`SELECT source, start, end FROM tts_manifest_entries WHERE manifest_id = ? ORDER BY position`)
          .all(manifest.id) as Array<Pick<SharedAudioKey, 'source' | 'start' | 'end'>>)
          .map((range) => segmentId({ ...chapter, ...range })) : undefined;
      if (planned && expected) {
        const requested = new Set(expected);
        if (requested.size !== planned.length || planned.some((segment) => !requested.has(segment))) return false;
      }
      const required = [...new Set(planned ?? expected ?? priorExpected ?? segments.map((row) => row.id))];
      if ((!expected && required.length === 0) || !required.every((segment) => present.has(segment))) return false;
      this.#ensureChapter(id, chapter);
      this.#db.prepare('UPDATE shared_audio_chapters SET expected = ?, reclaimed = 0 WHERE id = ?')
        .run(JSON.stringify(required), id);
      return true;
    });
  }

  #chapterRow(id: string): ChapterRow | undefined {
    const row = this.#db.prepare('SELECT * FROM shared_audio_chapters WHERE id = ?').get(id) as ChapterRow | undefined;
    return row && indexedChapter(row);
  }

  #chapterSegments(id: string): MediaSegmentRow[] {
    return this.#db.prepare(`SELECT s.*, ${MEDIA_FIELDS} FROM shared_audio_segments s ${MEDIA_JOIN} WHERE s.chapter_id = ?`)
      .all(id) as MediaSegmentRow[];
  }

  #chapterUsage(chapter: SharedAudioChapter, segments: SegmentRow[], row?: ChapterRow): SharedAudioChapterUsage {
    const manifest = isVersionedChapter(chapter) && this.#manifest(chapter);
    const planned = manifest && audioTableExists(this.#db, 'tts_manifest_entries') ? Number(this.#db.prepare(`
      SELECT count(*) AS count FROM tts_manifest_entries WHERE manifest_id = ?`).get(manifest.id)!.count) : null;
    const expected = row?.expected == null ? null : JSON.parse(row.expected) as string[];
    const present = new Set(segments.map((segment) => segment.id));
    const complete = planned !== null ? planned > 0 && segments.length === planned : expected?.every((id) => present.has(id));
    const uniqueObjects = new Map(segments.map((segment) => [segment.hash, segment.bytes]));
    return {
      ...chapterFields(chapter),
      status: complete ? 'complete' : segments.length ? 'partial' : row?.reclaimed ? 'reclaimed' : 'empty',
      segments: segments.length,
      expected_segments: planned ?? expected?.length ?? null,
      bytes: this.#sumBytes(uniqueObjects),
    };
  }

  chapterUsage(chapter: SharedAudioChapter): SharedAudioChapterUsage {
    return this.#writeTransaction(() => {
      const target = isVersionedChapter(chapter) ? chapter : this.currentChapter(chapter);
      if (!target) return this.#chapterUsage(chapter, []);
      const id = chapterId(target);
      return this.#chapterUsage(target, this.#usableSegments(target, id), this.#chapterRow(id));
    });
  }

  touch(bookId: string, userId: string, playbackId: string, ordinal: number, revision?: PlaybackRevision, paused = false): void {
    if (!bookId || !userId || !playbackId || !integer(ordinal, 1)) throw new TypeError('invalid shared audio playback');
    if (revision) chapterId({ ...revision, book_id: bookId, chapter_ordinal: ordinal });
    const now = this.#now();
    this.#writeTransaction(() => {
      if (audioTableExists(this.#db, 'tts_plan_finished')) {
        this.#db.prepare(`DELETE FROM tts_plan_finished WHERE book_id = ? AND user_id = ? AND playback_id = ? AND EXISTS (
          SELECT 1 FROM shared_audio_sessions WHERE book_id = ? AND user_id = ? AND playback_id = ? AND expires <= ?)`)
          .run(bookId, userId, playbackId.toLowerCase(), bookId, userId, playbackId, now);
      }
      this.#db.prepare(`DELETE FROM shared_audio_finished WHERE book_id = ? AND user_id = ? AND playback_id = ?
        AND NOT EXISTS (SELECT 1 FROM shared_audio_sessions WHERE book_id = ? AND user_id = ? AND playback_id = ?
          AND expires > ? AND content_version IS ? AND cast_revision_id IS ?)`).run(
        bookId, userId, playbackId, bookId, userId, playbackId, now,
        revision?.content_version ?? null, revision?.cast_revision_id ?? null);
      const expires = now + this.#pauseGraceMs + (paused ? 0 : this.#heartbeatMs);
      const session = this.#db.prepare(`INSERT INTO shared_audio_sessions
        (book_id, user_id, playback_id, ordinal, expires, content_version, cast_revision_id, paused) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(book_id, user_id, playback_id) DO UPDATE SET ordinal = excluded.ordinal,
          audio_revision_id = CASE WHEN expires > ? AND ordinal = excluded.ordinal AND content_version IS excluded.content_version
            AND cast_revision_id IS excluded.cast_revision_id THEN audio_revision_id ELSE NULL END,
          expires = CASE
            WHEN excluded.paused = 0 OR ordinal <> excluded.ordinal OR content_version IS NOT excluded.content_version
              OR cast_revision_id IS NOT excluded.cast_revision_id THEN excluded.expires
            WHEN paused = 1 THEN expires
            ELSE MAX(expires, excluded.expires)
          END, paused = excluded.paused, content_version = excluded.content_version,
          cast_revision_id = excluded.cast_revision_id RETURNING expires`).get(bookId, userId, playbackId, ordinal, expires,
        revision?.content_version ?? null, revision?.cast_revision_id ?? null, Number(paused), now) as { expires: number };
      if (session.expires > now) this.#touchBook(bookId, userId, now);
    });
  }

  /** Call only on the natural end of a chapter, before updating the session's ordinal. */
  finish(bookId: string, userId: string, playbackId: string, ordinal: number, revision?: PlaybackRevision): boolean {
    const now = this.#now();
    return this.#writeTransaction(() => {
      const chapter = revision && { ...revision, book_id: bookId, chapter_ordinal: ordinal };
      if (chapter) chapterId(chapter);
      const versioned = chapter && isVersionedChapter(chapter);
      if (audioTableExists(this.#db, 'tts_plan_sessions') && audioTableExists(this.#db, 'tts_plan_finished')) {
        const binding = this.#db.prepare(`SELECT plan_id, manifest_id, chapter_ordinal, content_version, cast_revision_id
          FROM tts_plan_sessions WHERE book_id = ? AND user_id = ? AND playback_id = ? AND mode = 'cast' AND expires > ?`)
          .get(bookId, userId, playbackId.toLowerCase(), now);
        if (binding?.manifest_id != null) {
          if (binding.chapter_ordinal !== ordinal || (revision && (binding.content_version !== revision.content_version ||
              binding.cast_revision_id !== revision.cast_revision_id)) || (versioned &&
              (binding.manifest_id !== chapter.manifest_id || binding.plan_id !== chapter.plan_revision_id))) return false;
          this.#db.prepare(`INSERT OR IGNORE INTO tts_plan_finished (book_id, user_id, playback_id, manifest_id) VALUES (?, ?, ?, ?)`)
            .run(bookId, userId, playbackId.toLowerCase(), binding.manifest_id);
          this.#touchBook(bookId, userId, now);
          return true;
        }
      }
      if (versioned) return false;
      const session = this.#db.prepare(`SELECT * FROM shared_audio_sessions WHERE book_id = ? AND user_id = ?
        AND playback_id = ? AND ordinal = ? AND expires > ?`).get(bookId, userId, playbackId, ordinal, now) as SessionRow | undefined;
      if (!session || (revision && session.content_version !== null &&
          (session.content_version !== revision.content_version || session.cast_revision_id !== revision.cast_revision_id))) return false;
      const version = revision ?? (session.content_version !== null && session.cast_revision_id !== null
        ? { content_version: session.content_version, cast_revision_id: session.cast_revision_id }
        : this.#unambiguousRevision(bookId, ordinal));
      if (!version) return false;
      chapterId({ ...version, book_id: bookId, chapter_ordinal: ordinal });
      this.#db.prepare('INSERT OR IGNORE INTO shared_audio_finished VALUES (?, ?, ?, ?, ?, ?)')
        .run(bookId, userId, playbackId, version.content_version, version.cast_revision_id, ordinal);
      this.#touchBook(bookId, userId, now);
      return true;
    });
  }

  #unambiguousRevision(bookId: string, ordinal: number): BookCastToken | undefined {
    const revisions = this.#db.prepare(`SELECT content_version, cast_revision_id FROM shared_audio_chapters c
      WHERE book_id = ? AND chapter_ordinal = ? AND id = json_array(book_id, content_version, cast_revision_id, chapter_ordinal)
        AND NOT EXISTS (SELECT 1 FROM shared_audio_playback_snapshots s WHERE s.chapter_id = c.id) LIMIT 2`).all(bookId, ordinal) as BookCastToken[];
    return revisions.length === 1 ? revisions[0] : undefined;
  }

  #touchBook(bookId: string, userId: string, now: number): void {
    this.#db.prepare(`INSERT INTO shared_audio_activity VALUES (?, ?, ?)
      ON CONFLICT(book_id, user_id) DO UPDATE SET at = MAX(at, excluded.at)`).run(bookId, userId, now);
  }

  recordPlayback(key: SharedAudioKey, userId: string, playback: { cacheHit: boolean; durationMs: number }): void {
    segmentId(key);
    if (!userId || !integer(playback.durationMs)) throw new TypeError('invalid shared audio playback usage');
    const now = this.#now();
    const day = new Date(now).toISOString().slice(0, 10);
    withImmediateTransaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO shared_audio_playback_usage VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT(book_id, user_id, day, cache_hit) DO UPDATE SET plays = plays + 1,
        duration_ms = duration_ms + excluded.duration_ms`).run(key.book_id, userId, day, Number(playback.cacheHit), playback.durationMs);
      this.#touchBook(key.book_id, userId, now);
    });
  }

  /** Remove this book's references in the caller's transaction. Active readers can still renew or release. */
  removeBookReferences(bookId: string): void {
    if (!this.#db.isTransaction) throw new Error('shared audio book removal requires an active transaction');
    // Pins and reservations can exist before the first segment creates a chapter row.
    const book = JSON.stringify(bookId);
    this.#db.prepare(`DELETE FROM shared_audio_leases WHERE kind <> 'read'
      AND (instr(chapter_id, ?) = 1 OR instr(chapter_id, ?) = 1)`).run(`[${book},`, `["rp2",${book},`);
    const manifests = audioTableExists(this.#db, 'tts_audio_manifests');
    if (manifests && audioTableExists(this.#db, 'tts_manifest_entries')) {
      this.#db.prepare(`UPDATE tts_manifest_entries SET state = 'missing', object_hash = NULL WHERE manifest_id IN (
        SELECT id FROM tts_audio_manifests WHERE book_id = ?)`).run(bookId);
    }
    for (const table of ['tts_plan_finished', 'tts_plan_sessions', 'tts_plan_work']) {
      if (audioTableExists(this.#db, table)) this.#db.prepare(`DELETE FROM ${table} WHERE book_id = ?`).run(bookId);
    }
    for (const table of ['shared_audio_replacement_segments', 'shared_audio_replacements',
      'shared_audio_chapter_voices', 'shared_audio_segments', 'shared_audio_playback_snapshots']) {
      this.#db.prepare(`DELETE FROM ${table} WHERE chapter_id IN (
        SELECT id FROM shared_audio_chapters WHERE book_id = ?)`).run(bookId);
    }
    for (const table of ['shared_audio_chapters', 'shared_audio_sessions', 'shared_audio_finished',
      'shared_audio_activity', 'shared_audio_playback_usage']) {
      this.#db.prepare(`DELETE FROM ${table} WHERE book_id = ?`).run(bookId);
    }
  }

  #sumBytes(sizes: ReadonlyMap<string, number>): number {
    let total = 0;
    for (const size of sizes.values()) total += size;
    return total;
  }

  #trackFile(name: string, bytes: number): void {
    this.#db.prepare(`INSERT INTO shared_audio_files VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET bytes = excluded.bytes
      WHERE shared_audio_files.bytes <> excluded.bytes`).run(name, bytes);
  }

  #reconcileFiles(files: FileSnapshot): void {
    const tracked = this.#db.prepare('SELECT name, bytes FROM shared_audio_files').all();
    const remove = this.#db.prepare('DELETE FROM shared_audio_files WHERE name = ?');
    for (const { name, bytes } of tracked as { name: string; bytes: number }[]) {
      const actual = files.objects.get(name) ?? files.orphans.get(name);
      files.objects.delete(name);
      files.orphans.delete(name);
      if (actual === undefined) remove.run(name);
      else if (actual !== bytes) this.#trackFile(name, actual);
    }
    for (const group of [files.objects, files.orphans]) {
      for (const [name, bytes] of group) this.#trackFile(name, bytes);
    }
  }

  #files(segments?: SegmentRow[], protectedHashes?: Array<Pick<LeaseRow, 'hash'>>): FileSnapshot {
    const referenced = new Set((segments ?? this.#db.prepare('SELECT DISTINCT hash FROM shared_audio_segments').all() as SegmentRow[])
      .map((row) => row.hash));
    for (const { hash } of protectedHashes ?? this.#activeLeases(this.#now())) if (hash) referenced.add(hash);
    const staged = new Set(this.#db.prepare("SELECT id FROM shared_audio_leases WHERE kind = 'write' AND expires > ?")
      .all(this.#now()).map(({ id }) => `.${id}.tmp`));
    const objects = new Map<string, number>();
    const orphans = new Map<string, number>();
    let names: string[];
    try { names = readdirSync(this.#directory); }
    catch { return { objects, orphans }; }
    for (const name of names) {
      if (!OBJECT_NAME.test(name) && (!TEMP_NAME.test(name) || staged.has(name))) continue;
      const bytes = fileSize(join(this.#directory, name));
      if (bytes !== null) (referenced.has(name) ? objects : orphans).set(name, bytes);
    }
    return { objects, orphans };
  }

  #activeLeases(now: number): LeaseRow[] {
    // An active replacement protects its chapter and each staged hash, including hashes shared by other chapters.
    return this.#db.prepare(`SELECT id, kind, chapter_id, segment_id, hash, bytes, expires FROM shared_audio_leases WHERE expires > ?
      UNION ALL SELECT r.id, 'write', r.chapter_id, s.id, s.hash, 0, r.expires FROM shared_audio_replacements r
      LEFT JOIN shared_audio_replacement_segments s ON s.replacement_id = r.id
      WHERE r.state = 'staging' AND r.expires > ?`).all(now, now) as LeaseRow[];
  }

  #snapshot(now: number) {
    const rows = this.#db.prepare('SELECT * FROM shared_audio_chapters ORDER BY book_id, content_version, cast_revision_id, chapter_ordinal')
      .all() as ChapterRow[];
    const segments = this.#db.prepare('SELECT * FROM shared_audio_segments').all() as SegmentRow[];
    const snapshots = new Set(this.#db.prepare('SELECT chapter_id FROM shared_audio_playback_snapshots').all()
      .map(({ chapter_id }) => String(chapter_id)));
    const leases = this.#activeLeases(now);
    const limits = this.#limits();
    const files = this.#files(segments, leases);
    const byChapter = Map.groupBy(segments, (segment) => segment.chapter_id);
    const verifiedFiles = new Map<string, boolean>();
    const verified = (row: MediaSegmentRow) => {
      if (files.objects.get(row.hash) !== row.bytes || row.media_status === null || row.media_status === 'corrupt') return false;
      if (!verifiedFiles.has(row.hash)) verifiedFiles.set(row.hash,
        row.file_identity !== null && this.#sameFile(row.hash, row.file_identity));
      return verifiedFiles.get(row.hash)!;
    };
    const chapters: ChapterSnapshot[] = rows.map(indexedChapter).map((row) => {
      const members = byChapter.get(row.id) ?? [];
      return { row, segments: members, usage: this.#chapterUsage(row, this.#usableSegments(row, row.id, false, verified), row) };
    });
    const orphanBytes = this.#sumBytes(files.orphans);
    const usedBytes = this.#sumBytes(files.objects) + orphanBytes;
    const reservedBytes = leases.reduce((sum, lease) => sum + lease.bytes, 0);
    const projected = usedBytes + reservedBytes;
    const capacityKnown = limits.storage_available || this.#capacityBytes !== undefined;
    const overHigh = capacityKnown && projected > 0 && projected >= limits.high_watermark_bytes;
    const wasReclaiming = Boolean(this.#space().reclaim_to_low);
    const reclaimToLow = (overHigh || wasReclaiming) && projected > limits.low_watermark_bytes;
    if (reclaimToLow !== wasReclaiming) this.#db.prepare(
      'UPDATE shared_audio_space SET reclaim_to_low = ? WHERE id = 1').run(Number(reclaimToLow));
    const cacheTarget = reclaimToLow ? projected - limits.low_watermark_bytes : 0;
    const hostTarget = limits.host_free_bytes === null ? 0 : limits.minimum_free_bytes + reservedBytes - limits.host_free_bytes;
    const target = Math.max(0, cacheTarget, hostTarget);
    const recentDay = new Date(now - 29 * DAY_MS).toISOString().slice(0, 10);
    const playback = this.#db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN cache_hit = 1 THEN plays ELSE 0 END), 0) AS shared_requests,
      COALESCE(SUM(CASE WHEN cache_hit = 0 THEN plays ELSE 0 END), 0) AS live_requests
      FROM shared_audio_playback_usage WHERE day >= ?`).get(recentDay) as SharedAudioUsage['playback_30_days'];
    const usage: SharedAudioUsage = {
      ...limits, playback_30_days: playback,
      reserved_bytes: reservedBytes,
      used_bytes: usedBytes,
      orphan_bytes: orphanBytes,
      objects: files.objects.size,
      needs_cleanup: target > 0 || files.orphans.size > 0 || this.#expiredPlaybackSnapshots(now).length > 0,
      chapters: chapters.filter(({ row }) => !snapshots.has(row.id)).map((chapter) => chapter.usage),
    };
    this.#reconcileFiles({ objects: new Map(files.objects), orphans: new Map(files.orphans) });
    return { usage, target, chapters, files, leases, snapshots };
  }

  usage(): SharedAudioUsage {
    return withImmediateTransaction(this.#db, () => this.#snapshot(this.#now()).usage);
  }

  #readerActivity(now: number) {
    const activity = new Map<string, { last: number; readers: Set<string> }>();
    const add = (book: string, user: string, at: number) => {
      if (!Number.isFinite(at)) return;
      const entry = activity.get(book) ?? { last: 0, readers: new Set<string>() };
      entry.last = Math.max(entry.last, at);
      if (at >= now - 30 * DAY_MS) entry.readers.add(user);
      activity.set(book, entry);
    };
    for (const row of this.#db.prepare('SELECT book_id, user_id, at FROM shared_audio_activity').iterate()) {
      add(row.book_id as string, row.user_id as string, row.at as number);
    }
    if (this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'user_progress'").get()) {
      for (const row of this.#db.prepare('SELECT book_id, user_id, updated_at FROM user_progress').iterate()) {
        add(row.book_id as string, row.user_id as string, Date.parse(row.updated_at as string));
      }
    }
    return activity;
  }

  #preview(now: number, approved?: Set<string>) {
    const { usage, target, chapters, files, leases, snapshots } = this.#snapshot(now);
    const preview: SharedAudioCleanupPreview = {
      usage, target_bytes: target, reclaimable_bytes: usage.orphan_bytes, candidates: [], protected: [],
    };
    const legacySessions = this.#db.prepare('SELECT * FROM shared_audio_sessions WHERE expires > ?').all(now) as SessionRow[];
    const sessionKey = (row: SessionRow) => JSON.stringify([row.book_id, row.user_id, row.playback_id.toLowerCase()]);
    const sessions = new Map(legacySessions.map((row) => [sessionKey(row), row]));
    if (audioTableExists(this.#db, 'tts_plan_sessions')) {
      const bound = this.#db.prepare(`SELECT book_id, user_id, playback_id, chapter_ordinal AS ordinal, content_version,
        cast_revision_id, expires, 0 AS paused FROM tts_plan_sessions WHERE mode = 'cast' AND expires > ?`).all(now) as SessionRow[];
      for (const session of bound) sessions.set(sessionKey(session), session);
    }
    const manifests = audioTableExists(this.#db, 'tts_audio_manifests')
      ? this.#db.prepare('SELECT id, plan_id, storage_chapter_id, state, protect_until FROM tts_audio_manifests').all() as ManifestRow[] : [];
    const manifestByChapter = new Map(manifests.map((manifest) => [manifest.storage_chapter_id, manifest]));
    const hasInventory = audioTableExists(this.#db, 'audio_inventory_protected');
    const inventoryProtected = new Set(hasInventory ? this.#db.prepare(`
      SELECT book_id, content_version, cast_revision_id, ordinal AS chapter_ordinal FROM audio_inventory_protected`)
      .all().map((chapter) => chapterId(chapter as SharedAudioChapter)) : []);
    const byBook = new Map<string, SessionRow[]>();
    for (const session of sessions.values()) {
      const bookSessions = byBook.get(session.book_id) ?? [];
      bookSessions.push(session);
      byBook.set(session.book_id, bookSessions);
    }
    const finished = this.#db.prepare(`SELECT f.* FROM shared_audio_finished f JOIN shared_audio_sessions s
      USING (book_id, user_id, playback_id) WHERE s.expires > ?`).all(now);
    const completed = new Set(finished.map((row) => JSON.stringify([
      row.book_id, row.user_id, row.playback_id, row.content_version, row.cast_revision_id, row.ordinal,
    ])));
    if (audioTableExists(this.#db, 'tts_plan_finished')) {
      for (const row of this.#db.prepare('SELECT book_id, user_id, playback_id, manifest_id FROM tts_plan_finished').iterate()) {
        completed.add(JSON.stringify([row.book_id, row.user_id, row.playback_id, row.manifest_id]));
      }
    }
    const leaseKinds = new Map<string, Set<LeaseRow['kind']>>();
    const leasedHashes = new Set<string>();
    for (const lease of leases) {
      const kinds = leaseKinds.get(lease.chapter_id) ?? new Set<LeaseRow['kind']>();
      kinds.add(lease.kind);
      leaseKinds.set(lease.chapter_id, kinds);
      if (lease.hash) leasedHashes.add(lease.hash);
    }
    const refs = new Map<string, number>();
    const bookBytes = new Map<string, number>();
    const eligible: Array<ChapterSnapshot & { reason: SharedAudioCleanupCandidate['reason'] }> = [];
    for (const chapter of chapters) {
      if (!chapter.segments.length) continue;
      const { row, segments } = chapter;
      for (const segment of segments) refs.set(segment.hash, (refs.get(segment.hash) ?? 0) + 1);
      if (snapshots.has(row.id)) continue;
      bookBytes.set(row.book_id, (bookBytes.get(row.book_id) ?? 0) + chapter.usage.bytes);
      const active = byBook.get(row.book_id) ?? [];
      const kinds = leaseKinds.get(row.id);
      const manifest = manifestByChapter.get(row.id);
      let protection: SharedAudioCleanupProtection['reason'] | undefined;
      if (manifest?.state === 'staging') protection = 'staging';
      else if (manifest?.state === 'retained' && (manifest.protect_until ?? 0) > now) protection = 'rollback';
      else if (kinds?.has('pin')) protection = 'pinned';
      else if (kinds?.has('write')) protection = 'write_reservation';
      else if (kinds?.has('read')) protection = 'read_lease';
      else if ((!manifest || manifest.state === 'active') && inventoryProtected.has(chapterId({ book_id: row.book_id,
        content_version: row.content_version, cast_revision_id: row.cast_revision_id, chapter_ordinal: row.chapter_ordinal }))) protection = 'inventory';
      else if (active.some((session) => Math.abs(session.ordinal - row.chapter_ordinal) <= (hasInventory ? 0 : 1) &&
          (!hasInventory || session.content_version === null || (session.content_version === row.content_version &&
            session.cast_revision_id === row.cast_revision_id)))) protection = 'active_window';
      else if (!hasInventory &&
          active.some((session) => !this.#leftCompletedChapter(session, row, completed, manifest?.id))) protection = 'playback_incomplete';
      if (protection) preview.protected.push({ ...chapterFields(row), reason: protection });
      else if (!approved || approved.has(row.id)) eligible.push({ ...chapter, reason: active.length ? 'completed_chapter' : 'cold_book' });
    }
    const activity = this.#readerActivity(now);
    eligible.sort((a, b) => {
      if (a.reason !== b.reason) return a.reason === 'cold_book' ? -1 : 1;
      const left = a.row;
      const right = b.row;
      if (a.reason === 'completed_chapter' && left.chapter_ordinal !== right.chapter_ordinal) {
        return left.chapter_ordinal - right.chapter_ordinal;
      }
      const recentA = activity.get(left.book_id);
      const recentB = activity.get(right.book_id);
      return (recentA?.last ?? 0) - (recentB?.last ?? 0) ||
        (recentA?.readers.size ?? 0) - (recentB?.readers.size ?? 0) ||
        (bookBytes.get(right.book_id) ?? 0) - (bookBytes.get(left.book_id) ?? 0) ||
        left.book_id.localeCompare(right.book_id) || left.chapter_ordinal - right.chapter_ordinal || left.id.localeCompare(right.id);
    });
    for (const chapter of eligible) {
      if (preview.reclaimable_bytes >= target) break;
      let bytes = 0;
      for (const segment of chapter.segments) {
        const remaining = refs.get(segment.hash)! - 1;
        refs.set(segment.hash, remaining);
        if (remaining === 0 && !leasedHashes.has(segment.hash)) bytes += files.objects.get(segment.hash) ?? 0;
      }
      preview.reclaimable_bytes += bytes;
      preview.candidates.push({ ...chapterFields(chapter.row), reason: chapter.reason,
        bytes: chapter.usage.bytes, reclaimable_bytes: bytes });
    }
    return preview;
  }

  #leftCompletedChapter(session: SessionRow, chapter: ChapterRow, completed: Set<string>, manifestId = chapter.manifest_id): boolean {
    if (session.ordinal <= chapter.chapter_ordinal + 1) return false;
    if (session.content_version !== null && (session.content_version !== chapter.content_version ||
        session.cast_revision_id !== chapter.cast_revision_id)) return false;
    const prefix = [chapter.book_id, session.user_id, session.playback_id];
    return completed.has(JSON.stringify(manifestId === undefined
      ? [...prefix, chapter.content_version, chapter.cast_revision_id, chapter.chapter_ordinal]
      : [chapter.book_id, session.user_id, session.playback_id.toLowerCase(), manifestId]));
  }

  previewCleanup(): SharedAudioCleanupPreview {
    return withImmediateTransaction(this.#db, () => this.#preview(this.#now()));
  }

  cleanup(preview?: SharedAudioCleanupPreview): SharedAudioCleanupResult {
    try {
      const result = this.#cleanup(preview);
      const { reclaimed_bytes, remaining_target_bytes, reclaimed } = result;
      recordReclaim(this.#db, AUDIO_RECLAIM,
        `bytes=${reclaimed_bytes} remaining=${remaining_target_bytes} chapters=${reclaimed.length}`, false,
        new Date(this.#now()).toISOString());
      return result;
    } catch (error) {
      recordReclaim(this.#db, AUDIO_RECLAIM, null, true, new Date(this.#now()).toISOString());
      throw error;
    }
  }

  #cleanup(preview?: SharedAudioCleanupPreview): SharedAudioCleanupResult {
    const approved = preview && new Set(preview.candidates.map(chapterId));
    const result = withImmediateTransaction(this.#db, () => {
      const now = this.#now();
      this.#expireReplacements(now);
      this.#prunePlaybackSnapshots(now);
      const fresh = this.#preview(now, approved);
      const reclaimed = fresh.candidates.map(chapterFields);
      const deleteSegments = this.#db.prepare('DELETE FROM shared_audio_segments WHERE chapter_id = ?');
      const deleteVoices = this.#db.prepare('DELETE FROM shared_audio_chapter_voices WHERE chapter_id = ?');
      const mark = this.#db.prepare('UPDATE shared_audio_chapters SET reclaimed = 1 WHERE id = ?');
      for (const chapter of reclaimed) {
        const id = chapterId(chapter);
        this.#missingEntry(id);
        deleteSegments.run(id);
        deleteVoices.run(id);
        mark.run(id);
      }
      this.#db.prepare('DELETE FROM shared_audio_leases WHERE expires <= ?').run(now);
      this.#db.prepare('DELETE FROM shared_audio_sessions WHERE expires <= ? AND paused = 0').run(now);
      this.#db.prepare(`DELETE FROM shared_audio_finished WHERE NOT EXISTS (
        SELECT 1 FROM shared_audio_sessions s WHERE s.book_id = shared_audio_finished.book_id
          AND s.user_id = shared_audio_finished.user_id AND s.playback_id = shared_audio_finished.playback_id
          AND s.expires > ?)`).run(now);
      if (audioTableExists(this.#db, 'tts_plan_finished') && audioTableExists(this.#db, 'tts_plan_sessions')) {
        this.#db.prepare(`DELETE FROM tts_plan_finished AS f WHERE NOT EXISTS (
          SELECT 1 FROM tts_plan_sessions s WHERE s.book_id = f.book_id AND s.user_id = f.user_id AND s.playback_id = f.playback_id
            AND s.mode = 'cast' AND s.expires > ?)
          AND NOT EXISTS (SELECT 1 FROM shared_audio_sessions s WHERE s.book_id = f.book_id AND s.user_id = f.user_id
            AND lower(s.playback_id) = f.playback_id AND s.expires > ?)`).run(now, now);
      }
      return { reclaimed, target: fresh.target_bytes };
    });
    const reclaimedBytes = withImmediateTransaction(this.#db, () => {
      const now = this.#now();
      this.#expireReplacements(now);
      return this.#unlinkUnreferenced(now);
    });
    return {
      reclaimed: result.reclaimed,
      reclaimed_bytes: reclaimedBytes,
      remaining_target_bytes: Math.max(0, result.target - reclaimedBytes),
      usage: this.usage(),
    };
  }

  /** After reference removal commits, reclaim orphan objects and temporary files. */
  reclaimUnreferenced(): number {
    let bytes: number;
    try {
      bytes = withImmediateTransaction(this.#db, () => this.#unlinkUnreferenced(this.#now()));
    } catch (error) {
      recordReclaim(this.#db, AUDIO_RECLAIM, null, true, new Date(this.#now()).toISOString());
      throw error;
    }
    if (bytes > 0) {
      recordReclaim(this.#db, AUDIO_RECLAIM, `bytes=${bytes} remaining=0 chapters=0`, false,
        new Date(this.#now()).toISOString());
    }
    return bytes;
  }

  #missingEntry(chapter: string, range?: Pick<SegmentRow, 'source' | 'start' | 'end'>, hash?: string): void {
    if (!audioTableExists(this.#db, 'tts_manifest_entries') || !audioTableExists(this.#db, 'tts_audio_manifests')) return;
    this.#db.prepare(`UPDATE tts_manifest_entries SET state = 'missing', object_hash = NULL, actual_voice_id = NULL,
      provider = NULL, render_digest = NULL, model_key = NULL, applied_digest = NULL, unresolved_count = 0
      WHERE manifest_id = (SELECT id FROM tts_audio_manifests WHERE storage_chapter_id = ?)
        ${range ? 'AND source = ? AND start = ? AND end = ?' : ''} ${hash ? 'AND object_hash = ?' : ''}`)
      .run(chapter, ...(range ? [range.source, range.start, range.end] : []), ...(hash ? [hash] : []));
  }

  #expiredPlaybackSnapshots(now: number): string[] {
    const manifests = audioTableExists(this.#db, 'tts_audio_manifests');
    const planSessions = manifests && audioTableExists(this.#db, 'tts_plan_sessions');
    return this.#db.prepare(`SELECT p.chapter_id FROM shared_audio_playback_snapshots p
      WHERE NOT EXISTS (SELECT 1 FROM shared_audio_sessions s WHERE s.audio_revision_id = p.audio_revision_id AND s.expires > ?1)
        AND NOT EXISTS (SELECT 1 FROM shared_audio_leases l WHERE l.chapter_id = p.chapter_id AND l.expires > ?1)
        ${manifests ? `AND NOT EXISTS (SELECT 1 FROM tts_audio_manifests m WHERE m.storage_chapter_id = p.chapter_id AND (
          m.state IN ('active', 'staging') OR (m.state = 'retained' AND m.protect_until > ?1)
          ${planSessions ? 'OR EXISTS (SELECT 1 FROM tts_plan_sessions s WHERE s.manifest_id = m.id AND s.expires > ?1)' : ''}
        ))` : ''}`)
      .all(now).map(({ chapter_id }) => String(chapter_id));
  }

  #prunePlaybackSnapshots(now: number): void {
    for (const id of this.#expiredPlaybackSnapshots(now)) {
      this.#missingEntry(id);
      for (const table of ['shared_audio_segments', 'shared_audio_chapter_voices', 'shared_audio_playback_snapshots']) {
        this.#db.prepare(`DELETE FROM ${table} WHERE chapter_id = ?`).run(id);
      }
      this.#db.prepare('DELETE FROM shared_audio_chapters WHERE id = ?').run(id);
    }
  }

  #unlinkUnreferenced(now: number): number {
    this.#prunePlaybackSnapshots(now);
    // Hold the write transaction during unlink so a new put cannot adopt an orphan concurrently.
    const protectedHashes = this.#db.prepare(`SELECT hash FROM shared_audio_leases WHERE hash IS NOT NULL AND expires > ?
      UNION SELECT hash FROM shared_audio_replacement_segments`).all(now) as Array<Pick<LeaseRow, 'hash'>>;
    const { orphans } = this.#files(undefined, protectedHashes);
    let freed = 0;
    for (const [name, bytes] of orphans) {
      try { unlinkSync(join(this.#directory, name)); }
      catch { continue; }
      this.#db.prepare('DELETE FROM shared_audio_files WHERE name = ?').run(name);
      freed += bytes;
    }
    this.#db.prepare(`DELETE FROM shared_audio_objects WHERE NOT EXISTS (
      SELECT 1 FROM shared_audio_segments s WHERE s.hash = shared_audio_objects.hash) AND NOT EXISTS (
      SELECT 1 FROM shared_audio_leases l WHERE l.hash = shared_audio_objects.hash AND l.expires > ?) AND NOT EXISTS (
      SELECT 1 FROM shared_audio_replacement_segments s WHERE s.hash = shared_audio_objects.hash)
    `).run(now);
    return freed;
  }
}
