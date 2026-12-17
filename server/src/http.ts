import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { readableBook, listVisibleBooks } from "./acl.ts";
import { QualityError, type PlaybackQuality } from './tts/playback-quality.ts';
import type { QualityDeliveries } from './tts/quality-deliveries.ts';
import { qualityReport } from './tts/quality-reports.ts';
import type { PlaybackSessions } from './tts/playback-sessions.ts';
import type { AudioInventory } from './tts/audio-inventory.ts';
import { bearerToken, Sessions } from "./auth.ts";
import type { Config } from "./config.ts";
import {
  getBookContentIdentity, getCast, getChapter, getReadingProgress, getReadingResume, getVoice,
  listAdminBooks, listChapterSummaries, listChapters, listUsers, listVoices, parseReadingProgress,
  saveReadingProgress, withImmediateTransaction, withReadTransaction,
} from "./db.ts";
import {
  analysisResult, cachedJob, latestJob,
} from "./analysis/analyzer.ts";
import type { AnalysisWorker } from "./analysis/worker.ts";
import { AiSettingsNotFoundError, type AiSettings } from './analysis/ai-settings.ts';
import { analysisModelStatus } from './analysis/model-pool.ts';
import { AiJobError, type AiJobs } from './analysis/ai-jobs.ts';
import { AiProviderError, testAiConnection } from './analysis/ai-provider.ts';
import type { CastSuggestions } from './analysis/cast-suggestions.ts';
import { currentAiUsage, recordAiUsage } from './analysis/ai-usage.ts';
import { ProviderUsageNotFound, type ProviderUsage } from './provider-usage/service.ts';
import { publicVoices } from "./tts/catalog.ts";
import { DEFAULT_FORMAT } from "./tts/formats.ts";
import { providerForVoice, TtsProviderError, type SynthesisResult } from "./tts/provider.ts";
import { TTS_STREAM_FORMAT } from './tts/formats.ts';
import { PCM_STREAM_FORMAT, relayPcm } from './tts/relay-pcm.ts';
import { TtsSettingsError, type ManagedTtsSettings, type TtsRouterAccount } from './tts/managed-settings.ts';
import { ManagedTtsRoutingError, type ManagedTtsRouter } from './tts/managed-router.ts';
import { BookCastError, CAST_PREVIEW_MAX_CHARS, type BookCast, type BookCastRange } from './tts/book-cast.ts';
import type { CastPlayback } from './tts/cast-playback.ts';
import { AudioJobError, canonicalBoundaries, type AudioJobs } from './tts/audio-jobs.ts';
import type { CastAudio } from './tts/cast-audio.ts';
import type { SharedAudio, SharedAudioKey } from './tts/shared-audio.ts';
import type { ManagedSpeakRequest } from './tts/managed-router.ts';
import { listTtsAttemptUsage, trackUnmanagedTtsAttempt, TtsUsageError, usageReport, usageSummary } from "./tts/usage.ts";
import { AUDIT_ACTIONS, auditPage, auditReport, AuditQueryError, recordAudit } from "./audit.ts";
import { attemptedUsernameFingerprint, clientIp, LoginGuard } from "./login-guard.ts";
import { routeAdminTasks } from './admin-tasks.ts';
import { routeAdminBookTasks } from './admin-book-tasks.ts';
import { ReadingPlanError, type ReadingRange } from './tts/reading-plan.ts';
import { ReadingDraftError } from './tts/reading-drafts.ts';
import { atomic, physical, PlanConflict, type ReadingPlanStore } from './tts/reading-plan-store.ts';
import type { ReadingSessions } from './tts/reading-sessions.ts';
import type { ReadingPlanDiffs } from './tts/reading-plan-diff.ts';
import { handleReadingAdmin, auditionReadingPlan } from './tts/admin-reading-plan.ts';
import { listAdminBookAudio, withAudioBindingStatus } from './tts/admin-book-audio.ts';
import { AiModelCatalogError } from './analysis/ai-model-catalog.ts';
import { previewAdminTtsImpact } from './tts/admin-impact.ts';
import {
  AdminInputError, LastAdminError, createBook, createUser, disableBook,
  parseBookInput, parseUserInput, publicAdminUser, updateBook, updateUser,
} from "./admin.ts";
import type { Book, User } from "./types.ts";
import { BookDeletionError, deleteBookPermanently } from './book-deletion.ts';
import type { ReadingFileGc } from './reading-file-gc.ts';
import { ReaderStateError, ReaderStateUnavailableError, type ReaderState, type ReaderStateSnapshot } from './reader-state.ts';
import type { TxtImports } from "./txt-imports.ts";
import { CleanupProfileError, type CleanupProfiles } from './cleanup-profiles.ts';
import { documentExtension } from './import-staging.ts';
import type { EpubImports } from './epub-imports.ts';
import { ImportError } from './import-staging.ts';
import { readerEpub } from "./reader-epub.ts";
import { readReadingFile, readingFilePath } from "./reading-files.ts";
import { CoverError, deleteBookCover, getBookCover, MAX_COVER_BYTES, setBookCover } from "./book-covers.ts";
import {
  createBookGroup, createCategory, deleteBookGroup, deleteCategory, LibraryNotFoundError,
  listBookGroups, listCategories, parseBookGroupInput, parseCategoryInput, previewBookAccess,
  updateBookGroup, updateCategory,
} from "./library.ts";

export const API_VERSION = "0.1.0";

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  db: DatabaseSync;
  config: Config;
  sessions: Sessions;
  playback: PlaybackSessions;
  quality?: PlaybackQuality;
  deliveries?: QualityDeliveries;
  worker: AnalysisWorker;
  imports: TxtImports;
  cleanupProfiles: CleanupProfiles;
  readingFileGc: ReadingFileGc;
  readerState: ReaderState;
  epubImports: EpubImports;
  aiSettings: AiSettings;
  aiJobs: AiJobs;
  castSuggestions: CastSuggestions;
  providerUsage: ProviderUsage;
  ttsSettings: ManagedTtsSettings;
  ttsRouter: ManagedTtsRouter<TtsRouterAccount> | null;
  plans: ReadingPlanStore;
  diffs: ReadingPlanDiffs;
  reading: ReadingSessions;
  bookCast: BookCast;
  castPlayback: CastPlayback;
  sharedAudio: SharedAudio;
  castAudio: CastAudio | null;
  audioJobs: AudioJobs;
  inventory: AudioInventory;
  url: URL;
  user: User | null;
  body: unknown;
  loginGuard: LoginGuard;
};

/**
 * Applies CORS only for explicitly allowed browser origins. Credentials are
 * never allowed: the client sends an Authorization header, not cookies.
 */
function applyCors(req: IncomingMessage, res: ServerResponse, allowed: string[]): void {
  const origin = req.headers.origin;
  if (!origin || !allowed.includes(origin)) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  const uploadPath = req.url?.split('?')[0];
  const allowHeaders = uploadPath === '/api/admin/imports' || uploadPath === '/api/admin/epub-imports'
    ? "Authorization, Content-Type, X-Upload-Filename" : "Authorization, Content-Type";
  res.setHeader("Access-Control-Allow-Headers", allowHeaders);
  res.setHeader("Access-Control-Expose-Headers", "X-PBS-Content-Version, X-PBS-File-SHA256, X-TTS-Provider, X-PBS-Audio-Rate, X-PBS-Audio-Source, X-PBS-Audio-Format, X-PBS-Delivery-Id, Retry-After");
  if (uploadPath?.startsWith('/api/playback-sessions/')) {
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, X-Playback-Revision, Retry-After');
  } else if (uploadPath?.includes('/listening-processes/')) {
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, If-Match');
  } else if (uploadPath?.endsWith('/book-cast/available-audio')) {
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-PBS-Cast-Range');
  }
  res.setHeader("Access-Control-Max-Age", "600");
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function binary(res: ServerResponse, status: number, contentType: string, data: Buffer): void {
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": data.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > limit) throw new HttpError(413, "request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const limit = req.url?.split('?')[0]?.endsWith('/playback-quality/batches') ? 16 : 64;
  const bytes = await readBytes(req, limit * 1024);
  if (!bytes.length) return {};
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

function objectBody(ctx: Ctx): Record<string, unknown> {
  if (typeof ctx.body !== "object" || ctx.body === null || Array.isArray(ctx.body)) {
    throw new HttpError(400, "body must be a JSON object");
  }
  return ctx.body as Record<string, unknown>;
}

function requireUser(ctx: Ctx): User {
  if (!ctx.user) throw new HttpError(401, "authentication required");
  return ctx.user;
}

function requireAdmin(ctx: Ctx): User {
  const user = requireUser(ctx);
  if (user.role !== "admin") throw new HttpError(403, "admin only");
  return user;
}

function assertCurrentAdmin(ctx: Ctx, previous: User): void {
  const current = ctx.sessions.authenticate(bearerToken(ctx.req.headers.authorization));
  if (current?.id !== previous.id || current.role !== 'admin') throw new HttpError(403, 'admin session no longer valid');
}

/** All book-scoped handlers use this: one shared ACL gate, no exceptions. */
function requireBook(ctx: Ctx, bookId: string) {
  const user = requireUser(ctx);
  const book = readableBook(ctx.db, user, bookId);
  if (!book) {
    recordAudit(ctx.db, {
      actor_id: user.id, actor_username: user.username,
      action: AUDIT_ACTIONS.bookDenied, target: knownAuditBook(ctx.db, bookId), outcome: "denied",
    });
    throw new HttpError(404, "book not found");
  }
  return { user, book };
}

function knownAuditBook(db: DatabaseSync, bookId: string): string | null {
  return db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId) ? bookId : null;
}

function legacyPublicVoices(ctx: Ctx, filters?: Parameters<typeof publicVoices>[1]) {
  const mode = ctx.config.ttsProvider;
  const available = mode === 'disabled' ? [] : listVoices(ctx.db).filter((voice) =>
    mode === 'mock' || voice.provider === mode || (mode === 'azure' && voice.provider === 'mock'));
  return publicVoices(available, filters);
}

function bookVersionToken(book: Book): string {
  return `v${book.contentVersion ?? 1}:${book.contentHash}`;
}

function requireContentVersion(requested: unknown, current: string) {
  if (requested === undefined) return;
  if (typeof requested !== 'string' || !requested || requested.length > 128) {
    throw new HttpError(400, 'invalid book content version');
  }
  if (requested !== current) throw new HttpError(409, 'book content version changed');
}

function requireBookWriteVersion(requested: unknown, book: Book) {
  if (requested === undefined && (book.contentVersion ?? 1) > 1) {
    throw new HttpError(409, 'book content version changed');
  }
  requireContentVersion(requested, bookVersionToken(book));
}

function publicBook(book: ReturnType<typeof listVisibleBooks>[number]) {
  return {
    id: book.id, title: book.title, author: book.author, summary: book.summary,
    language: book.language, tags: book.tags, age_min: book.ageMin,
    has_cover: book.coverRef !== null,
    category_id: book.categoryId ?? null, category_name: book.categoryName ?? null,
    created_at: book.createdAt, updated_at: book.updatedAt,
  };
}

function publicChapter(chapter: ReturnType<typeof listChapterSummaries>[number] & { text?: string }, includeText = false) {
  return {
    id: chapter.id, ordinal: chapter.ordinal, title: chapter.title,
    word_count: chapter.wordCount,
    ...(includeText ? { text: chapter.text } : {}),
  };
}

function withReaderBook<T>(ctx: Ctx, bookId: string, transaction: typeof withReadTransaction,
  work: (user: User, book: Book) => T): T {
  const user = requireUser(ctx);
  const denied = new HttpError(404, 'book not found');
  try {
    return transaction(ctx.db, () => {
      const book = readableBook(ctx.db, user, bookId);
      if (!book) throw denied;
      return work(user, book);
    });
  } catch (error) {
    if (error === denied) {
      recordAudit(ctx.db, {
        actor_id: user.id, actor_username: user.username,
        action: AUDIT_ACTIONS.bookDenied, target: knownAuditBook(ctx.db, bookId), outcome: 'denied',
      });
    }
    throw error;
  }
}

export function createHandler(ctxBase: Omit<Ctx, "req" | "res" | "url" | "user" | "body" | "loginGuard">) {
  const loginGuard = new LoginGuard();
  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCors(req, res, ctxBase.config.corsOrigins);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const user = ctxBase.sessions.authenticate(bearerToken(req.headers.authorization));
      const ctx: Ctx = { ...ctxBase, req, res, url, user, body: {}, loginGuard };
      const importPath = /^\/api\/admin\/imports(?:\/([^/]+)(?:\/(preview|confirm))?)?$/.exec(url.pathname);
      if (importPath) {
        await routeImport(ctx, importPath[1], importPath[2]);
        return;
      }
      const epubPath = /^\/api\/admin\/epub-imports(?:\/([^/]+)(?:\/(cover|preview|confirm))?)?$/.exec(url.pathname);
      if (epubPath) {
        await routeEpubImport(ctx, epubPath[1], epubPath[2]);
        return;
      }
      const coverPath = /^\/api\/admin\/books\/([^/]+)\/cover$/.exec(url.pathname);
      if (coverPath) {
        await routeAdminCover(ctx, decodeURIComponent(coverPath[1]));
        return;
      }
      if (req.method === "POST" || req.method === "PUT") {
        ctx.body = await readBody(req);
        ctx.user = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
      }
      await route(ctx);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        // A truncated audio stream must fail the client's read rather than end as valid audio.
        res.destroy();
        return;
      }
      res.removeHeader('X-Playback-Revision');
      if (error instanceof Error && error.message === 'audio_corrupt') {
        json(res, 409, { error: 'audio_corrupt', code: 'audio_corrupt' });
      } else if (error instanceof HttpError || error instanceof ImportError || error instanceof CoverError) {
        if (!req.readableEnded) res.setHeader("Connection", "close");
        json(res, error.status, { error: error.message, ...(error instanceof ImportError && error.code ? { code: error.code } : {}) });
      } else if (error instanceof BookDeletionError || error instanceof ReaderStateError || error instanceof TtsUsageError || error instanceof QualityError) {
        json(res, error.status, { error: error.message, code: error.code });
      } else if (error instanceof TtsSettingsError || error instanceof CleanupProfileError) {
        json(res, error.status, { error: error.message });
      } else if (error instanceof PlanConflict || error instanceof ReadingPlanError || error instanceof ReadingDraftError) {
        json(res, error.status, {error: error.code === 'content_changed' ? 'book content version changed' : error.code, code:error.code});
      } else if (error instanceof ManagedTtsRoutingError || error instanceof TtsProviderError) {
        const code = error.code;
        const status = code === 'speech_too_long' || code === 'pronunciation_unsupported' ? 422
          : code === 'voice_not_found' || code === 'unsupported_format' ? 400
          : code === 'rate_limit' || code === 'quota' ? 429 : 503;
        if (error.retryAt) {
          const remaining = Date.parse(error.retryAt) - Date.now();
          if (Number.isFinite(remaining)) res.setHeader('Retry-After', Math.max(0, Math.ceil(remaining / 1000)));
        }
        json(res, status, { error: 'speech unavailable', code });
      } else if (error instanceof BookCastError) {
        json(res, error.status, { error: error.code === 'content_changed' ? 'book content version changed' : error.code, code: error.code });
      } else if (error instanceof AudioJobError) {
        json(res, error.status, { error: error.code, code: error.code });
      } else if (error instanceof AiJobError) {
        json(res, error.status, { error: error.code, code: error.code });
      } else if (error instanceof AiModelCatalogError) {
        json(res, 502, { error: 'AI model catalog unavailable', code: error.code });
      } else if (error instanceof AdminInputError || error instanceof LibraryNotFoundError || error instanceof AiSettingsNotFoundError || error instanceof ProviderUsageNotFound) {
        json(res, error instanceof AdminInputError ? 400 : 404, { error: error.message });
      } else {
        // Never leak upstream error text (may contain provider diagnostics).
        console.error("[private-bookshelf] request failed:", error instanceof Error ? error.message : error);
        json(res, 500, { error: "internal error" });
      }
    }
  };
}

