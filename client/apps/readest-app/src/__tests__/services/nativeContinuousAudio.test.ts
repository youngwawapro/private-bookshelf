import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeContinuousAudio, prefersNativeContinuousAudio } from '@/services/privateBookshelf/nativeContinuousAudio';
import { emitPlaybackDiagnostic } from '@/services/privateBookshelf/playbackQuality';

vi.mock('@/services/privateBookshelf/playbackQuality', { spy: true });

function wav(seconds: number, sample: number) {
  const length = seconds * 48_000;
  const bytes = new ArrayBuffer(44 + length);
  const view = new DataView(bytes);
  view.setUint32(0, 0x52494646);
  view.setUint32(4, length + 36, true);
  view.setUint32(8, 0x57415645);
  view.setUint32(12, 0x666d7420);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint32(28, 48_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461);
  view.setUint32(40, length, true);
  for (let at = 44; at < bytes.byteLength; at += 2) view.setInt16(at, sample, true);
  return bytes;
}

class AudioElement extends EventTarget {
  currentSrc = '';
  currentTime = 0;
  paused = true;
  ended = false;
  seeking = false;
  readyState = 1;
  playbackRate = 1;
  set src(url: string) {
    this.currentSrc = url;
    this.currentTime = 0;
    this.ended = false;
    this.paused = true;
  }
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  });
  pause = vi.fn(() => { this.paused = true; });
  removeAttribute() { this.src = ''; }
  load = vi.fn();
  moveTo(time: number, event = 'timeupdate') {
    this.currentTime = time;
    if (event) this.dispatchEvent(new Event(event));
  }
}

const clipEvents = () => ({ playing: vi.fn(), advance: vi.fn(), sample: vi.fn(), ended: vi.fn() });

function setup(holdTitle = false) {
  const audio = new AudioElement();
  const createAudio = vi.fn((url: string) => {
    audio.src = url;
    return audio as unknown as HTMLAudioElement;
  });
  const abort = new AbortController();
  const state = vi.fn();
  const interrupted = vi.fn();
  const player = new NativeContinuousAudio(createAudio, abort.signal, 1, interrupted, state, holdTitle);
  return { audio, abort, createAudio, player, state, interrupted };
}

