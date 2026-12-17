import type { PlaybackSession } from './playbackSession';
import { ApiError } from './api';
import type { VirtualPart } from './types';
import { mediaReading, type PlaybackQuality, type QualityMedia } from './playbackQuality';

const HZ = 24_000;

function playerTimeAtBufferEnd(player: HTMLAudioElement, bufferMs: number) {
  return player.currentTime + bufferMs * player.playbackRate / 1000;
}
type ChapterMedia = NonNullable<Awaited<ReturnType<PlaybackSession['open']>>>;
type Activity = Parameters<PlaybackSession['activity']>[0];

/** Natural end schedules one handoff. Only a server receipt can confirm coverage.
 * A negative coverage decision is still a normal, acknowledged chapter end. */
export class ChapterEnd {
  private readonly refusal = new AbortController();
  readonly denied = this.refusal.signal;
  readonly settled: Promise<void>;
  completed?: boolean;

  constructor(report: ReturnType<PlaybackSession['activity']>) {
    this.settled = report.then(receipt => {
      if (receipt?.ok === true && typeof receipt.completed === 'boolean') this.completed = receipt.completed;
    }, error => this.refusal.abort(error));
  }

  get existingOnly() { return this.completed === undefined; }
}

/** All times are in original media seconds. Only the element applies playbackRate. */
export class ChapterAudioPlayer {
  private media: ChapterMedia;
  private pausedAt?: number;
  private reconnect?: AbortController;
  private readonly player: HTMLAudioElement;
  private readonly session: PlaybackSession;
  private readonly mark: (part: VirtualPart) => void;
  private readonly state: (playing: boolean) => void;
  private active = false;
  private started = false;
  private lastPart = -1;
  private previous?: number;
  private playedMs = 0;
  private intervals: number[][] = [];
  private rate: number;
  private seeking = false;
  private desired = true;
  private disposed = false;
  private fail?: (error: unknown) => void;
  private url: string;
  private readonly fallbackRequest = new AbortController();
  private switching = false;
  private recoverySeek?: number;
  private restoringPosition?: number;
  private qualityMedia?: QualityMedia;
  private leaseTimer?: ReturnType<typeof setTimeout>;

  private checkLease() {
    if (this.media.expiresAt() <= Date.now()) throw new ApiError(409, 'lease expired', 'session_expired');
  }

  private watchLease() {
    clearTimeout(this.leaseTimer);
    if (this.disposed || this.pausedAt !== undefined || this.reconnect) return;
    this.leaseTimer = setTimeout(() => {
      if (this.disposed || this.pausedAt !== undefined || this.reconnect) return;
      try { this.checkLease(); this.watchLease(); } catch (error) { this.fail?.(error); }
    }, Math.max(0, this.media.expiresAt() - Date.now()));
  }

  private sourceUrl(media: ChapterMedia) {
    return media.audio instanceof Blob ? URL.createObjectURL(media.audio) : media.audio.url;
  }

  private releaseSource() {
    if (this.media.audio instanceof Blob) URL.revokeObjectURL(this.url);
    else this.media.audio.release();
  }
  private readonly canAdvance: () => boolean;

  constructor(session: PlaybackSession, media: ChapterMedia, createAudio: (url: string) => HTMLAudioElement,
    rate: number, mark: (part: VirtualPart) => void, state: (playing: boolean) => void,
    canAdvance: () => boolean = () => true, private readonly quality?: PlaybackQuality) {
    this.canAdvance = canAdvance;
    this.session = session;
    this.media = media;
    this.rate = rate;
    this.mark = mark;
    this.state = state;
    const { parts, duration, start } = media;
    if (!parts.length || start < 0 || start >= duration ||
        parts.some((p,i) => p.index !== i || p.end <= p.start || p.end_sample <= p.start_sample ||
          p.start_sample !== (parts[i-1]?.end_sample ?? 0)) ||
        parts.at(-1)!.end_sample !== Math.round(duration * HZ) ||
        !parts.some(p => p.start_sample === Math.round(start * HZ))) throw new Error('章节音频时间轴与正文不一致。');
    this.url = this.sourceUrl(media);
    try {
      this.player = createAudio(this.url);
      this.player.playbackRate = rate;
      if (start > 0) {
        this.restoringPosition = Math.round(start * HZ);
        this.player.currentTime = start;
      }
    } catch (error) {
      this.releaseSource();
      throw error;
    }
  }

