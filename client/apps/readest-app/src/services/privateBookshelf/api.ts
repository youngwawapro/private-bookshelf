/**
 * The ONLY network client for Private Bookshelf — NEW CODE, not upstream.
 *
 * Hard boundaries:
 *  - every request goes to the configured own-server origin (/api/* only);
 *  - no TTS endpoint/key/model path/token is ever read from config or UI;
 *  - `speak` returns opaque audio bytes; provider internals stay on the server;
 *  - with `bookId`, the server enforces its shared book-permission gate first.
 */

import { apiUrl, type HostConfig } from './config';
import type { QualityBatch, QualityQuery, QualityReport, QualitySection } from './qualityTypes';
import { openProgressiveAudio } from './progressiveAudio';
import { capturePlaybackDiagnosticEmitter } from './playbackQuality';
import {
  canPersistRotatedSession, clearSessionRecovery, loadSession, persistRotatedSession,
  type Session,
} from './session';
import { isRetryableStatus, isSafeToRetry, withRetry } from './retry';
import { PCM_STREAM_FORMAT } from './types';
import type {
  AnalysisResult, Book, Capabilities, CastBinding, Chapter, ChapterRef,
  AccessPreview, AccessSettings, AdminBook, AdminBookContent, AdminUser, BookCategory, BookDeletionInput, BookGroup, CleanupProfile, CleanupProfileInput,
  AiAccount, AiAccountConfig, AiAccountConfigInput, AiBookPolicy, AiCatalogAccount, AiJob, AiJobAction, AiJobDetail, AiModel, AiModelInput, AiProbe, AiRevision, AiSettings,
  AudioCleanupResult, AudioInventoryItem, AudioJob, AudioJobAction, AudioJobScope, AudioStorage, AuditFilters, AuditPage,
  BookAudioPage, BookCastActivity, BookCastAdmin, BookCastAvailability, BookCastBindingInput, BookCastDraftInput, BookCastPlan, BookCastPlanInput, BookCastRangeInput, BookCastRegeneration,
  EpubImportPreview, ImportedBook, ProviderUsageConfig, ProviderUsageConfigInput, ProviderUsageSnapshot,
  PublicUser, ReaderStatePatch, ReaderStateSnapshot, SpeakOptions, SpeechPlan, SpeechPlanInput, TxtCleanupRule, TxtImportPreview, TxtPreviewSettings, Voice,
  TtsAccount, TtsAccountConfig, TtsAccountConfigInput, TtsManagedUsage, TtsVisibility, TtsVoiceConfigInput, TtsVoiceCreate, TtsVoiceGroup, TtsVoiceGroupDraft,
  VirtualPart,
} from './types';

export type ReadingProgress = {
  chapter: number;
  position: number;
  cfi: string | null;
  chapter_title?: string | null;
  book_fraction?: number | null;
};

export type ApiClientOptions = {
  host: HostConfig;
  session: () => Session | null;
  /**
   * Notification that this login's tokens rotated, for in-memory/UI adoption
   * only. Persistence is NOT the callback's job: rotate() writes the rotated
   * session through the shared storage layer (single-entry primary, or the
   * shared recovery entry when that write fails) before notifying, so shelf,
   * reader and companion instances all resolve the same session via
   * loadSession() even if this callback throws or its view has gone away.
   */
  onSessionRefreshed?: (session: Session) => void;
  fetchImpl?: typeof fetch;
};

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  deliveryId?: string;
  retryAfterSeconds?: number;
  retryAtMs?: number;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const PCM_STREAM_PATH = '/api/tts/stream';
// One original-speed 24 kHz PCM chapter. Only the current and immediate successor may be resident.
export const MAX_VIRTUAL_AUDIO_BYTES = 96 * 1024 * 1024;

export class VirtualAudioLimitError extends Error {
  constructor() {
    super('virtual audio exceeds the allowed size');
  }
}

async function readBoundedWav(response: Response): Promise<Blob> {
  const expected = Number(response.headers.get('content-length'));
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (response.status !== 200 || type !== 'audio/wav' || !Number.isSafeInteger(expected) ||
      expected <= 0 || expected > MAX_VIRTUAL_AUDIO_BYTES || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    if (expected > MAX_VIRTUAL_AUDIO_BYTES) throw new VirtualAudioLimitError();
    throw new Error('invalid chapter audio response');
  }
  // Let the browser spool the Blob. Do not allocate a second chapter-sized ArrayBuffer on the JS heap.
  let bytes = 0;
  const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > expected) throw new VirtualAudioLimitError();
      controller.enqueue(chunk);
    },
    flush() { if (bytes !== expected) throw new Error('incomplete chapter audio'); },
  }));
  return new Response(bounded, { headers: { 'Content-Type': 'audio/wav' } }).blob();
}

export type PlaybackSessionCreateInput = {
  playback_id: string; request_id: string; chapter_ordinal: number; content_version: number;
  reader_version: string; cast_revision_id: string; source: 'heading' | 'text'; offset: number;
  plan_revision_id?: string; manifest_id?: string;
};
export type PlaybackSessionCreateResponse = {
  delivery_id?: string;
  mode: string; reason?: string; sid?: string; process_generation?: string; duration_ms?: number; start_position_ms?: number;
  media_revision?: string;
  playback_id?: string; book_id?: string; chapter_ordinal?: number; content_version?: number; cast_revision_id?: string;
  plan_revision_id?: string; manifest_id?: string;
};
export type PlaybackProcessState = { state: string; process_generation: string };

function speechBody(options: SpeakOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...(options.anchor ? {
      chapter_ordinal: options.anchor.chapter_ordinal,
      source: options.anchor.source,
      start: options.anchor.start,
      end: options.anchor.end,
      ...(options.anchor.playback_id !== undefined ? {
        playback_id: options.anchor.playback_id,
        plan_revision_id: options.anchor.plan_revision_id,
      } : {}),
    } : { text: options.text }),
    voice_id: options.voiceId,
    rate: options.rate ?? 1,
  };
  if (options.bookId) body['book_id'] = options.bookId;
  if (options.contentVersion) body['content_version'] = options.contentVersion;
  return body;
}

async function apiError(response: Response, operation: string, path = ''): Promise<ApiError> {
  const message = `${operation}: ${response.status}`;
  const readerState = /^\/api\/me\/books\/[^/]+\/reader-state$/u.test(path);
  const codeResponse = path.includes('/playback-sessions') || path.includes('/listening-processes/') || path.startsWith('/api/admin/ai/') || path.startsWith('/api/admin/tts/') || readerState ||
    path === '/api/tts/speak' || path === PCM_STREAM_PATH || /\/book-cast(?:\/|$)/.test(path) ||
    /^\/api\/books\/[^/]+\/speech-plan$/u.test(path);
  const epubUpload = path === '/api/admin/epub-imports' && response.status === 422;
  const missingBook = response.status === 404 && (path.startsWith('/api/books/') || path.startsWith('/api/me/books/'));
  if (response.status === 409 || missingBook || epubUpload || codeResponse) {
    const body: { error?: unknown; code?: unknown } | null = await response.json().catch(() => null);
    if (missingBook && body?.error === 'book not found') return new ApiError(404, 'book not found');
    if (response.status === 409 && body?.error === 'book content version changed') return new ApiError(409, body.error);
    if (response.status === 409 && body?.code === 'last_admin' && /^\/api\/admin\/users\/[^/]+$/u.test(path)) {
      return new ApiError(409, message, body.code);
    }
    if (readerState && response.status === 404 && body?.error === 'not found') return new ApiError(404, 'not found');
    if (response.status === 400 && body?.error === 'invalid speech anchor' && (path === '/api/tts/speak' || path === PCM_STREAM_PATH)) {
      return new ApiError(400, message, 'invalid_anchor');
    }
    if (typeof body?.code === 'string' && ((epubUpload && /^(?:EPUB|DOCUMENT)_[A-Z_]{1,40}$/.test(body.code)) ||
      (codeResponse && /^[a-z_]{1,40}$/.test(body.code)))) {
      return new ApiError(response.status, message, body.code);
    }
  }
  return new ApiError(response.status, message);
}

