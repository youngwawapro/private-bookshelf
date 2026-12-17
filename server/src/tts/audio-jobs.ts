import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { findUserById, getAdminBook, getBookContentIdentity, getChapter, withImmediateTransaction } from '../db.ts';
import type { Chapter, User } from '../types.ts';
import { BookCastError, type BookCast, type BookCastPart, type BookCastPublication, type BookCastSharedToken, type BookCastSource } from './book-cast.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import { ManagedTtsRoutingError } from './managed-router.ts';
import { TtsProviderError, type TtsFailure } from './provider.ts';
import { audioTableExists, segmentId } from './audio-identity.ts';
import type { AudioInventory, InventoryClipTarget } from './audio-inventory.ts';
import { getTtsPlanWork, recoverTtsPlanWork } from './plan-work.ts';
import type { SharedAudio } from './shared-audio.ts';
import { MAX_DISPATCHES_PER_TARGET } from './tts-quota.ts';

export type AudioJobSelection = { kind: 'first'; count: number }
  | { kind: 'range'; start: number; end: number } | { kind: 'all' };
export type AudioJobCreate = { book_id: string; selection: Extract<AudioJobSelection, { kind: 'range' }>; format?: string };
export type AudioJobStatus = 'queued' | 'running' | 'paused' | 'waiting' | 'ready' | 'failed' | 'canceled' | 'superseded';
export type AudioJobAction = 'pause' | 'resume' | 'cancel' | 'retry';
export type AudioJobWaitReason = 'capacity' | 'no_candidate' | 'quota' | 'rate_limit' | 'storage_full';
export type AudioJobErrorCode = BookCastError['code'] | AudioJobWaitReason
  | 'invalid_audio_job' | 'invalid_selection' | 'unsupported_format' | 'admin_required'
  | 'storage_disabled' | 'storage_incomplete' | 'audio_job_not_found' | 'invalid_audio_job_action' | 'audio_job_inactive'
  | 'attempt_interrupted' | 'dispatch_limit' | 'inventory_obsolete' | 'cast_superseded' | 'voice_pin_mismatch' | 'voice_replacement_limit' | 'voice_replacement_in_progress' | 'voice_replacement_expired'
  | 'voice_storage_disabled' | 'voice_not_found'
  | 'regeneration_confirmation_required' | 'regeneration_overlap' | 'regeneration_unverified_range' | 'regeneration_ranges_changed'
  | TtsFailure | 'render_failed' | 'diff_stale' | 'plan_changed' | 'layout_mismatch' | 'unsplittable'
  | 'pronunciation_unsupported' | 'speech_too_long';

export class AudioJobError extends Error {
  readonly code: AudioJobErrorCode;
  readonly status: number;