  info() {
    return { sessionId: this.media.sid, position: this.sample() / HZ, duration: this.media.duration,
      measuredFraction: 1, playbackRate: this.rate };
  }

  private sample() {
    if (this.recoverySeek !== undefined) return this.recoverySeek;
    const end = this.media.parts.at(-1)!.end_sample;
    return Math.max(0, Math.min(end, Math.round(this.player.currentTime * HZ)));
  }

  private partAt(position: number) {
    const { parts } = this.media;
    let low = 0, high = parts.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (parts[mid]!.end_sample <= position) low = mid + 1;
      else high = mid;
    }
    return parts[low]!;
  }

  private observe() {
    if (!this.active || this.seeking || this.player.seeking || this.disposed) return;
    const now = this.sample();
    if (this.previous !== undefined && now > this.previous) {
      const last = this.intervals.at(-1);
      if (last && last[1] === this.previous) last[1] = now;
      else if (this.intervals.length < 4096) this.intervals.push([this.previous, now]);
      this.playedMs += (now - this.previous) / 24 / this.rate;
    }
    this.previous = now;
    const part = this.partAt(now);
    if (part.index !== this.lastPart && !this.player.ended) {
      this.lastPart = part.index;
      this.mark(part);
    }
  }

  private prepareNext() {
    if (this.active && this.desired && !this.seeking && !this.player.seeking && !this.player.paused &&
        !this.player.ended && this.canAdvance() && this.media.duration - this.sample() / HZ <= 60 * this.rate) {
      this.media.prepareNext?.();
    }
  }

  private report(state: Activity) {
    const intervals = this.intervals;
    this.intervals = [];
    return this.session.activity(state, this.sample(), Math.round(this.playedMs), intervals, this.rate, this.media.sid);
  }

  setRate(rate: number) {
    this.qualityMedia?.sample();
    this.observe();
    this.player.playbackRate = rate;
    this.rate = rate;
    this.qualityMedia?.clock(() => this.readQuality());
    if (this.media.duration - this.sample() / HZ > 60 * rate) this.media.cancelPreparation?.();
    else this.prepareNext();
  }

  seek(seconds: number) {
    if (!Number.isFinite(seconds) || this.disposed) return false;
    this.observe();
    this.media.cancelPreparation?.();
    this.previous = undefined;
    this.restoringPosition = undefined;
    this.seeking = true;
    this.qualityMedia?.sample();
    this.qualityMedia?.seek();
    const target = Math.round(Math.max(0, Math.min(seconds, this.media.duration)) * HZ);
    try {
      if (this.switching || this.reconnect) this.recoverySeek = target;
      else this.player.currentTime = target / HZ;
      return true;
    } catch {
      this.seeking = false;
      return false;
    }
  }

  step(direction: -1 | 1) {
    const current = this.partAt(this.sample());
    const parts = this.media.parts;
    const same = (a: VirtualPart, b: VirtualPart) => a.source === b.source && a.sentence_start === b.sentence_start;
    let index = current.index + direction;
    while (parts[index] && same(current, parts[index]!)) index += direction;
    if (!parts[index]) return false;
    while (index > 0 && same(parts[index]!, parts[index - 1]!)) index--;
    return this.seek(parts[index]!.start_sample / HZ);
  }

  pause() {
    this.quality?.pause();
    this.desired = false;
    // Record the pause even before playback starts (no 'pause' event fires
    // on an already-paused element), so a long preparation pause still
    // takes the reopen path on resume instead of trusting a stale lease.
    this.pausedAt ??= Date.now();
    this.reconnect?.abort();
    this.media.cancelPreparation?.();
    this.player.pause();
  }

  async resume() {
    if (this.disposed) return false;
    this.quality?.resume();
    this.desired = true;
    if (this.switching) return true; // The in-flight fallback will honor desired and the latest seek.
    if ((this.media.expiresAt() <= Date.now() ||
        (this.pausedAt !== undefined && Date.now() - this.pausedAt >= 240_000)) && this.media.reopen) {
      // Reacquire a bounded, authorized resource before resuming an expired paused lease.
      const request = this.reconnect = new AbortController();
      const position = this.sample();
      try {
        const next = await this.media.reopen(this.partAt(position), request.signal);
        if (this.disposed || request.signal.aborted || !this.desired) return false;
        if (!next || JSON.stringify(next.parts) !== JSON.stringify(this.media.parts)) throw new Error('章节已变化，请重新开始朗读。');
        this.qualityMedia?.rebuild();
        this.releaseSource();
        this.media = next;
        this.qualityMedia?.details({ deliveryId: next.deliveryId });
        this.url = this.sourceUrl(next);
        this.player.src = this.url;
        this.player.playbackRate = this.rate;
        this.restoringPosition = this.recoverySeek ?? position;
        this.player.currentTime = this.restoringPosition / HZ;
        this.recoverySeek = undefined;
        this.playedMs = 0;
        this.intervals = [];
        this.previous = undefined;
        this.started = false;
        this.pausedAt = undefined;
        this.qualityMedia?.clock(() => this.readQuality());
      } catch (error) {
        if (!request.signal.aborted) this.fail?.(error);
        return false;
      } finally {
        if (this.reconnect === request) {
          this.reconnect = undefined;
          if (this.recoverySeek !== undefined && !this.disposed) {
            const target = this.recoverySeek;
            this.recoverySeek = undefined;
            this.seek(target / HZ);
          }
        }
      }
    }
    try {
      this.checkLease();
      await this.player.play();
      return !this.disposed && this.desired && !this.player.paused;
    } catch {
      if (!this.disposed) {
        this.quality?.pause();
        this.state(false);
      }
      return false;
    }
  }

  private readQuality() {
    const reading = mediaReading(this.player);
    const { bufferMs } = reading;
    const reachesEnd = bufferMs !== undefined && playerTimeAtBufferEnd(this.player, bufferMs) >= this.media.duration - 0.02;
    return { ...reading, blocked: reading.blocked || this.switching,
      bufferMs: reachesEnd ? bufferMs + (this.media.nextBufferedSeconds?.() ?? 0) * 1000 / this.rate : bufferMs };
  }

  async run(signal: AbortSignal) {
    const { player } = this;
    this.qualityMedia = this.quality?.media({ mode: 'chapter', source: 'shared', countInventory: true,
      deliveryId: this.media.deliveryId, requestMs: this.media.requestMs, prefetched: this.media.prefetched });
    this.qualityMedia?.clock(() => this.readQuality());
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const events = new AbortController();
    const session = typeof navigator !== 'undefined'
      ? (navigator as Navigator & { audioSession?: { type: string } }).audioSession : undefined;
    const priorType = session?.type;
    try {
      if (session && priorType === 'auto') session.type = 'playback';
    } catch { /* Optional platform hint. */ }
    try {
      await new Promise<void>((resolve, reject) => {
        this.fail = reject;
        const listen = (name: string, handler: () => void) => player.addEventListener(name, () => {
          try { handler(); } catch (e) { reject(e); }
        }, { signal: events.signal });
        signal.throwIfAborted();
        this.checkLease();
        this.watchLease();
        const notify = (state: Activity) => {
          const sid = this.media.sid;
          void this.report(state).then(() => {
            if (sid === this.media.sid) this.watchLease();
          }, error => { if (sid === this.media.sid) reject(error); });
        };
        signal.addEventListener('abort', () => {
          this.desired = false;
          this.observe();
          if (this.started && !player.ended) notify('ended');
          reject(signal.reason);
        }, { once: true, signal: events.signal });
        listen('playing', () => {
          if (!this.desired || signal.aborted || player.paused) { player.pause(); return; }
          this.checkLease();
          this.qualityMedia?.playing();
          if (this.active) return;
          this.active = this.started = true;
          this.pausedAt = undefined;
          this.watchLease();
          this.state(true);
          this.observe();
          notify('playing');
          this.prepareNext();
        });
        listen('timeupdate', () => {
          if (this.active) this.checkLease();
          this.qualityMedia?.sample();
          this.observe();
          this.prepareNext();
        });
        listen('waiting', () => {
          this.qualityMedia?.waiting();
          this.observe();
          this.previous = undefined;
          this.active = false;
        });
        listen('stalled', () => this.qualityMedia?.sample());
        listen('seeking', () => {
          if (!this.seeking && this.restoringPosition !== this.sample()) this.qualityMedia?.seek();
          this.seeking = true;
          this.previous = undefined;
        });
        listen('seeked', () => {
          this.restoringPosition = undefined;
          this.seeking = false;
          this.qualityMedia?.clock(() => this.readQuality());
          this.observe();
          if (this.started && !signal.aborted) notify(player.paused || !this.desired ? 'paused' : 'playing');
          this.prepareNext();
        });
        listen('pause', () => {
          if (player.ended || !player.paused || player.error || this.switching) return;
          this.quality?.pause();
          this.observe();
          this.previous = undefined;
          this.active = this.desired = false;
          this.media.cancelPreparation?.();
          this.pausedAt = Date.now();
          this.state(false);
          if (this.started) notify('paused');
        });
        // Some WebKit versions bypass the worker for native media despite a successful fetch probe.
        // Keep the same element and recover exactly once via the authenticated complete WAV.
        const recover = async () => {
          if (this.switching || this.disposed || signal.aborted) return;
          const source = this.media.audio;
          if (source instanceof Blob) throw new Error('章节音频播放失败。');
          this.qualityMedia?.rebuild('decode');
          this.switching = true;
          const position = this.previous ?? Math.max(this.sample(), Math.round(this.media.start * HZ));
          this.active = false;
          this.previous = undefined;
          source.release();
          const audio = await source.fallback(AbortSignal.any([signal, this.fallbackRequest.signal]));
          if (this.disposed || signal.aborted) return;
          this.media = { ...this.media, audio };
          this.url = this.sourceUrl(this.media);
          player.src = this.url;
          player.playbackRate = this.rate;
          this.restoringPosition = this.recoverySeek ?? position;
          player.currentTime = this.restoringPosition / HZ;
          this.recoverySeek = undefined;
          this.switching = false;
          this.qualityMedia?.details({ deliveryId: (audio as Blob & { delivery_id?: string }).delivery_id ?? this.media.deliveryId });
          this.qualityMedia?.clock(() => this.readQuality());
          if (this.desired) await this.resume();
        };
        listen('error', () => { void recover().catch(reject); });
        listen('ended', () => {
          if (!player.ended) return;
          this.checkLease();
          this.qualityMedia?.finish(true);
          this.observe();
          resolve();
        });
        heartbeat = setInterval(() => {
          if (!this.active || player.paused || this.seeking || player.seeking || signal.aborted) return;
          this.qualityMedia?.sample();
          this.observe();
          if (this.intervals.length > 0) notify('playing');
        }, 30_000);
        void player.play().catch(error => {
          if (this.desired && !this.active && !signal.aborted) {
            if (error?.name === 'NotAllowedError') {
              this.qualityMedia?.rebuild('system');
              this.quality?.pause();
              this.desired = false;
              this.state(false);
            }
            else if (!(this.media.audio instanceof Blob)) void recover().catch(reject);
            else reject(error);
          }
        });
      });
      signal.throwIfAborted();
      if (!this.started || !this.desired || this.seeking || player.seeking || !player.ended) {
        if (this.started) void this.report('ended').catch(() => undefined);
        return;
      }
      return new ChapterEnd(this.report('completed'));
    } finally {
      if (signal.aborted) this.qualityMedia?.finish(false);
      else this.qualityMedia?.freeze();
      this.disposed = true;
      this.fallbackRequest.abort();
      this.reconnect?.abort();
      this.fail = undefined;
      clearInterval(heartbeat);
      clearTimeout(this.leaseTimer);
      events.abort();
      try {
        if (priorType === 'auto' && session?.type === 'playback') session.type = priorType;
      } catch { /* The browser manages its own audio session. */ }
      player.pause();
      player.removeAttribute('src');
      player.load();
      this.releaseSource();
    }
  }
}