async function routeImport(ctx: Ctx, id?: string, tail?: string): Promise<void> {
  const { req, res, url, imports } = ctx;
  const admin = requireAdmin(ctx);
  if (!id && req.method === "POST") {
    json(res, 201, { import: await imports.upload(req, url, admin) });
    return;
  }
  if (id && !tail && req.method === "GET") {
    json(res, 200, { import: await imports.get(admin, id, url.searchParams.get("chapter"), url.searchParams.get("rule")) });
    return;
  }
  if (id && !tail && req.method === 'DELETE') {
    await imports.discard(admin, id);
    json(res, 200, { ok: true });
    return;
  }
  if (id && tail === "preview" && req.method === "PUT") {
    ctx.body = await readBody(req);
    ctx.user = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    json(res, 200, { import: await imports.update(requireAdmin(ctx), id, objectBody(ctx)) });
    return;
  }
  if (id && tail === "confirm" && req.method === "POST") {
    ctx.body = await readBody(req);
    ctx.user = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    const currentAdmin = requireAdmin(ctx);
    const result = await imports.confirm(currentAdmin, id, objectBody(ctx));
    enqueueImportedAnalysis(ctx, result.book.id, currentAdmin.id);
    json(res, result.created ? 201 : 200, { book: result.book });
    return;
  }
  throw new HttpError(404, "not found");
}

async function routeEpubImport(ctx: Ctx, id?: string, tail?: string): Promise<void> {
  const { req, res, url, epubImports } = ctx;
  const admin = requireAdmin(ctx);
  if (!id && req.method === 'POST') {
    json(res, 201, { import: await epubImports.upload(req, url, admin) });
    return;
  }
  if (id && !tail && req.method === 'GET') {
    json(res, 200, { import: await epubImports.get(admin, id, url.searchParams.get('chapter'), url.searchParams.get('rule')) });
    return;
  }
  if (id && !tail && req.method === 'DELETE') {
    await epubImports.discard(admin, id);
    json(res, 200, { ok: true });
    return;
  }
  if (id && tail === 'cover' && req.method === 'GET') {
    const cover = epubImports.cover(admin, id);
    binary(res, 200, cover.contentType, cover.bytes);
    return;
  }
  if (id && tail === 'preview' && req.method === 'PUT') {
    ctx.body = await readBody(req);
    ctx.user = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    const currentAdmin = requireAdmin(ctx);
    json(res, 200, { import: await epubImports.update(currentAdmin, id, objectBody(ctx)) });
    return;
  }
  if (id && tail === 'confirm' && req.method === 'POST') {
    ctx.body = await readBody(req);
    ctx.user = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    const currentAdmin = requireAdmin(ctx);
    const result = await epubImports.confirm(currentAdmin, id, objectBody(ctx), () => assertCurrentAdmin(ctx, currentAdmin));
    enqueueImportedAnalysis(ctx, result.book.id, currentAdmin.id);
    json(res, result.created ? 201 : 200, { book: result.book });
    return;
  }
  throw new HttpError(404, 'not found');
}

async function routeAdminCover(ctx: Ctx, id: string): Promise<void> {
  const { req, res, db } = ctx;
  const admin = requireAdmin(ctx);
  if (!db.prepare("SELECT 1 FROM books WHERE id = ?").get(id)) throw new HttpError(404, "book not found");
  if (req.method === "GET") {
    sendBookCover(ctx, id);
    return;
  }
  if (req.method === "PUT") {
    const bytes = await readBytes(req, MAX_COVER_BYTES);
    ctx.user = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    requireAdmin(ctx);
    setBookCover(db, id, bytes);
  } else if (req.method === "DELETE") {
    deleteBookCover(db, id);
  } else {
    throw new HttpError(404, "not found");
  }
  recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username,
    action: req.method === "PUT" ? "admin.book.cover.update" : "admin.book.cover.remove",
    target: id, outcome: "success",
  });
  json(res, 200, { ok: true });
}

function sendBookCover(ctx: Ctx, id: string) {
  const cover = getBookCover(ctx.db, id);
  if (!cover) throw new HttpError(404, "cover not found");
  binary(ctx.res, 200, cover.contentType, cover.bytes);
}

function routeAdminLibrary(ctx: Ctx, method: string, category: boolean, encodedId?: string) {
  const admin = requireAdmin(ctx);
  const { db, res } = ctx;
  const kind = category ? "category" : "book_group";
  const resource = category ? "category" : "group";
  const id = encodedId === undefined ? undefined : decodeURIComponent(encodedId);
  let status = 200;
  let verb: string;
  let target: string;
  let value: unknown = { ok: true };
  if (method === "GET" && id === undefined) {
    json(res, 200, category ? { categories: listCategories(db) } : { groups: listBookGroups(db) });
    return;
  }
  if (method === "POST" && id === undefined) {
    const body = objectBody(ctx);
    const entry = category ? createCategory(db, parseCategoryInput(body, true)) : createBookGroup(db, parseBookGroupInput(body, true));
    value = { [resource]: entry };
    status = 201;
    verb = "create";
    target = entry.id;
  } else if (method === "PUT" && id !== undefined) {
    const body = objectBody(ctx);
    const entry = category ? updateCategory(db, id, parseCategoryInput(body, false)) : updateBookGroup(db, id, parseBookGroupInput(body, false));
    value = { [resource]: entry };
    verb = "update";
    target = id;
  } else if (method === "DELETE" && id !== undefined) {
    if (category) deleteCategory(db, id);
    else deleteBookGroup(db, id);
    verb = "delete";
    target = id;
  } else {
    throw new HttpError(404, "not found");
  }
  recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username,
    action: `admin.${kind}.${verb}`, target, outcome: "success",
  });
  json(res, status, value);
}

function enqueueImportedAnalysis(ctx: Ctx, bookId: string, adminId: string) {
  try { ctx.aiJobs.enqueueAutomatic(bookId, adminId); }
  catch { console.warn('[private-bookshelf] automatic character analysis could not be queued'); }
}