describe('native continuous audio', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    let index = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:audio-${++index}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.mocked(emitPlaybackDiagnostic).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['iPhone', 1, true], ['iPad', 5, true], ['Macintosh', 5, true], ['Macintosh', 0, false], ['Linux', 5, false],
  ])('selects native audio for %s with %s touch points', (ua, touchPoints, expected) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
    const original = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: touchPoints });
    try { expect(prefersNativeContinuousAudio()).toBe(expected); }
    finally {
      if (original) Object.defineProperty(navigator, 'maxTouchPoints', original);
      else Reflect.deleteProperty(navigator, 'maxTouchPoints');
    }
  });

  it('starts one real WAV with the title and ready body and reconciles marks after a background event gap', async () => {
    const { audio, abort, player, createAudio, state } = setup(true);
    const title = clipEvents();
    const body = clipEvents();
    await player.append(wav(2, 3000), true, 0, title);
    await vi.advanceTimersByTimeAsync(400);
    expect(createAudio).not.toHaveBeenCalled();
    await player.append(wav(3, -3000), true, 0.1, body);
    player.releaseTitle();
    expect(audio.play).toHaveBeenCalledOnce();
    expect(title.playing).not.toHaveBeenCalled();
    expect(body.playing).not.toHaveBeenCalled();
    const [blob] = vi.mocked(URL.createObjectURL).mock.calls[0]!;
    const read = new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = reject;
      reader.readAsArrayBuffer(blob as Blob);
    });
    await vi.advanceTimersByTimeAsync(10);
    const data = await read;
    const view = new DataView(data);
    expect(view.getUint32(40, true)).toBe(244800);
    expect(view.getInt16(44, true)).toBe(3000);
    expect(view.getInt16(44 + 96000, true)).toBe(0);
    expect(view.getInt16(44 + 100800, true)).toBe(-3000);
    audio.moveTo(2.35, '');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(title.playing).toHaveBeenCalledOnce();
    expect(title.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(body.playing).toHaveBeenCalledOnce();
    expect(body.advance).toHaveBeenLastCalledWith(250);
    expect(player.info()).toEqual({ position: 2.35, duration: 5.1, playbackRate: 1, measuredFraction: 1 });
    expect(state).toHaveBeenLastCalledWith('playing');
    expect(emitPlaybackDiagnostic).not.toHaveBeenCalled();
    abort.abort();
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:audio-1');
  });

  it('bounds the title wait and releases immediately when there is nothing else to queue', async () => {
    const { abort, audio, player } = setup(true);
    await player.append(wav(2, 3000), true, 0, clipEvents());
    await vi.advanceTimersByTimeAsync(1199);
    expect(audio.play).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.play).toHaveBeenCalledOnce();
    abort.abort();

    const lone = setup(true);
    await lone.player.append(wav(2, 3000), true, 0, clipEvents());
    const drained = lone.player.drain();
    expect(lone.audio.play).toHaveBeenCalledOnce();
    lone.audio.moveTo(2);
    await drained;
    lone.player.dispose();
    expect(lone.state).not.toHaveBeenCalledWith('paused');
  });

  it('hands off on the real clock without ended and holds position through pause and a rate change', async () => {
    const { audio, abort, player, createAudio, state } = setup();
    const first = clipEvents();
    const second = clipEvents();
    const third = clipEvents();
    await player.append(wav(2, 3000), true, 0, first);
    await player.append(wav(3, 4000), true, 0, second);
    await player.append(wav(3, 5000), true, 0, third);
    audio.moveTo(2, '');
    await vi.advanceTimersByTimeAsync(250);
    expect(first.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(createAudio).toHaveBeenCalledOnce();
    audio.moveTo(0.5);
    expect(second.playing.mock.calls.map(([, , initial]) => initial)).toEqual([true]);
    player.pause();
    player.setRate(2);
    await vi.advanceTimersByTimeAsync(24_000);
    expect(player.info()?.position).toBe(2.5);
    expect(player.info()?.playbackRate).toBe(2);
    expect(state).toHaveBeenLastCalledWith('paused');
    expect(emitPlaybackDiagnostic).not.toHaveBeenCalled();
    expect(await player.resume()).toBe(true);
    expect(audio.currentTime).toBe(0.5);
    const drained = player.drain();
    audio.moveTo(6);
    await drained;
    expect(second.playing.mock.calls.map(([, , initial]) => initial)).toEqual([true, false]);
    expect(third.playing).toHaveBeenCalledOnce();
    expect(third.ended).toHaveBeenCalledExactlyOnceWith(true);
    abort.abort();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reloads a stalled block once at its confirmed offset, then fails without advancing unheard marks', async () => {
    const { audio, player } = setup();
    const first = clipEvents();
    const second = clipEvents();
    await player.append(wav(3, 3000), true, 0, first);
    await player.append(wav(3, 4000), true, 0, second);
    audio.moveTo(1);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.currentTime).toBe(0);
    expect(vi.mocked(URL.createObjectURL).mock.calls[1]?.[0]).toMatchObject({ size: 44 + 2 * 48_000 });
    expect(player.info()?.position).toBe(1);
    expect(emitPlaybackDiagnostic).toHaveBeenCalledExactlyOnceWith('clock_stall');
    const drained = expect(player.drain()).rejects.toMatchObject({
      code: 'audio_recovery_failed', engine: 'native', message: 'buffered audio stalled',
    });
    await vi.advanceTimersByTimeAsync(8_000);
    await drained;
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(emitPlaybackDiagnostic).toHaveBeenCalledOnce();
    expect(first.ended).toHaveBeenCalledExactlyOnceWith(false);
    expect(second.playing).not.toHaveBeenCalled();
    expect(audio.load).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accounts only for the remaining samples on a successful reload', async () => {
    const { audio, player, abort } = setup(true);
    const first = clipEvents();
    const second = clipEvents();
    await player.append(wav(2, 3000), true, 0, first);
    await player.append(wav(2, 4000), true, 0.25, second);
    player.releaseTitle();
    audio.moveTo(2.75);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(player.info()?.position).toBe(2.75);
    expect(vi.mocked(URL.createObjectURL).mock.calls[1]?.[0]).toMatchObject({ size: 44 + 1.5 * 48_000 });
    audio.moveTo(0.5);
    expect(player.info()?.position).toBe(3.25);
    audio.moveTo(1.5);
    await player.drain();
    expect(first.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(second.playing).toHaveBeenCalledOnce();
    expect(second.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(second.advance.mock.calls.map(([ms]) => ms)).toEqual([500, 500, 1000]);
    abort.abort();
  });

  it('silences a late playing event from a recovery canceled by a manual pause', async () => {
    const { audio, player, abort, state } = setup();
    const events = clipEvents();
    await player.append(wav(2, 3000), true, 0, events);
    const retry = Promise.withResolvers<void>();
    audio.play.mockReturnValueOnce(retry.promise);
    await vi.advanceTimersByTimeAsync(8_000);
    player.pause();
    audio.paused = false;
    audio.dispatchEvent(new Event('playing'));
    retry.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(audio.paused).toBe(true);
    expect(state).toHaveBeenLastCalledWith('paused');
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(events.playing).not.toHaveBeenCalled();
    expect(player.signal.aborted).toBe(false);
    abort.abort();
  });

  it('adopts a partly heard PCM slice, then accepts new slices and preserves completion order', async () => {
    const { audio, player, abort } = setup();
    const samples = new Float32Array(2400).fill(0.5);
    const buffer = { numberOfChannels: 1, sampleRate: 24000, length: samples.length,
      duration: 0.1, getChannelData: () => samples } as unknown as AudioBuffer;
    const first = clipEvents();
    const next = clipEvents();
    const completed = vi.fn();
    expect(player.adopt([{ buffer, localRate: false, events: first, offset: 0.05, gap: 0, heard: true,
      decodeMs: 0, afterPlayed: completed }], 2)).toBe(true);
    expect(await player.resume()).toBe(true);
    player.appendBuffer(buffer, false, 0, next);
    expect(vi.mocked(URL.createObjectURL).mock.calls[0]?.[0]).toMatchObject({ size: 44 + 2400 });
    expect(player.info()?.position).toBeCloseTo(2.05);
    audio.moveTo(0.05);
    expect(first.playing).toHaveBeenCalledWith(expect.any(Function), 0, false);
    expect(first.advance).toHaveBeenCalledExactlyOnceWith(50);
    expect(completed).toHaveBeenCalledOnce();
    expect(next.playing).not.toHaveBeenCalled();
    audio.moveTo(0.1);
    await player.drain();
    expect(next.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(player.info()?.position).toBeCloseTo(2.2);
    abort.abort();
  });

  it('does not launch a replacement after an explicit resume rejects', async () => {
    const { audio, player, abort, state } = setup();
    await player.append(wav(2, 3000), true, 0, clipEvents());
    audio.moveTo(0.25);
    player.pause();
    audio.play.mockRejectedValueOnce(new DOMException('interrupted', 'AbortError'));
    expect(await player.resume()).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(state).toHaveBeenLastCalledWith('paused');
    expect(player.info()?.position).toBe(0.25);
    abort.abort();
  });

  it('waits for explicit resume after a native pause and ignores old events after abort', async () => {
    const { audio, abort, player, interrupted, state } = setup();
    const events = clipEvents();
    await player.append(wav(2, 3000), true, 0, events);
    audio.moveTo(0.25);
    audio.paused = true;
    audio.dispatchEvent(new Event('pause'));
    expect(interrupted).toHaveBeenCalledOnce();
    expect(state).toHaveBeenLastCalledWith('paused');
    expect(audio.play).toHaveBeenCalledOnce();
    abort.abort();
    audio.moveTo(2);
    expect(events.ended).toHaveBeenCalledExactlyOnceWith(false);
    expect(await player.resume()).toBe(false);
  });
  it('times out a paused drain instead of hanging, then drains after resume', async () => {
    const { audio, player } = setup();
    await player.append(wav(2, 3000), true, 0, clipEvents());
    audio.moveTo(0.5);
    player.pause();
    let settled = false;
    const drained = player.drain(5_000).then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await drained).toBe(false);
    expect(await player.resume()).toBe(true);
    const again = player.drain(5_000);
    audio.moveTo(2);
    expect(await again).toBe(true);
    player.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not truncate a drain that is still playing', async () => {
    const { audio, player } = setup();
    await player.append(wav(8, 3000), true, 0, clipEvents());
    let settled = false;
    const drained = player.drain(1_000).then((value) => { settled = true; return value; });
    audio.moveTo(4);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(false);
    audio.moveTo(8);
    expect(await drained).toBe(true);
    player.dispose();
  });
});