type SessionResponse = { access_token: string; refresh_token: string; access_expires_in_ms?: number };

function sessionFromResponse(body: SessionResponse, loginId?: string): Session {
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    loginId,
    accessExpiresAt: typeof body.access_expires_in_ms === 'number'
      ? Date.now() + body.access_expires_in_ms : undefined,
  };
}

export class PrivateBookshelfApi {
  private readonly host: HostConfig;
  private readonly getSession: () => Session | null;
  private readonly onSessionRefreshed?: (session: Session) => void;
  private readonly fetchImpl: typeof fetch;
  private refreshInFlight?: Promise<Session | null>;

  constructor(options: ApiClientOptions) {
    this.host = options.host;
    this.getSession = options.session;
    this.onSessionRefreshed = options.onSessionRefreshed;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /** Run playback work only when this login has a stable cross-tab lock identity. */
  async withPlaybackLock<T>(key: string, work: (loginId: string) => Promise<T>): Promise<T | null> {
    const session = this.currentSession();
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!session?.loginId || !locks || typeof locks.request !== 'function') return null;
    const loginId = session.loginId;
    return await locks.request(`private-bookshelf:playback:${this.host.baseUrl}:${loginId}:${key}`, async () => {
      if (this.currentSession()?.loginId !== loginId) return null;
      return await work(loginId);
    });
  }