async function routeAiAdmin(ctx: Ctx, method: string, path: string) {
  const admin = requireAdmin(ctx);
  const { aiSettings, aiJobs, db, res } = ctx;
  const parts = path.split('/').map((part) => decodeURIComponent(part));
  const [section, id, action, target] = parts;
  function audit(operation: string, resource?: string, outcome: 'success' | 'failure' = 'success') {
    recordAudit(db, { actor_id: admin.id, actor_username: admin.username,
      action: `admin.ai.${operation}`, target: resource, outcome });
  }
  const verifyAdmin = () => {
    ctx.user = ctx.sessions.authenticate(bearerToken(ctx.req.headers.authorization));
    requireAdmin(ctx);
  };
  if (section === 'catalog' && parts.length === 1 && method === 'GET') {
    const accounts = await aiSettings.catalog(responseSignal(res));
    verifyAdmin();
    json(res, 200, { accounts });
    return;
  }
  if (section === 'accounts' && !id && method === 'GET') {
    const usage = currentAiUsage(db);
    json(res, 200, { accounts: aiSettings.getAccounts().map((account) => ({
      ...account, usage: { ...account.usage, recorded: usage.filter((row) => row.account_id === account.id),
        official: ctx.providerUsage.snapshot('ai', account.id) },
    })) });
    return;
  }
  if (section === 'accounts' && !id && parts.length === 1 && method === 'POST') {
    const config = aiSettings.createAccount(objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('account.create', config.id);
    json(res, 201, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'config' && parts.length === 3 && (method === 'GET' || method === 'PUT')) {
    const config = method === 'GET' ? aiSettings.accountConfig(id) : aiSettings.saveAccountConfig(id, objectBody(ctx));
    if (method === 'PUT') {
      aiJobs.modelSelectionChanged();
      audit('account.config', id);
    }
    json(res, 200, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'available-models' && parts.length === 3 && method === 'GET') {
    const models = await aiSettings.availableModels(id, responseSignal(res));
    verifyAdmin();
    json(res, 200, { models });
    return;
  }
  if (section === 'accounts' && id && action === 'models' && parts.length === 3 && method === 'POST') {
    const model = aiSettings.createModel(id, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('model.create', id);
    json(res, 201, { model });
    return;
  }
  if (section === 'accounts' && id && action === 'models' && target && parts.length === 5 && parts[4] === 'config' && method === 'PUT') {
    const model = aiSettings.saveModelConfig(id, target, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('model.config', id);
    json(res, 200, { model });
    return;
  }
  if (section === 'accounts' && id && !action && method === 'PUT') {
    const account = aiSettings.updateAccount(id, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('account.update', id);
    json(res, 200, { account });
    return;
  }
  if (section === 'accounts' && id && action === 'models' && target && parts.length === 4 && method === 'PUT') {
    const model = aiSettings.updateModel(id, target, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('model.update', id);
    json(res, 200, { model });
    return;
  }
  if (section === 'accounts' && id && action === 'test' && parts.length === 3 && method === 'POST') {
    const account = aiSettings.getAccounts().find((item) => item.id === id);
    if (!account) throw new AiSettingsNotFoundError('AI account not found');
    if (!account.enabled) throw new HttpError(409, 'AI account disabled');
    const selection = aiSettings.getModels().find((model) => model.account_id === id && model.enabled);
    const connection = selection ? aiSettings.resolveModel(id, selection.model_id) : null;
    const connectionKey = aiSettings.accountConnectionKey(id);
    const signal = responseSignal(res);
    const started = Date.now();
    try {
      if (connection) {
        const result = await testAiConnection(connection, signal);
        recordAiUsage(db, id, connection.modelId, result.usage);
      } else {
        await aiSettings.availableModels(id, signal);
      }
      verifyAdmin();
      const status = aiSettings.persistTest(id, 'ok', connectionKey);
      audit('account.test', id);
      json(res, 200, { result: { ...status, latency_ms: Date.now() - started } });
    } catch (error) {
      if (!(error instanceof AiProviderError || error instanceof AiModelCatalogError)) throw error;
      if (connection && error instanceof AiProviderError && error.usage) recordAiUsage(db, id, connection.modelId, error.usage);
      verifyAdmin();
      const status = aiSettings.persistTest(id, 'failed', connectionKey);
      audit('account.test', id, 'failure');
      json(res, 200, { result: { ...status, reason: error.code } });
    }
    return;
  }
  if (section === 'settings' && !id && (method === 'GET' || method === 'PUT')) {
    if (method === 'PUT') {
      const changed = await aiSettings.selectCatalogModels(ctx.body, responseSignal(res), verifyAdmin);
      if (changed) aiJobs.modelSelectionChanged();
      audit('settings.update', aiSettings.getDefault()?.account_id);
    }
    json(res, 200, { selection: aiSettings.getDefault(), models: analysisModelStatus(aiSettings) });
    return;
  }
  if (section === 'books' && id && action === 'policy' && parts.length === 3 && (method === 'GET' || method === 'PUT')) {
    const policy = method === 'GET' ? aiSettings.getBookPolicy(id) : aiSettings.setBookPolicy(id, objectBody(ctx));
    if (method === 'PUT') audit('book.policy', id);
    json(res, 200, { policy });
    return;
  }
  if (section === 'jobs' && !id && method === 'GET') {
    json(res, 200, { jobs: aiJobs.list(ctx.url.searchParams.get('book_id') ?? undefined) });
    return;
  }
  if (section === 'jobs' && !id && method === 'POST') {
    const { book_id } = objectBody(ctx);
    if (typeof book_id !== 'string' || !book_id || book_id.length > 100) throw new HttpError(400, 'invalid book_id');
    const job = aiJobs.start(book_id, admin.id);
    audit('job.start', job.id);
    json(res, 202, { job });
    return;
  }
  if (section === 'jobs' && id && !action && method === 'GET') {
    const view = ctx.url.searchParams.get('view');
    if (view !== null && view !== 'status' && view !== 'page' && view !== 'review') throw new HttpError(400, 'invalid view');
    const page = Number(ctx.url.searchParams.get('page') ?? '0');
    if (view === 'page' && (!Number.isSafeInteger(page) || page < 0)) throw new HttpError(400, 'invalid page');
    const detail = view === 'status' ? aiJobs.adminStatus(id) : view === 'page'
      ? aiJobs.adminResult(id, { page, characterId: ctx.url.searchParams.get('character') ?? undefined })
      : view === 'review' ? aiJobs.adminResult(id) : aiJobs.result(id);
    if (!detail) throw new HttpError(404, 'analysis job not found');
    json(res, 200, detail);
    return;
  }
  if (section === 'jobs' && id && action === 'action' && parts.length === 3 && method === 'POST') {
    const requested = objectBody(ctx).action;
    if (requested !== 'pause' && requested !== 'resume' && requested !== 'cancel' && requested !== 'retry') {
      throw new HttpError(400, 'invalid job action');
    }
    const job = aiJobs.action(id, requested);
    if (!job) throw new HttpError(404, 'analysis job not found');
    audit(`job.${requested}`, id);
    json(res, 200, { job });
    return;
  }
  if (section === 'jobs' && id && action === 'result' && parts.length === 3 && method === 'PUT') {
    const revision = aiJobs.saveRevision(id, { ...objectBody(ctx), userId: admin.id });
    if (!revision) throw new HttpError(404, 'analysis job not found');
    audit(revision.published ? 'result.publish' : 'result.save', id);
    json(res, 200, { revision });
    return;
  }
  throw new HttpError(404, 'not found');
}

const TTS_PREVIEW = '这是私有书架的语音试听。';

function replyAudio(res: ServerResponse, result: SynthesisResult) {
  res.setHeader('X-TTS-Provider', result.provider);
  binary(res, 200, result.contentType, result.audio);
}

function responseSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}

function enqueueConfirmedAudio(ctx: Ctx, admin: User, bookId: string) {
  try { ctx.audioJobs.ensureAutomatic(admin, bookId); }
  catch (error) {
    if (!(error instanceof AudioJobError) || error.code !== 'storage_disabled') {
      console.warn('[private-bookshelf] automatic audio generation could not be queued');
    }
  }
}

function previewCharacterId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 200) throw new BookCastError('invalid_character', 400);
  return value;
}

async function routeCastPreview(ctx: Ctx, method: string, bookId: string, admin: User) {
  const { db, req, res, bookCast, ttsRouter } = ctx;
  if (method === 'GET') {
    const characterId = previewCharacterId(ctx.url.searchParams.get('character_id') ?? undefined);
    json(res, 200, bookCast.previewSample(bookId, characterId));
    return;
  }
  if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');
  const { voice_id, character_id, text, ...extra } = objectBody(ctx);
  if (Object.keys(extra).length || typeof voice_id !== 'string' || !voice_id || voice_id.length > 160 ||
      (text !== undefined && typeof text !== 'string')) throw new HttpError(400, 'invalid preview');
  const characterId = previewCharacterId(character_id);
  const sample = bookCast.previewSample(bookId, characterId);
  const content = typeof text === 'string' ? text.trim() || sample.text : sample.text;
  const chars = [...content].length;
  if (!content.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(content) || chars > CAST_PREVIEW_MAX_CHARS) {
    throw new HttpError(400, `preview text must be 1–${CAST_PREVIEW_MAX_CHARS} characters`);
  }
  const identity = getBookContentIdentity(db, bookId)!;
  const beforeAttempt = () => {
    const current = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    if (!current || current.id !== admin.id) throw new HttpError(401, 'authentication required');
    if (current.role !== 'admin') throw new HttpError(403, 'administrator required');
    const book = getBookContentIdentity(db, bookId);
    if (!book) throw new HttpError(404, 'book not found');
    if (book.content_version !== identity.content_version || book.content_hash !== identity.content_hash) {
      throw new BookCastError('content_changed');
    }
  };
  const result = await ttsRouter.speak({ voiceId: voice_id, bookId, userId: admin.id, text: content, rate: 1,
    format: DEFAULT_FORMAT, signal: responseSignal(res), castAssigned: true, preview: true, beforeAttempt,
    personalLimit: ctx.config.ttsMonthlyCharLimit });
  recordAudit(db, { actor_id: admin.id, actor_username: admin.username, action: 'admin.tts.cast.preview',
    target: bookId, outcome: 'success', detail: `chars=${chars}` });
  beforeAttempt();
  replyAudio(res, result);
}

async function routeTtsAdmin(ctx: Ctx, method: string, path: string) {
  const admin = requireAdmin(ctx);
  const { db, res, ttsSettings, ttsRouter } = ctx;
  const parts = path.split('/').map((part) => decodeURIComponent(part));
  const [section, id, action] = parts;
  if (section === 'impact' && parts.length === 1 && method === 'POST') {
    json(res, 200, previewAdminTtsImpact(ctx, objectBody(ctx)));
    return;
  }
  const audit = (operation: string, target?: string) => recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username, action: `admin.tts.${operation}`, target, outcome: 'success',
  });
  if (section === 'books' && id && action === 'reading-plan') {
    const tail=parts.slice(3);
    const body=method==='GET'?{}:objectBody(ctx);
    res.setHeader('Cache-Control','no-store');
    if (method==='POST' && tail.length===1 && tail[0]==='audition') {
      if (!ttsRouter) throw new HttpError(503,'managed TTS is not configured');
      replyAudio(res,await auditionReadingPlan(ctx.diffs,ttsRouter,admin,id,body,responseSignal(res),
        ()=>assertCurrentAdmin(ctx,admin),ctx.config.ttsMonthlyCharLimit));
      return;
    }
    const result=handleReadingAdmin(ctx.diffs,ctx.audioJobs,ctx.aiJobs,admin,id,method,tail,body,ctx.url.searchParams);
    json(res,result.status,result.data);
    return;
  }
  if (section === 'accounts' && !id && method === 'GET') {
    json(res, 200, { managed: ttsSettings.managed, accounts: ttsSettings.accounts() });
    return;
  }
  if (section === 'accounts' && !id && parts.length === 1 && method === 'POST') {
    const config = ttsSettings.createAccount(objectBody(ctx));
    audit('account.create', config.id);
    json(res, 201, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'config' && parts.length === 3 && (method === 'GET' || method === 'PUT')) {
    const config = method === 'GET' ? ttsSettings.accountConfig(id) : ttsSettings.saveAccountConfig(id, objectBody(ctx));
    if (method === 'PUT') audit('account.config', id);
    json(res, 200, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'voices' && parts.length === 3 && method === 'POST') {
    const voice = ttsSettings.createVoice(id, objectBody(ctx));
    audit('voice.create', voice.id);
    json(res, 201, { voice });
    return;
  }
  if (section === 'accounts' && id && action === 'voices' && parts.length === 5 && parts[3] && parts[4] === 'config' && method === 'PUT') {
    const voice = ttsSettings.saveVoiceConfig(id, parts[3], objectBody(ctx));
    audit('voice.config', voice.id);
    json(res, 200, { voice });
    return;
  }
  if (section === 'groups' && !id && method === 'GET') {
    json(res, 200, { groups: ttsSettings.managed ? ttsSettings.listGroups() : [] });
    return;
  }
  if (section === 'usage' && !id && method === 'GET') {
    const usage = ttsRouter?.listUsage(ctx.url.searchParams) ?? { accounts: [], ...listTtsAttemptUsage(db, ctx.url.searchParams) };
    json(res, 200, { ...usage, accounts: usage.accounts.map((account) => ({
      ...account, official: ctx.providerUsage.snapshot('tts', account.account_id),
    })) });
    return;
  }
  if (section === 'inventory') {
    const list = () => {
      const titles = db.prepare('SELECT ordinal,title FROM chapters WHERE book_id=? AND ordinal IN (SELECT value FROM json_each(?))');
      return ctx.inventory.list().map(row => {
        const ordinals = [...row.positions, row.continuous_end, row.next_ordinal].filter(n => n != null);
        const chapter_titles = Object.fromEntries(titles.all(row.book_id, JSON.stringify(ordinals))
          .map(({ordinal, title}) => [String(ordinal), String(title)]));
        return { ...row, chapter_titles };
      });
    };
    res.setHeader('Cache-Control', 'no-store');
    if (parts.length === 1 && method === 'GET') {
      json(res, 200, { inventory: list() });
      return;
    }
    if (parts.length === 3 && id && method === 'POST' && (action === 'pause' || action === 'resume')) {
      if (!ctx.inventory.list().some(row => row.book_id === id)) throw new HttpError(404, 'inventory not found');
      atomic(db, () => {
        ctx.audioJobs.setInventoryPaused(id, action === 'pause');
        audit(`inventory.${action}`, id);
      });
      json(res, 200, { inventory: list() });
      return;
    }
    throw new HttpError(404, 'not found');
  }
  if (section === 'audio-jobs' && !id && method === 'GET') {
    json(res, 200, { jobs: ctx.audioJobs.list({ book_id: ctx.url.searchParams.get('book_id') ?? undefined }) });
    return;
  }
  if (section === 'audio-jobs' && !id && method === 'POST') {
    const body = objectBody(ctx);
    if ((body.selection as { kind?: unknown } | undefined)?.kind !== 'range') throw new AudioJobError('invalid_selection', 400);
    const job = ctx.audioJobs.create(admin, body);
    audit('audio_job.create', job.id);
    json(res, 202, { job });
    return;
  }
  if (section === 'audio-jobs' && id && parts.length === 2 && method === 'GET') {
    const job = ctx.audioJobs.get(id);
    if (!job) throw new AudioJobError('audio_job_not_found', 404);
    json(res, 200, { job });
    return;
  }
  if (section === 'audio-jobs' && id && action === 'action' && parts.length === 3 && method === 'POST') {
    const requested = objectBody(ctx).action;
    if (requested !== 'pause' && requested !== 'resume' && requested !== 'cancel' && requested !== 'retry') {
      throw new AudioJobError('invalid_audio_job_action', 400);
    }
    const job = ctx.audioJobs.action(id, requested);
    audit(`audio_job.${requested}`, id);
    json(res, 200, { job });
    return;
  }
  if (section === 'audio-storage' && !id && method === 'GET') {
    json(res, 200, ctx.sharedAudio.previewCleanup());
    return;
  }
  if (section === 'audio-storage' && id === 'cleanup' && !action && method === 'POST') {
    const result = ctx.sharedAudio.cleanup();
    audit('audio_storage.cleanup');
    json(res, 200, result);
    return;
  }
  if (section === 'books' && id && action === 'audio' && parts.length === 3 && method === 'GET') {
    json(res, 200, listAdminBookAudio(db, ctx.bookCast, id, ctx.url.searchParams));
    return;
  }
  if (section === 'books' && id && action === 'cast' && parts.length === 4 &&
    (parts[3] === 'binding' || parts[3] === 'fallback') && method === 'PUT') {
    const result = parts[3] === 'binding' ? ctx.bookCast.saveBinding(id, objectBody(ctx)) : ctx.bookCast.saveFallback(id, objectBody(ctx));
    if (result.published?.stale_reason === null) enqueueConfirmedAudio(ctx, admin, id);
    audit(`cast.${parts[3]}`, id);
    json(res, 200, withAudioBindingStatus(db, ctx.bookCast, ttsSettings, result));
    return;
  }
  if (section === 'books' && id && action === 'cast' && parts.length === 4 && parts[3] === 'preview' &&
    (method === 'GET' || method === 'POST')) {
    await routeCastPreview(ctx, method, id, admin);
    return;
  }
  if (section === 'books' && id && action === 'cast' && parts.length === 4 && parts[3] === 'regeneration' && method === 'POST') {
    const body=objectBody(ctx);
    const {start,end,character_id,expected_cast_revision_id,confirm}=body;
    if (confirm!==true) throw new AudioJobError('regeneration_confirmation_required',400);
    if (Object.keys(body).some(k=>!['start','end','character_id','expected_cast_revision_id','confirm'].includes(k)) ||
        typeof start!=='number'||typeof end!=='number'||typeof expected_cast_revision_id!=='string'||
        (character_id!=null&&typeof character_id!=='string')) throw new AudioJobError('invalid_audio_job',400);
    if (ctx.bookCast.publishedToken(id)?.cast_revision_id!==expected_cast_revision_id) throw new BookCastError('cast_changed');
    const diff=ctx.diffs.preview(admin,id,{start,end,purpose:'regenerate',publishedOnly:true,character_id:character_id as string|null|undefined});
    const result=ctx.diffs.apply(admin,id,diff.diff_id,ctx.audioJobs);
    audit('cast.regenerate', id);
    json(res, 202, result);
    return;
  }
  if (section === 'books' && id && action === 'cast' && parts.length === 4 && parts[3] === 'regenerate' && method === 'POST') {
    if (!ctx.castAudio || !ttsSettings.listRoutingAccounts().some(({ enabled, allowStorage }) => enabled && allowStorage)) {
      throw new AudioJobError('storage_disabled', 503);
    }
    const result = ctx.bookCast.regenerate(id, objectBody(ctx));
    enqueueConfirmedAudio(ctx, admin, id);
    audit('cast.regenerate', id);
    json(res, 200, result);
    return;
  }
  if (section === 'books' && id && action === 'cast' && parts.length === 4 && parts[3] === 'suggest' && method === 'POST') {
    json(res, 200, ctx.castSuggestions.get(ctx.bookCast.getAdmin(id), true));
    return;
  }
  if (section === 'books' && id && action === 'cast' && parts.length === 3) {
    if (method === 'GET') {
      const cast = ctx.bookCast.getAdmin(id);
      const { suggested, pending, source } = ctx.castSuggestions.get(cast);
      const data = withAudioBindingStatus(db, ctx.bookCast, ttsSettings, cast);
      json(res, 200, { ...data, suggested, suggestion_pending: pending, suggestion_source: source });
    }
    else if (method === 'PUT') {
      const { publish, ...draft } = objectBody(ctx);
      if (publish !== undefined && typeof publish !== 'boolean') throw new BookCastError('invalid_cast', 400);
      const result = ctx.bookCast.saveDraft(id, draft, { publish: publish === true });
      if (publish) enqueueConfirmedAudio(ctx, admin, id);
      audit(publish ? 'cast.publish' : 'cast.draft', id);
      json(res, 200, result);
    } else if (method === 'POST') {
      const { draft_id } = objectBody(ctx);
      if (typeof draft_id !== 'string' || !draft_id || draft_id.length > 100) throw new BookCastError('invalid_cast', 400);
      const result = ctx.bookCast.publish(id, draft_id);
      enqueueConfirmedAudio(ctx, admin, id);
      audit('cast.publish', id);
      json(res, 200, result);
    } else throw new HttpError(404, 'not found');
    return;
  }
  if (section === 'books') throw new HttpError(404, 'not found');
  if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');
  if (section === 'accounts' && id && !action && method === 'PUT') {
    const account = ttsSettings.updateAccount(id, objectBody(ctx));
    audit('account.update', id);
    json(res, 200, { account });
    return;
  }
  if (section === 'voices' && id && !action && method === 'PUT') {
    const voice = ttsSettings.setVoiceVisibility(id, objectBody(ctx));
    audit('voice.update', id);
    json(res, 200, { voice });
    return;
  }
  if (section === 'groups' && !id && method === 'POST') {
    const group = ttsSettings.createGroup(objectBody(ctx));
    audit('group.create', group.id);
    json(res, 201, { group });
    return;
  }
  if (section === 'groups' && id && !action && method === 'PUT') {
    const group = ttsSettings.updateGroup(id, objectBody(ctx));
    audit('group.update', id);
    json(res, 200, { group });
    return;
  }
  if (section === 'groups' && id && !action && method === 'DELETE') {
    ttsSettings.deleteGroup(id);
    audit('group.delete', id);
    json(res, 200, { ok: true });
    return;
  }
  if (section === 'preview' && !id && method === 'POST') {
    const { voice_id } = objectBody(ctx);
    if (typeof voice_id !== 'string' || !voice_id || voice_id.length > 160) throw new HttpError(400, 'invalid voice_id');
    const result = await ttsRouter.speak({ voiceId: voice_id, bookId: null, userId: admin.id, text: TTS_PREVIEW,
      rate: 1, format: DEFAULT_FORMAT, signal: responseSignal(res), admin: true, preview: true,
      beforeAttempt: () => assertCurrentAdmin(ctx, admin) });
    assertCurrentAdmin(ctx, admin);
    audit('voice.preview', voice_id);
    replyAudio(res, result);
    return;
  }
  throw new HttpError(404, 'not found');
}

async function sendCurrentBookFile(ctx: Ctx, admin: User, id: string) {
  const { hash, version } = ctx.imports.currentFile(id);
  // A publish can change the SQLite pointer while this immutable file is open.
  const handle = await open(readingFilePath(ctx.config.dbPath, hash), 'r').catch(() => null);
  if (!handle) throw new HttpError(409, 'current reading file changed; retry download');
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.size === 0) throw new HttpError(409, 'current reading file changed; retry download');
    assertCurrentAdmin(ctx, admin);
    const { res } = ctx;
    res.writeHead(200, {
      'content-type': 'application/epub+zip',
      'content-disposition': 'attachment; filename="book.epub"',
      'content-length': details.size,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    await pipeline(handle.createReadStream(), res);
    recordAudit(ctx.db, { actor_id: admin.id, actor_username: admin.username, action: 'admin.book.content.download',
      target: id, outcome: 'success', detail: `version=${version}` });
  } finally { await handle.close(); }
}

function routeCleanupProfiles(ctx: Ctx, method: string, id?: string) {
  const admin = requireAdmin(ctx);
  const { cleanupProfiles, db, res } = ctx;
  if (method === 'GET') {
    json(res, 200, id === undefined ? { profiles: cleanupProfiles.list() } : { profile: cleanupProfiles.get(id) });
    return;
  }
  const audit = (operation: string, target: string) => recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username,
    action: `admin.cleanup_profile.${operation}`, target, outcome: 'success',
  });
  if (method === 'POST' && id === undefined) {
    const profile = cleanupProfiles.create(objectBody(ctx));
    audit('create', profile.id);
    json(res, 201, { profile });
  } else if (method === 'PUT' && id !== undefined) {
    const profile = cleanupProfiles.update(id, objectBody(ctx));
    audit('update', id);
    json(res, 200, { profile });
  } else if (method === 'DELETE' && id !== undefined) {
    const raw = ctx.url.searchParams.get('revision');
    if (!raw || !/^[1-9]\d*$/u.test(raw) || !Number.isSafeInteger(Number(raw))) throw new HttpError(400, 'invalid cleanup profile revision');
    cleanupProfiles.remove(id, Number(raw));
    audit('delete', id);
    json(res, 200, { ok: true });
  } else throw new HttpError(404, 'not found');
}

async function routeProviderUsage(ctx: Ctx, method: string, kind: 'ai' | 'tts', id: string, operation?: string) {
  const admin = requireAdmin(ctx);
  const { providerUsage, db, res } = ctx;
  if (!operation && method === 'GET') {
    json(res, 200, { usage: providerUsage.snapshot(kind, id) });
  } else if (operation === 'refresh' && method === 'POST') {
    const usage = await providerUsage.refresh(kind, id);
    recordAudit(db, { actor_id: admin.id, actor_username: admin.username, action: `admin.${kind}.usage.refresh`, target: id,
      outcome: usage.error ? 'failure' : 'success' });
    json(res, 200, { usage });
  } else if (operation === 'config' && (method === 'GET' || method === 'PUT')) {
    const config = method === 'GET' ? providerUsage.config(kind, id) : providerUsage.saveConfig(kind, id, objectBody(ctx));
    if (method === 'PUT') recordAudit(db, { actor_id: admin.id, actor_username: admin.username,
      action: `admin.${kind}.usage.config`, target: id, outcome: 'success' });
    json(res, 200, { config });
  } else throw new HttpError(404, 'not found');
}

async function route(ctx: Ctx): Promise<void> {
  const { req, res, url } = ctx;
  const path = url.pathname;
  const method = req.method ?? "GET";

  const report = /^\/api\/admin\/playback-quality\/(overview|live|sessions|incidents)(?:\/([^/]+))?$/.exec(path);
  if (report) {
    requireAdmin(ctx);
    res.setHeader('Cache-Control', 'no-store');
    if (method !== 'GET') throw new HttpError(405, 'method not allowed');
    if (!ctx.quality) throw new HttpError(503, 'quality reporting unavailable');
    json(res, 200, qualityReport(ctx.db, report[1]!, report[2], url.searchParams));
    return;
  }
  const batch = /^\/api\/books\/([^/]+)\/playback-quality\/batches$/.exec(path);
  if (batch) {
    res.setHeader('Cache-Control', 'no-store');
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    const { user, book } = requireBook(ctx, decodeURIComponent(batch[1]!));
    if (!ctx.quality) throw new HttpError(503, 'quality reporting unavailable');
    const input = objectBody(ctx);
    if (input.content_version !== (book.contentVersion ?? 1)) throw new HttpError(409, 'book content version changed');
    if (typeof input.chapter_ordinal !== 'number' || !Number.isSafeInteger(input.chapter_ordinal) ||
        !ctx.db.prepare('SELECT 1 FROM chapters WHERE book_id=? AND ordinal=?').get(book.id, input.chapter_ordinal)) {
      throw new HttpError(400, 'invalid chapter');
    }
    ctx.quality.accept(user.id, book.id, book.contentVersion ?? 1, input);
    json(res, 202, { accepted: true });
    return;
  }

  const create = /^\/api\/books\/([^/]+)\/playback-sessions$/.exec(path);
  const processPath = /^\/api\/books\/([^/]+)\/listening-processes\/([^/]+)$/.exec(path);
  const media = /^\/api\/playback-sessions\/([^/]+)(?:\/(timeline|audio|next-audio|activity))?$/.exec(path);
  if (create || processPath || media) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.headers.origin && !ctx.config.corsOrigins.includes(req.headers.origin) &&
        req.headers.origin !== 'https://' + req.headers.host && req.headers.origin !== 'http://' + req.headers.host) {
      throw new HttpError(403, 'origin denied');
    }
    if (create && method === 'POST') {
      const started = performance.now();
      const bookId = decodeURIComponent(create[1]!);
      const opened = await ctx.playback.open(req, bookId, objectBody(ctx), responseSignal(res));
      if (ctx.deliveries && ctx.user && 'sid' in opened) {
        const observation = ctx.deliveries.observe(res, { userId: ctx.user.id, bookId, ordinal: opened.chapter_ordinal }, started);
        observation.chapter(opened.duration_ms);
        json(res, 200, { ...opened, delivery_id: observation.id });
      } else json(res, 200, opened);
    } else if (processPath && (method === 'GET' || method === 'DELETE')) {
      json(res, 200, ctx.playback.control(req, decodeURIComponent(processPath[1]!), processPath[2]!));
    } else if (media) {
      const result = await ctx.playback.resource(req, res, media[1]!, media[2] ?? '', url, objectBody(ctx));
      if (result) json(res, 200, result);
    } else throw new HttpError(405, 'method not allowed');
    return;
  }

  if (path === '/api/admin/tasks/books' && method === 'GET') {
    routeAdminBookTasks(ctx, json);
    return;
  }
  if (path === '/api/admin/tasks' && method === 'GET') {
    routeAdminTasks(ctx, json);
    return;
  }

  const usage = /^\/api\/admin\/usage\/(ai|tts)\/([^/]+)(?:\/(config|refresh))?$/.exec(path);
  if (usage) {
    await routeProviderUsage(ctx, method, usage[1] === 'ai' ? 'ai' : 'tts', decodeURIComponent(usage[2]), usage[3]);
    return;
  }
  if (path.startsWith('/api/admin/tts/')) {
    await routeTtsAdmin(ctx, method, path.slice('/api/admin/tts/'.length));
    return;
  }
  if (path.startsWith('/api/admin/ai/')) {
    await routeAiAdmin(ctx, method, path.slice('/api/admin/ai/'.length));
    return;
  }

  if (path === "/api/health" && method === "GET") {
    // Public liveness probe: no user data, no config values, no provider detail.
    const tables = ["books", "users", "sessions", "audit_log"];
    const ok = tables.every((table) => {
      try {
        ctx.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
        return true;
      } catch {
        return false;
      }
    });
    json(res, ok ? 200 : 503, {
      status: ok ? "ok" : "degraded",
      api_version: API_VERSION,
      analyzer_version: ctx.worker.version,
    });
    return;
  }

  if (path === "/api/capabilities" && method === "GET") {
    json(res, 200, {
      name: "private-bookshelf",
      api_version: API_VERSION,
      source_url: ctx.config.sourceUrl || null,
      license: "AGPL-3.0-only",
      capabilities: {
        reader_open_v1: true,
        ...(ctx.playback.enabled && { virtual_chapter_v1: true }),
        ...(ctx.quality && { playback_quality_v1: true }),
        voices: ctx.ttsSettings.managed ? ctx.ttsSettings.publicVoices().length > 0 : ctx.config.ttsProvider !== 'disabled',
        analysis: true, multi_voice: !ctx.ttsSettings.managed, upstream_sources: false, anchor_speech: true, reading_plan_v1: true,
        tts_provider: ctx.ttsSettings.managed ? 'managed' : ctx.config.ttsProvider,
        analyzer_version: ctx.worker.version,
      },
    });
    return;
  }

  if (path === "/api/auth/login" && method === "POST") {
    const body = objectBody(ctx);
    const username = typeof body.username === "string" ? body.username : "";
    const password = typeof body.password === "string" ? body.password : "";
    const ip = clientIp(req.socket.remoteAddress, req.headers, ctx.config.trustedProxies);
    const retryAfterMs = ctx.loginGuard.retryAfterMs(ip, username);
    if (retryAfterMs > 0) {
      // Refused before any password work or audit write, so a flood cannot
      // burn scrypt CPU or grow the audit trail. Existing audit history is
      // never trimmed here; retention is a separate deployment policy. The
      // response does not say which dimension tripped or whether the
      // account exists.
      res.setHeader("Retry-After", Math.ceil(retryAfterMs / 1000));
      throw new HttpError(429, "too many login attempts");
    }
    const result = await ctx.sessions.login(username, password);
    if (!result) {
      ctx.loginGuard.recordFailure(ip, username);
      // Never attribute a failed attempt to an account: the guessed name is
      // recorded only as a short hash fingerprint for correlation.
      recordAudit(ctx.db, {
        action: AUDIT_ACTIONS.login, outcome: "failure",
        detail: `attempted_username_sha256=${attemptedUsernameFingerprint(username)}`,
      });
      throw new HttpError(401, "invalid credentials");
    }
    ctx.loginGuard.recordSuccess(ip, username);
    recordAudit(ctx.db, {
      actor_id: result.user.id, actor_username: result.user.username,
      action: AUDIT_ACTIONS.login, outcome: "success",
    });
    json(res, 200, {
      access_token: result.accessToken,
      refresh_token: result.refreshToken,
      token_type: "Bearer",
      access_expires_in_ms: result.accessExpiresInMs,
      user: result.user,
      capabilities: "/api/capabilities",
    });
    return;
  }

  if (path === "/api/auth/logout" && method === "POST") {
    ctx.sessions.logout(bearerToken(req.headers.authorization));
    json(res, 200, { ok: true });
    return;
  }

  if (path === "/api/auth/refresh" && method === "POST") {
    const body = objectBody(ctx);
    const token = typeof body.refresh_token === "string" ? body.refresh_token : "";
    const result = ctx.sessions.rotate(token);
    if (!result) throw new HttpError(401, "invalid refresh token");
    json(res, 200, {
      access_token: result.accessToken,
      refresh_token: result.refreshToken,
      token_type: "Bearer",
      access_expires_in_ms: result.accessExpiresInMs,
    });
    return;
  }

  // Everything below requires a valid session.
  requireUser(ctx);

  if (path === "/api/books" && method === "GET") {
    json(res, 200, { books: listVisibleBooks(ctx.db, ctx.user!).map(publicBook) });
    return;
  }

  const bookMatch = /^\/api\/books\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (bookMatch) {
    const bookId = decodeURIComponent(bookMatch[1]);
    const tail = bookMatch[2] ?? "";
    await routeBook(ctx, method, bookId, tail);
    return;
  }

  if (path === "/api/voices" && method === "GET") {
    const filters = {
      lang: url.searchParams.get('lang') ?? undefined,
      gender: url.searchParams.get('gender') ?? undefined,
      provider: url.searchParams.get('provider') ?? undefined,
    };
    if (ctx.ttsSettings.managed) {
      const voices = ctx.ttsSettings.publicVoices(filters).map((voice) => voice.kind === 'voice' && voice.provider === 'azure'
        ? { ...voice, stream_format: PCM_STREAM_FORMAT } : voice);
      json(res, 200, { voices, default_format: DEFAULT_FORMAT });
      return;
    }
    const voices = legacyPublicVoices(ctx, filters);
    json(res, 200, { voices, default_format: DEFAULT_FORMAT });
    return;
  }

  if ((path === '/api/tts/speak' || path === '/api/tts/stream') && method === 'POST') {
    await routeSpeak(ctx, path === '/api/tts/stream');
    return;
  }

  if (path === "/api/tts/usage" && method === "GET") {
    const admin = requireAdmin(ctx);
    const month = url.searchParams.get("month") ?? undefined;
    recordAudit(ctx.db, {
      actor_id: admin.id, actor_username: admin.username,
      action: AUDIT_ACTIONS.usageRead, outcome: "success", detail: month && /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month) ? month : null,
    });
    json(res, 200, { usage: usageReport(ctx.db), summary: usageSummary(ctx.db, month) });
    return;
  }

  const cleanupMatch = /^\/api\/admin\/cleanup-profiles(?:\/([^/]+))?$/.exec(path);
  if (cleanupMatch) {
    routeCleanupProfiles(ctx, method, cleanupMatch[1] === undefined ? undefined : decodeURIComponent(cleanupMatch[1]));
    return;
  }
  const libraryMatch = /^\/api\/admin\/(categories|book-groups)(?:\/([^/]+))?$/.exec(path);
  if (libraryMatch) {
    routeAdminLibrary(ctx, method, libraryMatch[1] === "categories", libraryMatch[2]);
    return;
  }

  if (path === "/api/admin/access-preview" && method === "POST") {
    requireAdmin(ctx);
    json(res, 200, previewBookAccess(ctx.db, objectBody(ctx)));
    return;
  }

  if (path === "/api/admin/books" && method === "POST") {
    const admin = requireAdmin(ctx);
    let input;
    try { input = parseBookInput(objectBody(ctx), true); }
    catch (error) { throw new HttpError(400, error instanceof AdminInputError ? error.message : "invalid book"); }
    const book = createBook(ctx.db, input);
    recordAudit(ctx.db, {
      actor_id: admin.id, actor_username: admin.username,
      action: "admin.book.create", target: book.id, outcome: "success",
    });
    json(res, 201, { book: { ...publicBook(book), enabled: book.enabled } });
    return;
  }

  if (path === "/api/admin/books" && method === "GET") {
    requireAdmin(ctx);
    // Admin sees all books including disabled ones (management view only).
    const formats = new Map(ctx.db.prepare('SELECT book_id, original_name FROM reading_files').all().map((row) => [
      String(row.book_id), /\.txt$/i.test(String(row.original_name)) ? 'TXT' : documentExtension(String(row.original_name))?.toUpperCase() ?? null,
    ]));
    json(res, 200, { books: listAdminBooks(ctx.db).map((book) => ({
      ...publicBook(book), enabled: book.enabled, format: formats.get(book.id) ?? null,
      content_version: book.contentVersion ?? 1, content_hash: book.contentHash,
    })) });
    return;
  }

  const bookContent = /^\/api\/admin\/books\/([^/]+)\/content(\/file)?$/.exec(path);
  if (bookContent && method === 'GET') {
    const admin = requireAdmin(ctx);
    const id = decodeURIComponent(bookContent[1]);
    if (bookContent[2]) {
      await sendCurrentBookFile(ctx, admin, id);
    } else {
      const content = withReadTransaction(ctx.db, () => ({
        ...ctx.imports.currentContent(id), can_revise_epub: ctx.epubImports.canRevise(id),
      }));
      json(res, 200, content);
    }
    return;
  }

  const txtRevision = /^\/api\/admin\/books\/([^/]+)\/txt-revision$/.exec(path);
  if (txtRevision && method === 'POST') {
    const admin = requireAdmin(ctx);
    json(res, 201, { import: await ctx.imports.revise(admin, decodeURIComponent(txtRevision[1])) });
    return;
  }
  const epubRevision = /^\/api\/admin\/books\/([^/]+)\/epub-revision$/.exec(path);
  if (epubRevision && method === 'POST') {
    const admin = requireAdmin(ctx);
    json(res, 201, { import: await ctx.epubImports.revise(admin, decodeURIComponent(epubRevision[1])) });
    return;
  }

  const deleteBookPath = /^\/api\/admin\/books\/([^/]+)\/delete-permanently$/.exec(path);
  if (deleteBookPath && method === 'POST') {
    const admin = requireAdmin(ctx);
    const id = decodeURIComponent(deleteBookPath[1]);
    deleteBookPermanently(ctx.db, ctx.readingFileGc, ctx.sharedAudio, admin, id, objectBody(ctx));
    ctx.aiJobs.abortBook(id);
    ctx.audioJobs.abortBook(id);
    ctx.castSuggestions.abortBook(id);
    void Promise.all([ctx.imports.discardBookDrafts(id), ctx.epubImports.discardBookDrafts(id)]).catch(() => {
      console.warn('[private-bookshelf] deleted book drafts could not be discarded');
    });
    setImmediate(() => {
      try { ctx.sharedAudio.reclaimUnreferenced(); }
      catch { console.warn('[private-bookshelf] deleted book audio could not be reclaimed'); }
    });
    json(res, 200, { ok: true });
    return;
  }

  const adminBookMatch = /^\/api\/admin\/books\/([^/]+)$/.exec(path);
  if (adminBookMatch) {
    const admin = requireAdmin(ctx);
    const bookId = decodeURIComponent(adminBookMatch[1]);
    const exists = ctx.db.prepare("SELECT 1 FROM books WHERE id = ?").get(bookId);
    if (!exists) throw new HttpError(404, "book not found");
    if (method === "PUT") {
      let input;
      try { input = parseBookInput(objectBody(ctx), false); }
      catch (error) { throw new HttpError(400, error instanceof AdminInputError ? error.message : "invalid book"); }
      const book = updateBook(ctx.db, bookId, input);
      recordAudit(ctx.db, {
        actor_id: admin.id, actor_username: admin.username,
        action: "admin.book.update", target: bookId, outcome: "success",
      });
      json(res, 200, { ok: true, book: { ...publicBook(book), enabled: book.enabled, content_hash: book.contentHash } });
      return;
    }
    if (method === "DELETE") {
      disableBook(ctx.db, bookId);
      recordAudit(ctx.db, {
        actor_id: admin.id, actor_username: admin.username,
        action: "admin.book.disable", target: bookId, outcome: "success",
      });
      json(res, 200, { ok: true });
      return;
    }
  }

  if (path === "/api/admin/users" && method === "GET") {
    requireAdmin(ctx);
    json(res, 200, { users: listUsers(ctx.db).map(publicAdminUser) });
    return;
  }

  if (path === "/api/admin/users" && method === "POST") {
    const admin = requireAdmin(ctx);
    let input;
    try { input = parseUserInput(objectBody(ctx), true); }
    catch (error) { throw new HttpError(400, error instanceof AdminInputError ? error.message : "invalid user"); }
    if (ctx.db.prepare("SELECT 1 FROM users WHERE username = ?").get(input.username)) {
      throw new HttpError(409, "username already exists");
    }
    const user = createUser(ctx.db, input);
    recordAudit(ctx.db, {
      actor_id: admin.id, actor_username: admin.username,
      action: "admin.user.create", target: user.id, outcome: "success",
    });
    json(res, 201, { user: publicAdminUser(user) });
    return;
  }

  const adminUserMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(path);
  if (adminUserMatch && method === "PUT") {
    const admin = requireAdmin(ctx);
    const userId = decodeURIComponent(adminUserMatch[1]);
    if (!ctx.db.prepare("SELECT 1 FROM users WHERE id = ?").get(userId)) {
      throw new HttpError(404, "user not found");
    }
    let input;
    let user;
    try {
      input = parseUserInput(objectBody(ctx), false);
      user = updateUser(ctx.db, userId, input);
    } catch (error) {
      if (error instanceof LastAdminError) {
        recordAudit(ctx.db, {
          actor_id: admin.id, actor_username: admin.username,
          action: "admin.user.update", target: userId, outcome: "denied", detail: error.code,
        });
        json(res, 409, { error: error.message, code: error.code });
        return;
      }
      if (error instanceof AdminInputError) throw new HttpError(400, error.message);
      throw error;
    }
    recordAudit(ctx.db, {
      actor_id: admin.id, actor_username: admin.username,
      action: "admin.user.update", target: userId, outcome: "success",
    });
    json(res, 200, { ok: true, user: publicAdminUser(user) });
    return;
  }

  if (path === "/api/admin/audit" && method === "GET") {
    const admin = requireAdmin(ctx);
    const markRead = () => recordAudit(ctx.db, {
      actor_id: admin.id, actor_username: admin.username,
      action: AUDIT_ACTIONS.auditRead, outcome: "success",
    });
    if (url.searchParams.get('paged') === '1') {
      try {
        const page = auditPage(ctx.db, url.searchParams);
        markRead();
        json(res, 200, page);
      } catch (failure) {
        if (failure instanceof AuditQueryError) throw new HttpError(400, failure.message);
        throw failure;
      }
    } else {
      const limit = Math.min(500, Math.max(1, Math.trunc(Number(url.searchParams.get('limit'))) || 100));
      markRead();
      json(res, 200, { entries: auditReport(ctx.db, limit) });
    }
    return;
  }

  const meMatch = /^\/api\/me\/books\/([^/]+)\/(cast|progress|reader-state|open|resume)$/.exec(path);
  if (meMatch) {
    const bookId = decodeURIComponent(meMatch[1]);
    const kind = meMatch[2];
    const { db } = ctx;
    if (method === 'GET' && (kind === 'open' || kind === 'resume' || kind === 'progress')) {
      const snapshot = withReaderBook(ctx, bookId, withReadTransaction, (user, book) => {
        if (kind === 'resume') return getReadingResume(db, user.id, bookId);
        const progress = getReadingProgress(db, user.id, bookId);
        if (kind === 'progress') return { progress };
        let state: ReaderStateSnapshot | null = null;
        try {
          state = ctx.readerState.getInTransaction(user.id, book);
        } catch (error) {
          if (!(error instanceof ReaderStateUnavailableError) || !db.isTransaction) throw error;
        }
        return { book: publicBook(book), content_version: bookVersionToken(book), progress, state, state_available: state !== null };
      });
      json(res, 200, snapshot);
      return;
    }
    if (kind === 'progress' && method === 'PUT') {
      withReaderBook(ctx, bookId, withImmediateTransaction, (user) => {
        const progress = parseReadingProgress(objectBody(ctx));
        if (!progress) throw new HttpError(400, 'invalid progress');
        if (!saveReadingProgress(db, user.id, bookId, progress)) throw new HttpError(404, 'chapter not found');
      });
      json(res, 200, { ok: true });
      return;
    }
    const { user, book } = requireBook(ctx, bookId);
    if (kind === 'reader-state') {
      if (method === 'GET') {
        requireContentVersion(url.searchParams.get('content_version') ?? undefined, bookVersionToken(book));
        json(res, 200, { state: ctx.readerState.get(user.id, book) });
        return;
      }
      if (method === 'PUT') {
        const { content_version, ...delta } = objectBody(ctx);
        if (Object.hasOwn(delta, 'bookmarks')) {
          if (content_version === undefined) throw new HttpError(400, 'content_version required');
          requireContentVersion(content_version, bookVersionToken(book));
        }
        if (delta.voice_id != null && delta.voice_id !== '@private-bookshelf/book-cast') {
          const voices = ctx.ttsSettings.managed ? ctx.ttsSettings.publicVoices() : legacyPublicVoices(ctx);
          if (typeof delta.voice_id !== 'string' || !voices.some(({ id }) => id === delta.voice_id)) {
            throw new HttpError(400, 'voice not available');
          }
        }
        json(res, 200, { state: ctx.readerState.update(user.id, book, delta) });
        return;
      }
    }
    if (kind === "cast") {
      if (method === "GET") {
        json(res, 200, { cast: getCast(ctx.db, user.id, bookId) });
        return;
      }
      if (method === "PUT") {
        const body = objectBody(ctx);
        if (!Array.isArray(body.cast)) throw new HttpError(400, "cast must be an array");
        const insert = ctx.db.prepare(`INSERT INTO user_cast
          (user_id, book_id, character_id, voice_id, rate) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, book_id, character_id) DO UPDATE SET
            voice_id = excluded.voice_id, rate = excluded.rate`);
        for (const entry of body.cast as unknown[]) {
          if (typeof entry !== "object" || entry === null) throw new HttpError(400, "invalid cast entry");
          const item = entry as Record<string, unknown>;
          const characterId = typeof item.character_id === "string" ? item.character_id : "";
          const voiceId = typeof item.voice_id === "string" ? item.voice_id : "";
          const rate = typeof item.rate === "number" ? item.rate : 1;
          if (!characterId || !voiceId || !getVoice(ctx.db, voiceId)?.enabled || rate < 0.5 || rate > 2) {
            throw new HttpError(400, "invalid cast entry");
          }
          insert.run(user.id, bookId, characterId, voiceId, rate);
        }
        recordAudit(ctx.db, {
          actor_id: user.id, actor_username: user.username,
          action: AUDIT_ACTIONS.castUpdate, target: bookId, outcome: "success",
        });
        json(res, 200, { cast: getCast(ctx.db, user.id, bookId) });
        return;
      }
    }
  }

  throw new HttpError(404, "not found");
}

