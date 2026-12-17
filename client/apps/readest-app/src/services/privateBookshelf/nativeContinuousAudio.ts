import {
  AudioRecoveryError, CLOCK_STALL_MS, CLOCK_UPDATE_MS, MAX_QUEUED_CLIPS, PLAY_CONFIRMATION_MS, TARGET_SECONDS,
  type ClipEvents, type ContinuousPlayback, type ContinuousPlaybackInfo, type ContinuousState, type RetainedClip,
} from './continuousAudio';
import { emitPlaybackDiagnostic } from './playbackQuality';
import { waitForSpeech } from './speechLookahead';

const SAMPLE_RATE = 24_000;
const BYTES_PER_FRAME = 2;
const TITLE_JOIN_MS = 1_200;
const END_TOLERANCE = 0.025;
const MEDIA_EVENTS = ['timeupdate', 'playing', 'waiting', 'stalled', 'pause', 'ended', 'seeked', 'loadedmetadata', 'error'];

function tag(view: DataView, offset: number) { return view.getUint32(offset); }

// The own-server WAV format is mono PCM16/24 kHz. Preserve its samples and
// rebuild the container once per block, including any requested paragraph gap.
function wavSamples(audio: ArrayBuffer): Uint8Array<ArrayBuffer> | undefined {
  const view = new DataView(audio);
  if (view.byteLength < 12 || tag(view, 0) !== 0x52494646 || tag(view, 8) !== 0x57415645 ||
      view.getUint32(4, true) !== view.byteLength - 8) return;
  let format = false;
  let samples: Uint8Array<ArrayBuffer> | undefined;
  for (let at = 12; at < view.byteLength;) {
    if (at + 8 > view.byteLength) return;
    const length = view.getUint32(at + 4, true);
    const start = at + 8;
    const next = start + length + (length % 2);
    if (next > view.byteLength) return;
    if (tag(view, at) === 0x666d7420) {
      if (format || length < 16 || view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1 ||
          view.getUint32(start + 4, true) !== SAMPLE_RATE || view.getUint32(start + 8, true) !== SAMPLE_RATE * BYTES_PER_FRAME ||
          view.getUint16(start + 12, true) !== BYTES_PER_FRAME || view.getUint16(start + 14, true) !== 16) return;
      format = true;
    } else if (tag(view, at) === 0x64617461) {
      if (samples || !length || length % BYTES_PER_FRAME) return;
      samples = new Uint8Array(audio, start, length);
    }
    at = next;
  }
  return format ? samples : undefined;
}

// Streaming PCM arrives as 24 kHz samples, without a WAV container.
function pcmSamples(buffer: AudioBuffer) {
  if (buffer.numberOfChannels !== 1 || buffer.sampleRate !== SAMPLE_RATE || !buffer.length) return;
  const channel = buffer.getChannelData(0);
  const view = new DataView(new ArrayBuffer(channel.length * BYTES_PER_FRAME));
  for (let i = 0; i < channel.length; i++) {
    const value = Math.round(channel[i]! * 32768);
    view.setInt16(i * BYTES_PER_FRAME, Math.max(-32768, Math.min(32767, value)), true);
  }
  return new Uint8Array(view.buffer);
}

function wavBlob(parts: BlobPart[], frames: number) {
  const bytes = frames * BYTES_PER_FRAME;
  const header = new DataView(new ArrayBuffer(44));
  header.setUint32(0, 0x52494646); // RIFF
  header.setUint32(4, bytes + 36, true);
  header.setUint32(8, 0x57415645); // WAVE
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, SAMPLE_RATE, true);
  header.setUint32(28, SAMPLE_RATE * BYTES_PER_FRAME, true);
  header.setUint16(32, BYTES_PER_FRAME, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461); // data
  header.setUint32(40, bytes, true);
  return new Blob([header.buffer, ...parts], { type: 'audio/wav' });
}

export function prefersNativeContinuousAudio(): boolean {
  if (typeof navigator === 'undefined') return false;
  const { userAgent, maxTouchPoints } = navigator;
  return /iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
}

