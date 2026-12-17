import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { withImmediateTransaction } from '../db.ts';
import type { ProviderVoice } from '../types.ts';
import { TTS_STREAM_FORMAT } from './formats.ts';
import { TtsProviderError, type SynthesisRequest, type SynthesisResult, type SynthesisStreamResult } from './provider.ts';
import {
  quotaAllows, quotaTime, TtsQuota, TTS_RESERVATION_MS, MAX_DISPATCHES_PER_TARGET,
  type AccountQuotaSnapshot, type TtsAttemptBudget, type TtsAttemptSource, type TtsBilling,
} from './tts-quota.ts';
import { reservePersonalUsage } from './personal-usage.ts';
import { listTtsAttemptUsage, type TtsAttemptUsage } from './usage.ts';
import {
  checkTtsPlanWorkDispatchable, failTtsPlanWorkCommit, getTtsPlanWork, ManagedTtsRoutingError,
  recoverTtsPlanWork, reserveTtsPlanWork,
} from './plan-work.ts';
import { prepareSpeech, type Prepared, type PronunciationCapability, type SpeechMeter, type SpeechReading } from './prepare-speech.ts';
import { ttsModelBilling } from './managed-settings.ts';

export { ManagedTtsRoutingError } from './plan-work.ts';

export type ManagedRoutingStrategy = 'order' | 'smart' | 'rotate' | 'usage' | 'pace' | 'weight' | 'fast' | 'manual' | 'free';

/** Server-only account projection. Adapters can add their own connection settings. */
export type ManagedRoutingAccount = {
  id: string;
  enabled: boolean;
  local: boolean;
  maxConcurrency: number;
  connectionKey: string;
  connection?: { provider: string; apiKey?: string; model?: string };
  billing: TtsBilling;
  quotaFile?: string;
  maxChars?: number;
  maxRenderedChars?: number;
  maxRequestBytes?: number;
  speechMeters?: readonly SpeechMeter[];
  allowStorage?: boolean;
  backgroundReserveChars?: number;
  /** Free-only account policy. Known paid models are rejected; candidate ordering uses actual model capability. */
  free?: boolean;
};

export type ManagedRoutingVoice = ProviderVoice & {
  accountId: string;
  visibility: 'standalone' | 'group_only' | 'disabled';
  free?: boolean;
  pronunciation?: PronunciationCapability;
};

export type ManagedRoutingGroup = {
  id: string;
  enabled: boolean;
  listed: boolean;
  routing: ManagedRoutingStrategy;
  members: readonly { voiceId: string; weight?: number }[];
  manualVoiceId?: string | null;
};

export interface ManagedRoutingSettings<Account extends ManagedRoutingAccount = ManagedRoutingAccount> {
  listRoutingAccounts(): readonly Account[];
  getRoutingVoice(id: string): ManagedRoutingVoice | null | undefined;
  getRoutingGroup(id: string): ManagedRoutingGroup | null | undefined;
  canSendBook(bookId: string, accountId: string): boolean;
}

export type ManagedSpeakRequest = Omit<SynthesisRequest, 'voice' | 'prepared'> & {
  voiceId: string;
  reading?: SpeechReading;
  workKey?: string;
  jobId?: string;
  bookId: string | null;
  userId: string;
  signal?: AbortSignal;
  admin?: boolean;
  /** Only server-resolved book assignments can select a hidden group. */
  castAssigned?: boolean;
  preferredVoiceId?: string;
  keepVoice?: boolean;
  excludedVoiceId?: string;
  requireStorage?: boolean;
  background?: boolean;
  /** Preview describes the source. Its monthly budget depends on the calling endpoint. */
  preview?: boolean;
  /** Set for personal usage only. Zero records usage without enforcing a cap. */
  personalLimit?: number;
  observeDispatch?: (attemptId: string) => void;
  /** Buffered cast playback only. Recheck the exact authorized clip before a short recovery attempt. */
  recoverClip?: () => ManagedSynthesisResult | null;
  /** Recheck ACL and the content version before each send. Shared callbacks run inside the dispatch transaction. */
  beforeAttempt?: () => void;
};