async function routeBook(ctx: Ctx, method: string, bookId: string, tail: string): Promise<void> {
  const { res, url, db, config } = ctx;
  const { user, book } = requireBook(ctx, bookId);

  if (method === "GET" && tail === "") {
    res.setHeader('X-PBS-Content-Version', bookVersionToken(book));
    json(res, 200, { book: publicBook(book) });
    return;
  }
  if (method === 'POST' && tail === 'speech-plan') {
    const body = objectBody(ctx);
    const { voice_id, mode, content_version, playback_id, chapter_ordinal, source, start, end, plan_revision_id } = body;
    const fields = new Set(['voice_id','mode','content_version','playback_id','chapter_ordinal','source','start','end','plan_revision_id']);
    if (Object.keys(body).some(k=>!fields.has(k)) || typeof voice_id!=='string' || !voice_id ||
        (mode!=='buffered' && mode!=='pcm') || typeof content_version!=='string' || !validPlaybackId(playback_id) ||
        typeof chapter_ordinal!=='number' || !Number.isSafeInteger(chapter_ordinal) || chapter_ordinal<1 ||
        (source!=='text' && source!=='heading') || typeof start!=='number' || typeof end!=='number' ||
        (plan_revision_id!==undefined && typeof plan_revision_id!=='string')) throw new PlanConflict('invalid_anchor',400);
    requireContentVersion(content_version,bookVersionToken(book));
    const voice = ctx.ttsSettings.managed ? ctx.ttsSettings.resolveTarget(voice_id,{bookId}) : null;
    if (ctx.ttsSettings.managed ? !voice?.candidates.length : !getVoice(db,voice_id)?.enabled) throw new BookCastError('invalid_voice',400);
    if (mode==='pcm' && (!voice || voice.candidates.length!==1 || voice.candidates[0]?.voice.provider!=='azure' ||
        ctx.ttsSettings.getRoutingGroup(voice_id))) throw new PlanConflict('unsupported_format',400);
    const page = ctx.reading.open({bookId,userId:user.id,playbackId:playback_id,ordinal:chapter_ordinal,mode:'single'},
      {source,start,end},{plan_revision_id},true);
    json(res,200,{content_version,chapter_ordinal,source,plan_revision_id:page.plan.id,
      parts:page.parts.map(({start,end})=>({start,end})),next_offset:page.next_offset});
    return;
  }
  if (method === 'GET' && tail === 'book-cast') {
    const status = ctx.bookCast.getPlayback(user, bookId);
    if (status.reason === 'voice_unavailable') {
      const revision = ctx.bookCast.getSharedPlayback(user, bookId);
      if (ctx.sharedAudio.hasRevision({ ...revision, book_id: bookId })) {
        status.cast_revision_id = revision.cast_revision_id;
        status.ready = true;
        status.reason = null;
      }
    }
    json(res, 200, status);
    return;
  }
  if (method === 'POST' && tail === 'book-cast/activity') {
    const activity = objectBody(ctx);
    const { playback_id, chapter_ordinal, content_version, cast_revision_id, state } = activity;
    if (!validPlaybackId(playback_id) || typeof chapter_ordinal !== 'number' || !Number.isSafeInteger(chapter_ordinal) ||
        chapter_ordinal < 1 || !getChapter(db, bookId, chapter_ordinal) || typeof content_version !== 'number' ||
        typeof cast_revision_id !== 'string' || (state !== 'playing' && state !== 'paused' && state !== 'completed' && state !== 'ended')) {
      throw new BookCastError('invalid_anchor', 400);
    }
    const token = { content_version, cast_revision_id };
    const process = ctx.playback.compat(ctx.req, bookId, user, playback_id, chapter_ordinal);
    atomic(db,()=>{
      const sessionId = process?.id ?? playback_id.toLowerCase();
      // A client-supplied playback ID alone must not create inventory demand.
      const hasLease = activity.sequence !== undefined && db.prepare(`SELECT 1 FROM tts_plan_sessions
        WHERE book_id=? AND user_id=? AND playback_id=? AND mode='cast' AND chapter_ordinal=?
          AND content_version=? AND cast_revision_id=? AND expires>?`)
        .get(bookId, user.id, playback_id.toLowerCase(), chapter_ordinal, content_version, cast_revision_id, Date.now());
      const progress = !hasLease ? undefined : ctx.playback.progress.report({
        book_id: bookId, user_id: user.id, session_id: sessionId, ordinal: chapter_ordinal, ...token,
      }, playback_id.toLowerCase(), state, activity, true);
      if (progress?.duplicate) return;
      if (state === 'completed') {
        const finished = progress?.covered && ctx.sharedAudio.finish(bookId, user.id, playback_id, chapter_ordinal, token);
        if (finished && process && typeof activity.manifest_id === 'string') {
          db.prepare('INSERT OR IGNORE INTO tts_plan_finished VALUES(?,?,?,?)').run(bookId, user.id, process.id, activity.manifest_id);
        }
      } else ctx.sharedAudio.touch(bookId, user.id, process?.id ?? playback_id, chapter_ordinal, token, state !== 'playing');
      ctx.reading.activity({bookId,userId:user.id,playbackId:playback_id,ordinal:chapter_ordinal,mode:'cast'},
        {plan_revision_id:activity.plan_revision_id,manifest_id:activity.manifest_id},cast_revision_id,state);
      ctx.bookCast.readerActivity(user, bookId, token, playback_id, chapter_ordinal, state);
    });
    json(res, 200, { ok: true });
    return;
  }
  if (method === 'POST' && (tail === 'book-cast/plan' || tail === 'book-cast/speak')) {
    await routeBookCast(ctx, bookId, user, tail === 'book-cast/speak' ? 'speak' : 'plan');
    return;
  }
  if (method === 'GET' && tail === 'book-cast/available-audio') {
    await routeBookCast(ctx, bookId, user, 'available-audio');
    return;
  }

  if (method === 'GET' && tail === 'file') {
    const lookup = db.prepare('SELECT epub_hash, content_hash FROM reading_files WHERE book_id = ?');
    const stored = lookup.get(bookId);
    let epub: Buffer;
    if (stored) {
      if (stored.content_hash !== book.contentHash) throw new HttpError(422, 'reading file unavailable');
      try {
        epub = await readReadingFile(config.dbPath, String(stored.epub_hash));
      } catch {
        throw new HttpError(422, 'reading file unavailable');
      }
    } else {
      const chapters = listChapters(db, bookId);
      if (!chapters.length) throw new HttpError(404, 'book has no reading content');
      epub = readerEpub(book, chapters);
    }
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', epub)).toString('hex');
    if (res.destroyed) return;
    const current = ctx.sessions.authenticate(bearerToken(ctx.req.headers.authorization));
    if (current?.id !== user.id) throw new HttpError(401, 'authentication required');
    const latest = requireBook({ ...ctx, user: current }, bookId).book;
    requireContentVersion(bookVersionToken(book), bookVersionToken(latest));
    if (stored?.epub_hash !== lookup.get(bookId)?.epub_hash ||
        (!stored && (book.title !== latest.title || book.author !== latest.author || book.language !== latest.language))) {
      throw new HttpError(409, 'book content version changed');
    }
    if (!epub.length || (stored && hash !== stored.epub_hash)) throw new HttpError(422, 'reading file unavailable');
    res.setHeader('X-PBS-File-SHA256', hash);
    res.setHeader('X-PBS-Content-Version', bookVersionToken(book));
    binary(res, 200, 'application/epub+zip', epub);
    return;
  }

  if (method === "GET" && tail === "chapters") {
    json(res, 200, { chapters: listChapterSummaries(db, bookId).map((chapter) => publicChapter(chapter)) });
    return;
  }

  const chapterMatch = /^chapters\/(\d+)$/.exec(tail);
  if (method === "GET" && chapterMatch) {
    const chapter = getChapter(db, bookId, Number(chapterMatch[1]));
    if (!chapter) throw new HttpError(404, "chapter not found");
    requireContentVersion(url.searchParams.get('content_version') ?? undefined, bookVersionToken(book));
    json(res, 200, { chapter: { ...publicChapter(chapter, true), content_version: bookVersionToken(book) } });
    return;
  }

  if (method === "GET" && tail === "cover") {
    sendBookCover(ctx, bookId);
    return;
  }

  if (method === "POST" && tail === "analysis:ensure") {
    const job = await ctx.worker.ensure(bookId, user.id);
    requireContentVersion(job.contentHash, requireBook(ctx, bookId).book.contentHash);
    recordAudit(ctx.db, {
      actor_id: user.id, actor_username: user.username,
      action: AUDIT_ACTIONS.analysisEnsure, target: bookId,
      outcome: job.status === "ready" ? "success" : "failure",
      detail: job.analyzerVersion,
    });
    json(res, 200, {
      status: job.status, job_id: job.id, analyzer_version: job.analyzerVersion,
      error: job.error,
    });
    return;
  }

  if (method === "POST" && tail === "analysis:retry") {
    const job = await ctx.worker.retry(bookId, user.id);
    requireContentVersion(job.contentHash, requireBook(ctx, bookId).book.contentHash);
    recordAudit(ctx.db, {
      actor_id: user.id, actor_username: user.username,
      action: AUDIT_ACTIONS.analysisRetry, target: bookId,
      outcome: job.status === "ready" ? "success" : "failure",
    });
    json(res, 200, {
      status: job.status, job_id: job.id, analyzer_version: job.analyzerVersion,
      error: job.error,
    });
    return;
  }

  if (method === "GET" && tail === "analysis") {
    const job = cachedJob(db, bookId, ctx.worker.version) ?? latestJob(db, bookId, ctx.worker.version);
    const status = job?.status ?? "none";
    const ready = status === "ready" && job?.analyzerVersion === ctx.worker.version;
    json(res, 200, {
      status,
      analyzer_version: ctx.worker.version,
      error: job?.error ?? null,
      ...(ready ? analysisResult(db, bookId) : { characters: [], segments: [] }),
    });
    return;
  }

  if (method === "GET" && tail === "analysis/status") {
    const job = cachedJob(db, bookId, ctx.worker.version) ?? latestJob(db, bookId, ctx.worker.version);
    json(res, 200, {
      status: job?.status ?? "none",
      analyzer_version: ctx.worker.version,
      error: job?.error ?? null,
    });
    return;
  }

  throw new HttpError(404, "not found");
}

