/**
 * Full TTSClient implementation for the own protocol — NEW CODE, not upstream.
 *
 * Uses the configured own-server origin for speech. Voice ids and stream
 * capabilities come from `/api/voices`.
 *
 * Playback contract (matches upstream `TTSClient`):
 *  - `speak()` yields `end` only AFTER the audio has finished playing, so the
 *    controller advances to the next sentence at the right time;
 *  - planned and cast clips share an audio-clock queue with a bounded time budget;
 *  - native PCM streams schedule short slices within the current request;
 *  - `preload=true` remains available for explicit callers;
 *  - `pause` / `resume` / `stop` control the in-flight utterance;
 *  - `bookId` is always attached for book text so the server enforces its
 *    shared book-permission gate before spending synthesis budget;
 *  - anchored speech uses server chapter offsets and the selected voice's
 *    length limit. Legacy speech sends stripped text.
 *
 * Word-boundary/mark timing stays with the upstream controller: this client
 * reports `wordBoundaries: false`. Continuous runs expose their audio clock.
 */

import type { TTSClient, TTSCapabilities, TTSMessageEvent } from '../tts/TTSClient';
import type { TTSGranularity, TTSMediaMark, TTSVoice, TTSVoicesGroup } from '../tts/types';
import { ApiError, type PrivateBookshelfApi } from './api';
import { PCM_STREAM_FORMAT, type BookCastActivity, type BookCastPlan, type BookCastPlaybackBinding, type Chapter, type SpeakOptions, type SpeechAnchor, type SpeechPlan, type SpeechPlanInput, type Voice } from './types';
import { ChapterAudioPlayer, type ChapterEnd } from './chapterAudioPlayer';
import { PlaybackSession } from './playbackSession';
import { createCastAnchor, createMediaRanges, splitsSurrogatePair, type CastRange } from './castAnchor';
import { getAlreadyRunningPcmContext, getRunningPcmContext, PcmDecoder, PcmStreamPlayer, SAMPLE_RATE as PCM_SAMPLE_RATE } from './pcmStream';
import { SpeechLookahead, waitForSpeech } from './speechLookahead';
import { BufferedWebAudioClip } from './bufferedWebAudioClip';
import { AudioRecoveryError, CLOCK_STALL_MS, ContinuousAudio, type ContinuousPlayback, type ContinuousPlaybackInfo, type ContinuousState } from './continuousAudio';
import { NativeContinuousAudio, prefersNativeContinuousAudio } from './nativeContinuousAudio';
import { emitPlaybackDiagnostic, mediaReading, PlaybackQuality, playbackQualityError, type QualityMedia } from './playbackQuality';

export type PlaybackQualityIntent = { at: number; chapter: number };
export type ChapterHandoff = { chapter: number; end: ChapterEnd; current: () => boolean };
const NEEDS_PLAY = '下一章暂无可直接播放的音频。请点播放继续。';

type BufferedPlayback = { pause(): void; resume(): Promise<boolean>; measure(): void; setRate(rate: number): void };
type AudioResult = { audio: ArrayBuffer; contentType: string; provider?: string; localRate?: boolean;
  cacheHit?: boolean; deliveryId?: string; requestMs?: number };
type ClipActivity = { playing(firstStart: boolean): void; advance(playedMs: number): void };

type PrivateBookshelfTTSOptions = {
  bookId?: string;
  contentVersion?: string;
  sessionSignal?: AbortSignal;
  qualityIntent?: PlaybackQualityIntent;
  reportQuality?: PrivateBookshelfApi['reportPlaybackQuality'];
  createAudio?: (url: string) => HTMLAudioElement;
  onAudioStarted?: () => void;
  onContentVersionConflict?: () => void;
  enableBookCast?: boolean;
  onCastStatus?: (message: string) => void;
  initialVoiceId?: string | null;
  onVoiceChanged?: (id: string | null) => void;
};

export type CastMark = { chapter: number; mark: string; range?: Range; allowLookahead?: boolean; gapBeforeSec?: number };
type CastAnchor = { chapter: Chapter; locate: ReturnType<typeof createCastAnchor> };
type AnchoredSentence = { bounds: CastRange; text: string };
type SpeechPart = { start: number; end: number };
type PlanCursor = { offset: number; parts?: SpeechPart[]; nextOffset?: number | null };
type CastClip = { binding: CastBinding; part: SpeechPart; next: PlanCursor | null; audio: AudioResult };
type CastContext = { bookId: string; version: number; playbackId: string };
type CastBinding = BookCastPlaybackBinding;
type CastPlayback = { id: string; abort: AbortController; activityRequest: Promise<void>; sequence: number; planChanged?: boolean };
type CastClock = { binding: CastBinding; playedMs: number; reportedMs: number; paused: boolean; cacheHit?: boolean };
type SinglePlayback = { id: string; chapter?: { ordinal: number; revision?: string } };
type SingleClip = { anchor: SpeechAnchor; audio?: AudioResult; next: PlanCursor | null };

// A rejected plan query can be renewed without resending a synthesis request.
class PlanQueryChanged extends ApiError {}

async function queryPlan<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'plan_changed') {
      throw new PlanQueryChanged(error.status, error.message, error.code);
    }
    throw error;
  }
}

function playbackErrorMessage(error: unknown): string {
  const serviceUnavailable = '朗读服务暂时异常。请稍等片刻，再按播放重试。';
  const rateLimited = '朗读请求暂时受到限流。请稍等片刻，再按播放重试。';
  const quotaExhausted = '朗读额度已用完。请等待额度恢复，或联系管理员。';
  const invalidInput = '这段正文无法用于朗读。请重新定位到正文后再试。';
  const networkError = '朗读音频连接失败。请检查网络，再按播放重试。';
  if (error instanceof ApiError) {
    if (error.status === 401) return '登录已过期，请返回书架重新登录。';
    if (error.status === 403 || error.code === 'forbidden') return '当前账号没有朗读权限。请确认书籍访问权限，或联系管理员。';
    switch (error.code) {
      case 'plan_changed': return '朗读计划已更新。请再按播放，从当前句重试。';
      case 'cast_changed':
      case 'analysis_changed':
      case 'cast_not_published':
      case 'analysis_not_published': return '本书配音已更新。请再按播放，或选择单音色继续。';
      case 'invalid_anchor':
      case 'layout_mismatch': return ANCHOR_MISMATCH;
      case 'speech_too_long':
      case 'unsplittable': return '这一段超出了所选音色的朗读限制。请选择其他音色，或从下一段继续。';
      case 'pronunciation_unsupported': return '所选音色不支持这一段的读音设置。请选择其他音色继续。';
      case 'invalid_input':
      case 'invalid_request': return invalidInput;
      case 'voice_not_found':
      case 'invalid_voice':
      case 'voice_unavailable': return '当前音色不可用。请在朗读设置中选择其他音色。';
      case 'unsupported_format': return '当前音色不支持所需的音频格式。请选择其他音色继续。';
      case 'quota': return quotaExhausted;
      case 'rate_limit': return rateLimited;
      case 'capacity':
      case 'dispatch_limit': return '朗读服务正忙。请稍等片刻，再按播放重试。';
      case 'no_candidate':
      case 'unavailable':
      case 'provider_unavailable':
      case 'model_unavailable':
      case 'invalid_output': return serviceUnavailable;
      case 'auth': return '朗读服务授权异常。请联系管理员，或选择其他音色。';
      case 'timeout': return '朗读服务响应超时。请稍后再按播放重试。';
      case 'network_error': return networkError;
    }
    if (error.status === 402) return quotaExhausted;
    if (error.status === 429) return rateLimited;
    if (error.status === 404) return '书籍或章节不可访问。请返回书架重新打开，或联系管理员。';
    if (error.status === 400 || error.status === 422) return invalidInput;
    if (error.status === 502 || error.status === 504) return '朗读服务连接中断。请稍后点播放，从当前句重试。';
    if (error.status >= 500) return serviceUnavailable;
  }
  if (error instanceof TypeError) return networkError;
  if (error instanceof Error) {
    if (error.name === 'NotAllowedError') return '浏览器拦住了音频。请在播放器上点播放。';
    if (error.name === 'TimeoutError') return '朗读音频连接超时。请检查网络，再按播放重试。';
    if (error.message === ANCHOR_MISMATCH || error.message === NEEDS_PLAY) return error.message;
    if (error.message === 'buffered audio stalled') return '音频播放停滞。请在播放器上再按播放，从这句开头继续。';
    if (error.message === 'PCM stream interrupted') return '这句朗读失败。请再按播放，从这句开头重试。';
    if (error.message === 'PCM audio context interrupted') return '音频播放已中断。请在播放器上再按播放。';
  }
  return '这段朗读失败。请再按播放重试，或从下一段继续。';
}

function planPart(offset: number, end: number, parts: SpeechPart[], nextOffset: number | null) {
  if (nextOffset !== null && (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset >= end)) {
    throw new Error(ANCHOR_MISMATCH);
  }
  const [part, ...rest] = parts;
  const next: PlanCursor | null = rest.length ? { offset, parts: rest, nextOffset }
    : nextOffset === null ? null : { offset: nextOffset };
  return { part, next };
}
export const BOOK_CAST_VOICE = '@private-bookshelf/book-cast';
const AUDIBLE_TEXT = /[\p{L}\p{N}\p{S}]/u;
const HEARTBEAT_MS = 30_000;
const PREPARATION_NOTICE_MS = 2_000;
const MEDIA_PROGRESS_INTERVAL_MS = 1_000;
const ACTIVITY_TIMEOUT_MS = 5_000;
const CONTINUOUS_CONTEXT_WAIT_MS = 1_200;

const MAX_EXPLICIT_PRELOAD = 8;
const MAX_STREAM_CODE_POINTS = 240;
const ANCHOR_MISMATCH = '无法核对当前位置的正文。请重新打开书籍，或从正文起播。';
const SAVED_VOICE_UNAVAILABLE = '本书保存的音色已不可用。请在朗读设置中重新选择音色。';
/** Mirrors server/src/http.ts: the speech endpoint accepts at most 2,000 code points. */
export const MAX_UTTERANCE_CODE_POINTS = 2000;

/**
 * Split stripped text into server-sized utterances without cutting surrogate
 * pairs. Prefer a clause boundary near the limit, then whitespace, then a hard
 * cut. This is a transport limit only; playback keeps the original order.
 */
export function splitUtterance(
  text: string,
  maxCodePoints: number = MAX_UTTERANCE_CODE_POINTS,
): string[] {
  const max = Math.max(1, Math.floor(maxCodePoints));
  const chars = Array.from(text);
  if (chars.length <= max) return chars.length ? [chars.join('')] : [];

  const chunks: string[] = [];
  let start = 0;
  while (start < chars.length) {
    if (chars.length - start <= max) {
      const tail = chars.slice(start).join('').trim();
      if (tail) chunks.push(tail);
      break;
    }
    const hardEnd = start + max;
    let end = hardEnd;
    // Leave at least half the window for content; only use a break in the
    // latter part so a chunk cannot collapse to a few characters.
    for (let i = hardEnd; i > start + Math.floor(max / 2); i--) {
      const ch = chars[i - 1]!;
      if (/\s/.test(ch) || /[。！？!?；;，,、：:…—]/.test(ch)) {
        end = i;
        break;
      }
    }
    const chunk = chars.slice(start, end).join('').trim();
    if (chunk) chunks.push(chunk);
    start = end;
    while (start < chars.length && /\s/.test(chars[start]!)) start++;
  }
  return chunks;
}