type Clip = {
  samples: Uint8Array<ArrayBuffer>;
  gapFrames: number;
  duration: number;
  localRate: boolean;
  events: ClipEvents;
  decodeMs: number;
  offset?: number;
  heard?: boolean;
  afterPlayed?: () => void;
};
type Span = { clip: Clip; start: number; end: number; heard: boolean; playing: boolean; measured: number };
type Block = {
  spans: Span[];
  blob: Blob;
  localRate: boolean;
  duration: number;
  position: number;
  origin: number;
  resumeAt: number;
  retries: number;
  url?: string;
};

/** One native output element. JS reconciles marks and hands off only between buffered WAV blocks. */
export class NativeContinuousAudio implements ContinuousPlayback {
  readonly signal: AbortSignal;
  private readonly failed = new AbortController();
  private readonly pending: Clip[] = [];
  private readonly waiters = new Set<() => void>();
  private element?: HTMLAudioElement;
  private block?: Block;
  private completedSeconds = 0;
  private duration = 0;
  private lastRate = 1;
  private lastProgressAt = 0;
  private lastNotifyAt = -Infinity;
  private state?: ContinuousState;
  private timer?: ReturnType<typeof setTimeout>;
  private playAttempt?: AbortController;
  private resuming?: AbortController;
  private paused = false;
  private disposed = false;
  private updating = false;
  private adopted = false;
  private startDeadline?: number;

  constructor(private readonly createAudio: (url: string) => HTMLAudioElement, signal: AbortSignal,
    private rate: number, private readonly onInterrupted: () => void,
    private readonly onState: (state: ContinuousState) => void, private holdTitle = false) {
    this.signal = AbortSignal.any([signal, this.failed.signal]);
    this.signal.addEventListener('abort', this.dispose, { once: true });
    document.addEventListener('visibilitychange', this.update);
    window.addEventListener('pageshow', this.update);
  }

  get empty() { return !this.block && !this.pending.length; }

  private rateFor(localRate: boolean) { return localRate ? this.rate : 1; }

  private mediaPosition(block: Block) {
    const audio = this.element;
    if (!audio || audio.currentSrc !== block.url || audio.readyState < 1 || audio.seeking ||
        !Number.isFinite(audio.currentTime) || this.paused) return block.position;
    return Math.min(block.duration, Math.max(block.position, block.origin + audio.currentTime));
  }

  info(): ContinuousPlaybackInfo | null {
    if (this.disposed || !this.duration) return null;
    const block = this.block;
    return {
      position: this.completedSeconds + (block ? this.mediaPosition(block) : 0),
      duration: this.duration,
      playbackRate: block ? this.rateFor(block.localRate) : this.lastRate,
      measuredFraction: 1,
    };
  }

  private remaining(block = this.block) {
    const queued = this.pending.reduce((seconds, clip) =>
      seconds + (clip.duration + clip.gapFrames / SAMPLE_RATE) / this.rateFor(clip.localRate), 0);
    return queued + (block ? (block.duration - this.mediaPosition(block)) / this.rateFor(block.localRate) : 0);
  }

  // Validate the entire tail before taking ownership. A partial transfer could
  // strand a later sentence or cause both outputs to play the same samples.
  adopt(clips: readonly RetainedClip[], completedSeconds: number): boolean {
    const pending: Clip[] = [];
    for (const clip of clips) {
      const samples = clip.audio ? wavSamples(clip.audio) : pcmSamples(clip.buffer);
      if (!samples) return false;
      const duration = samples.length / BYTES_PER_FRAME / SAMPLE_RATE;
      if (Math.abs(duration - clip.buffer.duration) > 2 / SAMPLE_RATE || clip.offset >= duration) return false;
      const { localRate, events, decodeMs, offset, heard, afterPlayed } = clip;
      const gapFrames = Math.round(clip.gap * this.rateFor(localRate) * SAMPLE_RATE);
      pending.push({ samples, duration, localRate, gapFrames, events, decodeMs, offset, heard, afterPlayed });
    }
    this.paused = this.adopted = true;
    this.completedSeconds = this.duration = completedSeconds;
    for (const clip of pending) this.enqueue(clip);
    return true;
  }

  appendBuffer(buffer: AudioBuffer, localRate: boolean, gap: number, events: ClipEvents) {
    const samples = pcmSamples(buffer);
    if (!samples) throw new AudioRecoveryError('native', events.mark);
    this.enqueue({ samples, duration: buffer.duration, localRate, events, decodeMs: 0,
      gapFrames: Math.round(gap * this.rateFor(localRate) * SAMPLE_RATE) });
  }