function validPlaybackId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

function readCastRange(body: Record<string, unknown>, speak: boolean): BookCastRange {
  const fields = new Set(['chapter_ordinal', 'source', 'start', 'end', 'content_version', 'cast_revision_id', 'playback_id']);
  fields.add('plan_revision_id');
  fields.add('manifest_id');
  if (!speak) { fields.add('plan_protocol'); fields.add('listening_process_id'); }
  if ((!speak && body.plan_protocol !== undefined && body.plan_protocol !== 1) ||
      (body.plan_protocol === 1 && !validPlaybackId(body.playback_id)) ||
      (body.plan_revision_id !== undefined && typeof body.plan_revision_id !== 'string') ||
      (body.manifest_id != null && typeof body.manifest_id !== 'string')) throw new BookCastError('invalid_anchor',400);
  if (speak) for (const key of ['rate', 'sentence_start']) fields.add(key);
  const { chapter_ordinal, source, start, end, content_version, cast_revision_id } = body;
  if (Object.keys(body).some((key) => !fields.has(key)) ||
      typeof chapter_ordinal !== 'number' || typeof start !== 'number' || typeof end !== 'number' ||
      typeof content_version !== 'number' || (source !== 'heading' && source !== 'text') ||
      (cast_revision_id !== undefined && typeof cast_revision_id !== 'string')) {
    throw new BookCastError('invalid_anchor', 400);
  }
  return { chapter_ordinal, source, start, end, content_version,
    cast_revision_id: typeof cast_revision_id === 'string' ? cast_revision_id : undefined };
}