function splitSpeechAnchor({ bounds, text }: AnchoredSentence, limit: number): SpeechAnchor[] {
  const { chapter, source, end } = bounds;
  const anchors: SpeechAnchor[] = [];
  for (let start = bounds.start; start < end;) {
    let stop = Math.min(start + limit, end);
    if (splitsSurrogatePair(text, stop)) stop--;
    if (stop === start) throw new Error('所选音色无法朗读当前字符。');
    if (stop < end) {
      for (let boundary = stop; boundary > start + Math.floor(limit / 2); boundary--) {
        if (/[\s。！？!?；;，,、：:…—]/u.test(text[boundary - 1]!)) {
          stop = boundary;
          break;
        }
      }
    }
    if (text.slice(start, stop).trim()) anchors.push({ chapter_ordinal: chapter, source, start, end: stop });
    start = stop;
  }
  return anchors;
}

export class PrivateBookshelfTTSClient implements TTSClient {
  readonly name = 'private-bookshelf';
  readonly supportsContinuousMarks = true;
  playbackRetryAt = 0;
  initialized = false;

  private primaryLang = 'zh-CN';
  private rate = 1;
  private voiceId = '';
  private preferredVoiceId: string | null;
  private readonly onVoiceChanged?: (id: string | null) => void;
  private voices: Voice[] = [];
  private anchorSpeech = false;
  private readingPlan = false;
  private virtualEnabled = false;
  private mediaSession?: PlaybackSession;
  private virtualPlayer?: ChapterAudioPlayer;
  private chapterElement?: HTMLAudioElement;
  takeUnlockedAudio?: () => HTMLAudioElement | undefined;

  private readonly createChapterAudio = (url: string) => {
    const audio = this.chapterElement ?? this.takeUnlockedAudio?.();
    if (!audio) return this.chapterElement = this.createAudio(url);
    audio.loop = false;
    audio.src = url;
    return this.chapterElement = audio;
  };
  private attemptedChapter?: number;
  private initialCast?: { login: string; revision: string; until: number };
  private castLogin?: string | null;
  onVirtualState?: (playing: boolean) => void;
  onContinuousState?: (state: ContinuousState) => void;

  getContinuousPlaybackInfo(): ContinuousPlaybackInfo | null {
    return this.currentBuffered ? null : this.currentContinuous?.info() ?? null;
  }

  getVirtualPlaybackInfo() { return this.virtualPlayer?.info() ?? null; }
  seekVirtualTime(seconds: number) { return this.virtualPlayer?.seek(seconds) ?? false; }
  stepVirtualSentence(direction: -1 | 1) { return this.virtualPlayer?.step(direction) ?? false; }
  private singlePlayback?: SinglePlayback;
  private readonly bookId?: string;
  private readonly contentVersion?: string;
  private readonly stale = new AbortController();
  private readonly snapshotSignal: AbortSignal;
  private readonly preloadCache = new Map<string, AudioResult>();
  private preloadAbort = new AbortController();
  private lookaheadEpoch = 0;
  private legacyLookaheadChapter?: number;
  private activeSpeech?: AbortController;
  private activeSpeechSignal?: AbortSignal;
  private quality?: PlaybackQuality;
  private readonly qualityIntent?: PlaybackQualityIntent;
  private readonly reportQuality?: PrivateBookshelfApi['reportPlaybackQuality'];
  private clearPreparation?: () => void;
  private readonly singleLookahead: SpeechLookahead<AudioResult>;
  private readonly plannedSingleLookahead: SpeechLookahead<SingleClip | null>;
  private readonly castLookahead: SpeechLookahead<CastClip | null>;
  private currentBuffered?: BufferedPlayback;
  private currentContinuous?: ContinuousPlayback;
  private pauseEpoch = 0;
  /** Pause pressed while speech is still being prepared; honored when audio becomes audible. */
  private pauseIntent = false;
  private currentGap?: { pause(): void; resume(): void };
  private currentPcm?: PcmStreamPlayer;
  private readonly createAudio: (url: string) => HTMLAudioElement;
  private readonly onAudioStarted?: () => void;
  private readonly onContentVersionConflict?: () => void;
  private readonly enableBookCast: boolean;
  private readonly onPlaybackStatus?: (message: string) => void;
  private castPlayback?: CastPlayback;
  private castActivity?: CastBinding;
  private castClock?: CastClock;
  private castHeartbeat?: ReturnType<typeof setInterval>;
  private heardChapter?: { binding: CastBinding; through: number };
  private readonly chapterAnchors = new WeakMap<Document, CastAnchor>();

  constructor(
    private readonly api: PrivateBookshelfApi,
    options: PrivateBookshelfTTSOptions = {},
  ) {
    this.bookId = options.bookId;
    this.contentVersion = options.contentVersion;
    this.onAudioStarted = options.onAudioStarted;
    this.qualityIntent = options.qualityIntent;
    this.reportQuality = options.reportQuality ?? this.api.reportPlaybackQuality?.bind(this.api);
    this.onContentVersionConflict = options.onContentVersionConflict;
    this.enableBookCast = options.enableBookCast === true;
    this.onPlaybackStatus = options.onCastStatus;
    this.preferredVoiceId = options.initialVoiceId ?? null;
    this.onVoiceChanged = options.onVoiceChanged;
    this.snapshotSignal = options.sessionSignal
      ? AbortSignal.any([options.sessionSignal, this.stale.signal])
      : this.stale.signal;
    this.singleLookahead = new SpeechLookahead(this.snapshotSignal);
    this.plannedSingleLookahead = new SpeechLookahead(this.snapshotSignal);
    this.castLookahead = new SpeechLookahead(this.snapshotSignal);
    this.snapshotSignal.addEventListener('abort', () => {
      this.cancelLookahead();
      this.clearPreload();
      this.singlePlayback = undefined;
      this.resetCastPlayback();
      this.finishQuality('canceled');
    }, { once: true });
    // Injectable for unit tests; production always uses a real HTMLAudioElement.
    this.createAudio = options.createAudio ?? ((url) => new Audio(url));
  }