  async append(audio: ArrayBuffer, localRate: boolean, gap: number, events: ClipEvents): Promise<boolean> {
    this.signal.throwIfAborted();
    const startedAt = performance.now();
    const samples = wavSamples(audio);
    if (!samples) return false;
    const gapFrames = Math.round(Math.max(0, gap) * this.rateFor(localRate) * SAMPLE_RATE);
    const duration = samples.length / BYTES_PER_FRAME / SAMPLE_RATE;
    this.enqueue({ samples, gapFrames, duration, localRate, events, decodeMs: performance.now() - startedAt });
    return true;
  }

  private enqueue(clip: Clip) {
    this.pending.push(clip);
    this.duration += clip.duration + clip.gapFrames / SAMPLE_RATE;
    if (this.holdTitle) this.startDeadline ??= performance.now() + TITLE_JOIN_MS;
    this.update();
  }

  private wake() {
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  private async waitWhile(blocked: () => boolean, pausedTimeoutMs?: number): Promise<boolean> {
    let pausedSince: number | undefined;
    while (blocked()) {
      this.signal.throwIfAborted();
      let waitMs: number | undefined;
      if (pausedTimeoutMs !== undefined && this.paused) {
        pausedSince ??= performance.now();
        waitMs = pausedTimeoutMs - (performance.now() - pausedSince);
        if (waitMs <= 0) return false;
      } else pausedSince = undefined;
      await new Promise<void>(resolve => {
        const wake = () => { clearTimeout(timer); resolve(); };
        const timer = waitMs === undefined ? undefined : setTimeout(() => {
          this.waiters.delete(wake);
          resolve();
        }, waitMs);
        this.waiters.add(wake);
      });
    }
    this.signal.throwIfAborted();
    return true;
  }

  async waitForCapacity(): Promise<void> {
    await this.waitWhile(() => this.paused || this.remaining() >= TARGET_SECONDS ||
      this.pending.length + (this.block?.spans.length ?? 0) >= MAX_QUEUED_CLIPS);
  }

  releaseTitle() {
    if (!this.holdTitle) return;
    this.holdTitle = false;
    this.startDeadline = undefined;
    this.update();
  }

  drain(pausedTimeoutMs?: number): Promise<boolean> {
    this.releaseTitle();
    return this.waitWhile(() => !this.empty || this.paused, pausedTimeoutMs);
  }

  afterPlayed(callback: () => void) {
    this.signal.throwIfAborted();
    const last = this.pending.at(-1) ?? this.block?.spans.at(-1)?.clip;
    if (last) last.afterPlayed = callback;
    else callback();
  }

  private notify(state: ContinuousState) {
    const now = performance.now();
    if (this.state === state && now - this.lastNotifyAt < CLOCK_UPDATE_MS) return;
    this.state = state;
    this.lastNotifyAt = now;
    this.onState(state);
  }

  private startBlock() {
    const { localRate, offset = 0 } = this.pending[0]!;
    const parts: BlobPart[] = [];
    const spans: Span[] = [];
    let frames = 0;
    // Keep clips with provider-side rate and client-side rate in separate blocks.
    while (this.pending[0]?.localRate === localRate) {
      const clip = this.pending.shift()!;
      if (clip.gapFrames) parts.push(new Uint8Array(clip.gapFrames * BYTES_PER_FRAME));
      frames += clip.gapFrames;
      const start = frames / SAMPLE_RATE;
      parts.push(clip.samples);
      frames += clip.samples.length / BYTES_PER_FRAME;
      spans.push({ clip, start, end: frames / SAMPLE_RATE, heard: !!clip.heard, playing: false, measured: clip.offset ?? 0 });
    }
    const block = this.block = {
      spans, blob: wavBlob(parts, frames), localRate, duration: frames / SAMPLE_RATE,
      position: offset, origin: 0, resumeAt: offset, retries: this.adopted ? 1 : 0,
    };
    this.adopted = false;
    this.load(block);
  }

  private load(block: Block) {
    this.playAttempt?.abort();
    const oldUrl = block.url;
    // Safari may ignore a seek on a newly assigned Blob. Give it only the
    // unplayed frames so a reload cannot replay the beginning of the block.
    const frame = Math.floor(block.position * SAMPLE_RATE);
    block.origin = frame / SAMPLE_RATE;
    const tail = frame ? wavBlob([block.blob.slice(44 + frame * BYTES_PER_FRAME)],
      Math.round(block.duration * SAMPLE_RATE) - frame) : block.blob;
    const url = block.url = URL.createObjectURL(tail);
    try {
      if (this.element) {
        this.element.src = url;
      } else {
        const audio = this.element = this.createAudio(url);
        audio.loop = false;
        audio.preload = 'auto';
        for (const event of MEDIA_EVENTS) audio.addEventListener(event, this.update);
      }
      const audio = this.element;
      audio.playbackRate = this.rateFor(block.localRate);
      this.lastProgressAt = performance.now();
      this.notify('waiting');
      if (!this.disposed && !this.paused) void this.play();
    } finally {
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
  }

  private async play(explicit = false) {
    const audio = this.element;
    if (!audio || !this.block || this.paused || this.disposed) return false;
    this.playAttempt?.abort();
    const attempt = this.playAttempt = new AbortController();
    if (explicit) this.resuming = attempt;
    try {
      await waitForSpeech(Promise.resolve(audio.play()), attempt.signal);
      return !this.paused && !attempt.signal.aborted && this.playAttempt === attempt;
    } catch (error) {
      if (attempt.signal.aborted || this.playAttempt !== attempt) return false;
      if (error instanceof DOMException &&
          (error.name === 'NotAllowedError' || (error.name === 'AbortError' && audio.paused))) {
        emitPlaybackDiagnostic('system_interruption');
        this.interrupt();
      } else this.recover(error);
      return false;
    } finally {
      if (this.resuming === attempt) this.resuming = undefined;
    }
  }

  private recover(error: unknown) {
    const block = this.block;
    if (!block || this.paused || this.disposed) return;
    // A failed explicit resume must not leave another play() running after
    // the controller receives false, including a racing error or timeout.
    if (this.resuming && this.resuming === this.playAttempt) {
      emitPlaybackDiagnostic('system_interruption');
      this.interrupt();
      return;
    }
    if (block.retries >= 1) {
      this.fail(new AudioRecoveryError('native', block.spans[0]?.clip.events.mark, error));
      return;
    }
    block.retries++;
    block.resumeAt = block.position;
    try { this.load(block); } catch (loadError) {
      this.fail(new AudioRecoveryError('native', block.spans[0]?.clip.events.mark, loadError));
    }
  }

  private clipPosition(span: Span, position: number) {
    return Math.round(Math.max(0, Math.min(span.clip.duration, position - span.start)) * SAMPLE_RATE) / SAMPLE_RATE;
  }

  private advance(span: Span, position: number) {
    const played = this.clipPosition(span, position);
    span.clip.events.advance(Math.max(0, played - span.measured) * 1000 / this.rateFor(span.clip.localRate));
    span.measured = played;
  }

  private reconcile(block: Block): void {
    const position = block.position;
    for (let span = block.spans[0]; span && position > span.start; span = block.spans[0]) {
      const { clip } = span;
      if (!span.playing) {
        const firstStart = !span.heard;
        span.heard = span.playing = true;
        clip.events.playing(() => ({ position: this.clipPosition(span, this.mediaPosition(block)),
          rate: this.rateFor(clip.localRate), bufferMs: this.remaining(block) * 1000 }), clip.decodeMs, firstStart);
        if (this.disposed || this.paused) return;
      }
      this.advance(span, position);
      clip.events.sample();
      if (position < span.end) break;
      clip.events.ended(true);
      block.spans.shift();
      clip.afterPlayed?.();
      if (this.disposed || this.paused) return;
    }
  }

  private readonly update = (event?: Event) => {
    if (this.disposed) return;
    if (this.paused) {
      if (event?.type === 'playing' && this.element && !this.element.paused) this.element.pause();
      return;
    }
    if (this.updating) return;
    this.updating = true;
    clearTimeout(this.timer);
    try {
      if (this.block && this.element) {
        const { block, element: audio } = this;
        const position = this.mediaPosition(block);
        const atEnd = position >= block.duration || (audio.currentSrc === block.url && audio.ended &&
          position > block.resumeAt && position >= block.duration - END_TOLERANCE);
        if (position > block.position || atEnd) {
          block.position = atEnd ? block.duration : position;
          this.lastProgressAt = performance.now();
          this.reconcile(block);
          if (this.disposed || this.paused) return;
        }
        if (atEnd) {
          this.completedSeconds += block.duration;
          this.lastRate = this.rateFor(block.localRate);
          this.playAttempt?.abort();
          if (block.url) URL.revokeObjectURL(block.url);
          this.block = undefined;
        } else if (audio.currentSrc === block.url && audio.paused && !audio.ended &&
            (block.position > block.resumeAt || event?.type === 'pause') && !audio.seeking) {
          this.interrupt();
          return;
        } else if (event?.type === 'error' && audio.error) {
          this.recover(new Error('audio playback failed'));
          return;
        } else if (performance.now() - this.lastProgressAt >= CLOCK_STALL_MS) {
          if (!block.retries) emitPlaybackDiagnostic('clock_stall');
          this.recover(new Error('buffered audio stalled'));
          return;
        }
      }
      const startIn = (this.startDeadline ?? 0) - performance.now();
      if (!this.block && this.pending.length && startIn <= 0) {
        this.holdTitle = false;
        this.startDeadline = undefined;
        this.startBlock();
        if (this.disposed || this.paused) return;
      }
      const span = this.block?.spans[0];
      const moving = this.block && this.block.position > this.block.resumeAt && span?.playing &&
        performance.now() - this.lastProgressAt < PLAY_CONFIRMATION_MS;
      this.notify(moving ? 'playing' : 'waiting');
    } catch (error) {
      this.fail(this.block?.retries ? new AudioRecoveryError('native', this.block.spans[0]?.clip.events.mark, error) : error);
    } finally {
      this.updating = false;
      this.wake();
      if (!this.disposed && !this.paused) {
        if (this.block) this.timer = setTimeout(this.update, CLOCK_UPDATE_MS);
        else if (this.startDeadline !== undefined) {
          this.timer = setTimeout(this.update, Math.max(1, Math.ceil(this.startDeadline - performance.now())));
        }
      }
    }
  };

  measure() { this.update(); }

  private interrupt() {
    this.pause();
    if (!this.disposed) this.onInterrupted();
  }

  pause() {
    if (this.paused || this.disposed) return;
    // Account for the last rendered samples, even if Safari omitted timeupdate.
    const block = this.block;
    if (block) {
      block.position = this.mediaPosition(block);
      const span = block.spans[0];
      if (span?.heard) this.advance(span, block.position);
      if (span) span.playing = false;
    }
    this.paused = true;
    clearTimeout(this.timer);
    this.playAttempt?.abort();
    this.element?.pause();
    this.wake();
    this.notify('paused');
  }

  async resume() {
    if (this.signal.aborted || this.disposed) return false;
    this.paused = false;
    this.lastProgressAt = performance.now();
    if (this.block && this.block.position < this.block.duration) {
      this.block.resumeAt = this.block.position;
      const playing = this.play(true);
      const attempt = this.playAttempt;
      this.update();
      try {
        return await waitForSpeech(playing, AbortSignal.any([this.signal, AbortSignal.timeout(CLOCK_STALL_MS)]));
      } catch {
        if (!this.signal.aborted && attempt === this.playAttempt && !this.paused) {
          emitPlaybackDiagnostic('clock_stall');
          this.interrupt();
        }
        return false;
      }
    }
    this.update();
    return !this.signal.aborted;
  }

  setRate(rate: number) {
    this.update();
    if (this.disposed) return;
    this.rate = rate;
    if (this.block && this.element) this.element.playbackRate = this.rateFor(this.block.localRate);
    this.lastNotifyAt = -Infinity;
    this.notify(this.state ?? 'waiting');
    this.wake();
  }

  fail(error: unknown) { this.failed.abort(error); }

  readonly dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    this.playAttempt?.abort();
    this.signal.removeEventListener('abort', this.dispose);
    document.removeEventListener('visibilitychange', this.update);
    window.removeEventListener('pageshow', this.update);
    const block = this.block;
    const position = block ? this.mediaPosition(block) : 0;
    this.block = undefined;
    this.pending.length = 0;
    const audio = this.element;
    if (audio) {
      for (const event of MEDIA_EVENTS) audio.removeEventListener(event, this.update);
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    if (block?.url) URL.revokeObjectURL(block.url);
    for (const span of block?.spans ?? []) {
      if (span.heard) {
        this.advance(span, position);
        span.clip.events.ended(false);
      }
    }
    this.wake();
  };
}