function readAvailableCastInput(ctx: Ctx): Record<string, unknown> {
  const header = ctx.req.headers['x-pbs-cast-range'];
  if (typeof header !== 'string' || ctx.url.search) throw new BookCastError('invalid_anchor', 400);
  let input: unknown;
  try { input = JSON.parse(decodeURIComponent(header)); }
  catch { throw new BookCastError('invalid_anchor', 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BookCastError('invalid_anchor', 400);
  const body = input as Record<string, unknown>;
  if (typeof body.plan_revision_id !== 'string' || !body.plan_revision_id ||
      typeof body.manifest_id !== 'string' || !body.manifest_id) {
    throw new BookCastError('invalid_anchor', 400);
  }
  return body;
}

async function routeBookCast(ctx: Ctx, bookId: string, user: User, mode: 'plan' | 'speak' | 'available-audio') {
  const { req, res, db, ttsSettings, ttsRouter, bookCast, castPlayback, sharedAudio, castAudio } = ctx;
  const availableOnly = mode === 'available-audio';
  const body = availableOnly ? readAvailableCastInput(ctx) : objectBody(ctx);
  const range = readCastRange(body, mode !== 'plan');
  const { playback_id,plan_revision_id,manifest_id } = body;
  const binding = {bookId,userId:user.id,playbackId:typeof playback_id==='string'?playback_id:'',ordinal:range.chapter_ordinal,mode:'cast' as const};
  const claim = {plan_revision_id,manifest_id};
  const requested = {...range,source:range.source!} as ReadingRange;
  if (mode === 'plan') {
    if (playback_id !== undefined && !validPlaybackId(playback_id)) throw new BookCastError('invalid_anchor', 400);
    const modern = body.plan_protocol===1;
    if (modern && range.cast_revision_id!==undefined && plan_revision_id===undefined) throw new PlanConflict();
    if (body.listening_process_id !== undefined && !modern) throw new BookCastError('invalid_anchor', 400);
    const prepare = () => {
      const process = ctx.playback.compat(req, bookId, user, binding.playbackId, range.chapter_ordinal, body.listening_process_id);
      const plan = bookCast.planReaderChapter(user, bookId, range, binding.playbackId || undefined);
      const analysisId = bookCast.getSharedPlayback(user,bookId).analysis_revision_id;
      const page = ctx.reading.open(binding,requested,claim,modern,{id:plan.cast_revision_id,cacheable:plan.cacheable,analysisId});
      if (binding.playbackId) sharedAudio.touch(bookId, user.id, process?.id ?? binding.playbackId, range.chapter_ordinal, plan);
      return { plan, page, process };
    };
    const { plan, page, process } = body.listening_process_id === undefined ? prepare() : atomic(db, prepare);
    const revisions = modern ? {...(process && {process_generation: process.generation}),plan_protocol:1,plan_revision_id:page.plan.id,manifest_id:page.manifest?.id??null} : {};
    if (page.plan.origin!=='legacy') {
      json(res,200,{...plan,...revisions,parts:page.parts.map(({start,end,character_id})=>({start,end,character_id:plan.cacheable?character_id:null})),next_offset:page.next_offset});
      return;
    }
    const chapter = getChapter(db, bookId, range.chapter_ordinal)!;
    const text = plan.source === 'heading' ? chapter.title : chapter.text;
    const { book } = requireBook(ctx, bookId);
    const storageChapter = binding.playbackId ? sharedAudio.playbackChapter(plan, user.id, process?.id ?? binding.playbackId) : plan;
    const cached = plan.cacheable ? sharedAudio.cachedRanges({
      ...storageChapter, start: range.start, end: plan.next_offset ?? range.end,
    }) : [];
    const pageEnd = plan.next_offset ?? range.end;
    const audible = /[\p{L}\p{N}\p{S}]/u;
    const parts = cached.length === 0 ? canonicalBoundaries(text, plan, book.language) : plan.parts.flatMap((part) => {
      // Reuse recordings at generation boundaries. A leading or trailing
      // punctuation difference must not require fresh synthesis or repeat speech.
      const result = [];
      let cursor = part.start;
      const gap = (end: number) => canonicalBoundaries(text, {
        source: plan.source, parts: [{ start: cursor, end, character_id: part.character_id }],
      }, book.language);
      for (const clip of cached) {
        if (clip.end <= cursor || clip.start >= part.end) continue;
        if (clip.start < cursor && (cursor !== range.start || audible.test(text.slice(clip.start, cursor)))) continue;
        if (clip.end > part.end && (part.end !== pageEnd || audible.test(text.slice(part.end, clip.end)))) continue;
        if (clip.start > cursor) result.push(...gap(clip.start));
        result.push({ ...clip, character_id: part.character_id });
        cursor = clip.end;
      }
      if (cursor < part.end) result.push(...gap(part.end));
      return result;
    });
    json(res, 200, { ...plan, ...revisions, parts });
    return;
  }
  const process = ctx.playback.compat(req, bookId, user, binding.playbackId, range.chapter_ordinal);
  const { rate, sentence_start } = body;
  if (!range.cast_revision_id || !validPlaybackId(playback_id) ||
      typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0.5 || rate > 2 ||
      typeof sentence_start !== 'number' || !Number.isSafeInteger(sentence_start) || sentence_start < 0 || sentence_start >= range.end) {
    throw new BookCastError('invalid_anchor', 400);
  }
  const token = { content_version: range.content_version, cast_revision_id: range.cast_revision_id };
  const result = bookCast.resolveReaderSegment(user, bookId, { ...range, ...token }, playback_id);
  const part = result.parts[0];
  if (!part || result.parts.length !== 1 || result.next_offset !== null || !part.text.trim() ||
      (sentence_start > range.start && /[\p{L}\p{N}\p{S}]/u.test(part.text.slice(0, sentence_start - range.start)))) {
    throw new BookCastError('invalid_anchor', 400);
  }
  const target = ctx.reading.resolve(binding,requested,claim,{id:token.cast_revision_id,cacheable:result.cacheable,
    analysisId:bookCast.getSharedPlayback(user,bookId).analysis_revision_id});
  const selected=target.part;
  if (selected && result.cacheable && selected.character_id!==part.character_id) throw new BookCastError('invalid_anchor',400);
  const key: SharedAudioKey = { ...token, ...(target.manifest && physical(target.manifest)), book_id: bookId, chapter_ordinal: range.chapter_ordinal, source: result.source,
    start: range.start, end: range.end };
  const beforeAttempt = () => {
    const current = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    if (current?.id !== user.id) throw new HttpError(401, 'authentication required');
    if (process) ctx.playback.compat(req, bookId, current, playback_id, range.chapter_ordinal);
    bookCast.assertReaderCurrent(current, bookId, token, playback_id, range.chapter_ordinal);
    if (plan_revision_id!==undefined) ctx.reading.check(binding,claim,token.cast_revision_id);
  };
  const observeDelivery = () => {
    const delivery = ctx.deliveries?.observe(res, { userId: user.id, bookId, ordinal: range.chapter_ordinal });
    if (target.manifest && !target.temporary) delivery?.clip(target.manifest.id, result.source, range.start, range.end);
    return delivery;
  };
  const delivery = availableOnly ? undefined : observeDelivery();
  const affinity = JSON.stringify([user.id, bookId, result.cast_revision_id, playback_id, range.chapter_ordinal]);
  const role = part.voice_id === result.narration_voice_id ? null : part.character_id;
  const roleKey = JSON.stringify(role);
  const previous = castPlayback.get(affinity, roleKey);
  const origin=selected?.sentence_start??sentence_start;
  const sentence = range.source === 'heading' ? -origin - 1 : origin;
  const retainVoice = !!previous && (result.fallback === 'hold' ||
    (range.start > origin && previous.sentenceStart === sentence));
  const canUseVoice = (voice: string | null) => !retainVoice || previous?.voiceId === voice;
  const send = (audio: SynthesisResult, actualVoiceId: string | null, cacheHit: boolean) => {
    beforeAttempt();
    if (actualVoiceId) castPlayback.put(affinity, roleKey, { voiceId: actualVoiceId, sentenceStart: sentence });
    res.setHeader('X-PBS-Audio-Rate', 'client');
    if (cacheHit) (availableOnly ? observeDelivery() : delivery)?.shared();
    res.setHeader('X-PBS-Audio-Source', cacheHit ? 'shared' : 'live');
    replyAudio(res, audio);
  };
  const storageKey = sharedAudio.playbackChapter(key, user.id, process?.id ?? playback_id);
  let cached: ReturnType<SharedAudio['get']> = null;
  if (result.cacheable && !target.temporary) {
    try { cached = sharedAudio.get(storageKey); }
    catch (error) {
      if (!availableOnly || !(error instanceof Error) || error.message !== 'audio_corrupt') throw error;
    }
  }
  if (cached) {
    const preserveCache = cached.record.inherited || cached.record.voice_independent;
    if (preserveCache || canUseVoice(cached.record.actual_voice_id)) {
      const release = () => { res.off('finish', release); res.off('close', release); cached.release(); };
      res.once('finish', release);
      res.once('close', release);
      try {
        send({ audio: cached.audio, contentType: cached.contentType, provider: cached.record.provider ?? 'shared' },
          preserveCache ? null : cached.record.actual_voice_id, true);
      } catch (error) { release(); throw error; }
      return;
    }
    cached.release();
  }

  if (availableOnly) {
    beforeAttempt();
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }

  if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');
  const text = selected ? part.text : part.text.trim();
  const chars = [...text].length;
  const personalLimit = ctx.config.ttsMonthlyCharLimit;
  const pinned = result.cacheable === false ? undefined : sharedAudio.chapterVoice(storageKey, roleKey)?.actual_voice_id;
  const request = {
    voiceId: part.voice_id, bookId, userId: user.id, text, rate: 1, format: DEFAULT_FORMAT, castAssigned: true,
    ...(selected && {reading:{start:selected.start,marks:selected.pronunciations}}),
    preferredVoiceId: previous?.voiceId ?? pinned, keepVoice: retainVoice,
    signal: responseSignal(res), beforeAttempt, recoverClip: () => null, personalLimit, observeDispatch: delivery?.dispatch,
  } satisfies ManagedSpeakRequest;
  delivery?.queue();
  const onSynthesis = () => {
    recordAudit(db, { actor_id: user.id, actor_username: user.username, action: AUDIT_ACTIONS.speak,
      target: bookId, outcome: 'success', detail: `chars=${chars}; mode=cast` });
  };
  const candidates = ttsSettings.resolveTarget(part.voice_id, { admin: true })?.candidates
    .filter(({ account }) => ttsSettings.canSendBook(bookId, account.id)) ?? [];
  if (castAudio && !target.temporary && target.manifest?.state==='active' && storageKey.cast_revision_id === key.cast_revision_id && result.cacheable !== false && !cached &&
      (!retainVoice || pinned === previous?.voiceId) &&
      candidates.some(({ account }) => account.allowStorage)) {
    try {
      const { audio, cacheHit } = await castAudio.generateShared(key, role, request, onSynthesis);
      if (!canUseVoice(audio.actualVoiceId)) throw new AudioJobError('voice_pin_mismatch', 409);
      send(audio, audio.actualVoiceId, cacheHit);
      return;
    } catch (error) {
      // Only a pre-dispatch rejection may select a non-storing real-time candidate.
      if (!(error instanceof ManagedTtsRoutingError) || error.code !== 'no_candidate' ||
          !candidates.some(({ account }) => !account.allowStorage)) throw error;
    }
  }
  const audio = await ttsRouter.speak(request);
  onSynthesis();
  send(audio, audio.actualVoiceId, false);
}

const SPEECH_ANCHOR_FIELDS = new Set([
  'book_id', 'content_version', 'voice_id', 'rate', 'chapter_ordinal', 'source', 'start', 'end', 'playback_id', 'plan_revision_id',
]);

function readSpeechAnchor(body: Record<string, unknown>) {
  const { book_id, content_version, voice_id, rate, chapter_ordinal, source, start, end } = body;
  if (Object.keys(body).some((key) => !SPEECH_ANCHOR_FIELDS.has(key)) ||
      typeof book_id !== 'string' || !book_id ||
      typeof content_version !== 'string' || !content_version || content_version.length > 128 ||
      typeof voice_id !== 'string' || !voice_id || (rate !== undefined && typeof rate !== 'number') ||
      typeof chapter_ordinal !== 'number' || !Number.isSafeInteger(chapter_ordinal) || chapter_ordinal < 1 ||
      (source !== 'heading' && source !== 'text') ||
      typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 ||
      typeof end !== 'number' || !Number.isSafeInteger(end) || end <= start) {
    throw new HttpError(400, 'invalid speech anchor');
  }
  return { book_id, chapter_ordinal, source, start, end } as const;
}

function resolveSpeechAnchor(db: DatabaseSync, anchor: ReturnType<typeof readSpeechAnchor>, maxChars: number): string {
  const chapter = getChapter(db, anchor.book_id, anchor.chapter_ordinal);
  if (!chapter) throw new HttpError(404, 'chapter not found');
  const source = anchor.source === 'heading' ? chapter.title : chapter.text;
  if (anchor.end > source.length) throw new HttpError(400, 'invalid speech anchor');
  if (anchor.end - anchor.start > maxChars * 2) throw new HttpError(400, `text must be 1–${maxChars} characters`);
  const text = source.slice(anchor.start, anchor.end);
  if (!text.isWellFormed()) throw new HttpError(400, 'invalid speech anchor');
  return text;
}

async function routeSpeak(ctx: Ctx, streaming: boolean): Promise<void> {
  const { req, res, db, config, ttsRouter } = ctx;
  const user = requireUser(ctx);
  const body = objectBody(ctx);
  const bookId = typeof body.book_id === 'string' ? body.book_id : null;
  if (body.book_id !== undefined && !bookId) throw new HttpError(400, 'invalid book_id');
  if (streaming && !ttsRouter) throw new HttpError(400, 'streaming requires an eligible voice');
  const anchored = streaming || (ttsRouter !== null && bookId !== null) ||
    ['chapter_ordinal', 'source', 'start', 'end'].some((key) => Object.hasOwn(body, key));
  const anchor = anchored ? readSpeechAnchor(body) : null;
  const planned=body.playback_id!==undefined || body.plan_revision_id!==undefined;
  if (planned && (!anchor || !validPlaybackId(body.playback_id) || typeof body.plan_revision_id!=='string')) {
    throw new PlanConflict('invalid_anchor',400);
  }
  const binding = planned && anchor ? {bookId:anchor.book_id,userId:user.id,playbackId:String(body.playback_id),ordinal:anchor.chapter_ordinal,mode:'single' as const} : null;
  if (bookId === null && body.content_version !== undefined) throw new HttpError(400, 'book_id required for content version');

  const voiceId = typeof body.voice_id === 'string' ? body.voice_id : '';
  const rate = typeof body.rate === 'number' ? body.rate : 1;
  const format = streaming ? TTS_STREAM_FORMAT : typeof body.format === 'string' ? body.format : DEFAULT_FORMAT;
  if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) throw new HttpError(400, 'rate must be 0.5–2');
  const voice = ttsRouter ? null : getVoice(db, voiceId);
  if (!ttsRouter && (!voice || !voice.enabled)) throw new HttpError(400, 'unknown or disabled voice_id');

  // Recheck the shared ACL and content version before every provider attempt and audio delivery.
  const checkBook = () => {
    // Fixed previews lack a book binding, but still require a live session through delivery.
    const current = ctx.sessions.authenticate(bearerToken(req.headers.authorization));
    if (current?.id !== user.id) throw new HttpError(401, 'authentication required');
    if (bookId === null) return;
    const book = readableBook(db, current, bookId);
    if (!book) {
      recordAudit(db, {
        actor_id: user.id, actor_username: user.username,
        action: AUDIT_ACTIONS.speakDenied, target: knownAuditBook(db, bookId), outcome: "denied",
      });
      throw new HttpError(404, "book not found");
    }
    requireBookWriteVersion(body.content_version, book);
    if (binding) ctx.reading.check(binding,{plan_revision_id:body.plan_revision_id});
  };
  checkBook();

  const maxChars = streaming ? 240 : 2000;
  const text = anchor ? resolveSpeechAnchor(db, anchor, maxChars) : typeof body.text === 'string' ? body.text.trim() : '';
  const chars = [...text].length;
  if (!text.trim() || chars > maxChars) throw new HttpError(400, `text must be 1–${maxChars} characters`);
  if (ttsRouter && bookId === null && text !== TTS_PREVIEW) throw new HttpError(400, 'book_id required for custom speech');

  const personalLimit = config.ttsMonthlyCharLimit;
  const signal = responseSignal(res);
  const track = () => {
    recordAudit(db, { actor_id: user.id, actor_username: user.username,
      action: AUDIT_ACTIONS.speak, target: bookId, outcome: 'success', detail: `chars=${chars}` });
  };
  const selected = binding && anchor ? ctx.reading.resolve(binding,anchor,{plan_revision_id:body.plan_revision_id}).part : undefined;
  const reading = selected ? {start:selected.start,marks:selected.pronunciations}:undefined;
  const delivery = anchor && bookId ? ctx.deliveries?.observe(res, { userId: user.id, bookId, ordinal: anchor.chapter_ordinal }) : undefined;
  delivery?.queue();
  const request = { voiceId, bookId, userId: user.id, text, reading, rate, format, signal, personalLimit,
    preview: bookId === null, beforeAttempt: checkBook, observeDispatch: delivery?.dispatch };
  if (streaming && ttsRouter) {
    await ttsRouter.speakStream(request, (audio) => relayPcm(res, audio, signal, checkBook));
    track();
    return;
  }
  let result: SynthesisResult;
  if (ttsRouter) {
    result = await ttsRouter.speak(request);
  } else {
    if (config.ttsProvider === 'disabled' || !voice) throw new HttpError(503, 'speech is not configured');
    try {
      const provider = providerForVoice(voice, config);
      result = await trackUnmanagedTtsAttempt(db, { provider: provider.id, voiceId, bookId, userId: user.id, chars, signal, personalLimit },
        () => provider.synthesize({ text, voice, rate, format, reading }, signal));
    } catch (error) {
      if (error instanceof TtsUsageError) throw error;
      const message = error instanceof Error ? error.message : 'synthesis failed';
      if (message.startsWith('unsupported format') || message.startsWith('format ') || message.includes('not available')) {
        throw new HttpError(400, message);
      }
      throw new HttpError(502, 'synthesis provider failed');
    }
  }

  track();
  checkBook();
  replyAudio(res, result);
}