  playbackLoginId(): string | null {
    const id = this.currentSession()?.loginId;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  /**
   * The session this instance should use right now. The bound getter decides
   * WHICH login this instance belongs to (null after logout/switch/abort);
   * the shared storage layer decides that login's current tokens, so a
   * rotation performed by another instance or window — including one that
   * only landed in the shared recovery entry — is adopted here instead of
   * presenting a consumed refresh token. No consumed token is retained in
   * this instance: recovery state lives in storage, bounded and shared.
   */
  private currentSession(): Session | null {
    const own = this.getSession();
    if (!own) return null;
    const shared = loadSession();
    if (shared && own.loginId && shared.loginId === own.loginId) return shared;
    if (shared && !own.loginId && shared.refreshToken === own.refreshToken) return shared;
    return own;
  }

  private notifySessionRefreshed(session: Session): void {
    // The rotated session is already persisted (or in shared recovery)
    // before this runs; a throwing UI callback must not fail the request or
    // resurrect the consumed refresh token.
    try { this.onSessionRefreshed?.(session); } catch { /* storage layer stands */ }
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    authenticated = true,
    retried = false,
    query: Record<string, string | undefined> = {},
    decode: (response: Response) => Promise<T> = (response) => response.json(),
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const session = authenticated ? this.currentSession() : null;
    if (authenticated && session) headers.set('authorization', `Bearer ${session.accessToken}`);
    const url = apiUrl(this.host, path, query);
    // `withRetry` sees the status by translating a retryable response into a
    // temporary ApiError; non-retryable responses pass straight through.
    const send = async (): Promise<Response> => {
      const attemptResponse = await this.fetchImpl(url, { ...init, headers });
      if (isRetryableStatus(attemptResponse.status) && isSafeToRetry(init.method, path)) {
        throw new ApiError(attemptResponse.status, 'retryable');
      }
      return attemptResponse;
    };
    let response: Response;
    try {
      response = await withRetry(send, {
        path, method: init.method,
        getStatus: (error) => (error instanceof ApiError ? error.status : null),
        signal: init.signal ?? undefined,
      });
    } catch (error) {
      if (error instanceof ApiError) {
        // All retries exhausted: return the last response-like status so the
        // caller gets a normal HTTP error path below.
        response = new Response(null, { status: error.status });
      } else {
        throw error;
      }
    }

    if (response.status === 401 && authenticated && !retried && session) {
      const refreshed = await this.refresh(session);
      if (refreshed) return this.request<T>(path, init, authenticated, true, query, decode);
    }
    if (!response.ok) {
      // Server errors are deliberately generic; never surface upstream detail.
      throw await apiError(response, 'request failed', path);
    }
    return decode(response);
  }

  private async refresh(session: Session): Promise<Session | null> {
    if (!this.refreshInFlight) {
      const renew = async () => {
        // Re-read inside the cross-window lock: another instance/window may
        // already have rotated this login (possibly into the shared
        // recovery entry only). Adopting that result is what prevents two
        // instances presenting the same single-use refresh token.
        const latest = this.currentSession();
        if (!latest) return null;
        if (latest.refreshToken !== session.refreshToken) {
          if (latest.loginId && latest.loginId === session.loginId) {
            this.notifySessionRefreshed(latest);
            return latest;
          }
          return null;
        }
        return this.rotate(latest);
      };
      const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
      const pending = locks && session.loginId
        ? locks.request(`private-bookshelf:refresh:${this.host.baseUrl}:${session.loginId}`, renew)
        : renew();
      this.refreshInFlight = pending.then((result) => result).finally(() => {
        this.refreshInFlight = undefined;
      });
    }
    return this.refreshInFlight;
  }

  private async rotate(session: Session): Promise<Session | null> {
    // Never consume a single-use refresh token when its successor could not
    // be persisted or shared anywhere (both web stores rejecting writes):
    // failing closed keeps the login family intact for retry/re-login
    // instead of losing the successor and inviting a replay elsewhere.
    if (!canPersistRotatedSession()) return null;
    const response = await this.fetchImpl(apiUrl(this.host, '/api/auth/refresh'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: session.refreshToken }),
    });
    if (!response.ok) {
      // The server rejected this login's refresh: any recovery copy of it is
      // dead weight, so drop it instead of retaining duplicate tokens.
      clearSessionRecovery(session.loginId);
      return null;
    }
    const body = (await response.json()) as SessionResponse;
    const updated = sessionFromResponse(body, session.loginId);
    // The old refresh token is consumed from here on. Persist through the
    // shared storage layer FIRST (atomic single entry, else the shared
    // recovery entry), so every instance/window resolves the successor and
    // none replays the consumed token — even if this view was aborted or
    // its callback throws. If storage switched to a different login while
    // the request was in flight, the rotated session is discarded rather
    // than overwriting that account.
    const persisted = persistRotatedSession(updated, session.refreshToken);
    if (persisted === 'superseded') return null;
    if (persisted === 'unbound') {
      // Not backed by shared storage (e.g. an in-memory-only caller): the
      // bound getter is the only authority, so honour a switch/abort there.
      const own = this.getSession();
      if (!own || (own.loginId && session.loginId
        ? own.loginId !== session.loginId
        : own.refreshToken !== session.refreshToken)) return null;
    }
    this.notifySessionRefreshed(updated);
    return updated;
  }

  /** Public liveness probe; contains no config or provider detail. */
  health(): Promise<{ status: string; api_version: string; analyzer_version: string }> {
    return this.request('/api/health', {}, false);
  }

  async logout(): Promise<void> {
    const session = this.currentSession();
    // Recovery state for this login must not outlive the logout; the caller
    // clears the primary entry, and loadSession never resurrects recovery
    // state once that entry is gone.
    clearSessionRecovery(session?.loginId);
    if (!session) return;
    await this.fetchImpl(apiUrl(this.host, '/api/auth/logout'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
      body: '{}',
    }).catch(() => undefined);
  }

  /** Public; also the AGPL §13 source entry the settings UI must display. */
  /** Telemetry must never refresh a login, retry a POST, or expose a bearer in a URL. */
  async reportPlaybackQuality(bookId: string, batch: QualityBatch, keepalive = false): Promise<void> {
    const session = this.currentSession();
    if (!session) return;
    const body = JSON.stringify(batch);
    if (new TextEncoder().encode(body).byteLength > 16 * 1024) throw new Error('quality batch too large');
    const response = await this.fetchImpl(apiUrl(this.host, `/api/books/${encodeURIComponent(bookId)}/playback-quality/batches`), {
      method: 'POST', redirect: 'error', cache: 'no-store', keepalive, signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` }, body,
    });
    if (!response.ok) throw new ApiError(response.status, 'quality report unavailable');
  }

  adminPlaybackQuality(section: QualitySection, query: QualityQuery = {}, id?: string): Promise<QualityReport> {
    const params = Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined && value !== '')
      .map(([key, value]) => [key, String(value)]));
    const suffix = id ? '/' + encodeURIComponent(id) : '';
    return this.request(`/api/admin/playback-quality/${section}${suffix}`, { cache: 'no-store' }, true, false, params);
  }

  capabilities(): Promise<Capabilities> {
    return this.request<Capabilities>('/api/capabilities', {}, false);
  }

  async login(username: string, password: string): Promise<{ session: Session; user: PublicUser }> {
    const response = await this.fetchImpl(apiUrl(this.host, '/api/auth/login'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (!response.ok) throw new ApiError(response.status, '登录失败，请检查账号与后台地址');
    const body = (await response.json()) as {
      user: PublicUser;
    } & SessionResponse;
    return {
      session: sessionFromResponse(body, globalThis.crypto?.randomUUID?.()),
      user: body.user,
    };
  }

  async books(): Promise<Book[]> {
    return (await this.request<{ books: Book[] }>('/api/books')).books;
  }

  async book(id: string, signal?: AbortSignal): Promise<Book> {
    return (await this.request<{ book: Book }>(`/api/books/${encodeURIComponent(id)}`, { signal, cache: 'no-store' })).book;
  }

  async chapters(id: string, signal?: AbortSignal): Promise<ChapterRef[]> {
    return (await this.request<{ chapters: ChapterRef[] }>(
      `/api/books/${encodeURIComponent(id)}/chapters`, { signal, cache: 'no-store' },
    )).chapters;
  }

  async chapter(id: string, ordinal: number, contentVersion?: string, signal?: AbortSignal): Promise<Chapter> {
    return (await this.request<{ chapter: Chapter }>(
      `/api/books/${encodeURIComponent(id)}/chapters/${ordinal}`, { signal }, true, false, { content_version: contentVersion },
    )).chapter;
  }

  async voices(filters: { lang?: string; gender?: string; provider?: string } = {}): Promise<Voice[]> {
    // Query values are explicit filter fields only; no endpoint, key or token
    // can enter a request through this path.
    return (await this.request<{ voices: Voice[] }>('/api/voices', {}, true, false, filters)).voices;
  }

  /** Returns audio bytes + content type. Never returns provider internals. */
  speak(options: SpeakOptions, onDispatch?: () => void): Promise<{ audio: ArrayBuffer; contentType: string; provider?: string }> {
    const body = speechBody(options);
    if (options.segmentId) body['segment_id'] = options.segmentId;
    return this.synthesize('/api/tts/speak', body, options.signal, onDispatch);
  }

  planSpeech(bookId: string, input: SpeechPlanInput, signal: AbortSignal): Promise<SpeechPlan> {
    const { content_version, playback_id, chapter_ordinal, source, start, end, voice_id, mode, plan_revision_id } = input;
    return this.request(`/api/books/${encodeURIComponent(bookId)}/speech-plan`, {
      method: 'POST', signal, body: JSON.stringify({
        content_version, playback_id, chapter_ordinal, source, start, end, voice_id, mode, plan_revision_id,
      }),
    });
  }

  async streamSpeech(options: SpeakOptions): Promise<ReadableStream<Uint8Array> & { deliveryId?: string }> {
    const response = await this.synthesisResponse(PCM_STREAM_PATH, speechBody(options), options.signal);
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.body || contentType !== 'application/octet-stream' ||
      response.headers.get('x-pbs-audio-format') !== PCM_STREAM_FORMAT) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('invalid PCM stream response');
    }
    const deliveryId = response.headers.get('x-pbs-delivery-id');
    if (deliveryId && Object.isExtensible(response.body)) Object.assign(response.body, { deliveryId });
    return response.body;
  }

  private async synthesisResponse(path: string, body: Record<string, unknown>, signal?: AbortSignal, onDispatch?: () => void) {
    let session = this.currentSession();
    if (session?.accessExpiresAt && session.accessExpiresAt - Date.now() < 5000) {
      session = await this.refresh(session);
    }
    if (!session) throw new ApiError(401, 'authentication required');
    signal?.throwIfAborted();
    onDispatch?.();
    const response = await this.fetchImpl(apiUrl(this.host, path), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      const error = await apiError(response, 'synthesis failed', path);
      error.deliveryId = response.headers.get('x-pbs-delivery-id') ?? undefined;
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter && /^\d+$/.test(retryAfter) && Number.isSafeInteger(Number(retryAfter) * 1000)) {
        error.retryAfterSeconds = Number(retryAfter);
        // A failed prefetch may only surface after the preceding clips have drained.
        error.retryAtMs = Date.now() + error.retryAfterSeconds * 1000;
      }
      throw error;
    }
    return response;
  }

  private async synthesize(path: string, body: Record<string, unknown>, signal?: AbortSignal, onDispatch?: () => void) {
    return this.audioResult(await this.synthesisResponse(path, body, signal, onDispatch));
  }

  private async audioResult(response: Response) {
    const provider = response.headers.get('x-tts-provider');
    const localRate = response.headers.get('x-pbs-audio-rate') === 'client';
    const audioSource = response.headers.get('x-pbs-audio-source');
    const deliveryId = response.headers.get('x-pbs-delivery-id');
    return {
      ...(deliveryId ? { deliveryId } : {}),
      audio: await response.arrayBuffer(),
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      ...(provider ? { provider } : {}),
      ...(localRate ? { localRate } : {}),
      ...(audioSource === 'shared' || audioSource === 'live' ? { cacheHit: audioSource === 'shared' } : {}),
    };
  }

  async ensureAnalysis(bookId: string): Promise<{ status: string; job_id: string }> {
    return this.request(`/api/books/${encodeURIComponent(bookId)}/analysis:ensure`, {
      method: 'POST', body: '{}',
    });
  }

  analysis(bookId: string): Promise<AnalysisResult> {
    return this.request(`/api/books/${encodeURIComponent(bookId)}/analysis`);
  }

  async analysisStatus(bookId: string): Promise<{ status: string }> {
    return this.request(`/api/books/${encodeURIComponent(bookId)}/analysis/status`);
  }

  async getCast(bookId: string): Promise<CastBinding[]> {
    return (await this.request<{ cast: CastBinding[] }>(
      `/api/me/books/${encodeURIComponent(bookId)}/cast`,
    )).cast;
  }

  async putCast(bookId: string, cast: CastBinding[]): Promise<CastBinding[]> {
    return (await this.request<{ cast: CastBinding[] }>(
      `/api/me/books/${encodeURIComponent(bookId)}/cast`,
      { method: 'PUT', body: JSON.stringify({ cast: cast.map((item) => ({
        character_id: item.characterId, voice_id: item.voiceId, rate: item.rate,
      })) }) },
    )).cast;
  }

  // --- Admin-only management (original requirements 1 & 2) -----------------
  // All writes require an admin session; the server enforces it even if a
  // non-admin calls these methods. No book-source or subscription data here.

  async adminUploadTxt(file: File): Promise<TxtImportPreview> {
    const result = await this.request<{ import: TxtImportPreview }>('/api/admin/imports', {
      method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' },
    }, true, false, { filename: file.name });
    return result.import;
  }

  async adminTxtPreview(id: string, chapter: number): Promise<TxtImportPreview> {
    const result = await this.request<{ import: TxtImportPreview }>(
      `/api/admin/imports/${encodeURIComponent(id)}`, { cache: 'no-store' },
      true, false, { chapter: String(chapter) },
    );
    return result.import;
  }

  async adminCleanupProfiles(signal?: AbortSignal): Promise<CleanupProfile[]> {
    const result = await this.request<{ profiles: CleanupProfile[] }>('/api/admin/cleanup-profiles', { signal });
    return result.profiles;
  }

  async adminCleanupProfile(id: string, signal?: AbortSignal): Promise<CleanupProfile> {
    const result = await this.request<{ profile: CleanupProfile }>(`/api/admin/cleanup-profiles/${encodeURIComponent(id)}`, { signal });
    return result.profile;
  }

  async adminCreateCleanupProfile(input: CleanupProfileInput): Promise<CleanupProfile> {
    const result = await this.request<{ profile: CleanupProfile }>('/api/admin/cleanup-profiles', {
      method: 'POST', body: JSON.stringify(input),
    });
    return result.profile;
  }

  async adminUpdateCleanupProfile(id: string, input: CleanupProfileInput & { revision: number }): Promise<CleanupProfile> {
    const result = await this.request<{ profile: CleanupProfile }>(`/api/admin/cleanup-profiles/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    });
    return result.profile;
  }

  async adminRemoveCleanupProfile(id: string, revision: number): Promise<void> {
    await this.request(`/api/admin/cleanup-profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }, true, false, { revision: String(revision) });
  }

  async adminDiscardTxt(id: string): Promise<void> {
    await this.request(`/api/admin/imports/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async adminUpdateTxtPreview(id: string, settings: TxtPreviewSettings & { chapter?: number }): Promise<TxtImportPreview> {
    const result = await this.request<{ import: TxtImportPreview }>(
      `/api/admin/imports/${encodeURIComponent(id)}/preview`,
      { method: 'PUT', body: JSON.stringify(settings) },
    );
    return result.import;
  }

  adminConfirmTxt(id: string, input: {
    revision: number; title?: string; author?: string; enabled?: boolean; start_ordinal?: number;
    language?: string; summary?: string; age_min?: number | null; category_id?: string | null;
  }): Promise<{ book: ImportedBook }> {
    return this.request(`/api/admin/imports/${encodeURIComponent(id)}/confirm`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  async adminUploadEpub(file: File): Promise<EpubImportPreview> {
    const result = await this.request<{ import: EpubImportPreview }>('/api/admin/epub-imports', {
      method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' }, redirect: 'error',
    }, true, false, { filename: file.name });
    return result.import;
  }

  async adminEpubPreview(id: string, chapter: number): Promise<EpubImportPreview> {
    const result = await this.request<{ import: EpubImportPreview }>(`/api/admin/epub-imports/${encodeURIComponent(id)}`,
      { cache: 'no-store', redirect: 'error' }, true, false, { chapter: String(chapter) });
    return result.import;
  }

  async adminUpdateEpubPreview(id: string, input: { cleanup_rules: TxtCleanupRule[]; chapter?: number }): Promise<EpubImportPreview> {
    const result = await this.request<{ import: EpubImportPreview }>(`/api/admin/epub-imports/${encodeURIComponent(id)}/preview`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    });
    return result.import;
  }

  async adminPublishEpubRevision(id: string, revision: number): Promise<ImportedBook> {
    const result = await this.request<{ book: ImportedBook }>(`/api/admin/epub-imports/${encodeURIComponent(id)}/confirm`, {
      method: 'POST', body: JSON.stringify({ revision }), redirect: 'error',
    });
    return result.book;
  }

  adminEpubCover(id: string, signal?: AbortSignal): Promise<Blob> {
    return this.request(`/api/admin/epub-imports/${encodeURIComponent(id)}/cover`, { signal, cache: 'no-store', redirect: 'error' },
      true, false, {}, (response) => response.blob());
  }

  adminConfirmEpub(id: string, input: {
    title: string; author: string; language: string; summary?: string;
    age_min?: number | null; category_id?: string | null; use_cover?: boolean;
  }): Promise<{ book: ImportedBook }> {
    return this.request(`/api/admin/epub-imports/${encodeURIComponent(id)}/confirm`, {
      method: 'POST', body: JSON.stringify(input), redirect: 'error',
    });
  }

  async adminDiscardEpub(id: string): Promise<void> {
    await this.request(`/api/admin/epub-imports/${encodeURIComponent(id)}`, { method: 'DELETE', redirect: 'error' });
  }

  async adminProviderUsage(kind: 'ai' | 'tts', id: string): Promise<ProviderUsageSnapshot> {
    const path = `/api/admin/usage/${kind}/${encodeURIComponent(id)}`;
    return (await this.request<{ usage: ProviderUsageSnapshot }>(path, { cache: 'no-store' })).usage;
  }

  async adminRefreshProviderUsage(kind: 'ai' | 'tts', id: string): Promise<ProviderUsageSnapshot> {
    return (await this.request<{ usage: ProviderUsageSnapshot }>(`/api/admin/usage/${kind}/${encodeURIComponent(id)}/refresh`, {
      method: 'POST', redirect: 'error',
    })).usage;
  }

  async adminProviderUsageConfig(kind: 'ai' | 'tts', id: string): Promise<ProviderUsageConfig> {
    return (await this.request<{ config: ProviderUsageConfig }>(`/api/admin/usage/${kind}/${encodeURIComponent(id)}/config`, {
      cache: 'no-store',
    })).config;
  }

  async adminSaveProviderUsageConfig(kind: 'ai' | 'tts', id: string, config: ProviderUsageConfigInput): Promise<ProviderUsageConfig> {
    return (await this.request<{ config: ProviderUsageConfig }>(`/api/admin/usage/${kind}/${encodeURIComponent(id)}/config`, {
      method: 'PUT', redirect: 'error', body: JSON.stringify(config),
    })).config;
  }

  async adminAiAccounts(): Promise<AiAccount[]> {
    return (await this.request<{ accounts: AiAccount[] }>('/api/admin/ai/accounts')).accounts;
  }

  async adminCreateAiAccount(input: AiAccountConfigInput & { id: string }): Promise<AiAccountConfig> {
    return (await this.request<{ config: AiAccountConfig }>('/api/admin/ai/accounts', {
      method: 'POST', body: JSON.stringify(input), redirect: 'error',
    })).config;
  }

  async adminAiAccountConfig(id: string): Promise<AiAccountConfig> {
    return (await this.request<{ config: AiAccountConfig }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/config`)).config;
  }

  async adminSaveAiAccountConfig(id: string, input: AiAccountConfigInput): Promise<AiAccountConfig> {
    return (await this.request<{ config: AiAccountConfig }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/config`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    })).config;
  }

  async adminAiAvailableModels(id: string, signal?: AbortSignal): Promise<Pick<AiModel, 'id' | 'label'>[]> {
    return (await this.request<{ models: Pick<AiModel, 'id' | 'label'>[] }>(
      `/api/admin/ai/accounts/${encodeURIComponent(id)}/available-models`, { signal, cache: 'no-store', redirect: 'error' },
    )).models;
  }

  async adminCreateAiModel(id: string, input: Omit<AiModel, 'enabled'>): Promise<AiModel> {
    return (await this.request<{ model: AiModel }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/models`, {
      method: 'POST', body: JSON.stringify(input),
    })).model;
  }

  async adminSaveAiModelConfig(id: string, modelId: string, input: Pick<AiModel, 'label' | 'structured'> & { id?: string }): Promise<AiModel> {
    return (await this.request<{ model: AiModel }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}/config`, {
      method: 'PUT', body: JSON.stringify(input),
    })).model;
  }

  async adminUpdateAiAccount(id: string, input: { enabled: boolean }): Promise<AiAccount> {
    return (await this.request<{ account: AiAccount }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    })).account;
  }

  async adminUpdateAiModel(accountId: string, modelId: string, input: { enabled: boolean }): Promise<AiModel> {
    return (await this.request<{ model: AiModel }>(`/api/admin/ai/accounts/${encodeURIComponent(accountId)}/models/${encodeURIComponent(modelId)}`, {
      method: 'PUT', body: JSON.stringify(input),
    })).model;
  }

  async adminTestAiAccount(id: string): Promise<AiProbe> {
    return (await this.request<{ result: AiProbe }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/test`, { method: 'POST' })).result;
  }

  async adminAiCatalog(signal?: AbortSignal): Promise<AiCatalogAccount[]> {
    return (await this.request<{ accounts: AiCatalogAccount[] }>('/api/admin/ai/catalog', {
      signal, cache: 'no-store', redirect: 'error',
    })).accounts;
  }

  adminAiSettings(): Promise<AiSettings> {
    return this.request<AiSettings>('/api/admin/ai/settings', { cache: 'no-store' });
  }

  adminSaveAiSettings({ models }: { models: AiModelInput[] }): Promise<AiSettings> {
    return this.request<AiSettings>('/api/admin/ai/settings', {
      method: 'PUT',
      body: JSON.stringify({ models: models.map(({ account_id, model_id, enabled }) => ({ account_id, model_id, enabled })) }),
    });
  }

  async adminBookAiPolicy(bookId: string): Promise<AiBookPolicy> {
    return (await this.request<{ policy: AiBookPolicy }>(`/api/admin/ai/books/${encodeURIComponent(bookId)}/policy`)).policy;
  }

  async adminSaveBookAiPolicy(bookId: string, input: { allowed_account_ids: string[] }): Promise<AiBookPolicy> {
    return (await this.request<{ policy: AiBookPolicy }>(`/api/admin/ai/books/${encodeURIComponent(bookId)}/policy`, {
      method: 'PUT', body: JSON.stringify(input),
    })).policy;
  }

  async adminAiJobs(bookId?: string, signal?: AbortSignal): Promise<AiJob[]> {
    return (await this.request<{ jobs: AiJob[] }>('/api/admin/ai/jobs', { cache: 'no-store', signal }, true, false, { book_id: bookId })).jobs;
  }

  async adminStartAiJob(bookId: string): Promise<AiJob> {
    return (await this.request<{ job: AiJob }>('/api/admin/ai/jobs', {
      method: 'POST', body: JSON.stringify({ book_id: bookId }),
    })).job;
  }

  adminAiJob(id: string, signal?: AbortSignal): Promise<AiJobDetail> {
    return this.request(`/api/admin/ai/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', signal });
  }

  adminAiJobStatus(id: string, signal?: AbortSignal): Promise<{
    job: AiJob; completedSequence: number; latestRevisionId: string | null;
    publishedRevisionId: string | null; resultVersion: string;
  }> {
    return this.request(`/api/admin/ai/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', signal }, true, false, { view: 'status' });
  }

  adminAiJobPage(id: string, page: number, character?: string, signal?: AbortSignal): Promise<
    Pick<Awaited<ReturnType<PrivateBookshelfApi['adminAiJobReview']>>, 'chapters' | 'revision' | 'publishedRevision' | 'resultVersion'> & {
      page: number; pageSize: number; dialogueCount: number;
      characters: Pick<AiJobDetail['candidate']['characters'][number], 'id' | 'name'>[];
      character: AiJobDetail['candidate']['characters'][number] | null;
      dialogue: AiJobDetail['candidate']['dialogue'];
    }> {
    return this.request(`/api/admin/ai/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', signal }, true, false,
      { view: 'page', page: String(page), character });
  }

  adminAiJobReview(id: string, signal?: AbortSignal): Promise<{
    result: AiJobDetail['candidate']; chapters: AiJobDetail['chapters']; resultVersion: string;
    revision: AiJobDetail['revisions'][number] | null; publishedRevision: AiJobDetail['revisions'][number] | null;
  }> {
    return this.request(`/api/admin/ai/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', signal }, true, false, { view: 'review' });
  }

  async adminAiJobAction(id: string, action: AiJobAction): Promise<AiJob> {
    return (await this.request<{ job: AiJob }>(`/api/admin/ai/jobs/${encodeURIComponent(id)}/action`, {
      method: 'POST', body: JSON.stringify({ action }),
    })).job;
  }

  async adminSaveAiResult(id: string, input: Record<string, unknown>): Promise<AiRevision> {
    return (await this.request<{ revision: AiRevision }>(`/api/admin/ai/jobs/${encodeURIComponent(id)}/result`, {
      method: 'PUT', body: JSON.stringify(input),
    })).revision;
  }

  bookCast(bookId: string, signal?: AbortSignal): Promise<BookCastAvailability> {
    return this.request(`/api/books/${encodeURIComponent(bookId)}/book-cast`, { signal, cache: 'no-store' });
  }

  planBookCast(bookId: string, input: BookCastPlanInput, signal: AbortSignal): Promise<BookCastPlan> {
    return this.request(`/api/books/${encodeURIComponent(bookId)}/book-cast/plan`, {
      method: 'POST', body: JSON.stringify(input), signal,
    });
  }

  createPlaybackSession(bookId: string, input: PlaybackSessionCreateInput, signal: AbortSignal): Promise<PlaybackSessionCreateResponse> {
    return this.request(`/api/books/${encodeURIComponent(bookId)}/playback-sessions`, {
      method: 'POST', body: JSON.stringify(input), signal, cache: 'no-store', redirect: 'error',
    });
  }

  playbackTimeline(sid: string, cursor: number | undefined, signal: AbortSignal): Promise<{
    parts: VirtualPart[]; next_cursor: number | null;
  }> {
    return this.request(`/api/playback-sessions/${encodeURIComponent(sid)}/timeline`, {
      signal, cache: 'no-store', redirect: 'error',
    }, true, false, { cursor: cursor === undefined ? undefined : String(cursor) });
  }

  async playbackSource(sid: string, size: number, signal: AbortSignal) {
    const login = this.playbackLoginId();
    const fetchBlob = async (request: AbortSignal) => {
      if (login !== this.playbackLoginId()) throw new Error('登录状态已变化。');
      const audio = await this.playbackAudio(sid, request);
      if (login !== this.playbackLoginId() || audio.size !== size) throw new Error('章节音频长度与时间轴不一致。');
      return audio;
    };
    if (login && typeof location !== 'undefined' && this.host.baseUrl === location.origin) {
      const stream = await openProgressiveAudio(sid, size, signal, async refresh => {
        if (login !== this.playbackLoginId()) return;
        if (refresh) {
          // Only the page's normal API client can refresh a login. A stale chapter cannot bind another login.
          await this.request(`/api/playback-sessions/${encodeURIComponent(sid)}`, {
            cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4500),
          });
        }
        const current = this.currentSession();
        return current?.loginId === login ? current.accessToken : undefined;
      }, fetchBlob);
      if (stream) return stream;
    }
    return fetchBlob(signal);
  }

  playbackAudio(sid: string, signal: AbortSignal): Promise<Blob> {
    return this.request(`/api/playback-sessions/${encodeURIComponent(sid)}/audio`, {
      signal, cache: 'no-store', redirect: 'error',
    }, true, false, {}, readBoundedWav);
  }

  nextChapterAudio(sid: string, signal: AbortSignal): Promise<{ revision: string; audio: Blob } | null> {
    return this.request(`/api/playback-sessions/${encodeURIComponent(sid)}/next-audio`, {
      signal, cache: 'no-store', redirect: 'error',
    }, true, false, {}, async response => {
      if (response.status === 204) return null;
      const revision = response.headers.get('X-Playback-Revision');
      if (!revision) {
        await response.body?.cancel();
        return null;
      }
      return { revision, audio: await readBoundedWav(response) };
    });
  }

  async postPlaybackActivity(sid: string, input: {
    sequence: number; state: 'playing' | 'paused' | 'completed' | 'ended';
    position_sample: number; played_ms: number; intervals: number[][]; rate: number;
  }, signal?: AbortSignal): Promise<{ ok: true; sequence?: number; expires_at?: number; completed?: boolean }> {
    // The generic request helper discards Retry-After on errors. Only a rejected
    // credential can be refreshed here, never replay an uncertain delivery.
    const path = `/api/playback-sessions/${encodeURIComponent(sid)}/activity`;
    const session = this.currentSession();
    if (!session) throw new ApiError(401, 'authentication required');
    const send = (current: Session) => {
      signal?.throwIfAborted();
      if (current.loginId !== session.loginId || this.currentSession()?.loginId !== session.loginId) {
        throw new ApiError(401, 'login changed');
      }
      return this.fetchImpl(apiUrl(this.host, path), {
        method: 'POST', body: JSON.stringify(input), signal, cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${current.accessToken}` },
      });
    };
    let response = await send(session);
    if (response.status === 401) {
      const refreshed = await this.refresh(session);
      if (refreshed) response = await send(refreshed);
    }
    if (!response.ok) {
      // A stalled error body must not turn a known denial into an ambiguous timeout.
      const code = response.status === 409 ? response.headers.get('X-Playback-Error') : null;
      const error = new ApiError(response.status, 'activity failed', code && /^[a-z_]{1,40}$/.test(code) ? code : undefined);
      void response.body?.cancel().catch(() => undefined);
      const retry = response.headers.get('retry-after')?.trim();
      if (retry) {
        const at = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        if (Number.isSafeInteger(at)) error.retryAtMs = at;
      }
      throw error;
    }
    return response.json();
  }

  async deletePlaybackSession(sid: string, signal?: AbortSignal): Promise<void> {
    await this.request(`/api/playback-sessions/${encodeURIComponent(sid)}`, {
      method: 'DELETE', signal, cache: 'no-store', redirect: 'error',
    });
  }

  playbackProcessState(bookId: string, playbackId: string, signal?: AbortSignal): Promise<PlaybackProcessState> {
    return this.request(`/api/books/${encodeURIComponent(bookId)}/listening-processes/${encodeURIComponent(playbackId)}`, {
      signal, cache: 'no-store', redirect: 'error',
    });
  }

  async closePlaybackProcess(bookId: string, playbackId: string, generation: string, signal?: AbortSignal): Promise<void> {
    await this.request(`/api/books/${encodeURIComponent(bookId)}/listening-processes/${encodeURIComponent(playbackId)}`, {
      method: 'DELETE', headers: { 'if-match': generation }, signal, cache: 'no-store', redirect: 'error',
    });
  }

  async updateBookCastActivity(bookId: string, input: BookCastActivity, signal: AbortSignal): Promise<void> {
    await this.request(`/api/books/${encodeURIComponent(bookId)}/book-cast/activity`, {
      method: 'POST', body: JSON.stringify(input), signal,
    });
  }

  async speakBookCast(bookId: string, input: BookCastRangeInput & {
    cast_revision_id: string; playback_id: string; sentence_start: number; rate: number;
  }, signal: AbortSignal, onDispatch?: () => void) {
    const { content_version, chapter_ordinal, source, start, end, cast_revision_id, playback_id,
      sentence_start, rate, plan_revision_id, manifest_id } = input;
    const path = `/api/books/${encodeURIComponent(bookId)}/book-cast`;
    const body = { content_version, chapter_ordinal, source, start, end, cast_revision_id, playback_id,
      sentence_start, rate, plan_revision_id, manifest_id };
    const login = this.currentSession();
    const diagnostic = capturePlaybackDiagnosticEmitter();
    try {
      return await this.synthesize(`${path}/speak`, body, signal, onDispatch);
    } catch (error) {
      if (!login || !plan_revision_id || !manifest_id || !(error instanceof ApiError)) throw error;
      const limited = error.status === 429 && error.code === 'rate_limit';
      const unavailable = error.status === 503 &&
        ['no_candidate', 'unavailable', 'capacity', 'provider_unavailable', 'timeout'].includes(error.code ?? '');
      if (!limited && !unavailable) throw error;
      // A background job may publish this exact clip while the provider cools down.
      // No second synthesis POST, including when the first dispatch was uncertain.
      signal.throwIfAborted();
      diagnostic?.('prefetch_failure');
      const deadline = Date.now() + 24_000;
      const retryAt = Date.now() + Math.min(18, error.retryAfterSeconds ?? 0) * 1000;
      const range = encodeURIComponent(JSON.stringify(body));
      for (const backoff of [500, 1000, 2000, 3000, 3000, 3000, 3000, 3000, 3000, 2000]) {
        signal.throwIfAborted();
        const untilReady = retryAt - Date.now();
        const delay = untilReady > 0 ? Math.min(backoff, untilReady + 150) : backoff;
        if (Date.now() + delay >= deadline) break;
        await abortableDelay(delay, signal);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const current = this.currentSession();
        if (!current || (login.loginId ? current.loginId !== login.loginId : current.refreshToken !== login.refreshToken)) {
          throw new ApiError(401, 'authentication required');
        }
        const readSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 5000))]);
        try {
          const result = await this.request(`${path}/available-audio`, {
            method: 'GET', cache: 'no-store', redirect: 'error', signal: readSignal,
            headers: { 'X-PBS-Cast-Range': range },
          }, true, false, {}, async response => {
            if (response.status === 204) return null;
            if (response.status !== 200 || response.headers.get('x-pbs-audio-source') !== 'shared') throw error;
            return this.audioResult(response);
          });
          signal.throwIfAborted();
          if (result?.audio.byteLength) {
            diagnostic?.('inventory_recovery');
            return result;
          }
        } catch (readError) {
          signal.throwIfAborted();
          if (readError instanceof ApiError && [401, 403, 409].includes(readError.status)) throw readError;
          if (!readSignal.aborted) break;
        }
      }
      throw error;
    }
  }

  readingPlanAdmin<T>(bookId: string, tail: string, init: RequestInit = {}, query?: Record<string, string>): Promise<T> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/reading-plan${tail}`, init, true, false, query);
  }

  async readingPlanAudition(bookId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Blob> {
    const response = await this.synthesisResponse(`/api/admin/tts/books/${encodeURIComponent(bookId)}/reading-plan/audition`, body, signal);
    return response.blob();
  }

  adminSuggestBookCast(bookId: string, signal?: AbortSignal): Promise<{
    suggested: BookCastDraftInput | null; pending: boolean; source: 'metadata' | 'ai';
  }> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/suggest`, { method: 'POST', signal });
  }

  adminBookCastPreviewSample(bookId: string, characterId: string | null, signal?: AbortSignal): Promise<{
    text: string; source: 'dialogue' | 'narration' | 'fallback';
  }> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/preview`, { signal }, true, false,
      { character_id: characterId ?? undefined });
  }

  adminPreviewBookCast(bookId: string, input: { voice_id: string; character_id?: string; text?: string }, signal?: AbortSignal): Promise<Blob> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/preview`, {
      method: 'POST', body: JSON.stringify(input), signal, redirect: 'error',
    }, true, false, {}, (response) => response.blob());
  }

  adminBookCast(bookId: string): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast`, { cache: 'no-store' });
  }

  adminSaveBookCastBinding(bookId: string, input: BookCastBindingInput): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/binding`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    });
  }

  adminSaveBookCastFallback(bookId: string, input: Pick<BookCastBindingInput, 'content_version' | 'analysis_revision_id' | 'expected_revision_id'>
    & Pick<BookCastDraftInput, 'fallback'>): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/fallback`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    });
  }

  adminBookAudio(bookId: string, { page, status, signal }: {
    page?: number; status?: string; signal?: AbortSignal;
  } = {}): Promise<BookAudioPage> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/audio`, { signal, cache: 'no-store' },
      true, false, { page: page === undefined ? undefined : String(page), status });
  }

  adminQueueBookCastRegeneration(bookId: string, scope: BookCastRegeneration & { expected_cast_revision_id: string }): Promise<{ job_id: string }> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/regeneration`, {
      method: 'POST', body: JSON.stringify({ ...scope, confirm: true }), redirect: 'error',
    });
  }

  adminSaveBookCast(bookId: string, input: BookCastDraftInput, publish = false): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast`, {
      method: 'PUT', body: JSON.stringify({ ...input, publish }),
    });
  }

  adminRegenerateBookCast(bookId: string, scope: BookCastRegeneration): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/regenerate`, {
      method: 'POST', body: JSON.stringify(scope),
    });
  }

  adminPublishBookCast(bookId: string, draftId: string): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast`, {
      method: 'POST', body: JSON.stringify({ draft_id: draftId }),
    });
  }

  async adminAudioJobs(bookId?: string): Promise<AudioJob[]> {
    return (await this.request<{ jobs: AudioJob[] }>('/api/admin/tts/audio-jobs', { cache: 'no-store' },
      true, false, { book_id: bookId })).jobs;
  }

  async adminAudioJob(id: string): Promise<AudioJob> {
    return (await this.request<{ job: AudioJob }>(`/api/admin/tts/audio-jobs/${encodeURIComponent(id)}`, { cache: 'no-store' })).job;
  }

  async adminAudioInventory(): Promise<AudioInventoryItem[]> {
    return (await this.request<{ inventory: AudioInventoryItem[] }>('/api/admin/tts/inventory', { cache: 'no-store' })).inventory;
  }

  async adminAudioInventoryAction(bookId: string, action: 'pause' | 'resume'): Promise<AudioInventoryItem[]> {
    return (await this.request<{ inventory: AudioInventoryItem[] }>(`/api/admin/tts/inventory/${encodeURIComponent(bookId)}/${action}`, {
      method: 'POST', redirect: 'error',
    })).inventory;
  }

  async adminStartAudioJob(bookId: string, scope: AudioJobScope): Promise<AudioJob> {
    const selection = { kind: 'range', start: scope.start, end: scope.end };
    return (await this.request<{ job: AudioJob }>('/api/admin/tts/audio-jobs', {
      method: 'POST', body: JSON.stringify({ book_id: bookId, selection }),
    })).job;
  }

  async adminAudioJobAction(id: string, action: AudioJobAction): Promise<AudioJob> {
    return (await this.request<{ job: AudioJob }>(`/api/admin/tts/audio-jobs/${encodeURIComponent(id)}/action`, {
      method: 'POST', body: JSON.stringify({ action }),
    })).job;
  }

  adminAudioStorage(): Promise<AudioStorage> {
    return this.request('/api/admin/tts/audio-storage', { cache: 'no-store' });
  }

  adminAudioCleanup(): Promise<AudioCleanupResult> {
    return this.request('/api/admin/tts/audio-storage/cleanup', { method: 'POST' });
  }

  async adminCreateTtsAccount(input: TtsAccountConfigInput & { id: string }): Promise<TtsAccountConfig> {
    return (await this.request<{ config: TtsAccountConfig }>('/api/admin/tts/accounts', {
      method: 'POST', body: JSON.stringify(input), redirect: 'error',
    })).config;
  }

  async adminTtsAccountConfig(id: string): Promise<TtsAccountConfig> {
    return (await this.request<{ config: TtsAccountConfig }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/config`)).config;
  }

  async adminSaveTtsAccountConfig(id: string, input: TtsAccountConfigInput): Promise<TtsAccountConfig> {
    const { provider: _provider, ...patch } = input;
    return (await this.request<{ config: TtsAccountConfig }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/config`, {
      method: 'PUT', body: JSON.stringify(patch), redirect: 'error',
    })).config;
  }

  async adminCreateTtsVoice(id: string, input: TtsVoiceCreate) {
    return (await this.request<{ voice: Voice & { visibility: TtsVisibility } }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/voices`, {
      method: 'POST', body: JSON.stringify(input),
    })).voice;
  }

  async adminSaveTtsVoiceConfig(id: string, voiceId: string, input: TtsVoiceConfigInput) {
    return (await this.request<{ voice: Voice & { visibility: TtsVisibility } }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/voices/${encodeURIComponent(voiceId)}/config`, {
      method: 'PUT', body: JSON.stringify(input),
    })).voice;
  }

  adminTtsAccounts(): Promise<{ managed: boolean; accounts: TtsAccount[] }> {
    return this.request('/api/admin/tts/accounts', { cache: 'no-store' });
  }

  async adminUpdateTtsAccount(id: string, input: { enabled: boolean }): Promise<TtsAccount> {
    return (await this.request<{ account: TtsAccount }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    })).account;
  }

  async adminSetTtsVoice(id: string, input: { visibility: TtsVisibility }): Promise<Voice & { visibility: TtsVisibility }> {
    return (await this.request<{ voice: Voice & { visibility: TtsVisibility } }>(`/api/admin/tts/voices/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    })).voice;
  }

  async adminVoiceGroups(): Promise<TtsVoiceGroup[]> {
    return (await this.request<{ groups: TtsVoiceGroup[] }>('/api/admin/tts/groups', { cache: 'no-store' })).groups;
  }

  async adminCreateVoiceGroup(input: TtsVoiceGroupDraft): Promise<TtsVoiceGroup> {
    return (await this.request<{ group: TtsVoiceGroup }>('/api/admin/tts/groups', {
      method: 'POST', body: JSON.stringify(input),
    })).group;
  }

  async adminUpdateVoiceGroup(id: string, input: TtsVoiceGroupDraft): Promise<TtsVoiceGroup> {
    return (await this.request<{ group: TtsVoiceGroup }>(`/api/admin/tts/groups/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    })).group;
  }

  async adminDeleteVoiceGroup(id: string): Promise<void> {
    await this.request(`/api/admin/tts/groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  adminTtsPreview(voiceId: string, signal?: AbortSignal): Promise<Blob> {
    return this.request('/api/admin/tts/preview', {
      method: 'POST', body: JSON.stringify({ voice_id: voiceId }), signal, redirect: 'error',
    }, true, false, {}, (response) => response.blob());
  }

  adminTtsImpact(input: import('./ttsImpact').AdminTtsImpactInput): Promise<import('./ttsImpact').AdminTtsImpact> {
    return this.request('/api/admin/tts/impact', { method: 'POST', body: JSON.stringify(input), redirect: 'error' });
  }

  adminTasks({ limit, offset, category, status }: import('./adminTasks').AdminTaskQuery = {}): Promise<import('./adminTasks').AdminTaskPage> {
    return this.request('/api/admin/tasks', { cache: 'no-store', redirect: 'error' }, true, false, {
      category, status, limit: limit === undefined ? undefined : String(limit), offset: offset === undefined ? undefined : String(offset),
    });
  }

  adminTaskBooks({ book_id, limit, offset }: import('./adminTasks').AdminBookTaskQuery = {}): Promise<import('./adminTasks').AdminBookTaskPage> {
    return this.request('/api/admin/tasks/books', { cache: 'no-store', redirect: 'error' }, true, false, {
      book_id, limit: limit === undefined ? undefined : String(limit), offset: offset === undefined ? undefined : String(offset),
    });
  }

  adminTtsUsage(filters = new URLSearchParams()): Promise<TtsManagedUsage> {
    return this.request('/api/admin/tts/usage', { cache: 'no-store' }, true, false, Object.fromEntries(filters));
  }

  adminBookContent(id: string, signal?: AbortSignal): Promise<AdminBookContent> {
    return this.request(`/api/admin/books/${encodeURIComponent(id)}/content`, { signal, cache: 'no-store', redirect: 'error' });
  }

  adminCurrentBookFile(id: string, signal?: AbortSignal): Promise<Blob> {
    return this.request(`/api/admin/books/${encodeURIComponent(id)}/content/file`, {
      signal, cache: 'no-store', redirect: 'error',
    }, true, false, {}, (response) => response.blob());
  }

  async adminReviseEpubBook(id: string, signal?: AbortSignal): Promise<EpubImportPreview> {
    const result = await this.request<{ import: EpubImportPreview }>(`/api/admin/books/${encodeURIComponent(id)}/epub-revision`, {
      method: 'POST', signal, redirect: 'error',
    });
    return result.import;
  }

  async adminReviseBook(id: string, signal?: AbortSignal): Promise<TxtImportPreview> {
    const result = await this.request<{ import: TxtImportPreview }>(
      `/api/admin/books/${encodeURIComponent(id)}/txt-revision`, { method: 'POST', signal, redirect: 'error' },
    );
    return result.import;
  }

  adminAudit({ limit, ...filters }: AuditFilters = {}, signal?: AbortSignal): Promise<AuditPage> {
    return this.request('/api/admin/audit', { signal, cache: 'no-store', redirect: 'error' }, true, false, {
      ...filters, paged: '1', limit: limit === undefined ? undefined : String(limit),
    });
  }

  async adminBooks(): Promise<AdminBook[]> {
    return (await this.request<{ books: AdminBook[] }>('/api/admin/books')).books;
  }

  async adminCategories(): Promise<BookCategory[]> {
    return (await this.request<{ categories: BookCategory[] }>('/api/admin/categories')).categories;
  }

  async adminCreateCategory(input: { name: string }): Promise<BookCategory> {
    return (await this.request<{ category: BookCategory }>('/api/admin/categories', {
      method: 'POST', body: JSON.stringify(input),
    })).category;
  }

  async adminUpdateCategory(id: string, input: { name: string }): Promise<void> {
    await this.request(`/api/admin/categories/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(input) });
  }

  async adminDeleteCategory(id: string): Promise<void> {
    await this.request(`/api/admin/categories/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async adminBookGroups(): Promise<BookGroup[]> {
    return (await this.request<{ groups: BookGroup[] }>('/api/admin/book-groups')).groups;
  }

  async adminCreateBookGroup(input: { name: string; book_ids: string[] }): Promise<BookGroup> {
    return (await this.request<{ group: BookGroup }>('/api/admin/book-groups', {
      method: 'POST', body: JSON.stringify(input),
    })).group;
  }

  async adminUpdateBookGroup(id: string, input: { name: string; book_ids: string[] }): Promise<void> {
    await this.request(`/api/admin/book-groups/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(input) });
  }

  async adminDeleteBookGroup(id: string): Promise<void> {
    await this.request(`/api/admin/book-groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async adminAccessPreview(input: AccessSettings & { user_id?: string }, signal?: AbortSignal): Promise<AccessPreview[]> {
    return (await this.request<{ books: AccessPreview[] }>('/api/admin/access-preview', {
      method: 'POST', body: JSON.stringify(input), signal,
    })).books;
  }

  adminBookCover(id: string, signal?: AbortSignal): Promise<Blob> {
    return this.request(`/api/admin/books/${encodeURIComponent(id)}/cover`, { signal, cache: 'no-store' },
      true, false, {}, (response) => response.blob());
  }

  async adminSetBookCover(id: string, file: File): Promise<void> {
    await this.request(`/api/admin/books/${encodeURIComponent(id)}/cover`, {
      method: 'PUT', body: file, headers: { 'content-type': 'application/octet-stream' },
    });
  }

  async adminDeleteBookCover(id: string): Promise<void> {
    await this.request(`/api/admin/books/${encodeURIComponent(id)}/cover`, { method: 'DELETE' });
  }

  bookCover(id: string, signal?: AbortSignal): Promise<Blob> {
    return this.request(`/api/books/${encodeURIComponent(id)}/cover`, { signal, cache: 'no-store' },
      true, false, {}, (response) => response.blob());
  }

  async adminCreateBook(input: {
    title: string; author?: string; summary?: string; age_min?: number | null;
    chapters: Array<{ title: string; text: string }>;
  }): Promise<{ id: string }> {
    return (await this.request<{ book: { id: string } }>('/api/admin/books', {
      method: 'POST', body: JSON.stringify(input),
    })).book;
  }

  async adminUpdateBook(id: string, input: Record<string, unknown>): Promise<void> {
    await this.request(`/api/admin/books/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    });
  }

  async adminDeleteBookPermanently(id: string, input: BookDeletionInput): Promise<void> {
    await this.request(`/api/admin/books/${encodeURIComponent(id)}/delete-permanently`, {
      method: 'POST', body: JSON.stringify(input), redirect: 'error',
    });
  }

  async adminDisableBook(id: string): Promise<void> {
    await this.request(`/api/admin/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async adminUsers(): Promise<AdminUser[]> {
    return (await this.request<{ users: AdminUser[] }>('/api/admin/users')).users;
  }

  async adminCreateUser(input: Record<string, unknown>): Promise<{ id: string }> {
    return (await this.request<{ user: { id: string } }>('/api/admin/users', {
      method: 'POST', body: JSON.stringify(input),
    })).user;
  }

  async adminUpdateUser(id: string, input: Record<string, unknown>): Promise<void> {
    await this.request(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    });
  }

  bookContentVersion(id: string, signal: AbortSignal): Promise<string | null> {
    return this.request(
      `/api/books/${encodeURIComponent(id)}`, { signal, cache: 'no-store', redirect: 'error' },
      true, false, {}, async (response) => {
        await response.arrayBuffer();
        return response.headers.get('x-pbs-content-version');
      },
    );
  }

  openBook(id: string, signal: AbortSignal) {
    return this.request<{
      book: Book;
      content_version: string;
      progress: ReadingProgress | null;
      state: ReaderStateSnapshot | null;
      state_available: boolean;
    }>(`/api/me/books/${encodeURIComponent(id)}/open`, { signal, cache: 'no-store', redirect: 'error' });
  }

  resumeBook(id: string, signal?: AbortSignal) {
    return this.request<{ chapter_count: number; chapter: number | null; title: string | null }>(
      `/api/me/books/${encodeURIComponent(id)}/resume`, { signal, cache: 'no-store', redirect: 'error' },
    );
  }

  bookFileWithVersion(id: string, signal: AbortSignal) {
    return this.request(
      `/api/books/${encodeURIComponent(id)}/file`,
      { signal, cache: 'no-store', redirect: 'error' }, true, false, {}, async (response) => {
        const blob = await response.blob();
        const length = response.headers.get('content-length');
        if (response.status !== 200 || !blob.size || (length !== null && !response.headers.has('content-encoding') && Number(length) !== blob.size)) {
          throw new ApiError(422, 'incomplete reading file');
        }
        const hash = response.headers.get('x-pbs-file-sha256');
        const origin = new URL(this.host.baseUrl);
        const trusted = origin.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
        return {
          file: new File([blob], 'book.epub', { type: 'application/epub+zip' }),
          contentVersion: response.headers.get('x-pbs-content-version'),
          fileHash: trusted && hash && /^[a-f0-9]{64}$/.test(hash) ? hash : null,
        };
      },
    );
  }

  async getProgress(id: string, signal: AbortSignal): Promise<ReadingProgress | null> {
    const { progress } = await this.request<{ progress: ReadingProgress | null }>(
      `/api/me/books/${encodeURIComponent(id)}/progress`, { signal, cache: 'no-store', redirect: 'error' },
    );
    return progress;
  }

  async saveReaderState(id: string, contentVersion: string | null, patch: ReaderStatePatch, signal?: AbortSignal): Promise<ReaderStateSnapshot> {
    const body = JSON.stringify({ ...patch, content_version: patch.bookmarks ? contentVersion : undefined });
    const result = await this.request<{ state: ReaderStateSnapshot }>(
      `/api/me/books/${encodeURIComponent(id)}/reader-state`, {
        method: 'PUT', body, signal, redirect: 'error', keepalive: new TextEncoder().encode(body).byteLength <= 48 * 1024,
      },
    );
    return result.state;
  }

  saveReadingProgress(id: string, progress: ReadingProgress, signal: AbortSignal) {
    return this.request<{ ok: true }>(
      `/api/me/books/${encodeURIComponent(id)}/progress`,
      { method: 'PUT', body: JSON.stringify(progress), signal, keepalive: true, redirect: 'error' },
    );
  }

  async putProgress(bookId: string, chapter: number, position: number): Promise<void> {
    await this.request(
      `/api/me/books/${encodeURIComponent(bookId)}/progress`,
      { method: 'PUT', body: JSON.stringify({ chapter, position }) },
    );
  }
}