  constructor(code: AudioJobErrorCode, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/** Callback signal for a recoverable resource block, optionally with a known wake time. */
export class AudioJobWait extends Error {
  readonly code: AudioJobWaitReason;
  readonly retryAt?: string;

  constructor(code: AudioJobWaitReason, retryAt?: string) {
    super(code);
    this.code = code;
    this.retryAt = retryAt;
  }
}

/** The renderer confirmed a legal substitute and ruled out an uncertain charge. */
export class AudioJobVoiceUnavailable extends Error {
  readonly previousVoiceId: string;

  constructor(previousVoiceId: string) {
    super('voice_unavailable');
    this.previousVoiceId = previousVoiceId;
  }
}

export type AudioJobRegeneration = { start: number; end: number; character_id?: string | null;
  expected_cast_revision_id: string; confirm: true };

export type AudioJobDto = BookCastSharedToken & {
  id: string;
  book_id: string;
  format: string;
  selection: AudioJobSelection;
  chapter_start: number;
  chapter_end: number;
  status: AudioJobStatus;
  error: AudioJobErrorCode | null;
  retry_at: string | null;
  retry_count?: number;
  max_retries?: number;
  dispatch_count?: number;
  max_dispatches_per_segment?: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  actions: readonly AudioJobAction[];
  regeneration?: Pick<AudioJobRegeneration, 'character_id'>;
  diff_id?: string;
  replacement?: { chapter_ordinal: number; completed_segments: number; total_segments: number };
  progress: {
    chapters_total: number;
    chapters_planned: number;
    chapters_completed: number;
    segments_total: number;
    segments_completed: number;
    current_chapter_ordinal: number | null;
  };
};

export type CanonicalAudioBoundary = BookCastPart & { source: BookCastSource };
export type AudioPlanIdentity = { plan_revision_id: string; manifest_id: string; format: string };
export type AudioJobChapter = BookCastPublication & { chapter_ordinal: number } & (AudioPlanIdentity | {
  plan_revision_id?: never; manifest_id?: never; format?: never;
});
type AudioJobPlanPart = CanonicalAudioBoundary & { skip?: boolean; voice_independent?: boolean };
export type AudioJobPlan = AudioPlanIdentity & { parts: AudioJobPlanPart[] };
export type AudioJobReading = { start: number; marks: Array<{
  start: number; end: number; original: string; pinyin: string[]; replacement: string | null;
}> };
export type AudioJobPlanTarget = { ordinal: number; manifest_id: string };
export type AudioJobAnchor = AudioJobChapter & CanonicalAudioBoundary;
export type AudioJobReplacement = { id: string; previousVoiceId?: string };
export type AudioJobReplacementStart = Required<AudioJobReplacement> & {
  chapter: AudioJobChapter;
  role: string | null;
  anchors: readonly AudioJobAnchor[];
};
export type AudioJobReplacementPublication = AudioJobReplacementStart & { format: string; actualVoiceId: string };
export type AudioJobPlanReplacementStart = {
  id: string;
  jobId: string;
  chapter: AudioJobChapter & AudioPlanIdentity;
  anchors: readonly AudioJobAnchor[];
  previousVoiceId: string;
  role: string | null;
};
export type AudioJobPlanReplacementPublication = AudioJobPlanReplacementStart & { target: AudioPlanIdentity; actualVoiceId: string };
export type AudioJobRenderRequest = {
  anchor: AudioJobAnchor;
  jobId: string;
  workKey: string;
  reading?: AudioJobReading;
  /** Selective regeneration of dialogue that borrows narration must keep its own affinity. */
  voiceIndependent?: true;
  /** Exclude the unavailable voice while writing to an independent v2 staging manifest. */
  excludedVoiceId?: string;
  bookId: string;
  userId: string;
  text: string;
  voiceId: string;
  rate: 1;
  format: string;
  /** Null denotes narration, including dialogue without a distinct cast voice. */
  role: string | null;
  preferredVoiceId?: string;
  keepVoice: boolean;
  /** Stage under this ID. Automatic fallback also excludes the unavailable voice. */
  replacement?: AudioJobReplacement;
  castAssigned: true;
  background: true;
  requireStorage: true;
  signal: AbortSignal;
  /** Check the lease, ACL and publication before any outbound send. */
  beforeAttempt: () => void;
  /** Invoke synchronously before publishing a new shared storage reference. */
  beforeCommit: (actualVoiceId: string) => void;
};

export type AudioJobRenderResult = { actualVoiceId: string; inherited?: boolean };
export type AudioJobOptions = {
  storageEnabled: () => boolean;
  /** Look up stored audio first. Return only after the shared segment is durably available. */
  render: (request: AudioJobRenderRequest) => Promise<AudioJobRenderResult>;
  /** Synchronous, including during job creation. Return a currently usable shared reference. */
  lookupSharedAudio?: (anchor: AudioJobAnchor, format: string) => { inherited?: boolean; voice_independent?: true; role_key?: string | null; actual_voice_id?: string | null } | null | undefined;
  inventory?: AudioInventory;
  /** Publish the canonical chapter manifest when every segment is available. */
  onChapterComplete?: (chapter: AudioJobChapter, anchors: readonly AudioJobAnchor[]) => boolean;
  /** Validate the frozen diff base before sends and cutover. Throw diff_stale on a conflict. */
  assertPlanDiffCurrent?: (jobId: string, diffId: string, chapter: AudioJobChapter) => void;
  /** Verify selected objects and switch the diff target inside the queue transaction. */
  onPlanChapterComplete?: (jobId: string, diffId: string, chapter: AudioJobChapter) => void;
  onPlanDiffDiscard?: (jobId: string, diffId: string) => void;
  /** Synchronously create an independent staging manifest and reuse compatible unselected objects. */
  onPlanReplacementStart?: (replacement: AudioJobPlanReplacementStart) => AudioPlanIdentity;
  /** Synchronously verify staged and reused objects, then switch pointers inside the queue transaction. */
  onPlanReplacementComplete?: (replacement: AudioJobPlanReplacementPublication, user: User) => boolean;
  onPlanReplacementDiscard?: (id: string, target: AudioPlanIdentity) => void;
  /** Read the storage pin, when present, to reconcile with the queue's durable pin. */
  getPublishedChapterVoice?: (chapter: AudioJobChapter, format: string, role: string | null) => string | null | undefined;
  /** Synchronous, inside the queue's SQLite transaction. False rejects staging before any replacement send. */
  onReplacementStart?: (replacement: AudioJobReplacementStart) => boolean;
  /** Synchronous, inside the queue's SQLite transaction. False must leave all published references intact. */
  onReplacementComplete?: (replacement: AudioJobReplacementPublication, user: User) => boolean;
  /** Synchronous, inside the queue's SQLite transaction. Remove only this staging ID's references and reservations. */
  onReplacementDiscard?: (id: string) => void;
  regeneration?: Pick<SharedAudio, 'beginRegeneration' | 'cachedChapterKeys' | 'regenerationVoice'
    | 'commitRegeneration' | 'discardReplacement'>;
  autoStart?: boolean;
};

type JobRow = BookCastSharedToken & {
  id: string;
  book_id: string;
  content_hash: string;
  language: string;
  format: string;
  selection_json: string;
  regeneration_json: string | null;
  diff_id: string | null;
  automatic: number | null;
  inventory_clip_json: string | null;
  workflow_version: number;
  attempt_work_key: string | null;
  dispatch_work_key: string | null;
  chapter_start: number;
  chapter_end: number;
  requested_by: string;
  status: AudioJobStatus;
  error: AudioJobErrorCode | null;
  wait_count: number;
  retry_count: number;
  publication_retry_count: number;
  retry_at: number | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  owner: string | null;
  lease_until: number | null;
  attempt_started: number;
};
type ChapterRow = { ordinal: number; content_hash: string; planned: number; completed: number; key_version: number;
  plan_revision_id: string | null; manifest_id: string | null; format: string | null; target_manifest_id: string | null;
  plan_generation: number | null };
type SegmentRow = CanonicalAudioBoundary & { position: number; voice_independent?: number };
type PlanReplacementRow = ReplacementRow & { base_manifest_id: string; target_manifest_id: string;
  plan_revision_id: string; format: string };
type ReplacementRow = {
  id: string;
  ordinal: number;
  role_key: string;
  previous_voice_id: string;
  actual_voice_id: string | null;
  positions_json: string;
  cursor: number;
  next_position: number | null;
  total_segments: number;
};
type AudioJobCast = Pick<BookCast, 'getSharedPlayback' | 'assertSharedCurrent'
  | 'planSharedChapter' | 'resolveSharedSegment' | 'getAdmin' | 'regenerationMatcher'> & {
  getAudioPlan?: (user: User, bookId: string, token: BookCastSharedToken, ordinal: number, manifestId?: string) => AudioJobPlan | null;
};

const LEASE_MS = 30_000;
const POLL_MS = 1_000;
const MAX_RETRIES = 10;
const MAX_WORKERS = 2;
const RESOURCE_POLL_MS = 30_000;
const LEGACY_WHOLE_BOOK = `regeneration_json IS NULL AND diff_id IS NULL AND json_extract(selection_json, '$.kind') = 'all'`;
const AUDIBLE_TEXT = /[\p{L}\p{N}\p{S}]/u;
const REGENERATION_ROLE = 'regeneration';
const REGENERATION_IN_PROGRESS = `(
  ((j.regeneration_json IS NOT NULL OR j.diff_id IS NOT NULL) AND j.status IN ('queued', 'running', 'waiting', 'paused'))
  OR (j.status = 'failed' AND (j.diff_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM audio_job_replacements WHERE job_id = j.id AND published = 0
  )))
  OR (j.status NOT IN ('ready', 'canceled', 'superseded') AND EXISTS (
    SELECT 1 FROM tts_manifest_replacements WHERE job_id = j.id AND ordinal = c.ordinal AND state = 'staging'
  ))
)`;
const ACTIONS: Record<AudioJobStatus, readonly AudioJobAction[]> = {
  queued: ['pause', 'cancel'], running: ['pause', 'cancel'], paused: ['resume', 'cancel'],
  waiting: ['pause', 'cancel'], failed: ['retry', 'cancel'], ready: [], canceled: [], superseded: [],
};
const NEXT_STATUS = { pause: 'paused', resume: 'queued', cancel: 'canceled', retry: 'queued' } as const;

/** Audio ranges use original UTF-16 coordinates, independently for heading and body. */
export function canonicalBoundaries(text: string, plan: Pick<ReturnType<BookCast['planSharedChapter']>, 'source' | 'parts'>,
  language = 'en'): CanonicalAudioBoundary[] {
  let segmenter: Intl.Segmenter;
  try {
    segmenter = new Intl.Segmenter([language, 'en'], { granularity: 'sentence' });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
  }
  const boundaries: CanonicalAudioBoundary[] = [];
  for (const { start, end, character_id } of plan.parts) {
    let offset = start;
    // Imported chapter text uses line breaks between paragraphs, including EPUB blocks.
    for (const paragraph of text.slice(start, end).split(/(\r\n|[\n\r\u2028\u2029])/u)) {
      if (AUDIBLE_TEXT.test(paragraph)) {
        const sentences = [...segmenter.segment(paragraph)];
        let from = 0;
        for (const [i, { segment, index }] of sentences.entries()) {
          // Foliate joins sentence ranges when a segment ends with an abbreviation.
          if (i + 1 < sentences.length && /(?:^|\s)([A-Z]{1,2}[a-z]{0,5}|[a-z]{1,3})\.\s*$/u.test(segment)) continue;
          const to = index + segment.length;
          const sentence = paragraph.slice(from, to);
          if (AUDIBLE_TEXT.test(sentence)) {
            const start = offset + from + sentence.length - sentence.trimStart().length;
            const end = offset + from + sentence.trimEnd().length;
            boundaries.push({ source: plan.source, start, end, character_id });
          }
          from = to;
        }
      }
      offset += paragraph.length;
    }
  }
  return boundaries;
}

/** Canonical segments in synthesis order for a chapter of the pinned publication. */
export function canonicalChapterBoundaries(cast: Pick<AudioJobCast, 'planSharedChapter' | 'getAudioPlan'>, user: User, bookId: string,
  token: BookCastSharedToken, chapter: Pick<Chapter, 'ordinal' | 'title' | 'text'>, language?: string): CanonicalAudioBoundary[] {
  const plan = cast.getAudioPlan?.(user, bookId, token, chapter.ordinal);
  return plan ? plan.parts.map(({ source, start, end, character_id }) => ({ source, start, end, character_id }))
    : legacyChapterBoundaries(cast, user, bookId, token, chapter, language);
}

function legacyChapterBoundaries(cast: Pick<BookCast, 'planSharedChapter'>, user: User, bookId: string,
  token: BookCastSharedToken, chapter: Pick<Chapter, 'ordinal' | 'title' | 'text'>, language?: string): CanonicalAudioBoundary[] {
  const boundaries: CanonicalAudioBoundary[] = [];
  for (const source of ['heading', 'text'] as const) {
    const text = source === 'heading' ? chapter.title : chapter.text;
    let start = 0;
    while (start < text.length) {
      const plan = cast.planSharedChapter(user, bookId, { ...token, chapter_ordinal: chapter.ordinal, source, start, end: text.length });
      for (const boundary of canonicalBoundaries(text, plan, language)) boundaries.push(boundary);
      if (plan.next_offset === null) break;
      start = plan.next_offset;
    }
  }
  return boundaries;
}

/** Admin queue. Authenticate administrators at the calling boundary for list, get and action. */
export class AudioJobs {
  readonly #db: DatabaseSync;
  readonly #cast: AudioJobCast;
  readonly #options: AudioJobOptions;
  #started = false;
  #closed = false;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #active = new Map<string, { bookId: string; owner: string; controller: AbortController }>();

  constructor(db: DatabaseSync, cast: AudioJobCast, options: AudioJobOptions) {
    this.#db = db;
    this.#cast = cast;
    this.#options = options;
    db.exec(`
      CREATE TABLE IF NOT EXISTS audio_jobs (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_hash TEXT NOT NULL, content_version INTEGER NOT NULL,
        analysis_revision_id TEXT NOT NULL, cast_revision_id TEXT NOT NULL,
        language TEXT NOT NULL, format TEXT NOT NULL, selection_json TEXT NOT NULL,
        chapter_start INTEGER NOT NULL, chapter_end INTEGER NOT NULL, requested_by TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, retry_at INTEGER, wait_count INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0, automatic INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
        owner TEXT, lease_until INTEGER, attempt_started INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS audio_jobs_book ON audio_jobs(book_id, created_at);
      CREATE INDEX IF NOT EXISTS audio_jobs_due ON audio_jobs(status, retry_at);
      DROP INDEX IF EXISTS audio_jobs_worker_slot;
      CREATE UNIQUE INDEX IF NOT EXISTS audio_jobs_book_worker ON audio_jobs(book_id) WHERE owner IS NOT NULL;
      CREATE TABLE IF NOT EXISTS audio_job_inventory_intents (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        paused INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audio_job_chapters (
        job_id TEXT NOT NULL REFERENCES audio_jobs(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, content_hash TEXT NOT NULL,
        planned INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS audio_job_chapters_pending ON audio_job_chapters(job_id, planned DESC, ordinal) WHERE completed = 0;
      CREATE TABLE IF NOT EXISTS audio_job_segments (
        job_id TEXT NOT NULL, ordinal INTEGER NOT NULL, position INTEGER NOT NULL,
        source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, character_id TEXT,
        completed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, ordinal, position),
        FOREIGN KEY (job_id, ordinal) REFERENCES audio_job_chapters(job_id, ordinal) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS audio_job_segments_pending ON audio_job_segments(job_id, ordinal, position) WHERE completed = 0;
      CREATE TABLE IF NOT EXISTS audio_job_voice_pins (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL, format TEXT NOT NULL,
        ordinal INTEGER NOT NULL, role_key TEXT NOT NULL, voice_id TEXT NOT NULL,
        PRIMARY KEY (book_id, content_version, cast_revision_id, format, ordinal, role_key)
      );
      CREATE TABLE IF NOT EXISTS audio_job_replacements (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        book_id TEXT NOT NULL, content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL, format TEXT NOT NULL,
        role_key TEXT NOT NULL, previous_voice_id TEXT NOT NULL, actual_voice_id TEXT,
        positions_json TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 0,
        UNIQUE (book_id, content_version, cast_revision_id, format, ordinal, role_key),
        FOREIGN KEY (job_id, ordinal) REFERENCES audio_job_chapters(job_id, ordinal) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS audio_job_replacement_active ON audio_job_replacements(job_id) WHERE published = 0;
    `);
    withImmediateTransaction(db, () => {
      const columns = db.prepare("SELECT name FROM pragma_table_info('audio_jobs')").all();
      if (!columns.some(({ name }) => name === 'retry_count')) {
        db.exec('ALTER TABLE audio_jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
      }
      if (!columns.some(({ name }) => name === 'automatic')) db.exec('ALTER TABLE audio_jobs ADD COLUMN automatic INTEGER');
      if (!columns.some(({ name }) => name === 'regeneration_json')) db.exec('ALTER TABLE audio_jobs ADD COLUMN regeneration_json TEXT');
      migrateAudioJobPlans(db);
      this.#retireLegacyJobs();
      this.#recoverJobs(Date.now());
    });
    if (options.autoStart !== false) this.startScheduler();
  }

  startScheduler(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#wake();
  }

  abortBook(bookId: string): void {
    for (const [id, active] of this.#active) {
      if (active.bookId === bookId) this.#abort(id);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const id of this.#active.keys()) this.#abort(id);
  }

  #abort(id: string): void {
    const active = this.#active.get(id);
    if (!active) return;
    active.controller.abort();
    this.#active.delete(id);
    try { this.#release(id, active.owner); } catch { /* The lease expires if SQLite is busy. */ }
    this.#wake();
  }

  create(user: User, input: unknown): AudioJobDto {
    return this.#create(user, parseCreate(input));
  }

  queueRegeneration(admin: User, bookId: string, raw: unknown): AudioJobDto {
    const { start, end, character_id, expected_cast_revision_id } = parseRegeneration(raw);
    return this.#create(admin, { book_id: bookId, selection: { kind: 'range', start, end } },
      { regeneration: { character_id, expected_cast_revision_id } });
  }

  /** Register exact staging targets. The caller may already hold the diff confirmation transaction. */
  queuePlanDiff(admin: User, bookId: string, diffId: string, targets: AudioJobPlanTarget[]): AudioJobDto {
    if (!diffId || targets.length === 0 || targets.some(({ ordinal, manifest_id }) => !positiveInteger(ordinal) || !manifest_id)
      || new Set(targets.map(({ ordinal }) => ordinal)).size !== targets.length
      || new Set(targets.map(({ manifest_id }) => manifest_id)).size !== targets.length) {
      throw new AudioJobError('invalid_selection', 400);
    }
    const ordinals = targets.map(({ ordinal }) => ordinal);
    return this.#create(admin, { book_id: bookId, selection: { kind: 'range', start: Math.min(...ordinals), end: Math.max(...ordinals) } },
      { diff: { id: diffId, targets } });
  }

  /** Register demand for the publication. The inventory scheduler chooses the chapter at claim time. */
  ensureAutomatic(admin: User, bookId: string): void {
    const inventory = this.#options.inventory;
    if (!inventory) return;
    const register = () => {
      const user = this.#admin(admin.id);
      const token = this.#cast.getSharedPlayback(user, bookId);
      const chapterEnd = this.#db.prepare('SELECT max(ordinal) AS ordinal FROM chapters WHERE book_id = ?').get(bookId)?.ordinal;
      if (typeof chapterEnd !== 'number') return;
      inventory.register({ book_id: bookId, ...token, requested_by: user.id, chapter_end: chapterEnd });
      const intent = this.#db.prepare('SELECT paused FROM audio_job_inventory_intents WHERE book_id = ?').get(bookId);
      if (intent) inventory.setPaused(bookId, Boolean(intent.paused));
    };
    if (this.#db.isTransaction) register();
    else withImmediateTransaction(this.#db, register);
    this.#wake();
  }

  setInventoryPaused(bookId: string, paused: boolean): void {
    const change = () => {
      this.#db.prepare(`INSERT INTO audio_job_inventory_intents (book_id, paused) VALUES (?, ?)
        ON CONFLICT(book_id) DO UPDATE SET paused = excluded.paused`).run(bookId, Number(paused));
      this.#options.inventory?.setPaused(bookId, paused);
      this.#db.prepare(`UPDATE audio_jobs SET status = CASE WHEN ? THEN 'paused'
          WHEN owner IS NOT NULL THEN 'running' WHEN retry_at IS NOT NULL THEN 'waiting' ELSE 'queued' END,
        updated_at = ? WHERE book_id = ? AND automatic = 1 AND NOT (${LEGACY_WHOLE_BOOK})
        AND (CASE WHEN ? THEN status IN ('queued', 'running', 'waiting') ELSE status = 'paused' END)`)
        .run(Number(paused), new Date().toISOString(), bookId, Number(paused));
    };
    if (this.#db.isTransaction) change();
    else withImmediateTransaction(this.#db, change);
    this.#wake();
  }

  #create(user: User, { book_id, selection, format = DEFAULT_FORMAT }: AudioJobCreate,
    { automatic = false, clip, regeneration, diff }: {
      automatic?: boolean;
      clip?: InventoryClipTarget;
      diff?: { id: string; targets: AudioJobPlanTarget[] };
      regeneration?: Pick<AudioJobRegeneration, 'character_id' | 'expected_cast_revision_id'>;
    } = {}): AudioJobDto {
    const create = () => {
      const admin = this.#admin(user.id);
      const existingDiff = diff && this.#db.prepare('SELECT * FROM audio_jobs WHERE diff_id = ?').get(diff.id) as JobRow | undefined;
      if (existingDiff) {
        if (existingDiff.book_id !== book_id || existingDiff.requested_by !== admin.id) throw new AudioJobError('diff_stale');
        return this.#dto(existingDiff);
      }
      this.#assertStorage();
      const workflow = this.#cast.getAudioPlan ? 2 : 1;
      if (diff && (workflow !== 2 || !this.#options.onPlanChapterComplete)) throw new AudioJobError('storage_disabled', 503);
      const token = this.#cast.getSharedPlayback(admin, book_id);
      const selectionJson = JSON.stringify(selection);
      if (regeneration) {
        this.#regenerationStore();
        if (token.cast_revision_id !== regeneration.expected_cast_revision_id) throw new BookCastError('cast_changed');
        const character = regeneration.character_id;
        if (typeof character === 'string' && !this.#cast.getAdmin(book_id).characters.some(({ id }) => id === character)) {
          throw new BookCastError('invalid_character', 400);
        }
      }
      const book = getAdminBook(this.#db, book_id)!;
      const { start: first, end: last } = selection;
      const chapterExists = this.#db.prepare('SELECT 1 FROM chapters WHERE book_id = ? AND ordinal = ?');
      if (!chapterExists.get(book_id, first) || !chapterExists.get(book_id, last)) throw new AudioJobError('invalid_selection', 400);
      if (regeneration) this.#assertRegenerationRange({ book_id, ...token }, first, last);
      for (const { ordinal } of diff?.targets ?? []) {
        if (!chapterExists.get(book_id, ordinal)) throw new AudioJobError('invalid_selection', 400);
        this.#assertRegenerationRange({ book_id, ...token }, ordinal, ordinal);
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      this.#db.prepare(`INSERT INTO audio_jobs (id, book_id, content_hash, content_version, analysis_revision_id,
        cast_revision_id, language, format, selection_json, chapter_start, chapter_end, requested_by, automatic,
        regeneration_json, status, created_at, updated_at, diff_id, workflow_version, inventory_clip_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`)
        .run(id, book_id, book.contentHash, token.content_version, token.analysis_revision_id, token.cast_revision_id,
          book.language, format, selectionJson, first, last, admin.id, Number(automatic),
          regeneration ? JSON.stringify({ character_id: regeneration.character_id }) : null, now, now, diff?.id ?? null, workflow,
          clip ? JSON.stringify(clip) : null);
      if (diff) {
        this.#db.prepare(`INSERT INTO audio_job_chapters (job_id, ordinal, content_hash, target_manifest_id)
          SELECT ?, c.ordinal, c.content_hash, json_extract(t.value, '$.manifest_id') FROM chapters c JOIN json_each(?) t
            ON c.ordinal = json_extract(t.value, '$.ordinal') WHERE c.book_id = ?`)
          .run(id, JSON.stringify(diff.targets), book_id);
      } else {
        this.#db.prepare(`INSERT INTO audio_job_chapters (job_id, ordinal, content_hash)
          SELECT ?, ordinal, content_hash FROM chapters WHERE book_id = ? AND ordinal BETWEEN ? AND ?`).run(id, book_id, first, last);
      }
      return this.#dto(this.#row(id)!);
    };
    const job = this.#db.isTransaction ? create() : withImmediateTransaction(this.#db, create);
    this.#wake();
    return job;
  }

  #regenerationStore(): NonNullable<AudioJobOptions['regeneration']> {
    if (!this.#options.regeneration) throw new AudioJobError('storage_disabled', 503);
    return this.#options.regeneration;
  }

  #assertRegenerationRange(publication: BookCastPublication, first: number, last: number, exceptId = ''): void {
    const { book_id, content_version, analysis_revision_id, cast_revision_id } = publication;
    if (this.#db.prepare(`SELECT 1 FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id = j.id
      WHERE j.book_id = ? AND j.content_version = ? AND j.analysis_revision_id = ? AND j.cast_revision_id = ?
        AND c.ordinal BETWEEN ? AND ? AND c.completed = 0 AND j.id <> ? AND ${REGENERATION_IN_PROGRESS}
      LIMIT 1`).get(book_id, content_version, analysis_revision_id, cast_revision_id, first, last, exceptId)) {
      throw new AudioJobError('regeneration_overlap');
    }
  }

  #retireLegacyJobs(): void {
    const now = new Date().toISOString();
    this.#db.exec(`INSERT OR IGNORE INTO audio_job_inventory_intents (book_id, paused)
      SELECT book_id, 1 FROM audio_jobs j WHERE ${LEGACY_WHOLE_BOOK} AND status IN ('paused', 'canceled')
        AND j.rowid = (SELECT max(prior.rowid) FROM audio_jobs prior WHERE prior.book_id = j.book_id AND ${LEGACY_WHOLE_BOOK})`);
    const retired = this.#db.prepare(`UPDATE audio_jobs SET
      status = CASE WHEN status IN ('paused', 'canceled', 'ready') THEN status ELSE 'superseded' END,
      error = CASE WHEN status IN ('paused', 'canceled', 'ready') THEN error ELSE 'inventory_obsolete' END,
      updated_at = ?, finished_at = CASE WHEN status IN ('paused', 'canceled', 'ready') THEN finished_at ELSE coalesce(finished_at, ?) END,
      retry_at = NULL, owner = NULL, lease_until = NULL WHERE ${LEGACY_WHOLE_BOOK}
      AND (status NOT IN ('superseded', 'paused', 'canceled', 'ready') OR owner IS NOT NULL OR retry_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM audio_job_replacements WHERE job_id = audio_jobs.id AND published = 0)
        OR EXISTS (SELECT 1 FROM tts_manifest_replacements WHERE job_id = audio_jobs.id AND state = 'staging'))
      RETURNING id`).all(now, now);
    // Discard only staging owned by retired tasks. Published references and history remain available.
    for (const { id } of retired) this.#discardStaging(this.#row(String(id))!);
  }

  list({ book_id }: { book_id?: string } = {}): AudioJobDto[] {
    const rows = book_id === undefined
      ? this.#db.prepare('SELECT * FROM audio_jobs ORDER BY rowid DESC').all()
      : this.#db.prepare('SELECT * FROM audio_jobs WHERE book_id = ? ORDER BY rowid DESC').all(book_id);
    return (rows as JobRow[]).map((row) => this.#dto(row));
  }

  get(id: string): AudioJobDto | null {
    const row = this.#row(id);
    return row ? this.#dto(row) : null;
  }

  action(id: string, action: AudioJobAction): AudioJobDto {
    const change = () => {
      const job = this.#row(id);
      if (!job) throw new AudioJobError('audio_job_not_found', 404);
      if ((action === 'retry' || action === 'resume') && job.diff_id && job.error === 'diff_stale') {
        throw new AudioJobError('diff_stale');
      }
      if (!jobActions(job).includes(action)) throw new AudioJobError('invalid_audio_job_action');
      if (action === 'resume' || action === 'retry') this.#assertStorage();
      if ((job.regeneration_json || job.diff_id) && (action === 'resume' || action === 'retry')) {
        this.#assertCurrent(job);
        for (const { ordinal } of this.#db.prepare('SELECT ordinal FROM audio_job_chapters WHERE job_id = ? AND completed = 0').all(id)) {
          this.#assertRegenerationRange(job, Number(ordinal), Number(ordinal), id);
        }
      }
      if (action === 'retry' && job.error === 'voice_replacement_expired') {
        if (job.regeneration_json) {
          const replacement = this.#replacement(id);
          if (replacement) this.#resetRegeneration(job, replacement);
        } else if (this.#planReplacement(id)) this.#restartPlanReplacement(job);
        else this.#restartReplacement(job);
      }
      const status = action === 'resume' && job.retry_at !== null ? 'waiting'
        : action === 'resume' && job.owner ? 'running' : NEXT_STATUS[action];
      const preserveWait = (action === 'pause' || action === 'resume') && job.retry_at !== null;
      const reset = Number(action === 'retry');
      const now = new Date().toISOString();
      this.#db.prepare(`UPDATE audio_jobs SET status = ?, updated_at = ?, finished_at = ?, error = ?, retry_at = ?,
        wait_count = CASE WHEN ? THEN 0 ELSE wait_count END, retry_count = CASE WHEN ? THEN 0 ELSE retry_count END,
        publication_retry_count = CASE WHEN ? THEN 0 ELSE publication_retry_count END,
        attempt_started = CASE WHEN ? THEN 0 ELSE attempt_started END,
        attempt_work_key = CASE WHEN ? THEN NULL ELSE attempt_work_key END WHERE id = ?`)
        .run(status, now, status === 'canceled' ? now : null, preserveWait ? job.error : null, preserveWait ? job.retry_at : null,
          reset, reset, reset, reset, reset, id);
      if (action === 'cancel') {
        this.#discardStaging(job);
        this.#db.prepare('UPDATE audio_jobs SET owner = NULL, lease_until = NULL WHERE id = ?').run(id);
      }
      if (job.automatic && (action === 'pause' || action === 'resume' || action === 'cancel')) {
        this.setInventoryPaused(job.book_id, action !== 'resume');
      }
      return this.#dto(this.#row(id)!);
    };
    const result = this.#db.isTransaction ? change() : withImmediateTransaction(this.#db, change);
    if (action === 'cancel') this.#abort(id);
    this.#wake();
    return result;
  }

  /** Available to in-process shared playback integrations as a chapter-wide voice affinity. */
  getChapterVoicePin(anchor: AudioJobChapter, format: string, role: string | null): string | undefined {
    const published = this.#options.getPublishedChapterVoice?.(anchor, format, role);
    if (published != null) return published;
    if (anchor.manifest_id) {
      return this.#db.prepare('SELECT voice_id FROM tts_manifest_pins WHERE manifest_id = ? AND role_key = ?')
        .get(anchor.manifest_id, JSON.stringify(role))?.voice_id as string | undefined;
    }
    if (published === null) return;
    const row = this.#db.prepare(`SELECT voice_id FROM audio_job_voice_pins WHERE book_id = ? AND content_version = ?
      AND cast_revision_id = ? AND format = ? AND ordinal = ? AND role_key = ?`)
      .get(anchor.book_id, anchor.content_version, anchor.cast_revision_id, format, anchor.chapter_ordinal, JSON.stringify(role));
    return row?.voice_id as string | undefined;
  }

  #setVoicePin(chapter: AudioJobChapter, format: string, role: string | null, voiceId: string): void {
    if (chapter.manifest_id) {
      this.#db.prepare(`INSERT INTO tts_manifest_pins (manifest_id, role_key, voice_id) VALUES (?, ?, ?)
        ON CONFLICT DO UPDATE SET voice_id = excluded.voice_id`).run(chapter.manifest_id, JSON.stringify(role), voiceId);
      return;
    }
    this.#db.prepare(`INSERT INTO audio_job_voice_pins (book_id, content_version, cast_revision_id, format, ordinal, role_key, voice_id)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET voice_id = excluded.voice_id`)
      .run(chapter.book_id, chapter.content_version, chapter.cast_revision_id, format, chapter.chapter_ordinal,
        JSON.stringify(role), voiceId);
  }

  #replacement(id: string): ReplacementRow | undefined {
    return this.#db.prepare(`SELECT *, json_extract(positions_json, '$[' || cursor || ']') AS next_position,
      json_array_length(positions_json) AS total_segments FROM audio_job_replacements WHERE job_id = ? AND published = 0`)
      .get(id) as ReplacementRow | undefined;
  }

  #planReplacement(jobId: string): PlanReplacementRow | undefined {
    return this.#db.prepare(`SELECT *, json_extract(positions_json, '$[' || cursor || ']') AS next_position,
      json_array_length(positions_json) AS total_segments FROM tts_manifest_replacements WHERE job_id = ? AND state = 'staging'`)
      .get(jobId) as PlanReplacementRow | undefined;
  }

  #discardStaging(job: JobRow): void {
    this.#discardReplacement(job.id);
    const stage = this.#planReplacement(job.id);
    if (stage) {
      this.#options.onPlanReplacementDiscard?.(stage.id, planReplacementTarget(stage));
      this.#db.prepare("UPDATE tts_manifest_replacements SET state = 'discarded' WHERE id = ?").run(stage.id);
    }
    if (job.diff_id) this.#options.onPlanDiffDiscard?.(job.id, job.diff_id);
  }

  #discardReplacement(jobId: string): void {
    const replacement = this.#replacement(jobId);
    if (!replacement) return;
    if (replacement.role_key === REGENERATION_ROLE) this.#regenerationStore().discardReplacement(replacement.id);
    else {
      if (!this.#options.onReplacementDiscard) throw new AudioJobError('storage_disabled');
      this.#options.onReplacementDiscard(replacement.id);
    }
    this.#db.prepare('DELETE FROM audio_job_replacements WHERE id = ?').run(replacement.id);
  }

  #row(id: string): JobRow | undefined {
    return this.#db.prepare('SELECT * FROM audio_jobs WHERE id = ?').get(id) as JobRow | undefined;
  }

  #dto(row: JobRow): AudioJobDto {
    const { id, book_id, content_version, analysis_revision_id, cast_revision_id, format, chapter_start, chapter_end,
      status, error, retry_at, created_at, updated_at, finished_at } = row;
    const retry_count = Math.max(row.retry_count, row.publication_retry_count);
    const chapters = this.#db.prepare(`SELECT count(*) AS chapters_total, coalesce(sum(planned), 0) AS chapters_planned,
      coalesce(sum(completed), 0) AS chapters_completed, coalesce(min(ordinal) FILTER (WHERE completed = 0 AND planned = 1),
        min(ordinal) FILTER (WHERE completed = 0)) AS current_chapter_ordinal
      FROM audio_job_chapters WHERE job_id = ?`).get(id) as Pick<AudioJobDto['progress'], 'chapters_total' | 'chapters_planned'
        | 'chapters_completed' | 'current_chapter_ordinal'>;
    const segments = this.#db.prepare(`SELECT count(*) AS segments_total, coalesce(sum(completed), 0) AS segments_completed
      FROM audio_job_segments WHERE job_id = ?`).get(id) as Pick<AudioJobDto['progress'], 'segments_total' | 'segments_completed'>;
    const replacement = this.#replacement(id) ?? this.#planReplacement(id);
    const dispatchCount = row.dispatch_work_key &&
      this.#db.prepare("SELECT 1 FROM pragma_table_info('managed_tts_attempts') WHERE name = 'job_id'").get()
      ? Number(this.#db.prepare(`SELECT count(*) AS count FROM managed_tts_attempts
        WHERE book_id = ? AND job_id = ? AND work_key = ? AND dispatched_at IS NOT NULL`)
        .get(book_id, id, row.dispatch_work_key)?.count ?? 0) : 0;
    if (error === 'chapter_analysis_pending' || error === 'chapter_cast_pending' || (row.inventory_clip_json && status === 'ready')) {
      chapters.current_chapter_ordinal = null;
    }
    return { id, book_id, content_version, analysis_revision_id, cast_revision_id, format, chapter_start, chapter_end,
      selection: JSON.parse(row.selection_json) as AudioJobSelection, status, error, retry_at: retry_at === null ? null : new Date(retry_at).toISOString(),
      ...(row.regeneration_json && { regeneration: JSON.parse(row.regeneration_json) as AudioJobDto['regeneration'] }),
      ...(row.diff_id && { diff_id: row.diff_id }),
      ...(retry_count > 0 && { retry_count, max_retries: MAX_RETRIES }),
      ...(dispatchCount > 0 && { dispatch_count: dispatchCount, max_dispatches_per_segment: MAX_DISPATCHES_PER_TARGET }),
      created_at, updated_at, finished_at,
      actions: jobActions(row),
      progress: { ...chapters, ...segments },
      ...(replacement && { replacement: { chapter_ordinal: replacement.ordinal, completed_segments: replacement.cursor,
        total_segments: replacement.total_segments } }),
    };
  }

  #admin(userId: string): User {
    const user = findUserById(this.#db, userId);
    if (user?.role !== 'admin' || user.disabled) throw new AudioJobError('admin_required', 403);
    return user;
  }

  #assertStorage(): void {
    if (!this.#options.storageEnabled()) throw new AudioJobError('storage_disabled', 503);
  }

  #wake(delay = 0): void {
    if (!this.#started || this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#tick(), delay);
    this.#timer.unref();
  }

  #recoverJobs(now: number): void {
    const updatedAt = new Date(now).toISOString();
    this.#db.prepare(`UPDATE audio_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
      owner = NULL, lease_until = NULL, updated_at = ? WHERE lease_until <= ?`).run(updatedAt, now);
    // A retry scheduled by an older version (or before a restart) must not resend a segment whose
    // latest attempt is already recorded uncertain: that send may already have been charged.
    // Fail it for an explicit manual retry instead. A manually retried job is queued with no
    // retry_at, so it is not caught here.
    for (const row of this.#db.prepare(`SELECT * FROM audio_jobs
      WHERE (status = 'waiting' OR (status = 'paused' AND retry_at IS NOT NULL))
        AND dispatch_work_key IS NOT NULL AND NOT (${LEGACY_WHOLE_BOOK})`).all() as JobRow[]) {
      const code = this.#uncertainAttemptError({ ...row, attempt_work_key: null });
      if (!code) continue;
      this.#db.prepare('UPDATE audio_jobs SET attempt_started = 0, attempt_work_key = NULL WHERE id = ?').run(row.id);
      this.#finish(row.id, 'failed', code);
    }
    this.#db.prepare(`UPDATE audio_jobs SET status = 'queued', error = NULL, retry_at = NULL, finished_at = NULL,
      attempt_started = 1, updated_at = ? WHERE owner IS NULL AND status = 'failed' AND NOT (${LEGACY_WHOLE_BOOK})
      AND coalesce(automatic, 0) = 0 AND error IN ('reconciliation_required', 'redispatch_required')`).run(updatedAt);
  }

  /** Error code when this job's latest attempt for its in-flight segment is recorded uncertain. */
  #uncertainAttemptError(job: Pick<JobRow, 'id' | 'attempt_work_key' | 'dispatch_work_key'>): AudioJobErrorCode | null {
    const workKey = job.attempt_work_key ?? job.dispatch_work_key;
    if (!workKey || !audioTableExists(this.#db, 'managed_tts_attempts')) return null;
    const columns = new Set(this.#db.prepare("SELECT name FROM pragma_table_info('managed_tts_attempts')").all()
      .map(({ name }) => String(name)));
    if (!columns.has('job_id') || !columns.has('work_key')) return null;
    const attempt = this.#db.prepare(`SELECT status, error FROM managed_tts_attempts
      WHERE job_id = ? AND work_key = ? ORDER BY rowid DESC LIMIT 1`).get(job.id, workKey) as
      { status: string; error: string | null } | undefined;
    if (attempt?.status !== 'uncertain') return null;
    const failures: readonly string[] = ['rate_limit', 'quota', 'auth', 'unavailable', 'timeout', 'invalid_output',
      'pronunciation_unsupported', 'invalid_input', 'invalid_request', 'voice_unavailable', 'model_unavailable'];
    return attempt.error && failures.includes(attempt.error) ? attempt.error as TtsFailure : 'attempt_interrupted';
  }

  #claim(): JobRow | undefined {
    return withImmediateTransaction(this.#db, () => {
      const now = Date.now();
      if (audioTableExists(this.#db, 'managed_tts_attempts') &&
        this.#db.prepare("SELECT 1 FROM pragma_table_info('managed_tts_attempts') WHERE name = 'work_key'").get()) {
        recoverTtsPlanWork(this.#db, now);
      }
      this.#recoverJobs(now);
      const slots = this.#db.prepare('SELECT count(*) AS count FROM audio_jobs WHERE owner IS NOT NULL').get();
      if (Number(slots?.count) >= MAX_WORKERS) return;
      const manual = this.#db.prepare(`SELECT id FROM audio_jobs j WHERE coalesce(automatic, 0) = 0
        AND NOT (${LEGACY_WHOLE_BOOK}) AND (status = 'queued' OR (status = 'waiting' AND retry_at <= ?))
        AND NOT EXISTS (SELECT 1 FROM audio_jobs held WHERE held.book_id = j.book_id AND held.owner IS NOT NULL)
        ORDER BY updated_at, rowid LIMIT 1`).get(now) as { id: string } | undefined;
      const id = manual?.id ?? this.#claimInventory(now);
      if (!id) return;
      this.#db.prepare(`UPDATE audio_jobs SET status = 'running', owner = ?, lease_until = ?,
        error = NULL, retry_at = NULL, finished_at = NULL, updated_at = ? WHERE id = ?`)
        .run(randomUUID(), now + LEASE_MS, new Date(now).toISOString(), id);
      return this.#row(id);
    });
  }

  #claimInventory(now: number): string | undefined {
    const inventory = this.#options.inventory;
    if (!inventory) return;
    for (const row of this.#db.prepare(`SELECT * FROM audio_jobs WHERE automatic = 1 AND owner IS NULL
      AND status IN ('queued', 'waiting') AND NOT (${LEGACY_WHOLE_BOOK})`).all() as JobRow[]) {
      if (!this.#isCurrentInventoryJob(row) || !this.#inventoryManifestCurrent(row) || !this.#wanted(row)) this.#obsolete(row);
    }
    if (!this.#options.storageEnabled()) return;
    const target = inventory.next();
    if (!target) return;
    const { book_id, content_version, cast_revision_id, requested_by, ordinal, clip } = target;
    if (this.#db.prepare('SELECT 1 FROM audio_jobs WHERE book_id = ? AND owner IS NOT NULL').get(book_id)) return;
    const prior = this.#db.prepare(`SELECT * FROM audio_jobs WHERE automatic = 1 AND book_id = ?
      AND content_version = ? AND cast_revision_id = ? AND chapter_start = ? AND chapter_end = ?
      AND inventory_clip_json IS ? AND NOT (${LEGACY_WHOLE_BOOK}) ORDER BY rowid DESC LIMIT 1`)
      .get(book_id, content_version, cast_revision_id, ordinal, ordinal, clip ? JSON.stringify(clip) : null) as JobRow | undefined;
    if (prior?.status === 'paused') return;
    const reusable = prior && ['queued', 'waiting', 'superseded'].includes(prior.status) && this.#inventoryManifestCurrent(prior);
    if (reusable && (prior.retry_at ?? 0) > now) {
      this.#db.prepare("UPDATE audio_jobs SET status = 'waiting' WHERE id = ?").run(prior.id);
      return;
    }
    try {
      const admin = this.#admin(requested_by);
      const token = this.#cast.getSharedPlayback(admin, book_id);
      if (token.content_version !== content_version || token.cast_revision_id !== cast_revision_id) {
        inventory.finish(book_id, ordinal, 'obsolete', clip);
        return;
      }
      // Selection already reconciled recorded failures with the current manifest and physical inventory.
      if (reusable) return prior.id;
      return this.#create(admin, { book_id, selection: { kind: 'range', start: ordinal, end: ordinal } }, { automatic: true, clip }).id;
    } catch (error) {
      if (!(error instanceof AudioJobError || error instanceof BookCastError)) throw error;
      inventory.finish(book_id, ordinal, 'failed', clip);
    }
  }

  async #tick(): Promise<void> {
    let job: JobRow | undefined;
    try { job = this.#claim(); } catch { /* Try again after giving other SQLite writers time. */ }
    if (!job) {
      this.#wake(POLL_MS);
      return;
    }
    const { id, owner } = job;
    if (!owner) return;
    const controller = new AbortController();
    this.#active.set(id, { bookId: job.book_id, controller, owner });
    this.#wake();
    const inventory = job.automatic && !job.inventory_clip_json ? this.#options.inventory : undefined;
    let initialClip: ReturnType<AudioInventory['playingClip']>;
    const shouldYield = (jumpOnly: boolean) => {
      if (!inventory) return false;
      const clip = inventory.playingClip(job.book_id);
      return clip && (clip.ordinal !== initialClip?.ordinal || (!jumpOnly && clip.clip_json !== initialClip.clip_json)) &&
        inventory.hasClipGap(job.book_id);
    };
    const yieldChapter = () => {
      this.#release(id, owner);
      inventory?.finish(job.book_id, job.chapter_start, 'obsolete');
    };
    const heartbeat = setInterval(() => {
      try {
        const now = Date.now();
        const renewed = this.#db.prepare(`UPDATE audio_jobs SET lease_until = ?
          WHERE id = ? AND owner = ? AND lease_until > ? AND status IN ('running', 'paused')`)
          .run(now + LEASE_MS, id, owner, now);
        if (!renewed.changes) controller.abort();
        else if (job.automatic) {
          const released = withImmediateTransaction(this.#db, () => {
            const current = this.#row(id);
            if (current?.owner !== owner || current.status !== 'running') return false;
            if (!this.#wanted(current, Boolean(current.attempt_started))) this.#obsolete(current);
            else if (shouldYield(true)) yieldChapter();
            else return false;
            return true;
          });
          if (released) {
            controller.abort();
            this.#wake();
          }
        }
      } catch { controller.abort(); }
    }, POLL_MS);
    heartbeat.unref();
    try {
      initialClip = inventory?.playingClip(job.book_id);
      const ordinal = this.#pickChapter(job, controller.signal);
      if (ordinal === undefined) return;
      while (this.#row(id)?.status === 'running' && !this.#chapterRow(id, ordinal).completed) {
        if (shouldYield(false)) {
          withImmediateTransaction(this.#db, yieldChapter);
          break;
        }
        await this.#runSegment(this.#leased(id), ordinal, controller.signal);
        await new Promise<void>((resolve) => setImmediate(resolve));
        controller.signal.throwIfAborted();
      }
    } catch (error) {
      if (!this.#closed && !controller.signal.aborted) {
        try { this.#fail(id, error); } catch { /* The in-flight marker survives until recovery. */ }
      }
    } finally {
      clearInterval(heartbeat);
      if (!this.#closed) {
        try { this.#release(id, owner); } catch { /* The lease expires if SQLite is busy. */ }
      }
      if (this.#active.get(id)?.owner === owner) this.#active.delete(id);
      this.#wake();
    }
  }

  #release(id: string, owner: string): void {
    this.#db.prepare(`UPDATE audio_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
      owner = NULL, lease_until = NULL WHERE id = ? AND owner = ?`).run(id, owner);
  }

  #leased(id: string): JobRow {
    const row = this.#row(id);
    if (!row?.owner || row.owner !== this.#active.get(id)?.owner || row.lease_until === null || row.lease_until <= Date.now()) {
      throw new AudioJobError('audio_job_inactive');
    }
    return row;
  }

  #guard(job: JobRow, signal: AbortSignal, chapter_ordinal?: number, inFlight = false): User {
    signal.throwIfAborted();
    const current = this.#leased(job.id);
    if (current.status !== 'running' && current.status !== 'paused') {
      throw new AudioJobError('audio_job_inactive');
    }
    if (!this.#options.storageEnabled()) {
      if (job.automatic) throw new AudioJobWait('no_candidate');
      throw new AudioJobError('storage_disabled', 503);
    }
    if (chapter_ordinal !== undefined) {
      const row = this.#chapterRow(job.id, chapter_ordinal);
      if (this.#db.prepare('SELECT content_hash FROM chapters WHERE book_id = ? AND ordinal = ?')
        .get(job.book_id, chapter_ordinal)?.content_hash !== row.content_hash) throw new BookCastError('content_changed');
    }
    const admin = this.#assertCurrent(job, chapter_ordinal);
    if (job.automatic && chapter_ordinal !== undefined && current.status === 'running'
      && !this.#wanted(job, inFlight)) throw new AudioJobError('inventory_obsolete');
    return admin;
  }

  #assertCurrent(job: JobRow, chapter_ordinal?: number): User {
    const admin = this.#admin(job.requested_by);
    this.#cast.assertSharedCurrent(admin, job.book_id, { ...job, chapter_ordinal });
    if (getBookContentIdentity(this.#db, job.book_id)?.content_hash !== job.content_hash) throw new BookCastError('content_changed');
    return admin;
  }

  #pickChapter(job: JobRow, signal: AbortSignal): number | undefined {
    return withImmediateTransaction(this.#db, () => {
      const admin = this.#guard(job, signal);
      const stage = this.#planReplacement(job.id) ?? this.#replacement(job.id);
      if (stage) return stage.ordinal;
      const pending = this.#db.prepare(`SELECT ordinal FROM audio_job_chapters
        WHERE job_id = ? AND completed = 0 ORDER BY planned DESC, ordinal`);
      let reason: AudioJobErrorCode | undefined;
      for (const { ordinal } of pending.iterate(job.id) as Iterable<{ ordinal: number }>) {
        if (!job.diff_id && !job.regeneration_json && !job.attempt_started && this.#regenerationOverlaps(job, ordinal)) {
          reason ??= 'regeneration_overlap';
          continue;
        }
        try {
          this.#cast.assertSharedCurrent(admin, job.book_id, { ...job, chapter_ordinal: ordinal });
          return ordinal;
        } catch (error) {
          if (!(error instanceof BookCastError) || !['chapter_analysis_pending', 'chapter_cast_pending'].includes(error.code)) throw error;
          if (job.attempt_started) throw new AudioJobError('attempt_interrupted');
          reason ??= error.code;
        }
      }
      if (reason) this.#retryFailure(job, reason, { code: reason, kind: 'wait' });
      else this.#finish(job.id, 'ready');
    });
  }

  #nextSegment(job: JobRow, ordinal: number, signal: AbortSignal): {
    ordinal: number; segment: SegmentRow | undefined; replacement?: ReplacementRow; planReplacement?: PlanReplacementRow;
  } | undefined {
    const picked = withImmediateTransaction(this.#db, () => {
      const admin = this.#guard(job, signal);
      const planReplacement = this.#planReplacement(job.id);
      const replacement = planReplacement ?? this.#replacement(job.id);
      if (replacement) {
        const { ordinal, next_position } = replacement;
        if (next_position === null) return { ordinal, segment: undefined, replacement, planReplacement };
        const segment = this.#db.prepare(`SELECT position, source, start, end, character_id
          FROM audio_job_segments WHERE job_id = ? AND ordinal = ? AND position = ?`)
          .get(job.id, ordinal, next_position) as SegmentRow | undefined;
        if (!segment) throw new BookCastError('invalid_anchor');
        return { ordinal, segment, replacement, planReplacement };
      }
      return { row: this.#chapterRow(job.id, ordinal), admin };
    });
    if (!picked) return;
    if (!('row' in picked)) return picked;
    if (!picked.row) return;
    const { row, admin } = picked;
    if (row.planned && !job.regeneration_json && (job.diff_id || this.#manifestCurrent(job, this.#boundChapter(job, ordinal), false))) {
      return withImmediateTransaction(this.#db, () => {
        this.#guard(job, signal, ordinal);
        if (this.#leased(job.id).status !== 'running') return;
        this.#guardManifest(job, this.#boundChapter(job, ordinal));
        return { ordinal, segment: this.#pendingSegment(job.id, ordinal) };
      });
    }
    const source = getChapter(this.#db, job.book_id, ordinal);
    if (source?.contentHash !== row.content_hash) throw new BookCastError('content_changed');
    // A plan lookup can compile and persist a new plan. Do this outside the worker-selection transaction.
    const clip = inventoryClip(job);
    const plan = this.#cast.getAudioPlan?.(admin, job.book_id, job, ordinal, row.target_manifest_id ?? clip?.manifest_id) ?? null;
    if (clip && (plan?.manifest_id !== clip.manifest_id || !plan.parts[clip.position])) throw new AudioJobError('inventory_obsolete');
    if ((row.target_manifest_id && plan?.manifest_id !== row.target_manifest_id) || (job.diff_id && !plan)) {
      throw new AudioJobError('diff_stale');
    }
    if (plan && job.regeneration_json) throw new AudioJobError('diff_stale');
    if (plan && (!plan.plan_revision_id || !plan.manifest_id || plan.format !== job.format)) throw new AudioJobError('plan_changed');
    const mustPlan = !row.planned || (row.manifest_id ?? null) !== (plan?.manifest_id ?? null)
      || Boolean(plan && row.plan_generation !== this.#planGeneration(job, ordinal));
    if (mustPlan && row.planned && (job.diff_id || job.attempt_started)) throw new AudioJobError('plan_changed');
    const boundaries = mustPlan && !plan ? legacyChapterBoundaries(this.#cast, admin, job.book_id, job, source, job.language) : [];
    const chapter = jobChapter(job, ordinal);
    const regeneration = job.regeneration_json ? this.#regenerationBoundaries(admin, job, chapter, boundaries) : undefined;
    return withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      this.#guardManifest(job, plan ? { ...chapter, ...planIdentity(plan) } : chapter, Boolean(job.diff_id), !mustPlan);
      if (!job.diff_id && !job.regeneration_json && !job.attempt_started && this.#regenerationOverlaps(job, ordinal)) {
        throw new AudioJobWait('capacity');
      }
      if (regeneration) {
        this.#planRegeneration(job, ordinal, regeneration);
        return;
      }
      if (mustPlan) {
        this.#db.prepare('DELETE FROM audio_job_segments WHERE job_id = ? AND ordinal = ?').run(job.id, ordinal);
        this.#writeChapterPlan(job, ordinal, plan?.parts ?? boundaries, plan);
      } else if (plan && row.plan_revision_id !== plan.plan_revision_id) throw new AudioJobError('plan_changed');
      return { ordinal, segment: this.#pendingSegment(job.id, ordinal) };
    });
  }

  #pendingSegment(jobId: string, ordinal: number): SegmentRow | undefined {
    return this.#db.prepare(`SELECT position, source, start, end, character_id, voice_independent FROM audio_job_segments
      WHERE job_id = ? AND ordinal = ? AND completed = 0 ORDER BY position LIMIT 1`).get(jobId, ordinal) as SegmentRow | undefined;
  }

  #regenerationOverlaps(job: JobRow, ordinal: number): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id = j.id
      WHERE j.book_id = ? AND j.content_version = ? AND j.analysis_revision_id = ? AND j.cast_revision_id = ?
        AND j.id <> ? AND c.ordinal = ? AND c.completed = 0 AND ${REGENERATION_IN_PROGRESS} LIMIT 1`)
      .get(job.book_id, job.content_version, job.analysis_revision_id, job.cast_revision_id, job.id, ordinal));
  }

  #writeChapterPlan(job: JobRow, ordinal: number, parts: readonly AudioJobPlanPart[], plan: AudioJobPlan | null): void {
    const insert = this.#db.prepare(`INSERT INTO audio_job_segments (job_id, ordinal, position, source, start, end, character_id, voice_independent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const target = inventoryClip(job);
    for (const [position, part] of parts.entries()) {
      if ((target && position !== target.position) || (job.diff_id && part.skip)) continue;
      insert.run(job.id, ordinal, position, part.source, part.start, part.end, part.character_id, Number(Boolean(job.diff_id && part.voice_independent)));
    }
    this.#db.prepare(`UPDATE audio_job_chapters SET planned = 1, key_version = ?, plan_revision_id = ?, manifest_id = ?, format = ?,
      plan_generation = ? WHERE job_id = ? AND ordinal = ?`).run(plan ? 2 : 1, plan?.plan_revision_id ?? null, plan?.manifest_id ?? null,
        plan?.format ?? null, plan && !job.diff_id ? this.#planGeneration(job, ordinal) : null, job.id, ordinal);
  }

  #regenerationBoundaries(admin: User, job: JobRow, chapter: AudioJobChapter,
    canonical: readonly CanonicalAudioBoundary[]): CanonicalAudioBoundary[] {
    const { character_id: character } = JSON.parse(job.regeneration_json!) as Pick<AudioJobRegeneration, 'character_id'>;
    const match = character === undefined ? undefined : this.#cast.regenerationMatcher(chapter);
    const matches = (range: Pick<AudioJobAnchor, 'source' | 'start' | 'end'>) =>
      character === undefined || match?.({ ...range, chapter_ordinal: chapter.chapter_ordinal }).includes(character);
    const key = ({ source, start, end }: Pick<AudioJobAnchor, 'source' | 'start' | 'end'>) => JSON.stringify([source, start, end]);
    const selected = new Map(canonical.filter(matches).map((part) => [key(part), part]));
    for (const { source = 'text', start, end } of this.#regenerationStore().cachedChapterKeys(chapter)) {
      const range = { source, start, end };
      const id = key(range);
      if (selected.has(id) || !matches(range)) continue;
      const result = this.#cast.resolveSharedSegment(admin, job.book_id, { ...chapter, ...range });
      const part = result.parts[0];
      if (result.next_offset !== null || result.parts.length !== 1 || !part?.text.trim()) {
        throw new AudioJobError('regeneration_unverified_range');
      }
      selected.set(id, { ...range, character_id: part.character_id });
    }
    return [...selected.values()];
  }

  #planRegeneration(job: JobRow, ordinal: number, segments: CanonicalAudioBoundary[]): void {
    const chapter = jobChapter(job, ordinal);
    this.#db.prepare('UPDATE audio_job_chapters SET planned = 1, completed = ? WHERE job_id = ? AND ordinal = ?')
      .run(Number(segments.length === 0), job.id, ordinal);
    if (!segments.length) return;
    const id = randomUUID();
    if (!this.#regenerationStore().beginRegeneration(id, chapter, segments.map((part) => ({ ...chapter, ...part })))) {
      throw new AudioJobWait('capacity');
    }
    const insert = this.#db.prepare(`INSERT INTO audio_job_segments (job_id, ordinal, position, source, start, end, character_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const [position, { source, start, end, character_id }] of segments.entries()) {
      insert.run(job.id, ordinal, position, source, start, end, character_id);
    }
    this.#db.prepare(`INSERT INTO audio_job_replacements (id, job_id, ordinal, book_id, content_version, cast_revision_id,
      format, role_key, previous_voice_id, positions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?)`)
      .run(id, job.id, ordinal, job.book_id, job.content_version, job.cast_revision_id, job.format, REGENERATION_ROLE,
        JSON.stringify(segments.map((_part, position) => position)));
  }

  #resetRegeneration(job: JobRow, replacement: ReplacementRow): void {
    this.#discardReplacement(job.id);
    this.#db.prepare('DELETE FROM audio_job_segments WHERE job_id = ? AND ordinal = ?').run(job.id, replacement.ordinal);
    this.#db.prepare('UPDATE audio_job_chapters SET planned = 0 WHERE job_id = ? AND ordinal = ?').run(job.id, replacement.ordinal);
  }

  #publishRegeneration(admin: User, job: JobRow, chapter: AudioJobChapter, replacement: ReplacementRow): void {
    const anchors = this.#replacementAnchors(job, chapter, replacement);
    const verified = this.#regenerationBoundaries(admin, job, chapter, anchors).map((part) => ({ ...chapter, ...part }));
    const { character_id: character } = JSON.parse(job.regeneration_json!) as Pick<AudioJobRegeneration, 'character_id'>;
    const result = this.#regenerationStore().commitRegeneration(replacement.id, chapter, verified, {
      wholeChapter: character === undefined, preserveNarrationPin: typeof character === 'string',
    });
    if (result === 'expired') throw new AudioJobError('voice_replacement_expired');
    if (result === 'writing') throw new AudioJobWait('capacity');
    if (result === 'ranges_changed') {
      this.#resetRegeneration(job, replacement);
      this.#finish(job.id, 'failed', 'regeneration_ranges_changed');
      return;
    }
    if (result === 'incomplete') {
      this.#db.prepare('UPDATE audio_job_replacements SET cursor = 0 WHERE id = ?').run(replacement.id);
      this.#retryPublication(job.id);
      return;
    }
    this.#db.prepare('DELETE FROM audio_job_replacements WHERE id = ?').run(replacement.id);
    this.#db.prepare('UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ?').run(job.id, replacement.ordinal);
    this.#markChapterComplete(job.id, replacement.ordinal);
  }

  #chapterRow(jobId: string, ordinal: number): ChapterRow {
    const row = this.#db.prepare('SELECT * FROM audio_job_chapters WHERE job_id = ? AND ordinal = ?').get(jobId, ordinal) as ChapterRow | undefined;
    if (!row) throw new AudioJobError('audio_job_inactive');
    return row;
  }

  #boundChapter(job: JobRow, ordinal: number): AudioJobChapter {
    const row = this.#chapterRow(job.id, ordinal);
    if (row.key_version === 1) return jobChapter(job, ordinal);
    if (row.key_version !== 2 || !row.plan_revision_id || !row.manifest_id || row.format !== job.format) {
      throw new AudioJobError('plan_changed');
    }
    return { ...jobChapter(job, ordinal), plan_revision_id: row.plan_revision_id, manifest_id: row.manifest_id, format: row.format };
  }

  #planGeneration(job: JobRow, ordinal: number): number | null {
    if (!audioTableExists(this.#db, 'tts_plan_heads')) return null;
    return this.#db.prepare(`SELECT generation FROM tts_plan_heads WHERE book_id = ? AND content_version = ? AND content_hash = ?
      AND chapter_ordinal = ?`).get(job.book_id, job.content_version, job.content_hash, ordinal)?.generation as number | undefined ?? null;
  }

  #manifestCurrent(job: JobRow, chapter: AudioJobChapter, staging: boolean, checkGeneration = true): boolean {
    if (!audioTableExists(this.#db, 'tts_audio_manifests')) return true;
    const ordinal = chapter.chapter_ordinal;
    const scope = [job.book_id, job.content_version, job.content_hash, job.cast_revision_id, ordinal, job.format] as const;
    if (!chapter.manifest_id) {
      return !this.#db.prepare(`SELECT 1 FROM tts_audio_manifests WHERE book_id = ? AND content_version = ? AND content_hash = ?
        AND cast_revision_id = ? AND chapter_ordinal = ? AND format = ? AND state = 'active'
        AND json_array_length(storage_chapter_id) = 8 AND json_extract(storage_chapter_id, '$[0]') = 'rp2'`)
        .get(...scope);
    }
    return Boolean(this.#db.prepare(`SELECT 1 FROM tts_audio_manifests WHERE book_id = ? AND content_version = ? AND content_hash = ?
      AND cast_revision_id = ? AND chapter_ordinal = ? AND format = ? AND id = ? AND plan_id = ? AND state = ?`)
      .get(...scope, chapter.manifest_id, chapter.plan_revision_id, staging ? 'staging' : 'active'))
      && (staging || !checkGeneration || this.#chapterRow(job.id, ordinal).plan_generation === this.#planGeneration(job, ordinal));
  }

  #guardManifest(job: JobRow, chapter: AudioJobChapter, staging = Boolean(job.diff_id), checkGeneration = true): void {
    if (!this.#manifestCurrent(job, chapter, staging, checkGeneration)) throw new AudioJobError(job.diff_id ? 'diff_stale' : 'plan_changed');
    if (job.diff_id) this.#options.assertPlanDiffCurrent?.(job.id, job.diff_id, chapter);
  }

  async #runSegment(job: JobRow, ordinalToRun: number, signal: AbortSignal): Promise<void> {
    const next = this.#nextSegment(job, ordinalToRun, signal);
    if (!next) return;
    const { ordinal, segment, replacement, planReplacement } = next;
    const chapter = this.#boundChapter(job, ordinal);
    if (!segment) {
      if (planReplacement) this.#publishPlanReplacement(job, chapter, planReplacement, signal);
      else if (replacement) this.#publishReplacement(job, chapter, replacement, signal);
      else this.#completeChapter(job, chapter, signal);
      return;
    }
    const { position, voice_independent, ...boundary } = segment;
    const voiceIndependent = voice_independent ? true : undefined;
    const guardTarget = (inFlight = false) => {
      const admin = this.#guard(job, signal, ordinal, inFlight);
      this.#guardManifest(job, chapter);
      if (planReplacement) this.#guardManifest(job, { ...chapter, ...planReplacementTarget(planReplacement) }, true);
      return admin;
    };
    const admin = guardTarget();
    const anchor: AudioJobAnchor = planReplacement ? { ...chapter, ...planReplacementTarget(planReplacement), ...boundary }
      : { ...chapter, ...boundary };
    const cached = replacement ? null : this.#options.lookupSharedAudio?.(anchor, job.format);
    if (cached) {
      withImmediateTransaction(this.#db, () => {
        guardTarget();
        this.#advanceSegment(job.id, ordinal, position);
      });
      return;
    }
    const { role, text, voiceId, reading } = this.#resolvePart(admin, anchor);
    const workKey = segmentId(anchor, replacement && !planReplacement ? `replacement:${replacement.id}` : undefined);
    if (job.dispatch_work_key !== workKey) {
      this.#db.prepare('UPDATE audio_jobs SET dispatch_work_key = ? WHERE id = ? AND owner = ?').run(workKey, job.id, job.owner);
    }
    const regeneration = replacement?.role_key === REGENERATION_ROLE;
    const preferred = regeneration ? this.#regenerationStore().regenerationVoice(replacement.id, JSON.stringify(role))
      : replacement ? replacement.actual_voice_id ?? undefined : voiceIndependent ? undefined : this.getChapterVoicePin(anchor, job.format, role);
    const checkReplacement = () => {
      if (replacement) {
        const pin = this.getChapterVoicePin(chapter, job.format, role);
        if (!regeneration && (pin !== replacement.previous_voice_id || replacement.role_key !== JSON.stringify(role))) {
          throw new AudioJobError('voice_pin_mismatch');
        }
        if (this.#leased(job.id).status === 'canceled') throw new AudioJobError('audio_job_inactive');
      }
    };
    const beforeCommit = (actualVoiceId: string) => {
      guardTarget(true);
      checkReplacement();
      const pin = replacement || voiceIndependent ? preferred : this.getChapterVoicePin(anchor, job.format, role);
      if (!actualVoiceId || (pin && actualVoiceId !== pin) || actualVoiceId === replacement?.previous_voice_id) {
        throw new AudioJobError('voice_pin_mismatch');
      }
      if (replacement && !regeneration && !preferred) {
        // Preserve the selected voice even if the store write succeeds and the queue loses its lease before acknowledging it.
        const tableAndState = planReplacement ? "tts_manifest_replacements SET actual_voice_id = ? WHERE id = ? AND state = 'staging'"
          : 'audio_job_replacements SET actual_voice_id = ? WHERE id = ? AND published = 0';
        const saved = this.#db.prepare(`UPDATE ${tableAndState}
          AND (actual_voice_id IS NULL OR actual_voice_id = ?) AND EXISTS (
            SELECT 1 FROM audio_jobs WHERE id = ? AND owner = ? AND lease_until > ? AND status IN ('running', 'paused')
          )`).run(actualVoiceId, replacement.id, actualVoiceId, job.id, job.owner, Date.now());
        if (!saved.changes) throw new AudioJobError('voice_pin_mismatch');
      }
    };
    const authorizeAttempt = () => {
      guardTarget();
      if (this.#leased(job.id).status !== 'running') throw new AudioJobError('audio_job_inactive');
      checkReplacement();
      // The router reserves this job's work before calling beforeAttempt.
      this.#assertWorkIdle(workKey, job.id);
      // The renderer checked the target for a durable object. Back off before sending again after a restart.
      if (job.attempt_started) throw new AudioJobError('attempt_interrupted');
      if (!replacement && !job.diff_id && !job.regeneration_json && this.#regenerationOverlaps(job, ordinal)) {
        throw new AudioJobWait('capacity');
      }
      this.#db.prepare('UPDATE audio_jobs SET attempt_started = 1, attempt_work_key = ? WHERE id = ?').run(workKey, job.id);
    };
    const beforeAttempt = () => this.#db.isTransaction ? authorizeAttempt() : withImmediateTransaction(this.#db, authorizeAttempt);
    let rendered: AudioJobRenderResult;
    try {
      rendered = await this.#options.render({
        anchor, jobId: job.id, workKey, reading, bookId: job.book_id, userId: admin.id, text, voiceId,
        role, rate: 1, format: job.format, preferredVoiceId: preferred, keepVoice: preferred !== undefined,
        excludedVoiceId: planReplacement?.previous_voice_id, voiceIndependent,
        replacement: replacement && !planReplacement ? { id: replacement.id, previousVoiceId: regeneration ? undefined : replacement.previous_voice_id } : undefined,
        castAssigned: true, background: true, requireStorage: true, signal, beforeAttempt, beforeCommit,
      });
    } catch (error) {
      if (!(error instanceof AudioJobVoiceUnavailable)) throw error;
      this.#assertWorkIdle(workKey);
      if (job.attempt_started) throw new AudioJobError('attempt_interrupted');
      this.#guard(job, signal, ordinal);
      this.#resetAttempt(job.id);
      if (replacement) throw new AudioJobError('voice_replacement_limit');
      if (job.diff_id || job.inventory_clip_json) throw new AudioJobError('voice_unavailable');
      if (chapter.manifest_id) this.#startPlanReplacement(job, chapter, role, error.previousVoiceId, signal);
      else this.#startReplacement(job, chapter, role, error.previousVoiceId, signal);
      return;
    }
    const { actualVoiceId } = rendered;
    withImmediateTransaction(this.#db, () => {
      if (!replacement && rendered.inherited) {
        guardTarget(true);
        this.#advanceSegment(job.id, ordinal, position);
        return;
      }
      beforeCommit(actualVoiceId);
      if (replacement) {
        const table = planReplacement ? 'tts_manifest_replacements' : 'audio_job_replacements';
        this.#db.prepare(`UPDATE ${table} SET cursor = cursor + 1 WHERE id = ?`).run(replacement.id);
        this.#resetAttempt(job.id);
      } else {
        if (!voiceIndependent) this.#setVoicePin(chapter, job.format, role, actualVoiceId);
        this.#advanceSegment(job.id, ordinal, position);
      }
    });
    if (!replacement && !this.#db.prepare('SELECT 1 FROM audio_job_segments WHERE job_id = ? AND ordinal = ? AND completed = 0')
      .get(job.id, ordinal)) {
      this.#completeChapter(job, chapter, signal);
    }
  }

  #advanceSegment(id: string, ordinal: number, position: number): void {
    this.#db.prepare('UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ? AND position = ?')
      .run(id, ordinal, position);
    this.#resetAttempt(id);
  }

  #resetAttempt(id: string): void {
    this.#db.prepare(`UPDATE audio_jobs SET attempt_started = 0, attempt_work_key = NULL, dispatch_work_key = NULL,
      wait_count = 0, retry_count = 0, error = NULL, retry_at = NULL, updated_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
  }

  #resolvePart(admin: User, anchor: AudioJobAnchor): { role: string | null; text: string; voiceId: string; reading?: AudioJobReading } {
    const result = this.#cast.resolveSharedSegment(admin, anchor.book_id, anchor);
    const part = result.parts[0] as (typeof result.parts[number] & { reading?: AudioJobReading }) | undefined;
    if (!part || result.next_offset !== null || result.parts.length !== 1 || part.character_id !== anchor.character_id || !part.text.trim()) {
      throw new BookCastError('invalid_anchor');
    }
    if (anchor.manifest_id && (part.start !== anchor.start || part.end !== anchor.end)) throw new BookCastError('invalid_anchor');
    return { role: part.voice_id === result.narration_voice_id ? null : part.character_id,
      text: anchor.manifest_id ? part.text : part.text.trim(), voiceId: part.voice_id, reading: part.reading };
  }