export type ManagedRouterOptions<Account extends ManagedRoutingAccount = ManagedRoutingAccount> = {
  synthesize(account: Account, request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult>;
  synthesizeStream?(account: Account, request: SynthesisRequest, signal: AbortSignal): Promise<SynthesisStreamResult>;
  now?: () => number;
  officialQuota?: ConstructorParameters<typeof TtsQuota>[1];
  /** Grace after an immediate dispatch before background may take a single-slot shared account. */
  immediateGraceMs?: number;
};

export type ManagedSynthesisResult = SynthesisResult & {
  actualVoiceId: string; accountId: string; storageAllowed: boolean;
  recoveredFromInventory?: true;
  source?: TtsAttemptSource; budget?: TtsAttemptBudget;
  renderDigest?: string; appliedDigest?: string; unresolvedCount?: number; modelKey?: string; attemptId?: string;
};

export type ManagedTtsUsage = TtsAttemptUsage & { accounts: AccountQuotaSnapshot[] };

export type ManagedRoutingErrorCode = ManagedTtsRoutingError['code'];

type AccountSnapshot = { connectionKey: string; quotaHoldKey: string | null; quota: AccountQuotaSnapshot };

type Candidate<Account extends ManagedRoutingAccount> = AccountSnapshot & {
  account: Account;
  voice: ManagedRoutingVoice;
  position: number;
  weight: number;
  prepared: Prepared;
};

type Selection<Account extends ManagedRoutingAccount> = Candidate<Account> & {
  attemptId: string;
  groupId: string | null;
  fallback: boolean;
  source: TtsAttemptSource;
  budget: TtsAttemptBudget;
  budgetKey: string | null;
  turn?: Turn;
};

type Turn = { lastPosition: number; weights: Map<string, number> };
type BlockCode = 'quota' | 'rate_limit' | 'capacity' | 'no_candidate' | 'auth' | 'unavailable';
type Block = { code: BlockCode; retryAt: number | null };

const MAX_ATTEMPTS = 3;
const FOREGROUND_WAIT_MS = 8_000;
const RATE_LIMIT_COOLDOWN_MS = 30_000;
const FAILURE_COOLDOWN_MS = 15_000;
const LIVE_RECOVERY_MS = 1_000;
const MAX_LIVE_RECOVERY_WAIT_MS = 3_000;
const LIVE_RETRY_WINDOW_MS = 12_000;
/** Single-slot providers cannot isolate channels; yield briefly to a continuous immediate reader instead. */
export const SINGLE_SLOT_IMMEDIATE_GRACE_MS = 10_000;

function routingError(code: ManagedRoutingErrorCode, retryAt?: string): ManagedTtsRoutingError {
  return new ManagedTtsRoutingError(code, retryAt);
}

function iso(time: number | null | undefined): string | undefined {
  return time === null || time === undefined ? undefined : new Date(time).toISOString();
}

function requestSource(request: ManagedSpeakRequest): TtsAttemptSource {
  if (request.preview) return 'preview';
  if (request.background) return 'background';
  return 'immediate';
}

function requestBudget(source: TtsAttemptSource, request: ManagedSpeakRequest): TtsAttemptBudget {
  if (source === 'background') return 'public';
  if (source === 'preview' && request.personalLimit === undefined) return 'admin';
  return 'personal';
}

function requestBudgetKey(request: ManagedSpeakRequest, source: TtsAttemptSource): string | null {
  // Only scheduler-managed background targets carry a durable dispatch budget. Interactive requests
  // have a per-call substitute cap (MAX_ATTEMPTS) and must stay replayable for all users/cases.
  if (source !== 'background' || !request.workKey) return null;
  return `background:${request.jobId ?? ''}:${request.workKey}`;
}

function holdKey(account: ManagedRoutingAccount): string {
  // Credentials can rotate at the same authorized destination. Old failures then stop blocking the account.
  return createHash('sha256').update(JSON.stringify([account.connectionKey, account.connection?.apiKey ?? null])).digest('hex');
}

function fishQuotaHoldKey(account: ManagedRoutingAccount, connectionKey: string): string | null {
  if (account.connection?.provider !== 'fish') return null;
  const billing = ttsModelBilling('fish', account.connection.model);
  return billing === 'unknown' ? null : `${connectionKey}:fish:${billing}`;
}

function knownPlanReset(quota: AccountQuotaSnapshot): number {
  if (quota.billing === 'payg') return Infinity;
  return Math.min(Infinity, ...quota.windows.flatMap((window) => {
    const reset = quotaTime(window.reset_at);
    const hasHeadroom = window.exhausted === false ||
      (window.exhausted === null && window.used_percent !== null && window.used_percent < 100);
    return hasHeadroom && reset !== null ? [reset] : [];
  }));
}

function weeklyPace(quota: AccountQuotaSnapshot, now: number): number {
  const rates = quota.windows.flatMap((window) => {
    const reset = quotaTime(window.reset_at);
    return window.period === 'week' && window.used_percent !== null && reset !== null
      ? [(100 - window.used_percent) / (reset - now)] : [];
  });
  return rates.length ? Math.min(...rates) : -Infinity;
}

function quotaRetryAt(quota: AccountQuotaSnapshot, now: number): number | null {
  if (quota.billing === 'payg') return null;
  const resets = quota.windows.flatMap((window) => {
    const reset = quotaTime(window.reset_at);
    return reset !== null && reset > now ? [reset] : [];
  });
  return resets.length ? Math.min(...resets) : null;
}

function retryTime(error: TtsProviderError, quota: AccountQuotaSnapshot, now: number): number | null {
  if (error.scope === 'input' || error.code === 'auth' || error.code === 'pronunciation_unsupported') return null;
  const explicit = quotaTime(error.retryAt);
  const explicitFuture = explicit !== null && explicit > now ? explicit : null;
  if (error.code === 'quota') {
    // A provider Retry-After and a known snapshot reset can describe different limits. Wait for the later one.
    const reset = quotaRetryAt(quota, now);
    const values = [explicitFuture, reset].filter((value): value is number => value !== null);
    return values.length ? Math.max(...values) : null;
  }
  if (explicitFuture !== null) return explicitFuture;
  if (error.code === 'rate_limit') return now + RATE_LIMIT_COOLDOWN_MS;
  return now + FAILURE_COOLDOWN_MS;
}

function blockFromHold(holds: readonly { code: TtsProviderError['code'] | 'canceled'; retry_at: string | null }[], now: number): Block | null {
  if (!holds.length) return null;
  let code: BlockCode = 'no_candidate';
  let latest = 0;
  let unknown = false;
  for (const hold of holds) {
    if (hold.code === 'quota') code = 'quota';
    else if (hold.code === 'rate_limit' && code !== 'quota') code = 'rate_limit';
    else if (hold.code === 'auth' && code === 'no_candidate') code = 'auth';
    else if (hold.code === 'unavailable' || hold.code === 'timeout' || hold.code === 'invalid_output') {
      if (code === 'no_candidate') code = 'unavailable';
    }
    const time = quotaTime(hold.retry_at);
    if (time === null || time <= now) unknown = true;
    else latest = Math.max(latest, time);
  }
  return { code, retryAt: unknown ? null : latest || null };
}

function quotaBlock(quota: AccountQuotaSnapshot, prepared: Prepared, reserveChars: number, now: number): Block | null {
  if (quota.holds.length) return blockFromHold(quota.holds, now);
  let blocking = false;
  let unknown = false;
  let latest = 0;
  for (const window of quota.windows) {
    if (window.unit === 'percent') {
      if (window.exhausted === true || (window.used_percent !== null && window.used_percent >= 100)) {
        blocking = true;
        const reset = quotaTime(window.reset_at);
        if (reset !== null && reset > now) latest = Math.max(latest, reset);
        else unknown = true;
      }
      continue;
    }
    const estimate = prepared.estimates.find(({ unit, currency }) => unit === window.unit && (currency ?? null) === (window.currency ?? null))?.amount;
    const reserve = window.unit === 'characters' ? reserveChars : 0;
    const available = window.effective_used === null || window.limit === null ? null : window.limit - window.effective_used;
    const over = window.exhausted === true || (available !== null &&
      (estimate === null || estimate === undefined ? reserve > available : estimate + reserve > available));
    if (!over) continue;
    blocking = true;
    const reset = quotaTime(window.reset_at);
    if (reset !== null && reset > now) latest = Math.max(latest, reset);
    else unknown = true;
  }
  const balance = quota.balance;
  if (balance && (balance.insufficient === true ||
    (balance.effective_remaining !== null && (() => {
      const estimate = prepared.estimates.find(({ unit, currency }) =>
        unit === (balance.unit ?? 'currency') && (currency ?? null) === (balance.currency ?? null))?.amount;
      return estimate !== null && estimate !== undefined && estimate > balance.effective_remaining!;
    })()))) {
    blocking = true;
    unknown = true;
  }
  return blocking ? { code: 'quota', retryAt: unknown ? null : latest || null } : null;
}

export class ManagedTtsRouter<Account extends ManagedRoutingAccount = ManagedRoutingAccount> {
  readonly #db: DatabaseSync;
  readonly #settings: ManagedRoutingSettings<Account>;
  readonly #options: ManagedRouterOptions<Account>;
  readonly #quota: TtsQuota;
  readonly #turns = new Map<string, Turn>();
  readonly #pendingForeground = new Map<string, number>();

  constructor(db: DatabaseSync, settings: ManagedRoutingSettings<Account>, options: ManagedRouterOptions<Account>) {
    this.#db = db;
    this.#settings = settings;
    this.#options = options;
    this.#quota = new TtsQuota(db, options.officialQuota);
    // Legacy Fish 402s carry no model. Bind them before an admin can change the configured tier.
    const bindLegacyHolds = () => {
      const now = this.#now();
      for (const account of settings.listRoutingAccounts()) {
        if (account.connection?.provider !== 'fish') continue;
        const connectionKey = holdKey(account);
        const quotaHoldKey = fishQuotaHoldKey(account, connectionKey);
        this.#quota.bindLegacyQuotaHold(account.id, connectionKey, quotaHoldKey ?? connectionKey, now);
      }
    };
    if (db.isTransaction) bindLegacyHolds();
    else withImmediateTransaction(db, bindLegacyHolds);
  }

  /** Commit-time recheck for cast-audio: the actual account must still be enabled, storage-allowed and granted this book. */
  canStore(bookId: string, accountId: string): boolean {
    const account = this.#settings.listRoutingAccounts().find((candidate) => candidate.id === accountId);
    return this.#storagePermitted(bookId, account);
  }

  async speak(request: ManagedSpeakRequest): Promise<ManagedSynthesisResult> {
    if (request.bookId !== null && !request.beforeAttempt) throw new Error('book synthesis requires beforeAttempt');
    if (request.format === TTS_STREAM_FORMAT) throw new ManagedTtsRoutingError('unsupported_format');
    if (request.workKey !== undefined && (!request.workKey || !request.bookId)) throw new Error('shared TTS work requires a key and book');
    const attempted = new Set<string>();
    let lastError: TtsProviderError | null = null;
    const source = requestSource(request);
    const budget = requestBudget(source, request);
    const recover = source === 'immediate' && request.castAssigned && request.bookId ? request.recoverClip : undefined;
    const deadline = performance.now() + LIVE_RETRY_WINDOW_MS;
    let recovered = false;
    let sends = 0;

    while (sends < MAX_ATTEMPTS) {
      request.signal?.throwIfAborted();
      const busyAccounts = request.castAssigned && !request.background && attempted.size === 0
        ? new Set<string>() : undefined;
      let candidate: Selection<Account> | null;
      try {
        candidate = this.#reserve(request, attempted, { busyAccounts });
        if (!candidate && busyAccounts?.size) {
          candidate = await this.#waitForCapacity(request, attempted, busyAccounts);
        }
      } catch (error) {
        // A failed recovery is never a preflight rejection that another caller may resend.
        if (lastError && error instanceof ManagedTtsRoutingError && error.code === 'no_candidate') throw lastError;
        throw error;
      }
      if (!candidate) break;
      this.#preflight(request, candidate);
      if (candidate.turn && candidate.groupId) this.#turns.set(candidate.groupId, candidate.turn);
      attempted.add(candidate.account.id);
      sends++;
      const signal = AbortSignal.timeout(TTS_RESERVATION_MS - 30_000);
      const providerSignal = request.signal ? AbortSignal.any([request.signal, signal]) : signal;
      let result: SynthesisResult;
      try {
        result = await this.#options.synthesize(candidate.account, {
          text: request.text, voice: candidate.voice, rate: request.rate, format: request.format, prepared: candidate.prepared,
        }, providerSignal);
      } catch (failure) {
        if (request.signal?.aborted) {
          this.#quota.finish(candidate.attemptId, 'uncertain', 'canceled', this.#now());
          request.signal.throwIfAborted();
        }
        const transient = failure instanceof TtsProviderError && (failure.code === 'unavailable' || failure.code === 'timeout') &&
          (failure.scope === 'network' || failure.scope === 'provider');
        // Only a proven not-sent failure is safe to send again: an uncertain or unknown-delivery
        // attempt may already have been charged, so resending it would double-bill. Uncertain
        // failures may still check inventory once in case another reader stocked the clip.
        const resendable = transient && failure.delivery === 'not_sent' && !failure.uncertain && !candidate.fallback;
        const willResend = resendable && sends < MAX_ATTEMPTS;
        const shortRecovery = !!recover && transient && !recovered &&
          (failure.uncertain || failure.delivery === 'unknown' || willResend) &&
          performance.now() + LIVE_RECOVERY_MS < deadline;
        const error = this.#recordProviderFailure(candidate, failure, signal.aborted, false, shortRecovery && willResend);
        if (shortRecovery && recover) {
          const waitMs = willResend
            ? Math.max(LIVE_RECOVERY_MS, (quotaTime(error.retryAt) ?? 0) - this.#now())
            : LIVE_RECOVERY_MS;
          if (willResend && (waitMs > MAX_LIVE_RECOVERY_WAIT_MS || performance.now() + waitMs >= deadline)) throw error;
          // Release the failed attempt before sleeping. Other readers share this one recovery via AudioFlights.
          await sleep(waitMs, undefined, { signal: request.signal });
          request.signal?.throwIfAborted();
          request.beforeAttempt?.();
          const cached = recover();
          if (cached) return { ...cached, recoveredFromInventory: true };
          if (!willResend || performance.now() >= deadline) throw error;
          recovered = true;
          lastError = error;
          attempted.delete(candidate.account.id);
          request = { ...request, preferredVoiceId: candidate.voice.id, keepVoice: true };
          continue;
        }
        if (error.scope === 'input' || error.code === 'pronunciation_unsupported') throw error;
        if (error.uncertain) throw error;
        if (error.delivery === 'unknown') throw error;
        lastError = error;
        if (!candidate.fallback) break;
        continue;
      }
      this.#quota.finish(candidate.attemptId, 'succeeded', null, this.#now());
      if (request.workKey) {
        const work = getTtsPlanWork(this.#db, request.workKey);
        if (request.signal?.aborted) {
          failTtsPlanWorkCommit(this.#db, { workKey: request.workKey, attemptId: candidate.attemptId }, this.#now());
          request.signal.throwIfAborted();
        }
        if (work?.state !== 'awaiting_commit' || work.attempt_id !== candidate.attemptId) {
          throw routingError('capacity');
        }
      }
      request.signal?.throwIfAborted();
      const current = this.#settings.listRoutingAccounts().find((account) => account.id === candidate.account.id);
      const storageAllowed = this.#storagePermitted(request.bookId, current);
      if (this.#requiresStorage(request) && !storageAllowed) {
        if (request.workKey) {
          failTtsPlanWorkCommit(this.#db, { workKey: request.workKey, attemptId: candidate.attemptId }, this.#now());
        }
        throw routingError('voice_storage_disabled');
      }
      const { renderDigest, appliedDigest, modelKey, unresolved } = candidate.prepared;
      return {
        ...result, actualVoiceId: candidate.voice.id, accountId: candidate.account.id,
        storageAllowed, source, budget, renderDigest, appliedDigest, modelKey,
        unresolvedCount: unresolved.length, attemptId: candidate.attemptId,
      };
    }
    throw lastError ?? routingError('no_candidate');
  }

  /** The consumer must drain through EOF and await delivery before resolving. */
  async speakStream(request: ManagedSpeakRequest, consume: (result: SynthesisStreamResult) => Promise<void>): Promise<void> {
    if (!this.#options.synthesizeStream || request.format !== TTS_STREAM_FORMAT ||
        request.castAssigned || request.requireStorage || request.background || request.workKey !== undefined) {
      throw new ManagedTtsRoutingError('unsupported_format');
    }
    if (request.bookId !== null && !request.beforeAttempt) throw new Error('book synthesis requires beforeAttempt');
    request.signal?.throwIfAborted();
    const candidate = this.#reserve(request, new Set(), { streaming: true });
    if (!candidate) throw routingError('no_candidate');
    this.#preflight(request, candidate);

    const stop = new AbortController();
    const deadline = AbortSignal.timeout(TTS_RESERVATION_MS - 30_000);
    const signals = [stop.signal, deadline];
    if (request.signal) signals.push(request.signal);
    const signal = AbortSignal.any(signals);
    let result: SynthesisStreamResult;
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      result = await this.#options.synthesizeStream(candidate.account, {
        text: request.text, voice: candidate.voice, rate: request.rate, format: request.format, prepared: candidate.prepared,
      }, signal);
      reader = result.stream.getReader();
    } catch (failure) {
      stop.abort();
      if (request.signal?.aborted) {
        this.#quota.finish(candidate.attemptId, 'uncertain', 'canceled', this.#now());
        request.signal.throwIfAborted();
      }
      throw this.#recordProviderFailure(candidate, failure, deadline.aborted);
    }

    let eof = false;
    let canceled = false;
    let upstreamFailure: TtsProviderError | undefined;
    const cancelReader = () => { void reader.cancel().catch(() => undefined); };
    const aborted = Promise.withResolvers<never>();
    let onAbort!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        onAbort = () => {
          controller.error(signal.reason);
          aborted.reject(signal.reason);
        };
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (signal.aborted || canceled) return;
          if (done) {
            eof = true;
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          if (signal.aborted || canceled) return;
          upstreamFailure = error instanceof TtsProviderError ? error
            : new TtsProviderError('unavailable', { uncertain: true, delivery: 'unknown', scope: 'network' });
          controller.error(upstreamFailure);
        }
      },
      cancel() {
        canceled = true;
        cancelReader();
      },
    }, { highWaterMark: 0 });

    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const delivery = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return consume({ stream, contentType: result.contentType, provider: result.provider });
      });
      if (signal.aborted) onAbort();
      await Promise.race([aborted.promise, delivery]);
      signal.throwIfAborted();
      if (upstreamFailure) throw upstreamFailure;
      if (!eof) throw new DOMException('TTS stream consumption ended before EOF', 'AbortError');
      this.#quota.finish(candidate.attemptId, 'succeeded', null, this.#now());
    } catch (error) {
      const providerFailure = signal.aborted ? undefined : upstreamFailure;
      stop.abort(error);
      cancelReader();
      if (providerFailure) this.#recordProviderFailure(candidate, providerFailure, false, true);
      else this.#quota.finish(candidate.attemptId, 'uncertain', 'canceled', this.#now());
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
  }

  /** A chapter rebuild can spend quota only after a known failure and an eligible group substitute. */
  canReplacePinnedVoice(request: ManagedSpeakRequest, pinnedVoiceId: string, failure: unknown): boolean {
    if (!request.bookId || !request.castAssigned || !request.background || !request.requireStorage) return false;
    const knownRejection = failure instanceof TtsProviderError && !failure.uncertain &&
      failure.delivery !== 'unknown' && failure.scope !== 'input' &&
      (failure.code === 'auth' || failure.code === 'quota' || failure.code === 'rate_limit' ||
        failure.code === 'voice_unavailable' || failure.code === 'model_unavailable');
    const storageRejection = failure instanceof ManagedTtsRoutingError && failure.code === 'voice_storage_disabled';
    const routingRejection = failure instanceof ManagedTtsRoutingError &&
      (failure.code === 'no_candidate' || failure.code === 'unsupported_format' ||
        failure.code === 'quota' || failure.code === 'rate_limit');
    if (!knownRejection && !routingRejection && !storageRejection) return false;
    return withImmediateTransaction(this.#db, () => {
      const group = this.#settings.getRoutingGroup(request.voiceId);
      if (!group?.enabled || group.routing === 'manual') return false;
      const now = this.#now();
      if (request.workKey) recoverTtsPlanWork(this.#db, now);
      else this.#quota.recoverExpired(now);
      if (request.workKey) {
        try {
          checkTtsPlanWorkDispatchable(this.#db, { workKey: request.workKey, bookId: request.bookId!, jobId: request.jobId });
        } catch (error) {
          if (error instanceof ManagedTtsRoutingError) return false;
          throw error;
        }
      }
      const accounts = new Map(this.#settings.listRoutingAccounts().map((account) => [account.id, account]));
      const prepare = (voiceId: string) => {
        const voice = this.#settings.getRoutingVoice(voiceId);
        if (!voice?.enabled || voice.visibility === 'disabled' || !voice.formats.includes(request.format)) return;
        const account = accounts.get(voice.accountId);
        if (!account?.enabled || account.allowStorage !== true || !this.#settings.canSendBook(request.bookId!, account.id)) return;
        if (account.free && ttsModelBilling(voice.provider, account.connection?.model) === 'paid') return;
        const prepared = this.#prepare(account, voice, request);
        if (prepared) return { account, prepared };
      };
      if (!knownRejection && group.members.some(({ voiceId }) => voiceId === pinnedVoiceId)) {
        const current = prepare(pinnedVoiceId);
        if (current) {
          const { account, prepared } = current;
          const snapshot = this.#snapshot(account, now).quota;
          // An occupied concurrency slot or an ambiguous prior timeout does not justify rebuilding audio.
          if (snapshot.holds.some(({ code }) => code === 'timeout' || code === 'invalid_output' || code === 'unavailable') ||
              quotaAllows(snapshot, prepared.estimates, account.backgroundReserveChars)) return false;
        }
      }
      return group.members.some(({ voiceId }) => {
        if (voiceId === pinnedVoiceId) return false;
        const candidate = prepare(voiceId);
        if (!candidate) return false;
        // A replacement for a storage-forbidden pin can wait in staging for its usable account.
        if (storageRejection) return true;
        const { account, prepared } = candidate;
        return this.#availability(account, this.#snapshot(account, now), request, prepared).state === 'available';
      });
    });
  }

  /** Read-only: viewing usage never expires reservations, changes plan work or deletes holds. */
  listUsage(params?: URLSearchParams): ManagedTtsUsage {
    const now = this.#now();
    const accounts = this.#settings.listRoutingAccounts()
      .map((account) => this.#snapshot(account, now, true).quota);
    return { accounts, ...listTtsAttemptUsage(this.#db, params, now) };
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #requiresStorage(request: ManagedSpeakRequest): boolean {
    return request.requireStorage === true || request.workKey !== undefined;
  }

  #storagePermitted(bookId: string | null, account: Account | undefined): boolean {
    return !!account?.enabled && account.allowStorage === true &&
      (bookId === null || this.#settings.canSendBook(bookId, account.id));
  }

  #preflight(request: ManagedSpeakRequest, candidate: Selection<Account>): void {
    const dispatch = () => {
      request.beforeAttempt?.();
      request.signal?.throwIfAborted();
      const current = this.#settings.listRoutingAccounts().find((account) => account.id === candidate.account.id);
      if (!current?.enabled) throw routingError('no_candidate');
      if (request.bookId !== null && !this.#settings.canSendBook(request.bookId, current.id)) {
        throw routingError('no_candidate');
      }
      if (this.#requiresStorage(request) && !this.#storagePermitted(request.bookId, current)) {
        throw routingError('voice_storage_disabled');
      }
      if (candidate.budgetKey && this.#quota.dispatchesSinceSuccess(candidate.budgetKey) >= MAX_DISPATCHES_PER_TARGET) {
        throw routingError('dispatch_limit');
      }
      const now = this.#now();
      if (!this.#quota.dispatch(candidate.attemptId, now)) throw routingError('no_candidate');
      if (request.personalLimit !== undefined && !reservePersonalUsage(this.#db, candidate.attemptId, request.personalLimit, now)) {
        throw routingError('quota');
      }
    };
    try {
      if (request.workKey || request.personalLimit !== undefined) withImmediateTransaction(this.#db, dispatch);
      else dispatch();
      try { request.observeDispatch?.(candidate.attemptId); } catch { /* Optional observation only. */ }
    } catch (error) {
      this.#quota.release(candidate.attemptId, this.#now());
      throw error;
    }
  }

  #recordProviderFailure(candidate: Selection<Account>, failure: unknown, timedOut: boolean, bodyFailure = false,
    shortRetry = false): TtsProviderError {
    const error = failure instanceof TtsProviderError ? failure
      : new TtsProviderError(timedOut ? 'timeout' : 'unavailable', { uncertain: true, delivery: 'unknown', scope: 'network' });
    const uncertain = bodyFailure || timedOut || error.uncertain || error.code === 'timeout' || error.code === 'invalid_output';
    const now = this.#now();
    let retryAtTime: number | null = null;
    let scopedHold: { scope: 'voice' | 'model'; key: string } | null = null;
    if (error.scope === 'voice') {
      scopedHold = { scope: 'voice', key: `${candidate.connectionKey}:${candidate.voice.id}` };
    } else if (error.scope === 'model') {
      scopedHold = { scope: 'model', key: `${candidate.connectionKey}:${candidate.prepared.modelKey}` };
    }
    const accountHold = error.scope !== 'input' && error.code !== 'pronunciation_unsupported' && scopedHold === null;
    if (accountHold || scopedHold) retryAtTime = shortRetry && !error.retryAt
      ? now + LIVE_RECOVERY_MS : retryTime(error, candidate.quota, now);
    withImmediateTransaction(this.#db, () => {
      this.#quota.finish(candidate.attemptId, uncertain ? 'uncertain' : 'rejected', error.code, now);
      // Persist only the normalized failure category and numeric HTTP status, never provider bodies.
      this.#db.prepare(`UPDATE managed_tts_attempts SET upstream_status=?, failure_scope=?
        WHERE id=? AND status IN ('uncertain','rejected')`).run(error.status ?? null, error.scope, candidate.attemptId);
      if (scopedHold) {
        this.#quota.holdScoped(scopedHold.scope, scopedHold.key, error.code, now, retryAtTime);
      } else if (accountHold) {
        const key = error.code === 'quota' && error.status === 402
          ? candidate.quotaHoldKey ?? candidate.connectionKey : candidate.connectionKey;
        this.#quota.hold(candidate.account.id, key, error.code, now, retryAtTime);
      }
    });
    const retryAt = iso(retryAtTime) ?? (error.retryAt && quotaTime(error.retryAt) !== null && quotaTime(error.retryAt)! > now
      ? error.retryAt : undefined);
    return new TtsProviderError(error.code, {
      uncertain, delivery: error.delivery, scope: error.scope, status: error.status,
      retryAt, retryAfter: error.retryAfter,
    });
  }

  async #waitForCapacity(request: ManagedSpeakRequest, attempted: ReadonlySet<string>, busyAccounts: Set<string>): Promise<Selection<Account> | null> {
    const deadline = performance.now() + FOREGROUND_WAIT_MS;
    let delay = 25;
    while (busyAccounts.size) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw routingError('capacity');
      for (const id of busyAccounts) {
        this.#pendingForeground.set(id, (this.#pendingForeground.get(id) ?? 0) + 1);
      }
      try {
        await sleep(Math.min(delay, remaining), undefined, { signal: request.signal });
      } catch (error) {
        request.signal?.throwIfAborted();
        throw error;
      } finally {
        for (const id of busyAccounts) {
          const count = this.#pendingForeground.get(id)!;
          if (count === 1) this.#pendingForeground.delete(id);
          else this.#pendingForeground.set(id, count - 1);
        }
      }
      request.signal?.throwIfAborted();
      if (performance.now() >= deadline) throw routingError('capacity');
      // Recheck eligibility and reserve synchronously between sleeps.
      busyAccounts.clear();
      const candidate = this.#reserve(request, attempted, { busyAccounts });
      if (candidate) return candidate;
      delay = Math.min(delay * 2, 100);
    }
    return null;
  }

  #reserve(request: ManagedSpeakRequest, attempted: ReadonlySet<string>,
    { streaming = false, busyAccounts }: { streaming?: boolean; busyAccounts?: Set<string> } = {},
  ): Selection<Account> | null {
    const now = this.#now();
    const work = request.workKey ? { workKey: request.workKey, bookId: request.bookId!, jobId: request.jobId } : null;
    const source = requestSource(request);
    const budget = requestBudget(source, request);
    const budgetKey = requestBudgetKey(request, source);
    return withImmediateTransaction(this.#db, () => {
      if (work) recoverTtsPlanWork(this.#db, now);
      else this.#quota.recoverExpired(now);
      if (work) checkTtsPlanWorkDispatchable(this.#db, work);
      if (budgetKey && this.#quota.dispatchesSinceSuccess(budgetKey) >= MAX_DISPATCHES_PER_TARGET) {
        throw routingError('dispatch_limit');
      }
      const adminPreview = request.admin === true && request.bookId === null;
      const group = this.#settings.getRoutingGroup(request.voiceId) ?? null;
      const direct = group ? null : this.#settings.getRoutingVoice(request.voiceId);
      if (streaming && (!direct?.enabled || direct.visibility !== 'standalone' || direct.provider !== 'azure')) {
        throw routingError('voice_not_found');
      }
      if (group ? !group.enabled || (!group.listed && !adminPreview && !(request.castAssigned && request.bookId !== null))
        : !direct?.enabled || (direct.visibility !== 'standalone' && !(adminPreview && direct.visibility === 'group_only'))) {
        // A target that disappears during fallback is not usable for further sends.
        if (attempted.size) return null;
        throw routingError('voice_not_found');
      }
      let members = group?.members ?? [{ voiceId: request.voiceId, weight: 1 }];
      if (group?.routing === 'manual') members = members.filter(({ voiceId }) => voiceId === group.manualVoiceId);
      if (request.keepVoice && request.preferredVoiceId) {
        members = members.filter(({ voiceId }) => voiceId === request.preferredVoiceId);
      }
      if (request.excludedVoiceId) members = members.filter(({ voiceId }) => voiceId !== request.excludedVoiceId);
      const accounts = new Map(this.#settings.listRoutingAccounts().map((account) => [account.id, account]));
      const snapshots = new Map<string, AccountSnapshot>();
      const candidates: Candidate<Account>[] = [];
      const blocked: Block[] = [];
      let foundVoice = false;
      let foundFormat = false;
      let storageForbidden = false;
      let tooLong = false;
      let fits = false;
      let busy = false;
      for (const [position, { voiceId, weight }] of members.entries()) {
        const voice = direct ?? this.#settings.getRoutingVoice(voiceId);
        if (!voice?.enabled || voice.visibility === 'disabled') continue;
        foundVoice = true;
        // Raw PCM is a transport capability of Azure, independent of the buffered formats.
        if (!streaming && !voice.formats.includes(request.format)) continue;
        foundFormat = true;
        const account = accounts.get(voice.accountId);
        if (!account?.enabled || (streaming && account.connection?.provider !== 'azure') ||
            attempted.has(account.id) ||
            (request.bookId !== null && !this.#settings.canSendBook(request.bookId, account.id))) continue;
        if (account.free && ttsModelBilling(voice.provider, account.connection?.model) === 'paid') continue;
        if (this.#requiresStorage(request) && account.allowStorage !== true) {
          storageForbidden = true;
          continue;
        }
        const prepared = this.#prepare(account, voice, request);
        if (!prepared) {
          tooLong = true;
          continue;
        }
        fits = true;
        const connectionKey = holdKey(account);
        const scoped = [
          ...this.#quota.scopedHolds('voice', `${connectionKey}:${voice.id}`, now),
          ...this.#quota.scopedHolds('model', `${connectionKey}:${prepared.modelKey}`, now),
        ];
        if (scoped.length) {
          const block = blockFromHold(scoped, now);
          if (block) blocked.push(block);
          continue;
        }
        let snapshot = snapshots.get(account.id);
        if (!snapshot) {
          snapshot = this.#snapshot(account, now);
          snapshots.set(account.id, snapshot);
        }
        const eligibility = this.#availability(account, snapshot, request, prepared);
        if (eligibility.state === 'capacity') {
          busy = true;
          blocked.push({ code: 'capacity', retryAt: null });
          busyAccounts?.add(account.id);
        } else if (eligibility.state === 'blocked') {
          blocked.push(eligibility.block);
        } else {
          candidates.push({ account, voice, position, weight: weight ?? 1, prepared, ...snapshot });
        }
      }
      if (!foundFormat && foundVoice && attempted.size === 0) {
        throw routingError('unsupported_format');
      }
      if (!candidates.length) {
        if (!attempted.size && tooLong && !fits) throw routingError('speech_too_long');
        if (!attempted.size && this.#requiresStorage(request)) {
          if (storageForbidden && !fits) throw routingError('voice_storage_disabled');
        }
        if (!attempted.size && blocked.length) {
          if (busy && busyAccounts?.size) return null;
          if (busy && request.background) throw routingError('capacity');
          if (busy && !attempted.size) {
            const resource = blocked.filter((block) => block.code === 'quota' || block.code === 'rate_limit');
            if (!resource.length) throw routingError('capacity');
          }
          const known = blocked.filter((block) => block.retryAt !== null)
            .sort((a, b) => a.retryAt! - b.retryAt!);
          const pick = known[0] ?? blocked.find((block) => block.code === 'quota') ??
            blocked.find((block) => block.code === 'rate_limit') ?? blocked[0]!;
          if (pick.code === 'quota' || pick.code === 'rate_limit' || pick.code === 'capacity') {
            throw routingError(pick.code, iso(pick.retryAt));
          }
          if (pick.retryAt !== null) throw routingError('no_candidate', iso(pick.retryAt));
        }
        if (!attempted.size && request.background && busy) throw routingError('capacity');
        return null;
      }
      const preferred = candidates.find(({ voice }) => voice.id === request.preferredVoiceId);
      const { candidate, turn } = preferred ? { candidate: preferred, turn: undefined } : this.#choose(candidates, group, now);
      const attemptId = randomUUID();
      this.#quota.reserve({
        id: attemptId, accountId: candidate.account.id, voiceId: candidate.voice.id,
        groupId: group?.id ?? null, bookId: request.bookId, userId: request.userId, chars: candidate.prepared.originalChars,
        provider: candidate.prepared.provider, workKey: work?.workKey, requestBytes: candidate.prepared.requestBytes,
        estimates: candidate.prepared.estimates, renderDigest: candidate.prepared.renderDigest,
        source, budget, jobId: request.jobId, budgetKey: budgetKey ?? undefined,
      }, now);
      if (work) reserveTtsPlanWork(this.#db, work, attemptId, now);
      return {
        ...candidate, attemptId, groupId: group?.id ?? null,
        fallback: !!group && group.routing !== 'manual' && !(request.keepVoice && request.preferredVoiceId),
        source, budget, budgetKey, turn,
      };
    });
  }

  #prepare(account: Account, voice: ManagedRoutingVoice, request: ManagedSpeakRequest): Prepared | null {
    return prepareSpeech({ provider: account.connection?.provider ?? voice.provider, model: account.connection?.model,
      voice, pronunciation: voice.pronunciation, maxOriginalChars: account.maxChars, maxRenderedChars: account.maxRenderedChars,
      maxRequestBytes: account.maxRequestBytes, meters: account.speechMeters }, request);
  }

  #snapshot(account: Account, now: number, readOnly = false): AccountSnapshot {
    const connectionKey = holdKey(account);
    const quotaHoldKey = fishQuotaHoldKey(account, connectionKey);
    const recoverPaidQuotaHold = quotaHoldKey !== null && ttsModelBilling('fish', account.connection?.model) === 'paid';
    const quota = this.#quota.snapshot(account, connectionKey, now, { readOnly, quotaHoldKey, recoverPaidQuotaHold });
    return { connectionKey, quotaHoldKey, quota };
  }

  #availability(account: Account, snapshot: AccountSnapshot, request: ManagedSpeakRequest, prepared: Prepared):
    { state: 'available' } | { state: 'capacity' } | { state: 'blocked'; block: Block } {
    const reserve = request.background ? account.backgroundReserveChars ?? 0 : 0;
    if (!quotaAllows(snapshot.quota, prepared.estimates, reserve)) {
      const block = quotaBlock(snapshot.quota, prepared, reserve, this.#now());
      return { state: 'blocked', block: block ?? { code: 'quota', retryAt: null } };
    }
    const concurrent = request.background ? Math.max(1, account.maxConcurrency - 1) : account.maxConcurrency;
    if ((request.background && this.#pendingForeground.has(account.id)) ||
        this.#quota.inFlight(account.id) >= concurrent) {
      return { state: 'capacity' };
    }
    if (request.background && account.maxConcurrency <= 1) {
      const now = this.#now();
      const lastImmediate = this.#quota.lastDispatchedAt(account.id, 'immediate');
      const grace = this.#options.immediateGraceMs ?? SINGLE_SLOT_IMMEDIATE_GRACE_MS;
      if (lastImmediate !== null && now - lastImmediate < grace) {
        return { state: 'blocked', block: { code: 'capacity', retryAt: lastImmediate + grace } };
      }
    }
    return { state: 'available' };
  }

  #choose(candidates: Candidate<Account>[], group: ManagedRoutingGroup | null, now: number): { candidate: Candidate<Account>; turn?: Turn } {
    const previous = group ? this.#turns.get(group.id) : undefined;
    switch (group?.routing) {
      case 'rotate': {
        const candidate = candidates.find((member) => member.position > (previous?.lastPosition ?? -1)) ?? candidates[0];
        return { candidate, turn: { lastPosition: candidate.position, weights: new Map() } };
      }
      case 'weight': {
        // Smooth weighted round robin. Ineligible members accrue no turns while excluded.
        const scores = new Map<string, number>();
        let total = 0;
        let candidate = candidates[0];
        let best = -Infinity;
        for (const member of candidates) {
          const score = (previous?.weights.get(member.voice.id) ?? 0) + member.weight;
          scores.set(member.voice.id, score);
          total += member.weight;
          if (score > best) {
            best = score;
            candidate = member;
          }
        }
        scores.set(candidate.voice.id, best - total);
        return { candidate, turn: { lastPosition: candidate.position, weights: scores } };
      }
      case 'smart': return { candidate: least(candidates, ({ quota }) => knownPlanReset(quota)) };
      case 'usage': return { candidate: least(candidates, ({ quota }) => {
        const used = quota.windows.flatMap((window) => window.used_percent === null ? [] : [window.used_percent]);
        return used.length ? Math.max(...used) : Infinity;
      }) };
      case 'pace': return { candidate: least(candidates, ({ quota }) => -weeklyPace(quota, now)) };
      case 'fast': return { candidate: this.#chooseFast(candidates, group, now) };
      case 'free': return { candidate: least(candidates, ({ voice }) => voice.free ? 0 : 1) };
      default: return { candidate: candidates[0] };
    }
  }

  /** Bounded exploration keeps rolling latency authoritative for sampled candidates. */
  #chooseFast(candidates: Candidate<Account>[], group: ManagedRoutingGroup | null, now: number): Candidate<Account> {
    if (candidates.length === 1) return candidates[0]!;
    const scored = candidates.map((candidate) => ({
      candidate,
      latency: this.#quota.recentLatency(candidate.account.id, candidate.voice.id, now),
    }));
    const sampled = scored.filter((entry): entry is { candidate: Candidate<Account>; latency: number } => entry.latency !== null);
    const unsampled = scored.filter((entry) => entry.latency === null).map((entry) => entry.candidate);
    if (!unsampled.length) return least(sampled, ({ latency }) => latency).candidate;
    if (!sampled.length) return this.#nextFastExploration(unsampled);
    const fastest = least(sampled, ({ latency }) => latency).candidate;
    return this.#fastExplorationDue(unsampled, group) ? this.#nextFastExploration(unsampled) : fastest;
  }

  /** Explore at most one unsampled candidate after a bounded run of real dispatches. */
  #fastExplorationDue(unsampled: readonly Candidate<Account>[], group: ManagedRoutingGroup | null): boolean {
    if (!group) return true;
    const lastAttempts = unsampled.map((candidate) => this.#fastLastAttemptRow(candidate))
      .filter((rowid): rowid is number => rowid !== null);
    if (!lastAttempts.length) return true;
    const latest = Math.max(...lastAttempts);
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM managed_tts_attempts
      WHERE group_id = ? AND dispatched_at IS NOT NULL AND rowid > ?`).get(group.id, latest) as { count: number };
    return row.count >= 4;
  }

  /** Prefer never/longest-untried candidates so a failing account is not probed on every retry. */
  #nextFastExploration(unsampled: readonly Candidate<Account>[]): Candidate<Account> {
    let candidate = unsampled[0]!;
    let last = this.#fastLastAttemptRow(candidate) ?? -Infinity;
    for (const other of unsampled.slice(1)) {
      const rowid = this.#fastLastAttemptRow(other) ?? -Infinity;
      if (rowid < last) {
        candidate = other;
        last = rowid;
      }
    }
    return candidate;
  }

  #fastLastAttemptRow(candidate: Candidate<Account>): number | null {
    const row = this.#db.prepare(`SELECT MAX(rowid) AS rowid FROM managed_tts_attempts
      WHERE account_id = ? AND voice_id = ? AND dispatched_at IS NOT NULL`)
      .get(candidate.account.id, candidate.voice.id) as { rowid: number | null };
    return row.rowid;
  }
}

function least<T>(items: readonly T[], score: (item: T) => number): T {
  let result = items[0];
  let best = score(result);
  for (const item of items.slice(1)) {
    const rank = score(item);
    if (rank < best) {
      result = item;
      best = rank;
    }
  }
  return result;
}