  async init(startup?: AbortSignal): Promise<boolean> {
    const signal = startup ? AbortSignal.any([startup, this.snapshotSignal]) : this.snapshotSignal;
    let settled = false;
    try {
      signal.throwIfAborted();
      const [voices, capabilities] = await waitForSpeech(Promise.all([
        this.api.voices(),
        this.bookId ? this.api.capabilities().then((value) => {
          const { bookId } = this;
          const version = Number(/^v(\d+):/.exec(this.contentVersion ?? '')?.[1]);
          const report = this.reportQuality;
          if (!settled && !signal.aborted && value?.capabilities?.playback_quality_v1 === true && bookId &&
              Number.isSafeInteger(version) && version > 0 && report) {
            this.quality ??= new PlaybackQuality(version, (batch, keepalive) => report(bookId, batch, keepalive));
            if (this.qualityIntent) this.beginQuality(this.qualityIntent.chapter, this.qualityIntent.at);
          }
          return value;
        }).catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 404) return undefined;
          throw error;
        }) : undefined,
      ]), signal);
      signal.throwIfAborted();
      const catalog = [...voices];
      if (this.enableBookCast && this.bookId && this.contentVersion) {
        const login = this.castLogin = this.api.playbackLoginId?.();
        this.initialCast = undefined;
        const cast = await waitForSpeech(this.api.bookCast(this.bookId, signal).catch(() => null), signal);
        if (login && login === this.api.playbackLoginId() && cast?.ready && cast.book_id === this.bookId &&
            cast.cast_revision_id && this.contentVersion.startsWith(`v${cast.content_version}:`)) {
          this.initialCast = { login, revision: cast.cast_revision_id, until: Date.now() + 30_000 };
        }
        if (cast?.ready) catalog.push({ id: BOOK_CAST_VOICE, label: '分角色朗读（书籍配音）',
          language: this.primaryLang, gender: 'unknown', provider: 'book-cast', formats: [], enabled: true });
      }
      if (signal.aborted) return false;
      this.voices = catalog;
      this.anchorSpeech = capabilities?.capabilities?.anchor_speech === true;
      this.readingPlan = capabilities?.capabilities?.reading_plan_v1 === true;
      this.virtualEnabled = this.readingPlan && capabilities?.capabilities?.virtual_chapter_v1 === true &&
        !!this.api.playbackLoginId() && typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function';
      const enabled = catalog.filter((voice) => voice.enabled);
      const selected = enabled.find((voice) => voice.id === this.preferredVoiceId)
        ?? enabled.find((voice) => voice.id === BOOK_CAST_VOICE)
        ?? enabled.find((voice) => voice.language.startsWith(this.primaryLang))
        ?? enabled[0];
      this.voiceId = selected?.id ?? '';
      this.initialized = !!selected;
      if (!this.initialized) this.finishQuality('error');
      if (this.preferredVoiceId !== null) this.resetPlaybackStatus();
      return this.initialized;
    } catch {
      this.finishQuality(signal.aborted ? 'canceled' : 'error');
      return false;
    } finally {
      settled = true;
    }
  }

  beginQuality(chapter: number, at?: number) {
    this.quality?.start(chapter, this.usesBookCast() ? 'cast' : 'single', this.rate, at);
    this.quality?.resume();
  }

  setQualityChapter(chapter: number) { this.quality?.setChapter(chapter); }

  pauseQuality() { this.quality?.pause(); }
  seekQuality() { this.quality?.seek(); }
  planQualityGap(ms: number) { this.quality?.plannedGap(ms); }

  finishQuality(reason: 'completed' | 'error' | 'canceled', error?: unknown) {
    if (reason === 'error') {
      const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : undefined;
      const retryAt = (error instanceof ApiError ? error.retryAtMs : undefined) ??
        (cause instanceof ApiError ? cause.retryAtMs : undefined);
      this.playbackRetryAt = retryAt !== undefined && Number.isFinite(retryAt) && retryAt > 0 ? retryAt : 0;
    }
    this.quality?.end(reason === 'error' ? playbackQualityError(error) : reason, reason === 'error',
      error instanceof ApiError ? error.deliveryId : undefined);
  }

  async shutdown(): Promise<void> {
    await this.stop();
    this.initialized = false;
  }

  resetPlaybackStatus(): void {
    const needsReselection = this.preferredVoiceId !== null && this.preferredVoiceId !== this.voiceId;
    this.onPlaybackStatus?.(needsReselection ? SAVED_VOICE_UNAVAILABLE : '');
  }

  private preparePlayback(signal: AbortSignal): void {
    if (!this.onPlaybackStatus || signal.aborted || this.clearPreparation) return;
    let visible = false;
    const clear = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', clear);
      this.clearPreparation = undefined;
      if (visible) this.resetPlaybackStatus();
    };
    const timer = setTimeout(() => {
      visible = true;
      this.onPlaybackStatus?.('正在准备朗读音频，请稍候。准备好后会继续播放。');
    }, PREPARATION_NOTICE_MS);
    this.clearPreparation = clear;
    signal.addEventListener('abort', clear, { once: true });
  }

  private clearPreload(): void {
    this.preloadAbort.abort();
    this.preloadAbort = new AbortController();
    this.preloadCache.clear();
  }

  cancelLookahead(): void {
    this.lookaheadEpoch++;
    this.singleLookahead.clear();
    this.plannedSingleLookahead.clear();
    this.castLookahead.clear();
  }

  private cancelUnsentLookahead(): void {
    this.lookaheadEpoch++;
    this.singleLookahead.cancelUnsent();
    this.plannedSingleLookahead.cancelUnsent();
    this.castLookahead.cancelUnsent();
  }

  private beginSpeech(playbackSignal: AbortSignal) {
    // A fresh sentence (next chapter, or a new book after a switch) never
    // inherits a pause intent recorded for the previous one.
    this.pauseIntent = false;
    this.activeSpeech?.abort();
    const abort = new AbortController();
    this.activeSpeech = abort;
    const signal = AbortSignal.any([playbackSignal, this.snapshotSignal, abort.signal]);
    this.activeSpeechSignal = signal;
    const cancel = () => { if (this.activeSpeech === abort) this.cancelUnsentLookahead(); };
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    return {
      signal,
      finish: (completed: boolean) => {
        signal.removeEventListener('abort', cancel);
        if (this.activeSpeech !== abort) return;
        this.pauseIntent = false;
        this.clearPreparation?.();
        if (!completed && !signal.aborted) this.cancelLookahead();
        this.activeSpeech = undefined;
        this.activeSpeechSignal = undefined;
      },
    };
  }

  private speechOptions(input: string | SpeechAnchor, signal: AbortSignal, voiceId = this.voiceId, rate = this.rate): SpeakOptions {
    const { bookId, contentVersion } = this;
    if (typeof input === 'string') return { text: input, bookId, contentVersion, voiceId, rate, signal };
    if (!bookId || !contentVersion) throw new Error(ANCHOR_MISMATCH);
    return { anchor: input, bookId, contentVersion, voiceId, rate, signal };
  }

  private async fetchAudio(input: string | SpeechAnchor, signal: AbortSignal, voiceId = this.voiceId, rate = this.rate,
    onDispatch?: () => void): Promise<AudioResult> {
    signal.throwIfAborted();
    const options = this.speechOptions(input, signal, voiceId, rate);
    const requestedAt = this.quality ? performance.now() : undefined;
    const result = await (onDispatch ? this.api.speak(options, onDispatch) : this.api.speak(options));
    signal.throwIfAborted();
    if (result.audio.byteLength === 0) throw new Error('empty audio response');
    return requestedAt === undefined ? result : { ...result, requestMs: performance.now() - requestedAt };
  }

  private speechLimit(max = MAX_UTTERANCE_CODE_POINTS): number {
    const voice = this.voices.find((option) => option.id === this.voiceId);
    const limit = voice?.max_text_codepoints;
    const voiceLimit = typeof limit === 'number' && Number.isInteger(limit) && limit > 0
      ? limit : voice?.provider === 'qwen' ? 240 : MAX_UTTERANCE_CODE_POINTS;
    return Math.min(voiceLimit, max);
  }

  private splitSSML(ssml: string, maxCodePoints?: number): string[] {
    return splitUtterance(stripMarkup(ssml), this.speechLimit(maxCodePoints));
  }

  private supportsPcm(): boolean {
    const voice = this.voices.find((option) => option.id === this.voiceId);
    return !!this.bookId?.trim() && !!this.contentVersion?.trim() && voice?.enabled === true &&
      voice.kind === 'voice' && voice.provider === 'azure' && voice.stream_format === PCM_STREAM_FORMAT;
  }

  private async playPcm(input: string | SpeechAnchor, context: AudioContext, signal: AbortSignal, onStarted?: () => void): Promise<void> {
    let started = false;
    const quality = this.quality?.media({ mode: 'pcm' });
    const player = new PcmStreamPlayer(context, () => {
      started = true;
      this.clearPreparation?.();
      onStarted?.();
      this.onAudioStarted?.();
    }, quality);
    this.currentPcm = player;
    if (this.pauseIntent) player.pause();
    try {
      await player.play(async (streamSignal) => {
        const requestedAt = quality ? performance.now() : undefined;
        const stream = await this.api.streamSpeech(this.speechOptions(input, streamSignal));
        if (requestedAt !== undefined) quality?.details({ deliveryId: stream.deliveryId, requestMs: performance.now() - requestedAt });
        return stream;
      }, signal);
      quality?.finish(true);
    } catch (error) {
      if (signal.aborted) quality?.finish(false);
      else quality?.freeze();
      if (started && !signal.aborted && !(error instanceof ApiError) &&
          !(error instanceof Error && error.message === 'PCM audio context interrupted')) {
        throw new Error('PCM stream interrupted', { cause: error });
      }
      throw error;
    } finally {
      if (this.currentPcm === player) this.currentPcm = undefined;
    }
  }

  private async playQueuedPcm(anchor: SpeechAnchor, mark: string, context: AudioContext, queue: ContinuousAudio, gap: number,
    onStarted: () => void, prefetch: () => void): Promise<void> {
    const { signal } = queue;
    const requestedAt = performance.now();
    const decoder = new PcmDecoder();
    const stream = await waitForSpeech(this.api.streamSpeech(this.speechOptions(anchor, signal)).then(body => {
      if (signal.aborted) void body.cancel().catch(() => undefined);
      signal.throwIfAborted();
      return body;
    }), signal);
    const reader = stream.getReader();
    const requestMs = performance.now() - requestedAt;
    let quality: QualityMedia | undefined;
    let position = 0;
    let audible = false;
    let submitted = false;
    let eof = false;
    const cancel = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        await queue.waitForCapacity();
        const { value, done } = await waitForSpeech(reader.read(), signal);
        if (done) { eof = true; break; }
        for (const samples of decoder.decode(value)) {
          await queue.waitForCapacity();
          const buffer = context.createBuffer(1, samples.length, PCM_SAMPLE_RATE);
          buffer.copyToChannel(samples, 0);
          const first = !submitted;
          queue.appendBuffer(buffer, false, first ? gap : 0, {
            mark,
            playing: read => {
              if (!audible) {
                this.setQualityChapter(anchor.chapter_ordinal);
                if (gap) this.planQualityGap(gap * 1000);
                quality = this.quality?.media({ mode: 'pcm', deliveryId: stream.deliveryId, requestMs });
              }
              const base = position;
              quality?.clock(() => {
                const reading = read();
                return { ...reading, position: base + reading.position };
              });
              quality?.playing();
              if (!audible) {
                audible = true;
                this.clearPreparation?.();
                onStarted();
                if (!signal.aborted) this.onAudioStarted?.();
              }
            },
            sample: () => quality?.sample(),
            advance: () => undefined,
            ended: natural => {
              quality?.sample();
              if (natural) position += buffer.duration;
              else quality?.finish(false);
            },
          });
          submitted = true;
          if (first) prefetch();
        }
      }
      decoder.finish();
      if (!submitted) throw new Error('empty audio response');
      queue.afterPlayed(() => quality?.finish(true));
    } catch (error) {
      if (submitted && !signal.aborted && !(error instanceof ApiError)) {
        throw new Error('PCM stream interrupted', { cause: error });
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!eof && !signal.aborted) cancel();
      reader.releaseLock();
    }
  }

  speak(ssml: string, playbackSignal: AbortSignal, preload = false): AsyncGenerator<TTSMessageEvent> {
    return this.speakSingle(ssml, playbackSignal, preload);
  }

  /** The optional next block must come from the same chapter. */
  speakWithLookahead(ssml: string, playbackSignal: AbortSignal, lookaheadSSML?: string, chapter?: number): AsyncGenerator<TTSMessageEvent> {
    return this.speakSingle(ssml, playbackSignal, false, lookaheadSSML, chapter);
  }

  private async *speakSingle(ssml: string, playbackSignal: AbortSignal, preload: boolean, lookaheadSSML?: string,
    chapter?: number): AsyncGenerator<TTSMessageEvent> {
    if (this.usesSpeechAnchor()) {
      if (!preload) {
        this.finishQuality('error');
        this.onPlaybackStatus?.(ANCHOR_MISMATCH);
      }
      yield { code: 'error', message: ANCHOR_MISMATCH };
      return;
    }
    if (this.stale.signal.aborted) {
      yield { code: 'error', message: 'book content version changed' };
      return;
    }
    if (!this.initialized || !this.voiceId) {
      yield { code: 'error', message: 'TTS client is not initialized' };
      return;
    }
    const speech = preload ? undefined : this.beginSpeech(playbackSignal);
    const signal = speech?.signal ?? AbortSignal.any([playbackSignal, this.snapshotSignal, this.preloadAbort.signal]);
    if (!preload) {
      this.castLookahead.clear();
      if (this.legacyLookaheadChapter !== chapter) this.singleLookahead.clear();
      this.legacyLookaheadChapter = chapter;
      if (chapter !== undefined) this.setQualityChapter(chapter + 1);
    }
    let event: TTSMessageEvent = { code: 'end' };
    let completed = false;
    let streaming = false;
    try {
      signal.throwIfAborted();
      if (!preload) this.resetPlaybackStatus();
      const chunks = this.splitSSML(ssml);
      const { voiceId, rate } = this;
      const firstSpeculative = !preload && chunks[0]
        ? this.singleLookahead.take(JSON.stringify([voiceId, rate, chunks[0]]), signal) : undefined;
      // Honor existing WAV work before choosing a transport for this utterance.
      const context = !preload && chunks.length > 0 && !firstSpeculative &&
        !chunks.some((chunk) => this.preloadCache.has(chunk)) && this.supportsPcm()
        ? await waitForSpeech(getRunningPcmContext(), signal) : undefined;
      if (context?.state === 'running') {
        streaming = true;
        await this.playBuffered(this.splitSSML(ssml, MAX_STREAM_CODE_POINTS), signal, false,
          undefined, lookaheadSSML, context);
        signal.throwIfAborted();
        completed = true;
      } else {
        await this.playBuffered(chunks, signal, preload, firstSpeculative, lookaheadSSML);
        completed = chunks.length > 0;
      }
    } catch (error) {
      if (streaming && signal.aborted) return;
      if (!signal.aborted) {
        if (!preload) {
          this.clearPreparation?.();
          this.finishQuality('error', error);
        }
        const contentChanged = this.checkContentConflict(error);
        const message = contentChanged ? 'book content version changed' : playbackErrorMessage(error);
        if (!preload && !contentChanged) this.onPlaybackStatus?.(message);
        event = { code: 'error', message };
      }
    } finally {
      speech?.finish(completed);
    }
    yield event;
  }

  private async playBuffered(
    chunks: string[], signal: AbortSignal, preload: boolean,
    firstSpeculative?: Promise<AudioResult>, lookaheadSSML?: string, context?: AudioContext,
  ): Promise<void> {
    for (const [index, chunk] of chunks.entries()) {
      signal.throwIfAborted();
      const { voiceId, rate } = this;
      const key = JSON.stringify([voiceId, rate, chunk]);
      const speculative = index === 0 ? firstSpeculative : preload ? undefined : this.singleLookahead.take(key, signal);
      const cached = this.preloadCache.get(chunk);
      this.preloadCache.delete(chunk);
      const onStarted = () => {
        const next = chunks[index + 1] ?? (lookaheadSSML && this.splitSSML(lookaheadSSML)[0]);
        if (signal.aborted || !next || this.preloadCache.has(next)) return;
        const { voiceId, rate } = this;
        this.singleLookahead.start(JSON.stringify([voiceId, rate, next]), (nextSignal, markSent) =>
          this.fetchAudio(next, nextSignal, voiceId, rate, markSent));
      };
      if (!preload) this.preparePlayback(signal);
      if (context && !speculative && !cached) {
        await this.playPcm(chunk, context, signal, onStarted);
        continue;
      }
      const result = await (speculative ?? cached ?? waitForSpeech(this.fetchAudio(chunk, signal), signal));
      signal.throwIfAborted();
      if (preload) {
        if (this.preloadCache.size >= MAX_EXPLICIT_PRELOAD) {
          const oldest = this.preloadCache.keys().next().value;
          if (oldest !== undefined) this.preloadCache.delete(oldest);
        }
        this.preloadCache.set(chunk, result);
        continue;
      }
      await this.play(result, signal, onStarted);
      signal.throwIfAborted();
    }
  }

  private checkContentConflict(error: unknown): boolean {
    if (!(error instanceof ApiError) || (error.message !== 'book content version changed' && error.code !== 'content_changed') ||
        this.snapshotSignal.aborted) return false;
    this.stale.abort();
    this.onContentVersionConflict?.();
    return true;
  }

  usesBookCast(): boolean { return this.voiceId === BOOK_CAST_VOICE; }
  usesSpeechAnchor(): boolean { return this.anchorSpeech || this.readingPlan; }

  async *speakAnchored(
    marks: CastMark[], playbackSignal: AbortSignal, onMark: (mark: string) => void,
    lookahead?: () => Promise<CastMark | undefined>,
  ): AsyncGenerator<TTSMessageEvent> {
    if (this.stale.signal.aborted) {
      yield { code: 'error', message: 'book content version changed' };
      return;
    }
    const speech = this.beginSpeech(playbackSignal);
    const { signal } = speech;
    this.castLookahead.clear();
    let completed = false;
    let activeMark: CastMark | undefined;
    let queue: ContinuousPlayback | undefined;
    let event: TTSMessageEvent = { code: 'end' };
    try {
      signal.throwIfAborted();
      this.resetPlaybackStatus();
      if (!marks.length) throw new Error(ANCHOR_MISMATCH);
      const nativePcm = this.supportsPcm();
      const nativeMedia = this.readingPlan && !nativePcm && prefersNativeContinuousAudio();
      const pendingContext = nativeMedia ? undefined : this.readingPlan ? getRunningPcmContext(CONTINUOUS_CONTEXT_WAIT_MS)
        : nativePcm ? getRunningPcmContext() : undefined;
      let context: AudioContext | undefined;
      let firstAudible = true;
      for (const [index, mark] of marks.entries()) {
        if (activeMark && activeMark.chapter !== mark.chapter) {
          await queue?.drain();
          this.releaseContinuous(queue);
          queue = undefined;
        }
        activeMark = mark;
        let heard = false;
        const gap = Math.max(0, mark.gapBeforeSec || 0);
        const anchor = await this.getChapterAnchor(mark, signal, ANCHOR_MISMATCH);
        const sentence = this.anchoredSentence(anchor, mark.range!);
        if (!sentence) throw new Error(ANCHOR_MISMATCH);
        const { start, end, source } = sentence.bounds;
        if (!AUDIBLE_TEXT.test(sentence.text.slice(start, end))) continue;
        if (nativeMedia) {
          const holdTitle = source === 'heading' && marks[index + 1]?.chapter === mark.chapter;
          queue ??= this.createContinuous(signal, undefined, holdTitle);
        } else {
          if (firstAudible && pendingContext) context = await waitForSpeech(pendingContext, signal);
          else context ??= getAlreadyRunningPcmContext();
          if (!queue && this.readingPlan) {
            if (context?.state === 'running') queue = this.createContinuous(signal, context);
            else if (firstAudible) emitPlaybackDiagnostic('web_audio_fallback');
          }
        }
        if (!queue) this.setQualityChapter(mark.chapter);
        const markStarted = () => {
          if (heard || signal.aborted) return;
          heard = true;
          onMark(mark.mark);
        };
        const prefetchFollowing = (prefetch: (following: AnchoredSentence) => void) => {
          if (source === 'text' && !AUDIBLE_TEXT.test(sentence.text.slice(end))) return;
          const nextMark = marks[index + 1];
          const preview = nextMark ? Promise.resolve(nextMark) : lookahead?.();
          const epoch = this.lookaheadEpoch;
          void preview?.then((candidate) => {
            if (signal.aborted || epoch !== this.lookaheadEpoch || activeMark !== mark || candidate?.chapter !== mark.chapter || !candidate.range ||
                candidate.range.startContainer.ownerDocument !== mark.range!.startContainer.ownerDocument) return;
            const following = this.anchoredSentence(anchor, candidate.range);
            if (!following || (following.bounds.source === source ? following.bounds.start < end : source === 'text') ||
                !AUDIBLE_TEXT.test(following.text.slice(following.bounds.start, following.bounds.end))) return;
            prefetch(following);
          }).catch(() => undefined);
        };
        if (this.readingPlan) {
          await this.playSinglePlan(sentence, mark.mark, nativePcm && (!queue || firstAudible) ? context : undefined,
            queue?.signal ?? signal, markStarted, prefetchFollowing, queue, gap, index === marks.length - 1);
          firstAudible = false;
          continue;
        }
        firstAudible = false;
        const streaming = nativePcm && context?.state === 'running';
        const limit = this.speechLimit(streaming ? MAX_STREAM_CODE_POINTS : undefined);
        const clips = splitSpeechAnchor(sentence, limit);
        for (const [part, clip] of clips.entries()) {
          signal.throwIfAborted();
          this.preparePlayback(signal);
          const speculative = this.singleLookahead.take(this.singleAnchorKey(clip), signal);
          const onStarted = () => {
            markStarted();
            if (signal.aborted) return;
            const next = clips[part + 1];
            if (next) {
              this.prefetchSingleAnchor(next);
              return;
            }
            prefetchFollowing((following) => {
              const first = splitSpeechAnchor(following, limit)[0];
              if (first) this.prefetchSingleAnchor(first);
            });
          };
          if (context && streaming && !speculative) {
            if (!part && gap) await this.playGap(gap, signal);
            await this.playPcm(clip, context, signal, onStarted);
          } else {
            const audio = await (speculative ?? waitForSpeech(this.fetchAudio(clip, signal), signal));
            if (!part && gap) await this.playGap(gap, signal);
            await this.play(audio, signal, onStarted);
          }
        }
      }
      await queue?.drain();
      signal.throwIfAborted();
      completed = true;
    } catch (error) {
      await queue?.drain().catch(() => undefined);
      if (signal.aborted) return;
      if (queue?.signal.reason instanceof AudioRecoveryError) error = queue.signal.reason;
      this.clearPreparation?.();
      this.finishQuality('error', error);
      const contentChanged = this.checkContentConflict(error);
      if (error instanceof ApiError && error.code === 'plan_changed') this.singlePlayback = undefined;
      const message = contentChanged ? 'book content version changed' : playbackErrorMessage(error);
      if (!contentChanged) this.onPlaybackStatus?.(message);
      const failedMark = error instanceof AudioRecoveryError && error.mark !== undefined ? error.mark :
        !contentChanged && !queue?.signal.aborted && activeMark?.range ? activeMark.mark : undefined;
      event = { code: 'error', message, ...(failedMark !== undefined && { mark: failedMark }) };
    } finally {
      this.releaseContinuous(queue);
      speech.finish(completed);
    }
    yield event;
  }

  private singleAnchorKey(anchor: SpeechAnchor, voiceId = this.voiceId, rate = this.rate): string {
    const { chapter_ordinal, source, start, end } = anchor;
    return JSON.stringify([voiceId, rate, chapter_ordinal, source, start, end]);
  }

  private prefetchSingleAnchor(anchor: SpeechAnchor): void {
    const { voiceId, rate } = this;
    this.singleLookahead.start(this.singleAnchorKey(anchor, voiceId, rate), (signal, markSent) =>
      this.fetchAudio(anchor, signal, voiceId, rate, markSent));
  }

  private async playSinglePlan(
    sentence: AnchoredSentence, mark: string, context: AudioContext | undefined, signal: AbortSignal,
    onStarted: () => void, prefetchFollowing: (prefetch: (following: AnchoredSentence) => void) => void,
    queue?: ContinuousPlayback, gap = 0, batchEnd = true,
  ): Promise<void> {
    const { chapter, start } = sentence.bounds;
    let playback = this.singlePlayback ??= { id: crypto.randomUUID() };
    if (playback.chapter?.ordinal !== chapter) {
      this.plannedSingleLookahead.clear();
      playback.chapter = { ordinal: chapter };
    }
    let cursor: PlanCursor | null = { offset: start };
    let speculative = this.plannedSingleLookahead.take(this.singlePlanKey(playback, sentence, cursor), signal);
    let nativeStart = !speculative && context?.state === 'running' && (!queue || queue.empty);
    const voiceId = this.voiceId;
    let resumeAt = start;
    let renewed = false;
    while (cursor) {
      signal.throwIfAborted();
      if (queue) await queue.waitForCapacity();
      if (!queue || queue.empty) this.preparePlayback(signal);
      const mode = nativeStart ? 'pcm' : 'buffered';
      let clip: SingleClip | null;
      try {
        clip = await (speculative ?? waitForSpeech(
          this.fetchSingleClip(playback, sentence, cursor, mode, voiceId, this.rate, signal), signal));
      } catch (error) {
        if (!(error instanceof PlanQueryChanged) || renewed || signal.aborted) throw error;
        renewed = true;
        await queue?.drain();
        this.plannedSingleLookahead.clear();
        playback = this.singlePlayback = { id: crypto.randomUUID(), chapter: { ordinal: chapter } };
        cursor = { offset: resumeAt };
        speculative = undefined;
        continue;
      }
      signal.throwIfAborted();
      if (!clip) {
        this.clearPreparation?.();
        return;
      }
      const { anchor, audio } = clip;
      const next: PlanCursor | null = clip.next;
      const prefetch = () => {
        if (signal.aborted) return;
        if (next) this.prefetchSinglePlan(playback, sentence, next);
        else prefetchFollowing((following) => this.prefetchSinglePlan(playback, following, { offset: following.bounds.start }));
      };
      const started = () => {
        const epoch = this.lookaheadEpoch;
        onStarted();
        if (epoch === this.lookaheadEpoch && (!queue || (!next && batchEnd))) prefetch();
      };
      if (audio) {
        await this.playClip(audio, signal, started, chapter, mark, gap, queue);
        if (anchor.source === 'text' && queue instanceof NativeContinuousAudio) queue.releaseTitle();
      } else if (context && queue instanceof ContinuousAudio) await this.playQueuedPcm(anchor, mark, context, queue, gap, onStarted, prefetch);
      else if (context) {
        if (gap) await this.playGap(gap, signal);
        await this.playPcm(anchor, context, signal, started);
      }
      gap = 0;
      nativeStart = !queue && nativeStart;
      signal.throwIfAborted();
      resumeAt = anchor.end;
      cursor = next;
      speculative = cursor ? this.plannedSingleLookahead.take(this.singlePlanKey(playback, sentence, cursor), signal) : undefined;
    }
  }

  private singlePlanKey(playback: SinglePlayback, { bounds }: AnchoredSentence, cursor: PlanCursor): string {
    const { chapter, source, start, end } = bounds;
    return JSON.stringify([playback.id, this.bookId, this.contentVersion, chapter, source, playback.chapter?.revision,
      start, end, cursor.offset, cursor.parts?.[0], this.voiceId, this.rate]);
  }

  private prefetchSinglePlan(playback: SinglePlayback, sentence: AnchoredSentence, cursor: PlanCursor): void {
    if (this.singlePlayback !== playback || playback.chapter?.ordinal !== sentence.bounds.chapter || !playback.chapter.revision) return;
    const { voiceId, rate } = this;
    this.plannedSingleLookahead.start(this.singlePlanKey(playback, sentence, cursor), (signal, markSent) =>
      this.fetchSingleClip(playback, sentence, cursor, 'buffered', voiceId, rate, signal, markSent));
  }

  private async fetchSingleClip(
    playback: SinglePlayback, { bounds }: AnchoredSentence, cursor: PlanCursor, mode: SpeechPlanInput['mode'],
    voiceId: string, rate: number, signal: AbortSignal, markSent?: () => void,
  ): Promise<SingleClip | null> {
    const { bookId, contentVersion } = this;
    const { chapter, source, end } = bounds;
    const binding = playback.chapter;
    if (!bookId || !contentVersion || binding?.ordinal !== chapter) throw new Error(ANCHOR_MISMATCH);
    const scope = { chapter_ordinal: chapter, source, playback_id: playback.id };
    for (let current: PlanCursor | null = cursor; current;) {
      signal.throwIfAborted();
      const { offset } = current;
      let { parts, nextOffset } = current;
      if (!parts) {
        const plan: SpeechPlan = await queryPlan(this.api.planSpeech(bookId, {
          ...scope, content_version: contentVersion, start: offset, end, voice_id: voiceId, mode,
          plan_revision_id: binding.revision,
        }, signal));
        signal.throwIfAborted();
        if (plan.content_version !== contentVersion || plan.chapter_ordinal !== chapter || plan.source !== source ||
            !plan.plan_revision_id || (binding.revision && plan.plan_revision_id !== binding.revision)) {
          throw new Error(ANCHOR_MISMATCH);
        }
        binding.revision = plan.plan_revision_id;
        parts = plan.parts;
        nextOffset = plan.next_offset;
      }
      const { part, next } = planPart(offset, end, parts, nextOffset ?? null);
      current = next;
      if (!part) continue;
      if (!binding.revision) throw new Error(ANCHOR_MISMATCH);
      const anchor = { ...scope, start: part.start, end: part.end, plan_revision_id: binding.revision };
      if (mode !== 'buffered') return { anchor, next };
      const audio = await this.fetchAudio(anchor, signal, voiceId, rate, markSent);
      return { anchor, audio, next };
    }
    return null;
  }

  private async openChapter(session: PlaybackSession, ordinal: number, source: 'text' | 'heading', start: number,
    version: number, signal: AbortSignal, handoff?: ChapterHandoff) {
    const initial = this.initialCast;
    this.initialCast = undefined;
    const login = this.api.playbackLoginId();
    const check = () => {
      signal.throwIfAborted();
      handoff?.end.denied.throwIfAborted();
      if (!login || login !== this.api.playbackLoginId()) throw new ApiError(401, 'login changed');
      if (handoff && (!handoff.current() || ordinal !== handoff.chapter)) throw new Error(NEEDS_PLAY);
    };
    const request = handoff ? AbortSignal.any([signal, handoff.end.denied]) : signal;
    const lookup = async () => {
      check();
      const status = await this.api.bookCast(this.bookId!, request);
      check();
      if (status.content_version !== version || status.book_id !== this.bookId || status.reason === 'content_changed') {
        throw new ApiError(409, 'book content version changed');
      }
      return status.ready ? status.cast_revision_id : null;
    };
    const open = async (revision: string | null) => {
      check();
      if (!revision) return null;
      const media = await session.open(ordinal, revision, source, start, request, true, undefined, !!this.quality, handoff?.current);
      try { check(); } catch (error) {
        if (media && !(media.audio instanceof Blob)) media.audio.release();
        throw error;
      }
      return media;
    };
    const cached = initial && initial.login === login && initial.until > Date.now() ? initial.revision : undefined;
    const revision = cached ?? await lookup();
    try {
      return await open(revision);
    } catch (error) {
      // Only refresh a rejected revision. An uncertain handoff gets one create, even if the cast changed.
      if (handoff || !(error instanceof ApiError) || error.code !== 'cast_changed') throw error;
      const fresh = await lookup();
      if (!fresh || fresh === revision) throw error;
      return open(fresh);
    }
  }

  async *speakBookCast(
    marks: CastMark[], playbackSignal: AbortSignal, onMark: (mark: string) => void, lookahead?: CastMark,
    onVirtualMark?: (range: Range, mark: TTSMediaMark) => void, onVirtualEnded?: (end: ChapterEnd) => void,
    canAdvance?: () => boolean, handoff?: ChapterHandoff,
  ): AsyncGenerator<TTSMessageEvent> {
    const { bookId, contentVersion } = this;
    const version = Number(/^v(\d+):/.exec(contentVersion ?? '')?.[1]);
    if (playbackSignal.aborted || this.snapshotSignal.aborted) {
      this.cancelLookahead();
      yield { code: 'end' };
      return;
    }
    if (!bookId || !Number.isSafeInteger(version) || !marks.length || !marks.every(({ range }) => range)) {
      this.cancelLookahead();
      this.finishQuality('error');
      const message = '无法在这里定位分角色朗读。可回到正文，或在朗读音色中选择单音色。';
      this.onPlaybackStatus?.(message);
      yield { code: 'error', message };
      return;
    }
    const speech = this.beginSpeech(playbackSignal);
    this.singleLookahead.clear();
    this.plannedSingleLookahead.clear();
    let playback = this.getCastPlayback();
    let context = { bookId, version, playbackId: playback.id };
    let signal = AbortSignal.any([speech.signal, playback.abort.signal]);
    let queue: ContinuousPlayback | undefined;
    const nativeMedia = prefersNativeContinuousAudio();
    let audioContext: AudioContext | undefined;
    let contextChecked = false;
    let activeMark: string | undefined;
    let event: TTSMessageEvent = { code: 'end' };
    let completed = false;
    try {
      this.resetPlaybackStatus();
      if (this.castLogin && this.castLogin !== this.api.playbackLoginId()) throw new ApiError(401, 'login changed');
      if (handoff) {
        const { chapter } = handoff;
        handoff.end.denied.throwIfAborted();
        if (!handoff.current() || marks.some(mark => mark.chapter !== chapter)) throw new Error(NEEDS_PLAY);
        this.castLookahead.clear();
      }
      for (const [index, { range, chapter: ordinal, mark, allowLookahead, gapBeforeSec }] of marks.entries()) {
        signal.throwIfAborted();
        if (allowLookahead === false) {
          this.castLookahead.clear();
          // Native blocks use the already validated live ranges in this batch.
          if (!nativeMedia) await queue?.drain();
        }
        if (this.castActivity?.chapter_ordinal !== ordinal) {
          await queue?.drain();
          this.releaseContinuous(queue);
          queue = undefined;
          this.castLookahead.clear();
          this.clearCastHeartbeat();
          this.castActivity = undefined;
          this.castClock = undefined;
          this.heardChapter = undefined;
          // Finish activity for the outgoing chapter before binding a new one.
          await waitForSpeech(playback.activityRequest, signal);
          signal.throwIfAborted();
        }
        activeMark = mark;
        const anchorSignal = handoff ? AbortSignal.any([signal, handoff.end.denied]) : signal;
        const anchor = await this.getChapterAnchor({ chapter: ordinal, range }, anchorSignal, ANCHOR_MISMATCH);
        const sentence = this.anchoredSentence(anchor, range!);
        if (!sentence) throw new Error(ANCHOR_MISMATCH);
        const { start, end, source } = sentence.bounds;
        if (!AUDIBLE_TEXT.test(sentence.text.slice(start, end))) continue;
        // The live range was checked against the server text above. SSML punctuation
        // transformations affect speculative clip prefetch only, not the recorded chapter.
        if (this.virtualEnabled && this.attemptedChapter !== ordinal && !this.castActivity &&
            onVirtualMark && onVirtualEnded && contentVersion && range) {
          this.attemptedChapter = ordinal;
          const session = this.mediaSession ??= new PlaybackSession(this.api, bookId, contentVersion);
          try {
            const media = await this.openChapter(session, ordinal, source, start, version, signal, handoff);
            signal.throwIfAborted();
            if (session.disabled) {
              this.virtualEnabled = false;
              this.mediaSession = undefined;
              void session.close().catch(() => undefined);
            }
            if (media) {
              const locate = createMediaRanges(range.startContainer.ownerDocument!, anchor.chapter);
              const ranges = media.parts.map(part => locate(part));
              if (ranges.some(item => !item)) {
                if (!(media.audio instanceof Blob)) media.audio.release();
                throw new Error(ANCHOR_MISMATCH);
              }
              this.castLookahead.clear();
              const player = new ChapterAudioPlayer(session, media, this.createChapterAudio, this.rate, part => {
                if (signal.aborted) return;
                const target = ranges[part.index]!;
                const previous = media.parts[part.index - 1];
                const { title, text } = anchor.chapter;
                const original = part.source === 'heading' ? title : text;
                onVirtualMark(target, {
                  text: original.slice(part.start, part.end),
                  sectionLabel: title,
                  paragraphStart: !previous || previous.source !== part.source ||
                    /[\r\n\u2028\u2029]/u.test(original.slice(previous.end, part.start)),
                });
                // ReaderHost records the audible CFI at each distinct part.
                this.onAudioStarted?.();
              }, playing => { if (!signal.aborted) this.onVirtualState?.(playing); }, canAdvance, this.quality);
              this.virtualPlayer = player;
              if (this.pauseIntent) player.pause();
              try {
                // Stay in waiting until the media element actually plays or is interrupted.
                const end = await player.run(signal);
                signal.throwIfAborted();
                if (!end) throw new Error('章节播放已中断。');
                end.denied.throwIfAborted();
                // A later fallback needs a fresh clip lease, even on a segmented → virtual → segmented run.
                if (this.castPlayback === playback) this.castPlayback = undefined;
                onVirtualEnded(end);
                handoff = undefined;
                break;
              } finally {
                if (this.virtualPlayer === player) {
                  this.virtualPlayer = undefined;
                  this.attemptedChapter = undefined;
                }
              }
            }
          } catch (error) {
            if (this.castPlayback === playback) this.attemptedChapter = undefined;
            throw error;
          }
        }
        if (handoff) {
          // No published chapter. Only an actual receipt may unlock the clip
          // plan, its lookahead, and any paid synthesis. Never re-open here.
          await waitForSpeech(handoff.end.settled, signal);
          signal.throwIfAborted();
          handoff.end.denied.throwIfAborted();
          if (this.castLogin && this.castLogin !== this.api.playbackLoginId()) throw new ApiError(401, 'login changed');
          if (!handoff.current() || handoff.end.existingOnly) throw new Error(NEEDS_PLAY);
          handoff = undefined;
        }
        if (nativeMedia) {
          const holdTitle = source === 'heading' && marks[index + 1]?.chapter === ordinal;
          queue ??= this.createContinuous(signal, undefined, holdTitle);
        } else {
          if (!contextChecked) {
            contextChecked = true;
            audioContext = await waitForSpeech(getRunningPcmContext(CONTINUOUS_CONTEXT_WAIT_MS), signal);
            if (audioContext?.state !== 'running') emitPlaybackDiagnostic('web_audio_fallback');
          } else if (!queue) {
            audioContext ??= getAlreadyRunningPcmContext();
          }
          if (!queue && audioContext?.state === 'running') queue = this.createContinuous(signal, audioContext);
        }
        if (!queue) this.setQualityChapter(ordinal);
        let cursor: PlanCursor | null = { offset: start };
        let submittedAudio = false;
        let heardAudio = false;
        let gap = Math.max(0, gapBeforeSec || 0);
        let resumeAt = start;
        let renewed = false;
        while (cursor) {
          signal.throwIfAborted();
          if (queue) await queue.waitForCapacity();
          if (!queue || queue.empty) this.preparePlayback(speech.signal);
          const clipSignal = queue?.signal ?? signal;
          let clip: CastClip | null;
          try {
            if (playback.planChanged) throw new ApiError(409, 'reading plan changed', 'plan_changed');
            const prefetched = this.castLookahead.take(this.castKey(context, sentence, cursor, this.castActivity), clipSignal);
            clip = await (prefetched ?? waitForSpeech(this.fetchCastClip(context, sentence, cursor, clipSignal), clipSignal));
          } catch (error) {
            if (!(error instanceof PlanQueryChanged) || renewed || signal.aborted) throw error;
            renewed = true;
            await queue?.drain();
            this.releaseContinuous(queue);
            this.resetCastPlayback();
            playback = this.getCastPlayback();
            context = { bookId, version, playbackId: playback.id };
            signal = AbortSignal.any([speech.signal, playback.abort.signal]);
            queue = nativeMedia || audioContext?.state === 'running' ? this.createContinuous(signal, audioContext) : undefined;
            cursor = { offset: resumeAt };
            continue;
          }
          signal.throwIfAborted();
          if (!clip) {
            this.clearPreparation?.();
            break;
          }
          if (playback.planChanged) throw new ApiError(409, 'reading plan changed', 'plan_changed');
          const { binding, part, audio } = clip;
          const clipContext = context;
          await this.playClip(audio, clipSignal, () => {
            if (!heardAudio) {
              heardAudio = true;
              onMark(mark);
            }
            if (!clipSignal.aborted && (!queue || (!clip.next && index === marks.length - 1))) {
              this.prefetchCast(clipContext, sentence, clip.next, marks[index + 1] ?? lookahead);
            }
          }, ordinal, mark, gap, queue, binding && {
            playing: (firstStart) => {
              if (signal.aborted || this.castActivity !== binding) return;
              if (this.castClock?.binding !== binding) {
                this.castClock = { binding, playedMs: 0, reportedMs: 0, paused: false };
              }
              if (this.castClock.cacheHit !== audio.cacheHit) {
                // Attribute elapsed time to the audio it came from before switching sources.
                void this.notifyCastActivity('playing');
                this.castClock.cacheHit = audio.cacheHit;
              }
              this.castClock.paused = false;
              void this.notifyCastActivity('playing', { source, start: part.start, end: part.end }, firstStart);
              this.startCastHeartbeat();
            },
            advance: (playedMs) => {
              if (this.castClock?.binding === binding) this.castClock.playedMs += playedMs;
            },
          });
          signal.throwIfAborted();
          if (source === 'text' && queue instanceof NativeContinuousAudio) queue.releaseTitle();
          submittedAudio = true;
          gap = 0;
          resumeAt = clip.part.end;
          cursor = clip.next;
        }
        if (playback.planChanged) throw new ApiError(409, 'reading plan changed', 'plan_changed');
        if (source === 'text' && submittedAudio) {
          if (queue) queue.afterPlayed(() => { void this.recordCastCoverage(anchor.chapter, start, end); });
          else await waitForSpeech(this.recordCastCoverage(anchor.chapter, start, end), signal);
        }
      }
      if (handoff) throw new Error(NEEDS_PLAY);
      await queue?.drain();
      completed = true;
    } catch (error) {
      await queue?.drain().catch(() => undefined);
      if (!signal.aborted) {
        if (queue?.signal.reason instanceof AudioRecoveryError) error = queue.signal.reason;
        this.clearPreparation?.();
        this.finishQuality('error', error);
        const code = error instanceof ApiError ? error.code : undefined;
        const contentChanged = this.checkContentConflict(error);
        // Reset aborts the queue, so capture the failed sentence first.
        const failedMark = error instanceof AudioRecoveryError ? error.mark :
          !contentChanged && !queue?.signal.aborted ? activeMark : undefined;
        this.resetCastPlayback(!contentChanged && code !== 'cast_changed' && code !== 'plan_changed');
        const message = contentChanged ? 'book content version changed' : playbackErrorMessage(error);
        if (!contentChanged) this.onPlaybackStatus?.(message);
        event = { code: 'error', message, ...(failedMark !== undefined && { mark: failedMark }) };
      }
    } finally {
      this.releaseContinuous(queue);
      speech.finish(completed);
    }
    yield event;
  }

  private async getChapterAnchor(
    { chapter: ordinal, range }: Pick<CastMark, 'chapter' | 'range'>, signal: AbortSignal, mismatch: string,
  ): Promise<CastAnchor> {
    const { bookId, contentVersion } = this;
    const document = range?.startContainer.ownerDocument;
    if (!document || !bookId || !contentVersion || !Number.isSafeInteger(ordinal) || ordinal < 1) throw new Error(mismatch);
    const cached = this.chapterAnchors.get(document);
    if (cached?.chapter.ordinal === ordinal) return cached;
    const chapter = await waitForSpeech(this.api.chapter(bookId, ordinal, contentVersion, signal), signal);
    signal.throwIfAborted();
    if (chapter.ordinal !== ordinal) throw new Error(mismatch);
    if (chapter.content_version && chapter.content_version !== contentVersion) {
      throw new ApiError(409, 'book content version changed');
    }
    const anchor = { chapter, locate: createCastAnchor(document, chapter) };
    this.chapterAnchors.set(document, anchor);
    return anchor;
  }

  private anchoredSentence(anchor: CastAnchor, range: Range): AnchoredSentence | undefined {
    const bounds = anchor.locate(range);
    if (!bounds) return undefined;
    return { bounds, text: bounds.source === 'heading' ? anchor.chapter.title : anchor.chapter.text };
  }

  private castKey(context: CastContext, { bounds }: AnchoredSentence, cursor: PlanCursor, binding?: CastBinding): string {
    const { chapter, source, start, end } = bounds;
    return JSON.stringify([context.playbackId, context.bookId, this.contentVersion, chapter, source, binding?.cast_revision_id,
      binding?.plan_revision_id, binding?.manifest_id, start, end, cursor.offset, cursor.parts?.[0], this.voiceId]);
  }

  private prefetchCast(context: CastContext, sentence: AnchoredSentence, cursor: PlanCursor | null, nextMark?: CastMark): void {
    const activity = this.castActivity;
    const { chapter, source, end } = sentence.bounds;
    if (activity?.chapter_ordinal !== chapter || activity.playback_id !== context.playbackId) return;
    if (!cursor) {
      if (nextMark?.chapter !== chapter || !nextMark.range || nextMark.allowLookahead === false) return;
      // The last audible sentence may close the chapter lease when playback ends.
      if (source === 'text' && !AUDIBLE_TEXT.test(sentence.text.slice(end))) return;
      const doc = nextMark.range.startContainer.ownerDocument;
      const anchor = doc && this.chapterAnchors.get(doc);
      const next = anchor?.chapter.ordinal === chapter ? this.anchoredSentence(anchor, nextMark.range) : undefined;
      if (!next || (next.bounds.source === source ? next.bounds.start < end : source === 'text')) return;
      sentence = next;
      cursor = { offset: next.bounds.start };
    }
    if (this.castPlayback?.planChanged) return;
    const nextCursor = cursor;
    this.castLookahead.start(this.castKey(context, sentence, nextCursor, activity), (signal, markSent) =>
      this.fetchCastClip(context, sentence, nextCursor, signal, activity, markSent));
  }

  private async fetchCastClip(
    { bookId, version, playbackId }: CastContext, { bounds, text }: AnchoredSentence, cursor: PlanCursor,
    signal: AbortSignal, speculativeBinding?: CastBinding, markSent?: () => void,
  ): Promise<CastClip | null> {
    const { chapter, source, start, end } = bounds;
    const scope = { content_version: version, chapter_ordinal: chapter, playback_id: playbackId };
    let binding = speculativeBinding ?? this.castActivity;
    for (let current: PlanCursor | null = cursor; current;) {
      signal.throwIfAborted();
      const { offset } = current;
      let { parts, nextOffset } = current;
      if (!parts) {
        const plan: BookCastPlan = await queryPlan(this.api.planBookCast(bookId, {
          ...scope, ...binding, cast_revision_id: binding?.cast_revision_id, source, start: offset, end,
          ...(!binding && this.mediaSession && { listening_process_id: this.mediaSession.processId }),
          ...(this.readingPlan ? { plan_protocol: 1 } : {}),
        }, signal));
        signal.throwIfAborted();
        const revision = this.castPlanRevision(plan, bookId, chapter, version, source, binding);
        if (!speculativeBinding && plan.process_generation) this.mediaSession?.noteGeneration(plan.process_generation);
        if (!binding || binding.cast_revision_id !== plan.cast_revision_id) {
          binding = { ...scope, cast_revision_id: plan.cast_revision_id, ...revision };
        }
        if (!speculativeBinding) {
          this.castActivity = binding;
        }
        nextOffset = plan.next_offset;
        parts = plan.parts.filter((part) => AUDIBLE_TEXT.test(text.slice(part.start, part.end)));
      }
      const { part, next } = planPart(offset, end, parts, nextOffset ?? null);
      current = next;
      if (!part) continue;
      if (!binding) throw new Error(ANCHOR_MISMATCH);
      const requestedAt = this.quality ? performance.now() : undefined;
      const audio: AudioResult = await this.api.speakBookCast(bookId, {
        ...binding, source, start: part.start, end: part.end, sentence_start: start, rate: this.rate,
      }, signal, markSent);
      signal.throwIfAborted();
      if (audio.audio.byteLength === 0) throw new Error('empty audio response');
      return { binding, part, next, audio: requestedAt === undefined ? audio : { ...audio, requestMs: performance.now() - requestedAt } };
    }
    return null;
  }

  private castPlanRevision(
    plan: BookCastPlan, bookId: string, chapter: number, version: number, source: BookCastPlan['source'], binding?: CastBinding,
  ) {
    if (!this.readingPlan) return;
    if (plan.book_id !== bookId || plan.chapter_ordinal !== chapter || plan.content_version !== version || plan.source !== source ||
        plan.plan_protocol !== 1 || !plan.cast_revision_id || !plan.plan_revision_id ||
        (typeof plan.manifest_id !== 'string' && plan.manifest_id !== null) ||
        (binding && (binding.cast_revision_id !== plan.cast_revision_id ||
          binding.plan_revision_id !== plan.plan_revision_id || binding.manifest_id !== plan.manifest_id))) {
      throw new Error(ANCHOR_MISMATCH);
    }
    return { plan_revision_id: plan.plan_revision_id, manifest_id: plan.manifest_id };
  }

  private async recordCastCoverage(chapter: Chapter, from: number, to: number) {
    const current = this.castActivity;
    if (!current) return;
    let heard = this.heardChapter;
    if (!heard || heard.binding !== current) {
      heard = { binding: current, through: 0 };
      this.heardChapter = heard;
    }
    if (AUDIBLE_TEXT.test(chapter.text.slice(heard.through, from))) return;
    heard.through = Math.max(heard.through, to);
    if (!AUDIBLE_TEXT.test(chapter.text.slice(heard.through))) {
      this.castLookahead.clear();
      this.clearCastHeartbeat();
      const completed = this.notifyCastActivity('completed');
      // Completion closes the chapter lease. A later replay must plan anew.
      this.castActivity = undefined;
      this.castClock = undefined;
      this.heardChapter = undefined;
      await completed;
    }
  }

  private notifyCastActivity(state: BookCastActivity['state'], clip?: BookCastActivity['clip'], firstStart = false): Promise<void> {
    const { bookId, castPlayback, castActivity, castClock } = this;
    if (!bookId || !castPlayback || !castActivity) return Promise.resolve();
    const clock = castClock?.binding === castActivity ? castClock : undefined;
    const total = Math.round(clock?.playedMs ?? 0);
    const playedMs = total - (clock?.reportedMs ?? 0);
    if (state === 'playing' && !clip && playedMs === 0) return Promise.resolve();
    if (clock) clock.reportedMs = total;
    const cacheHit = clock?.cacheHit;
    const payload: BookCastActivity = {
      ...castActivity, state, sequence: ++castPlayback.sequence, rate: this.rate, played_ms: playedMs,
      ...(clip && { clip }), ...(cacheHit !== undefined && { cache_hit: cacheHit }),
    };
    // Preserve reports for audio that already started, even if stop queues an ended report behind them.
    const finishAfterStop = firstStart || state === 'ended' || state === 'completed';
    castPlayback.activityRequest = castPlayback.activityRequest.then(async () => {
      if (this.snapshotSignal.aborted || castPlayback.planChanged || (!finishAfterStop && castPlayback.abort.signal.aborted)) return;
      const signals = [this.snapshotSignal, AbortSignal.timeout(ACTIVITY_TIMEOUT_MS)];
      if (!finishAfterStop) signals.push(castPlayback.abort.signal);
      const signal = AbortSignal.any(signals);
      try {
        await waitForSpeech(this.api.updateBookCastActivity(bookId, payload, signal), signal);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'plan_changed' && this.castActivity === castActivity) {
          castPlayback.planChanged = true;
          this.currentContinuous?.fail(error);
          this.castLookahead.clear();
          this.clearCastHeartbeat();
        }
      }
    });
    return castPlayback.activityRequest;
  }

  private startCastHeartbeat() {
    if (this.castHeartbeat) return;
    this.castHeartbeat = setInterval(() => {
      if (this.castClock?.paused !== false) return;
      this.currentBuffered?.measure();
      this.currentContinuous?.measure();
      void this.notifyCastActivity('playing');
    }, HEARTBEAT_MS);
  }

  private pauseCast() {
    this.cancelUnsentLookahead();
    this.clearCastHeartbeat();
    if (this.castClock?.paused !== false) return;
    this.castClock.paused = true;
    void this.notifyCastActivity('paused');
  }

  private clearCastHeartbeat() {
    clearInterval(this.castHeartbeat);
    this.castHeartbeat = undefined;
  }

  private getCastPlayback(): CastPlayback {
    return this.castPlayback ??= {
      id: crypto.randomUUID(), abort: new AbortController(), activityRequest: Promise.resolve(), sequence: 0,
    };
  }

  private resetCastPlayback(ended = false) {
    this.attemptedChapter = undefined;
    this.chapterElement = undefined;
    void this.mediaSession?.close().catch(() => undefined);
    this.mediaSession = undefined;
    this.castLookahead.clear();
    this.clearCastHeartbeat();
    if (ended) void this.notifyCastActivity('ended');
    this.castPlayback?.abort.abort();
    this.castPlayback = undefined;
    this.castActivity = undefined;
    this.castClock = undefined;
    this.heardChapter = undefined;
  }

  private createContinuous(signal: AbortSignal, context?: AudioContext, holdTitle = false): ContinuousPlayback {
    const interrupted = () => {
      if (signal.aborted) return;
      this.quality?.pause();
      this.clearPreparation?.();
      this.pauseCast();
    };
    const changed = (state: ContinuousState) => {
      if (this.currentContinuous === queue && !this.currentBuffered) this.onContinuousState?.(state);
    };
    const native = (parent: AbortSignal, rate: number) =>
      new NativeContinuousAudio(this.createChapterAudio, parent, rate, interrupted, changed, holdTitle);
    const queue: ContinuousPlayback = context ? new ContinuousAudio(context, signal, this.rate, interrupted, changed, native)
      : native(signal, this.rate);
    this.currentContinuous = queue;
    if (this.pauseIntent) queue.pause();
    else changed('waiting');
    return queue;
  }

  private releaseContinuous(queue?: ContinuousPlayback) {
    if (this.currentContinuous === queue) this.currentContinuous = undefined;
    queue?.dispose();
  }

  private localPlaybackRate(result: AudioResult, activity?: ClipActivity) {
    const provider = result.provider ?? this.voices.find((voice) => voice.id === this.voiceId)?.provider;
    return !!activity || !!result.localRate || provider === 'qwen';
  }

  private mediaQuality(result: AudioResult, activity?: ClipActivity, mode: 'single' | 'cast' | 'web_audio' = activity ? 'cast' : 'single') {
    return this.quality?.media({ mode, countInventory: !!activity,
      source: result.cacheHit === undefined ? 'unknown' : result.cacheHit ? 'shared' : 'live', deliveryId: result.deliveryId,
      requestMs: result.requestMs });
  }

  private async playClip(result: AudioResult, signal: AbortSignal, onStarted: () => void, chapter: number,
    mark: string, gap: number, queue?: ContinuousPlayback, activity?: ClipActivity): Promise<void> {
    if (queue) {
      let quality: QualityMedia | undefined;
      const prefetched = !queue.empty;
      if (await queue.append(result.audio, this.localPlaybackRate(result, activity), gap, {
        mark,
        playing: (read, decodeMs, firstStart) => {
          if (firstStart) {
            this.setQualityChapter(chapter);
            if (gap) this.planQualityGap(gap * 1000);
            quality = this.mediaQuality(result, activity, queue instanceof ContinuousAudio ? 'web_audio' : undefined);
            quality?.details({ decodeMs, prefetched });
          }
          quality?.clock(read);
          quality?.playing();
          activity?.playing(firstStart);
          if (firstStart) {
            this.clearPreparation?.();
            onStarted();
            if (!signal.aborted) this.onAudioStarted?.();
          }
        },
        sample: () => quality?.sample(),
        advance: ms => activity?.advance(ms),
        ended: natural => quality?.finish(natural),
      })) return;
      // A decoder failure may still play in Safari's media element. Reuse the
      // existing response after the scheduled tail, even for paid synthesis.
      await queue.drain();
      await queue.waitForCapacity();
    }
    this.setQualityChapter(chapter);
    if (gap) await this.playGap(gap, signal);
    await this.play(result, signal, onStarted, activity);
  }

  private playGap(seconds: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.planQualityGap(seconds * 1000);
    return new Promise<void>((resolve, reject) => {
      let remaining = seconds * 1000;
      let since = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (this.currentGap === gap) this.currentGap = undefined;
      };
      const abort = () => { finish(); reject(signal.reason); };
      const gap = {
        pause: () => {
          if (timer === undefined) return;
          clearTimeout(timer);
          timer = undefined;
          remaining = Math.max(0, remaining - (performance.now() - since));
        },
        resume: () => {
          if (timer !== undefined) return;
          since = performance.now();
          timer = setTimeout(() => { finish(); resolve(); }, remaining);
        },
      };
      this.currentGap = gap;
      signal.addEventListener('abort', abort, { once: true });
      if (!this.pauseIntent) gap.resume();
    });
  }

  private async play(result: AudioResult, signal: AbortSignal, onStarted: () => void, activity?: ClipActivity): Promise<void> {
    signal.throwIfAborted();
    const url = URL.createObjectURL(new Blob([result.audio], { type: result.contentType }));
    const localRate = this.localPlaybackRate(result, activity);
    const plannedSingle = this.readingPlan && !this.usesBookCast();
    let playbackRate = localRate ? this.rate : 1;
    const quality = this.mediaQuality(result, activity);
    await new Promise<void>((resolve, reject) => {
      let audio: HTMLAudioElement | undefined;
      let webAudio: BufferedWebAudioClip | undefined;
      let paused = this.pauseIntent;
      let started = false;
      let settled = false;
      let mediaAttempt: AbortController | undefined;
      let recovery: Promise<boolean> | undefined;
      const clipAbort = new AbortController();
      let progressTimer: ReturnType<typeof setInterval> | undefined;
      let lastPosition: number | undefined;
      let lastProgressAt = 0;
      let urlReleased = false;
      let previous: number | undefined;
      const position = () => audio?.currentTime ?? webAudio?.position();
      const measure = () => {
        if (!activity || previous === undefined) return;
        const now = position();
        if (now === undefined || !Number.isFinite(now)) return;
        activity.advance(Math.max(0, now - previous) * 1000 / playbackRate);
        previous = now;
      };
      const playing = () => {
        if (settled || paused || signal.aborted || (!audio && !webAudio)) return;
        if (previous === undefined && activity) {
          previous = position() ?? 0;
          activity.playing(!started);
        }
        if (!started) {
          started = true;
          this.clearPreparation?.();
          onStarted();
          if (!settled) this.onAudioStarted?.();
        }
      };

      const releaseMedia = () => {
        if (audio) {
          audio.onended = null;
          audio.onpause = null;
          audio.onplaying = null;
          audio.ontimeupdate = null;
          audio.onwaiting = null;
          audio.onstalled = null;
          audio.onerror = null;
          audio.pause();
          if (plannedSingle) {
            audio.removeAttribute('src');
            audio.load();
          } else {
            audio.src = '';
          }
          audio = undefined;
        }
        if (!urlReleased) {
          urlReleased = true;
          URL.revokeObjectURL(url);
        }
      };
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearInterval(progressTimer);
        mediaAttempt?.abort();
        clipAbort.abort();
        measure();
        if (error) quality?.freeze();
        else quality?.finish(!signal.aborted);
        signal.removeEventListener('abort', onAbort);
        if (this.currentBuffered === playback) this.currentBuffered = undefined;
        releaseMedia();
        webAudio?.stop();
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish();
      const fail = (error: unknown) => {
        if (error instanceof Error) finish(error);
        else if (error instanceof DOMException) finish(Object.assign(new Error(error.message), { name: error.name }));
        else finish(new Error('audio playback failed'));
      };

      const resetProgress = () => {
        lastPosition = position();
        lastProgressAt = performance.now();
      };
      const startWebAudio = (): boolean => {
        if (settled || paused || !webAudio) return false;
        webAudio.start();
        if (settled) return false;
        resetProgress();
        quality?.playing();
        playing();
        return true;
      };
      const recover = (error: unknown): Promise<boolean> => {
        if (recovery) return recovery;
        const offset = Math.max(audio?.currentTime ?? 0, lastPosition ?? 0);
        measure();
        previous = undefined;
        quality?.rebuild('system');
        releaseMedia();
        resetProgress();
        mediaAttempt?.abort();
        const decodeStarted = performance.now();
        recovery = (async () => {
          // The Reader warms the shared context in the play gesture handler.
          const context = await waitForSpeech(getRunningPcmContext(), clipAbort.signal);
          if (!context) throw error;
          // decodeAudioData may detach its input. Keep the response intact.
          const buffer = await waitForSpeech(context.decodeAudioData(result.audio.slice(0)), clipAbort.signal);
          if (settled) return false;
          webAudio = new BufferedWebAudioClip(context, buffer, playbackRate, offset, () => finish());
          quality?.details({ mode: 'web_audio', decodeMs: performance.now() - decodeStarted });
          quality?.clock(() => webAudio?.qualityReading());
          return startWebAudio();
        })().catch((error: unknown) => {
          fail(error);
          return false;
        });
        return recovery;
      };
      const watchProgress = () => {
        if (settled || paused) return;
        if (audio?.ended) {
          finish();
          return;
        }
        const now = position();
        if (now !== undefined && Number.isFinite(now) && now > (lastPosition ?? 0)) {
          resetProgress();
          // The clock can move even when the browser omits the playing event.
          if (!started) {
            quality?.playing();
            playing();
          }
        } else if (performance.now() - lastProgressAt >= CLOCK_STALL_MS) {
          if (audio) {
            emitPlaybackDiagnostic('clock_stall');
            void recover(new Error('buffered audio stalled'));
          } else finish(new AudioRecoveryError('web_audio'));
        }
      };
      const resume = async (): Promise<boolean> => {
        if (settled) return false;
        paused = false;
        if (plannedSingle) {
          resetProgress();
          progressTimer ??= setInterval(() => {
            try { watchProgress(); } catch (error) { fail(error); }
          }, MEDIA_PROGRESS_INTERVAL_MS);
        }
        try {
          if (!audio) {
            if (webAudio) return startWebAudio();
            return recovery ?? false;
          }
          mediaAttempt?.abort();
          const attempt = mediaAttempt = new AbortController();
          try {
            await waitForSpeech(Promise.resolve(audio.play()), attempt.signal);
          } catch (error) {
            if (settled || paused || attempt !== mediaAttempt) return false;
            if (recovery) return await recovery;
            if (!(error instanceof Error || error instanceof DOMException) || error.name !== 'NotAllowedError') throw error;
            return await recover(error);
          }
          return !settled && !paused && attempt === mediaAttempt;
        } catch (error) {
          fail(error);
          return false;
        }
      };
      const pause = () => {
        paused = true;
        clearInterval(progressTimer);
        progressTimer = undefined;
        mediaAttempt?.abort();
        audio?.pause();
        webAudio?.pause();
        measure();
        previous = undefined;
      };
      const playback = {
        pause,
        resume,
        measure: () => { quality?.sample(); measure(); },
        setRate: (rate: number) => {
          if (!activity || !localRate) return;
          measure();
          quality?.sample();
          playbackRate = rate;
          if (audio) audio.playbackRate = rate;
          webAudio?.setRate(rate);
          quality?.clock(() => audio ? mediaReading(audio) : webAudio?.qualityReading());
        },
      };
      this.currentBuffered = playback;
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        audio = plannedSingle || this.usesBookCast() ? this.createChapterAudio(url) : this.createAudio(url);
        audio.playbackRate = playbackRate;
        quality?.clock(() => audio ? mediaReading(audio) : undefined);
        audio.ontimeupdate = () => quality?.sample();
        audio.onwaiting = () => quality?.waiting();
        audio.onstalled = () => quality?.sample();
        audio.onpause = () => {
          if (!audio || !audio.paused || audio.ended || settled || paused || signal.aborted || (plannedSingle && !started)) return;
          pause();
          this.quality?.pause();
          this.pauseCast();
          this.onVirtualState?.(false);
        };
        audio.onplaying = () => {
          if (!settled && paused && audio && !audio.paused && !signal.aborted) audio.pause();
          else {
            try { quality?.playing(); playing(); } catch (error) { fail(error); }
          }
        };
        audio.onended = () => {
          if (!plannedSingle || audio?.ended) finish();
        };
        audio.onerror = () => finish(new Error('audio playback failed'));
        if (!paused) void resume();
      } catch (error) {
        fail(error);
      }
    });
  }

  async pause(): Promise<boolean> {
    this.pauseEpoch++;
    if (this.virtualPlayer) {
      this.pauseIntent = true;
      this.virtualPlayer.pause();
      return true;
    }
    this.quality?.pause();
    this.clearPreparation?.();
    const playback = this.currentBuffered;
    const pcm = this.currentPcm;
    playback?.pause();
    pcm?.pause();
    const queue = this.currentContinuous;
    const gap = this.currentGap;
    queue?.pause();
    gap?.pause();
    this.pauseCast();
    // Speech still being prepared (synthesis, chapter anchor, session open,
    // chapter handoff) keeps its in-flight work: record the intent instead
    // of aborting the sentence, and honor it when the audio becomes
    // audible. Resuming then replays the prepared audio, never re-synthesizes.
    const resumable = !!(playback || pcm || queue || gap ||
      (this.activeSpeech && !this.activeSpeechSignal?.aborted));
    if (resumable) this.pauseIntent = true;
    return resumable;
  }

  async resume(): Promise<boolean> {
    if (this.virtualPlayer) {
      const resumed = await this.virtualPlayer.resume();
      if (resumed) this.pauseIntent = false;
      return resumed;
    }
    this.quality?.resume();
    const queue = this.currentContinuous;
    if (queue) {
      const epoch = this.pauseEpoch;
      const resumed = await queue.resume();
      if (epoch !== this.pauseEpoch || this.currentContinuous !== queue) return false;
      if (!resumed) {
        this.quality?.pause();
        return false;
      }
    }
    this.currentGap?.resume();
    if (this.currentPcm) {
      this.currentPcm.resume();
      this.pauseIntent = false;
      return true;
    }
    const playback = this.currentBuffered;
    if (playback) {
      const resumed = await playback.resume() && this.currentBuffered === playback;
      if (resumed) this.pauseIntent = false;
      return resumed;
    }
    // Still preparing: clearing the intent lets the sentence sound when ready.
    const resumable = !!(queue || this.currentGap ||
      (this.pauseIntent && this.activeSpeech && !this.activeSpeechSignal?.aborted));
    if (resumable) this.pauseIntent = false;
    return resumable;
  }

  async stop(handover = false, retainLookahead = false, retainQuality = false): Promise<void> {
    // Switching books/chapters stops speech first: drop any recorded pause
    // intent so a later resume can never sound the previous book's audio.
    this.pauseIntent = false;
    this.activeSpeech?.abort();
    if (!handover && !retainQuality) this.finishQuality('canceled');
    if (!handover || (!retainLookahead && this.legacyLookaheadChapter === undefined && !this.usesSpeechAnchor() && !this.usesBookCast())) {
      this.cancelLookahead();
    }
    else this.cancelUnsentLookahead();
    if (!handover) {
      this.legacyLookaheadChapter = undefined;
      this.singlePlayback = undefined;
      this.resetCastPlayback(true);
    }
    this.clearPreload();
  }

  setPrimaryLang(lang: string): void { this.primaryLang = lang; }
  async setRate(rate: number): Promise<void> {
    const next = Math.min(2, Math.max(0.5, rate));
    if (next === this.rate) return;
    this.rate = next;
    this.virtualPlayer?.setRate(next);
    this.currentBuffered?.setRate(next);
    this.currentContinuous?.setRate(next);
    this.quality?.setRate(next);
    this.cancelUnsentLookahead();
    this.clearPreload();
  }
  // The own protocol has no pitch control yet; accept the call as a no-op so
  // the controller interface stays satisfied without inventing a provider knob.
  async setPitch(_pitch: number): Promise<void> { /* no-op in PoC */ }
  async setVoice(voice: string): Promise<void> {
    if (this.snapshotSignal.aborted || !this.initialized ||
        !this.voices.some((option) => option.id === voice && option.enabled)) return;

    const changed = voice !== this.voiceId;
    if (changed) this.quality?.pause();
    const stopping = changed ? this.stop(false, false, true) : undefined;
    this.voiceId = voice;
    if (voice !== this.preferredVoiceId) {
      // A deliberate click can adopt the temporary default without interrupting it.
      this.preferredVoiceId = voice;
      this.onVoiceChanged?.(voice);
      this.resetPlaybackStatus();
    }
    await stopping;
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    return this.voices.filter((v) => v.enabled).map((v) => ({
      id: v.id, name: v.label, lang: v.language,
    }));
  }

  async getVoices(lang: string): Promise<TTSVoicesGroup[]> {
    const matched = this.voices.filter(
      (v) => v.enabled && (v.id === BOOK_CAST_VOICE || !lang || v.language.toLowerCase().startsWith(lang.toLowerCase())),
    );
    const groups = new Map<string, TTSVoice[]>();
    for (const voice of matched) {
      const key = `${voice.provider}:${voice.language}`;
      const list = groups.get(key) ?? [];
      list.push({ id: voice.id, name: voice.label, lang: voice.language, gender: voice.gender });
      groups.set(key, list);
    }
    return [...groups.entries()].map(([id, voices]) => ({ id,
      name: id.startsWith('book-cast:') ? '听书模式' : id.startsWith('group:') ? '音色组' : id, voices,
    }));
  }

  getGranularities(): TTSGranularity[] { return ['sentence']; }

  getCapabilities(): TTSCapabilities {
    return {
      wordBoundaries: false,
      mediaClock: false,
      gapControl: false,
      liveRateChange: this.usesBookCast(),
      textHighlight: true,
    };
  }

  getVoiceId(): string { return this.voiceId; }
  getSpeakingLang(): string { return this.primaryLang; }
}

/** Extract readable text from the controller's SSML; never forward markup. */
function stripMarkup(ssml: string): string {
  return ssml
    .replace(/<mark[^>]*\/>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