  #chapterSegments(jobId: string, ordinal: number): SegmentRow[] {
    return this.#db.prepare(`SELECT position, source, start, end, character_id FROM audio_job_segments
      WHERE job_id = ? AND ordinal = ? ORDER BY position`).all(jobId, ordinal) as SegmentRow[];
  }

  #startReplacement(job: JobRow, chapter: AudioJobChapter, role: string | null, previousVoiceId: string, signal: AbortSignal): void {
    withImmediateTransaction(this.#db, () => {
      const { chapter_ordinal: ordinal } = chapter;
      const admin = this.#guard(job, signal, ordinal);
      const { status } = this.#leased(job.id);
      if (status !== 'running' && status !== 'paused') return;
      if (!this.#options.onReplacementComplete || !this.#options.onReplacementDiscard) throw new AudioJobError('voice_unavailable');
      const current = this.getChapterVoicePin(chapter, job.format, role);
      if (!previousVoiceId || (current && current !== previousVoiceId)) throw new AudioJobError('voice_pin_mismatch');
      const roleKey = JSON.stringify(role);
      this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
      const prior = this.#db.prepare(`SELECT published FROM audio_job_replacements WHERE book_id = ? AND content_version = ?
        AND cast_revision_id = ? AND format = ? AND ordinal = ? AND role_key = ?`)
        .get(job.book_id, job.content_version, job.cast_revision_id, job.format, ordinal, roleKey);
      if (prior) throw new AudioJobError(prior.published ? 'voice_replacement_limit' : 'voice_replacement_in_progress');
      const castRoles = new Map<string | null, string | null>([[null, null]]);
      const segments = this.#chapterSegments(job.id, ordinal).filter(({ position: _position, ...part }) => {
        const cached = this.#options.lookupSharedAudio?.({ ...chapter, ...part }, job.format);
        if (cached?.inherited || cached?.voice_independent) return false;
        if (role !== null) return part.character_id === role;
        // An unassigned character can also use the narration voice throughout the chapter.
        if (!castRoles.has(part.character_id)) {
          castRoles.set(part.character_id, this.#resolvePart(admin, { ...chapter, ...part }).role);
        }
        return castRoles.get(part.character_id) === null;
      });
      if (!segments.length) throw new BookCastError('invalid_anchor');
      const id = randomUUID();
      this.#db.prepare(`INSERT INTO audio_job_replacements (id, job_id, ordinal, book_id, content_version, cast_revision_id,
        format, role_key, previous_voice_id, positions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, job.id, ordinal, job.book_id, job.content_version, job.cast_revision_id, job.format, roleKey,
          previousVoiceId, JSON.stringify(segments.map(({ position }) => position)));
      const anchors = segments.map(({ position: _position, ...part }) => ({ ...chapter, ...part }));
      this.#beginStaging({ id, chapter, role, previousVoiceId, anchors });
      this.#setVoicePin(chapter, job.format, role, previousVoiceId);
      this.#resetAttempt(job.id);
    });
  }

  #assertRoleSwitchAvailable(job: JobRow, ordinal: number, roleKey: string): void {
    if (this.#db.prepare(`SELECT 1 FROM tts_role_switches WHERE book_id = ? AND content_version = ? AND cast_revision_id = ?
      AND format = ? AND ordinal = ? AND role_key = ?`).get(job.book_id, job.content_version, job.cast_revision_id, job.format, ordinal, roleKey)) {
      throw new AudioJobError('voice_replacement_limit');
    }
  }

  #recordRoleSwitch(job: JobRow, ordinal: number, roleKey: string, replacementId: string): void {
    this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
    this.#db.prepare(`INSERT INTO tts_role_switches (book_id, content_version, cast_revision_id, format, ordinal, role_key, replacement_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(job.book_id, job.content_version, job.cast_revision_id, job.format, ordinal, roleKey, replacementId);
  }

  #startPlanReplacement(job: JobRow, chapter: AudioJobChapter & AudioPlanIdentity, role: string | null, previousVoiceId: string,
    signal: AbortSignal): void {
    const ordinal = chapter.chapter_ordinal;
    const admin = this.#guard(job, signal, ordinal);
    const roleKey = JSON.stringify(role);
    this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
    const segments = this.#chapterSegments(job.id, ordinal).filter(({ position: _position, ...part }) =>
      this.#resolvePart(admin, { ...chapter, ...part }).role === role);
    if (!segments.length) throw new BookCastError('invalid_anchor');
    const anchors = segments.map(({ position: _position, ...part }) => ({ ...chapter, ...part }));
    withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      this.#guardManifest(job, chapter);
      if (this.#leased(job.id).status !== 'running' && this.#leased(job.id).status !== 'paused') return;
      if (this.getChapterVoicePin(chapter, job.format, role) !== previousVoiceId) throw new AudioJobError('voice_pin_mismatch');
      this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
      this.#assertRegenerationRange(job, ordinal, ordinal, job.id);
      this.#assertReplacementWorkIdle(anchors);
      const id = randomUUID();
      const target = this.#beginPlanReplacement({ id, jobId: job.id, chapter, role, previousVoiceId, anchors });
      this.#db.prepare(`INSERT INTO tts_manifest_replacements (id, job_id, ordinal, base_manifest_id, target_manifest_id,
        plan_revision_id, format, role_key, previous_voice_id, positions_json, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging')`)
        .run(id, job.id, ordinal, chapter.manifest_id, target.manifest_id, target.plan_revision_id, target.format, roleKey,
          previousVoiceId, JSON.stringify(segments.map(({ position }) => position)));
      this.#resetAttempt(job.id);
    });
  }

  #assertWorkIdle(key: string, reservingJobId?: string): void {
    const work = getTtsPlanWork(this.#db, key);
    if (work?.state === 'dispatched' || work?.state === 'awaiting_commit'
      || (work?.state === 'reserved' && work.job_id !== reservingJobId)) throw new AudioJobWait('capacity');
  }

  #assertReplacementWorkIdle(anchors: readonly AudioJobAnchor[]): void {
    for (const anchor of anchors) this.#assertWorkIdle(segmentId(anchor));
  }

  #beginPlanReplacement(input: AudioJobPlanReplacementStart): AudioPlanIdentity {
    if (!this.#options.onPlanReplacementStart || !this.#options.onPlanReplacementComplete || !this.#options.onPlanReplacementDiscard) {
      throw new AudioJobError('voice_unavailable');
    }
    const target = this.#options.onPlanReplacementStart(input);
    if (!target.manifest_id || target.manifest_id === input.chapter.manifest_id || target.format !== input.chapter.format
      || target.plan_revision_id !== input.chapter.plan_revision_id) throw new AudioJobError('plan_changed');
    return target;
  }

  #restartPlanReplacement(job: JobRow): void {
    const stage = this.#planReplacement(job.id)!;
    const chapter = this.#boundChapter(job, stage.ordinal);
    const role = JSON.parse(stage.role_key) as string | null;
    this.#assertCurrent(job, stage.ordinal);
    this.#guardManifest(job, chapter);
    this.#assertRoleSwitchAvailable(job, stage.ordinal, stage.role_key);
    if (chapter.manifest_id !== stage.base_manifest_id || this.getChapterVoicePin(chapter, job.format, role) !== stage.previous_voice_id) {
      throw new AudioJobError('plan_changed');
    }
    this.#options.onPlanReplacementDiscard?.(stage.id, planReplacementTarget(stage));
    const id = randomUUID();
    const target = this.#beginPlanReplacement({ id, jobId: job.id, chapter, role, previousVoiceId: stage.previous_voice_id,
      anchors: this.#replacementAnchors(job, chapter, stage) });
    this.#db.prepare('UPDATE tts_manifest_replacements SET id = ?, target_manifest_id = ?, cursor = 0 WHERE id = ?')
      .run(id, target.manifest_id, stage.id);
  }

  #publishPlanReplacement(job: JobRow, chapter: AudioJobChapter, stage: PlanReplacementRow, signal: AbortSignal): void {
    withImmediateTransaction(this.#db, () => {
      const admin = this.#guard(job, signal, stage.ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      const target = planReplacementTarget(stage);
      this.#guardManifest(job, chapter);
      this.#guardManifest(job, { ...chapter, ...target }, true);
      const role = JSON.parse(stage.role_key) as string | null;
      const actualVoiceId = stage.actual_voice_id;
      if (chapter.manifest_id !== stage.base_manifest_id || !actualVoiceId
        || this.getChapterVoicePin(chapter, job.format, role) !== stage.previous_voice_id) throw new AudioJobError('voice_pin_mismatch');
      this.#assertRoleSwitchAvailable(job, stage.ordinal, stage.role_key);
      const anchors = this.#replacementAnchors(job, chapter, stage);
      this.#assertReplacementWorkIdle(anchors);
      if (!this.#options.onPlanReplacementComplete?.({ id: stage.id, jobId: job.id, chapter, role, anchors, target,
        actualVoiceId, previousVoiceId: stage.previous_voice_id }, admin)) {
        this.#db.prepare('UPDATE tts_manifest_replacements SET cursor = 0 WHERE id = ?').run(stage.id);
        this.#retryPublication(job.id);
        return;
      }
      this.#recordRoleSwitch(job, stage.ordinal, stage.role_key, stage.id);
      this.#db.prepare(`INSERT OR IGNORE INTO tts_manifest_pins (manifest_id, role_key, voice_id)
        SELECT ?, role_key, voice_id FROM tts_manifest_pins WHERE manifest_id = ?`).run(target.manifest_id, chapter.manifest_id);
      this.#setVoicePin({ ...chapter, ...target }, job.format, role, actualVoiceId);
      this.#db.prepare('UPDATE audio_job_chapters SET manifest_id = ?, plan_generation = ? WHERE job_id = ? AND ordinal = ?')
        .run(target.manifest_id, this.#planGeneration(job, stage.ordinal), job.id, stage.ordinal);
      this.#db.prepare(`UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ?
        AND position IN (SELECT value FROM json_each(?))`).run(job.id, stage.ordinal, stage.positions_json);
      this.#db.prepare("UPDATE tts_manifest_replacements SET state = 'published' WHERE id = ?").run(stage.id);
    });
  }

  #beginStaging(replacement: AudioJobReplacementStart): void {
    if (this.#options.onReplacementStart?.(replacement) === false) throw new AudioJobError('storage_incomplete');
  }

  #replacementAnchors(job: JobRow, chapter: AudioJobChapter, replacement: ReplacementRow): AudioJobAnchor[] {
    const positions = new Set(JSON.parse(replacement.positions_json) as number[]);
    const anchors = this.#chapterSegments(job.id, chapter.chapter_ordinal).flatMap(({ position, ...part }) =>
      positions.has(position) ? [{ ...chapter, ...part }] : []);
    if (!positions.size || anchors.length !== positions.size) throw new BookCastError('invalid_anchor');
    return anchors;
  }

  #restartReplacement(job: JobRow): void {
    const replacement = this.#replacement(job.id);
    if (!replacement || !this.#options.onReplacementStart || !this.#options.onReplacementDiscard) {
      throw new AudioJobError('voice_replacement_expired');
    }
    this.#assertCurrent(job, replacement.ordinal);
    const chapter = jobChapter(job, replacement.ordinal);
    const role = JSON.parse(replacement.role_key) as string | null;
    const previousVoiceId = replacement.previous_voice_id;
    if (this.getChapterVoicePin(chapter, job.format, role) !== previousVoiceId) throw new AudioJobError('voice_pin_mismatch');
    const anchors = this.#replacementAnchors(job, chapter, replacement);
    const id = randomUUID();
    this.#options.onReplacementDiscard(replacement.id);
    this.#db.prepare('UPDATE audio_job_replacements SET id = ?, cursor = 0 WHERE id = ?').run(id, replacement.id);
    this.#beginStaging({ id, chapter, role, previousVoiceId, anchors });
  }

  #publishReplacement(job: JobRow, chapter: AudioJobChapter, replacement: ReplacementRow, signal: AbortSignal): void {
    withImmediateTransaction(this.#db, () => {
      const admin = this.#guard(job, signal, chapter.chapter_ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      if (replacement.role_key === REGENERATION_ROLE) {
        this.#publishRegeneration(admin, job, chapter, replacement);
        return;
      }
      const publish = this.#options.onReplacementComplete;
      if (!publish) throw new AudioJobError('storage_disabled');
      const { id, actual_voice_id: actualVoiceId, previous_voice_id: previousVoiceId, positions_json } = replacement;
      const role = JSON.parse(replacement.role_key) as string | null;
      if (!actualVoiceId || this.getChapterVoicePin(chapter, job.format, role) !== previousVoiceId) {
        throw new AudioJobError('voice_pin_mismatch');
      }
      const anchors = this.#replacementAnchors(job, chapter, replacement);
      if (!publish({ id, chapter, format: job.format, role, previousVoiceId, actualVoiceId, anchors }, admin)) {
        // The renderer checks durable staging again with the same ID and voice.
        this.#db.prepare('UPDATE audio_job_replacements SET cursor = 0 WHERE id = ?').run(id);
        this.#retryPublication(job.id);
        return;
      }
      this.#recordRoleSwitch(job, chapter.chapter_ordinal, replacement.role_key, id);
      this.#setVoicePin(chapter, job.format, role, actualVoiceId);
      this.#db.prepare(`UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ?
        AND position IN (SELECT value FROM json_each(?))`).run(job.id, chapter.chapter_ordinal, positions_json);
      this.#db.prepare("UPDATE audio_job_replacements SET published = 1, positions_json = '[]', cursor = 0 WHERE id = ?").run(id);
    });
  }

  #completeChapter(job: JobRow, chapter: AudioJobChapter, signal: AbortSignal): void {
    if (job.inventory_clip_json) {
      withImmediateTransaction(this.#db, () => {
        this.#guard(job, signal, chapter.chapter_ordinal, true);
        if (this.#leased(job.id).status !== 'running') return;
        this.#guardManifest(job, chapter);
        this.#finish(job.id, 'ready');
      });
      return;
    }
    if (chapter.manifest_id) {
      this.#completePlanChapter(job, chapter, signal);
      return;
    }
    const { id } = job;
    const { chapter_ordinal: ordinal } = chapter;
    this.#guard(job, signal, ordinal);
    const publish = this.#options.onChapterComplete;
    const parts = publish ? this.#chapterSegments(id, ordinal) : [];
    const stored = !publish || publish(chapter, parts.map(({ position: _position, ...part }) => ({ ...chapter, ...part })));
    withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      const { status } = this.#leased(id);
      if (!stored) {
        this.#recheckChapter(job, chapter, parts);
        if (status !== 'canceled') this.#retryPublication(id);
        return;
      }
      this.#markChapterComplete(id, ordinal);
      if (status === 'running'
        && !this.#db.prepare('SELECT 1 FROM audio_job_chapters WHERE job_id = ? AND completed = 0').get(id)) {
        this.#finish(id, 'ready');
      }
    });
  }

  #completePlanChapter(job: JobRow, chapter: AudioJobChapter, signal: AbortSignal): void {
    const ordinal = chapter.chapter_ordinal;
    withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      this.#guardManifest(job, chapter);
      const parts = this.#chapterSegments(job.id, ordinal);
      const anchors = parts.map(({ position: _position, ...part }) => ({ ...chapter, ...part }));
      const lookup = this.#options.lookupSharedAudio;
      if (lookup && this.#recheckChapter(job, chapter, parts)) {
        this.#retryPublication(job.id);
        return;
      }
      if (job.diff_id) {
        if (!this.#options.onPlanChapterComplete) throw new AudioJobError('storage_disabled');
        this.#options.onPlanChapterComplete(job.id, job.diff_id, chapter);
        this.#invalidateChapterPlans(job, ordinal);
      } else if (this.#options.onChapterComplete && !this.#options.onChapterComplete(chapter, anchors)) {
        this.#recheckChapter(job, chapter, parts);
        this.#retryPublication(job.id);
        return;
      }
      this.#markChapterComplete(job.id, ordinal);
      if (!this.#db.prepare('SELECT 1 FROM audio_job_chapters WHERE job_id = ? AND completed = 0').get(job.id)) this.#finish(job.id, 'ready');
    });
  }

  #recheckChapter(job: JobRow, chapter: AudioJobChapter, parts: SegmentRow[]): boolean {
    const lookup = this.#options.lookupSharedAudio;
    const missing = parts.filter(({ position: _position, ...part }) => !lookup?.({ ...chapter, ...part }, job.format));
    const reset = this.#db.prepare('UPDATE audio_job_segments SET completed = 0 WHERE job_id = ? AND ordinal = ? AND position = ?');
    for (const { position } of missing) reset.run(job.id, chapter.chapter_ordinal, position);
    return missing.length > 0;
  }

  #markChapterComplete(id: string, ordinal: number): void {
    this.#db.prepare('UPDATE audio_job_chapters SET completed = 1 WHERE job_id = ? AND ordinal = ?').run(id, ordinal);
    this.#db.prepare('UPDATE audio_jobs SET publication_retry_count = 0 WHERE id = ?').run(id);
  }

  #retryPublication(id: string): void {
    // Rechecking segments may advance their cursor again. Keep publication failures on their own budget.
    this.#retryFailure(this.#leased(id), 'storage_incomplete', { code: 'storage_incomplete', kind: 'retry' }, true);
  }

  #invalidateChapterPlans(job: JobRow, ordinal: number): void {
    // A pending ordinary task must bind the newly published target. Keep interrupted work and terminal history intact.
    const rows = this.#db.prepare(`SELECT j.id FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id = j.id
      WHERE j.book_id = ? AND j.content_version = ? AND j.cast_revision_id = ? AND c.ordinal = ? AND c.completed = 0
        AND j.workflow_version = 2 AND j.diff_id IS NULL AND j.regeneration_json IS NULL
        AND j.attempt_started = 0 AND j.attempt_work_key IS NULL AND j.status IN ('queued', 'waiting', 'paused')`)
      .all(job.book_id, job.content_version, job.cast_revision_id, ordinal);
    for (const { id } of rows) {
      this.#db.prepare('DELETE FROM audio_job_segments WHERE job_id = ? AND ordinal = ?').run(String(id), ordinal);
      this.#db.prepare(`UPDATE audio_job_chapters SET planned = 0, key_version = 1, plan_revision_id = NULL,
        manifest_id = NULL, format = NULL, plan_generation = NULL WHERE job_id = ? AND ordinal = ?`).run(String(id), ordinal);
    }
  }

  #wanted(job: JobRow, inFlight = false): boolean {
    const inventory = this.#options.inventory;
    const target = inventoryClip(job);
    return !!inventory && (target ? inventory.wantedClip(job.book_id, job.chapter_start, target, inFlight)
      : inventory.wanted(job.book_id, job.chapter_start));
  }

  #inventoryManifestCurrent(job: JobRow): boolean {
    const ordinal = job.chapter_start;
    return !this.#chapterRow(job.id, ordinal).planned || this.#manifestCurrent(job, this.#boundChapter(job, ordinal), false);
  }

  #isCurrentInventoryJob(job: JobRow): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM book_cast_revisions r JOIN books b ON b.id = r.book_id
      WHERE r.book_id = ? AND r.id = ? AND r.state = 'published' AND r.analysis_revision_id = ?
        AND b.content_version = ? AND b.content_hash = ?`)
      .get(job.book_id, job.cast_revision_id, job.analysis_revision_id, job.content_version, job.content_hash));
  }

  #obsolete(job: JobRow): void {
    const now = new Date().toISOString();
    this.#discardStaging(job);
    this.#db.prepare(`UPDATE audio_jobs SET status = 'superseded', error = 'inventory_obsolete', updated_at = ?, finished_at = ?,
      owner = NULL, lease_until = NULL WHERE id = ?`).run(now, now, job.id);
    if (this.#isCurrentInventoryJob(job)) this.#options.inventory?.finish(job.book_id, job.chapter_start, 'obsolete', inventoryClip(job));
  }

  #finish(id: string, status: 'ready' | 'failed', error: AudioJobErrorCode | null = null): void {
    const now = new Date().toISOString();
    const job = this.#db.prepare(`UPDATE audio_jobs SET status = ?, error = ?, updated_at = ?, retry_at = NULL, finished_at = ?,
      owner = NULL, lease_until = NULL WHERE id = ? RETURNING *`).get(status, error, now, now, id) as JobRow | undefined;
    if (job?.automatic && this.#isCurrentInventoryJob(job)) {
      this.#options.inventory?.finish(job.book_id, job.chapter_start, status, inventoryClip(job));
    }
  }

  #fail(id: string, error: unknown): void {
    withImmediateTransaction(this.#db, () => {
      const job = this.#leased(id);
      if (job.status !== 'running' && job.status !== 'paused') return;
      const { code, wait } = renderFailure(error, Boolean(job.attempt_started));
      if (job.automatic && (code === 'inventory_obsolete' || !this.#isCurrentInventoryJob(job) ||
          (code === 'plan_changed' && !this.#inventoryManifestCurrent(job)))) {
        this.#obsolete(job);
        return;
      }
      if (['content_changed', 'analysis_changed', 'cast_changed', 'cast_not_published', 'analysis_not_published', 'plan_changed', 'diff_stale'].includes(code)) {
        this.#discardStaging(job);
      }
      // An uncertain send may already have been charged, whether it just failed, the job was
      // paused mid-send, or a restart found the recorded uncertain attempt behind an interrupted
      // segment (shared inventory was already checked before this point). Never schedule an
      // automatic resend or let a plain resume resend it: fail for an explicit manual retry.
      const uncertainCode = error instanceof TtsProviderError && mayHaveBeenCharged(error) ? error.code
        : code === 'attempt_interrupted' ? this.#uncertainAttemptError(job) : null;
      if (uncertainCode) {
        this.#db.prepare('UPDATE audio_jobs SET attempt_started = 0, attempt_work_key = NULL WHERE id = ?').run(id);
        this.#finish(id, 'failed', uncertainCode);
        return;
      }
      this.#retryFailure(job, code, wait);
    });
  }

  #retryFailure(job: JobRow, code: AudioJobErrorCode, wait?: RetryWait, publication = false): void {
    const { id, status } = job;
    const retry = wait?.kind === 'retry';
    const count = publication ? job.publication_retry_count : retry ? job.retry_count : job.wait_count;
    const retryAt = wait && (!retry || count < MAX_RETRIES) ? nextRetry(wait, count) : null;
    this.#db.prepare('UPDATE audio_jobs SET attempt_started = 0, attempt_work_key = NULL WHERE id = ?').run(id);
    if (retryAt === null) {
      if (status === 'running' || retry || this.#replacement(id) || this.#planReplacement(id) || code === 'voice_replacement_limit') {
        this.#finish(id, 'failed', code);
      }
      return;
    }
    this.#db.prepare(`UPDATE audio_jobs SET status = ?, error = ?, retry_at = ?, retry_count = retry_count + ?,
      wait_count = wait_count + ?, publication_retry_count = publication_retry_count + ?, updated_at = ?,
      owner = NULL, lease_until = NULL WHERE id = ?`)
      .run(status === 'paused' ? 'paused' : 'waiting', code, retryAt, Number(retry && !publication), Number(!retry), Number(publication),
        new Date().toISOString(), id);
  }
}

function inventoryClip(job: JobRow): InventoryClipTarget | undefined {
  return job.inventory_clip_json ? JSON.parse(job.inventory_clip_json) as InventoryClipTarget : undefined;
}

function migrateAudioJobPlans(db: DatabaseSync): void {
  const addColumns = (table: string, columns: Record<string, string>) => {
    const existing = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(({ name }) => name));
    for (const [name, type] of Object.entries(columns)) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  };
  addColumns('audio_jobs', { workflow_version: 'INTEGER NOT NULL DEFAULT 1', diff_id: 'TEXT', attempt_work_key: 'TEXT',
    publication_retry_count: 'INTEGER NOT NULL DEFAULT 0', dispatch_work_key: 'TEXT', inventory_clip_json: 'TEXT' });
  addColumns('audio_job_chapters', { key_version: 'INTEGER NOT NULL DEFAULT 1', plan_revision_id: 'TEXT', manifest_id: 'TEXT',
    format: 'TEXT', target_manifest_id: 'TEXT', plan_generation: 'INTEGER' });
  addColumns('audio_job_segments', { voice_independent: 'INTEGER NOT NULL DEFAULT 0' });
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS audio_jobs_diff ON audio_jobs(diff_id) WHERE diff_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS audio_jobs_inventory_target ON audio_jobs
      (book_id,content_version,cast_revision_id,chapter_start,chapter_end,inventory_clip_json) WHERE automatic=1;
    CREATE TABLE IF NOT EXISTS tts_manifest_pins (
      manifest_id TEXT NOT NULL, role_key TEXT NOT NULL, voice_id TEXT NOT NULL,
      PRIMARY KEY (manifest_id, role_key)
    );
    CREATE TABLE IF NOT EXISTS tts_manifest_replacements (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      base_manifest_id TEXT NOT NULL, target_manifest_id TEXT NOT NULL, plan_revision_id TEXT NOT NULL, format TEXT NOT NULL,
      role_key TEXT NOT NULL, previous_voice_id TEXT NOT NULL, actual_voice_id TEXT,
      positions_json TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
      FOREIGN KEY (job_id, ordinal) REFERENCES audio_job_chapters(job_id, ordinal) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tts_manifest_replacement_base ON tts_manifest_replacements(base_manifest_id) WHERE state = 'staging';
    CREATE UNIQUE INDEX IF NOT EXISTS tts_manifest_replacement_job ON tts_manifest_replacements(job_id) WHERE state = 'staging';
    CREATE TABLE IF NOT EXISTS tts_role_switches (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL, format TEXT NOT NULL,
      ordinal INTEGER NOT NULL, role_key TEXT NOT NULL, replacement_id TEXT NOT NULL,
      PRIMARY KEY (book_id, content_version, cast_revision_id, format, ordinal, role_key)
    );
    INSERT OR IGNORE INTO tts_role_switches (book_id, content_version, cast_revision_id, format, ordinal, role_key, replacement_id)
      SELECT book_id, content_version, cast_revision_id, format, ordinal, role_key, id
      FROM audio_job_replacements WHERE published = 1 AND role_key <> '${REGENERATION_ROLE}';
    CREATE TABLE IF NOT EXISTS tts_plan_work (
      work_key TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      manifest_id TEXT, attempt_id TEXT, job_id TEXT, state TEXT NOT NULL, committed_hash TEXT, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tts_plan_work_attempt ON tts_plan_work(attempt_id);
  `);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'tts_audio_manifests' AND type = 'table'").get()) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS tts_manifest_pins_delete AFTER DELETE ON tts_audio_manifests
      BEGIN DELETE FROM tts_manifest_pins WHERE manifest_id = OLD.id; END;`);
  }
}

function planIdentity({ plan_revision_id, manifest_id, format }: AudioPlanIdentity): AudioPlanIdentity {
  return { plan_revision_id, manifest_id, format };
}

function planReplacementTarget(stage: PlanReplacementRow): AudioPlanIdentity {
  return { plan_revision_id: stage.plan_revision_id, manifest_id: stage.target_manifest_id, format: stage.format };
}

function jobChapter(job: JobRow, ordinal: number): AudioJobChapter {
  return { book_id: job.book_id, content_version: job.content_version, analysis_revision_id: job.analysis_revision_id,
    cast_revision_id: job.cast_revision_id, chapter_ordinal: ordinal };
}

function parseRegeneration(raw: unknown): AudioJobRegeneration {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AudioJobError('invalid_audio_job', 400);
  const { start, end, character_id, expected_cast_revision_id, confirm } = raw as Record<string, unknown>;
  if (confirm !== true) throw new AudioJobError('regeneration_confirmation_required', 400);
  if (Object.keys(raw).some((key) => !['start', 'end', 'character_id', 'expected_cast_revision_id', 'confirm'].includes(key)) ||
      typeof expected_cast_revision_id !== 'string' || !expected_cast_revision_id.trim()) throw new AudioJobError('invalid_audio_job', 400);
  if (character_id !== undefined && character_id !== null && (typeof character_id !== 'string' || !character_id.trim())) {
    throw new BookCastError('invalid_character', 400);
  }
  if (!positiveInteger(start) || !positiveInteger(end) || start > end) throw new AudioJobError('invalid_selection', 400);
  return { start, end, character_id, expected_cast_revision_id, confirm };
}

function parseCreate(input: unknown): AudioJobCreate {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AudioJobError('invalid_audio_job', 400);
  const { book_id, selection, format } = input as Record<string, unknown>;
  if (Object.keys(input).some((key) => !['book_id', 'selection', 'format'].includes(key))
    || typeof book_id !== 'string' || !book_id || book_id.length > 200 || book_id.trim() !== book_id) {
    throw new AudioJobError('invalid_audio_job', 400);
  }
  if (format !== undefined && format !== DEFAULT_FORMAT) {
    throw new AudioJobError('unsupported_format', 400);
  }
  return { book_id, format, selection: parseSelection(selection) };
}

function parseSelection(input: unknown): AudioJobCreate['selection'] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AudioJobError('invalid_selection', 400);
  const { kind, start, end } = input as Record<string, unknown>;
  if (kind === 'range' && Object.keys(input).length === 3 && positiveInteger(start) && positiveInteger(end) && start <= end) {
    return { kind, start, end };
  }
  throw new AudioJobError('invalid_selection', 400);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function jobActions(job: JobRow): readonly AudioJobAction[] {
  if (!job.regeneration_json && !job.diff_id && (JSON.parse(job.selection_json) as AudioJobSelection).kind === 'all') return [];
  if (job.status === 'failed' && (job.automatic || job.error === 'dispatch_limit' || (job.diff_id && job.error === 'diff_stale'))) return ['cancel'];
  return ACTIONS[job.status];
}

type RetryWait = { code: AudioJobErrorCode; kind: 'wait' | 'retry'; retryAt?: string };

/** An uncertain or unknown-delivery send may already have been charged by the provider. */
function mayHaveBeenCharged(error: TtsProviderError): boolean {
  return error.delivery !== 'not_sent' && (error.uncertain || error.delivery === 'unknown');
}

function renderFailure(error: unknown, attempted: boolean): { code: AudioJobErrorCode; wait?: RetryWait } {
  if (error instanceof AudioJobWait) {
    const { code, retryAt } = error;
    return { code, wait: { code, retryAt, kind: 'wait' } };
  }
  if (error instanceof TtsProviderError) {
    const { code, retryAt, uncertain } = error;
    if (!uncertain && (code === 'quota' || code === 'rate_limit')) return { code, wait: { code, retryAt, kind: 'wait' } };
    // Automatically resending a possibly-charged attempt would double-bill; fail the job for an
    // explicit manual retry instead. Only proven not-sent transient failures retry automatically.
    const retryable = !mayHaveBeenCharged(error) && (code === 'unavailable' || code === 'timeout');
    return { code, wait: retryable ? { code, retryAt, kind: 'retry' } : undefined };
  }
  const reason = (error as { code?: unknown } | null)?.code;
  if (reason === 'no_candidate' || reason === 'capacity' || reason === 'quota' || reason === 'rate_limit' || reason === 'storage_full') {
    const retryAt = error instanceof ManagedTtsRoutingError ? error.retryAt : undefined;
    return { code: reason, wait: { code: reason, retryAt, kind: 'wait' } };
  }
  if (reason === 'attempt_interrupted' || reason === 'storage_incomplete') {
    return { code: reason, wait: { code: reason, kind: 'retry' } };
  }
  if (error instanceof AudioJobError || error instanceof BookCastError || error instanceof ManagedTtsRoutingError) return { code: error.code };
  if (reason === 'voice_not_found' || reason === 'unsupported_format' || reason === 'diff_stale' || reason === 'plan_changed'
    || reason === 'layout_mismatch' || reason === 'unsplittable' || reason === 'content_changed' || reason === 'analysis_changed') {
    return { code: reason };
  }
  const code = 'render_failed';
  return { code, wait: attempted ? { code, kind: 'retry' } : undefined };
}

function nextRetry(wait: RetryWait, waitCount: number): number {
  const now = Date.now();
  const requested = Date.parse(wait.retryAt ?? '');
  if (wait.kind === 'wait') {
    if (Number.isFinite(requested)) return Math.max(now + POLL_MS, requested);
    if (wait.code === 'regeneration_overlap' || wait.code === 'chapter_analysis_pending' || wait.code === 'chapter_cast_pending') return now + POLL_MS;
    return now + RESOURCE_POLL_MS;
  }
  const base = wait.code === 'unavailable' || wait.code === 'timeout' ? 15_000 : 5_000;
  return Math.max(now + Math.min(300_000, base * 2 ** waitCount), Number.isFinite(requested) ? requested : 0);
}
