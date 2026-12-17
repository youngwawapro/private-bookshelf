import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContinuousAudio } from '@/services/privateBookshelf/continuousAudio';
import { emitPlaybackDiagnostic } from '@/services/privateBookshelf/playbackQuality';

vi.mock('@/services/privateBookshelf/playbackQuality', { spy: true });

class Source {
  buffer?: AudioBuffer;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn<(when: number, offset: number) => void>();
  stop = vi.fn();
}

class Context extends EventTarget {
  currentTime = 0;
  state: AudioContextState = 'running';
  destination = {};
  sources: Source[] = [];
  resume = vi.fn(async () => { this.state = 'running'; });
  createBufferSource() {
    const source = new Source();
    this.sources.push(source);
    return source;
  }
  moveTo(time: number) {
    const elapsed = time - this.currentTime;
    this.currentTime = time;
    return vi.advanceTimersByTimeAsync(Math.round(elapsed * 1000));
  }
}

const buffer = (duration: number) => ({ duration }) as AudioBuffer;
const events = () => ({ playing: vi.fn(), advance: vi.fn(), sample: vi.fn(), ended: vi.fn() });

function setup(rate = 1) {
  const context = new Context();
  const abort = new AbortController();
  const interrupted = vi.fn();
  const state = vi.fn();
  const player = new ContinuousAudio(context as unknown as AudioContext, abort.signal, rate, interrupted, state);
  return { context, abort, player, interrupted, state };
}

describe('ContinuousAudio', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(emitPlaybackDiagnostic).mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('starts adjacent sources on the audio clock and reports each mark when its audio starts', async () => {
    const { context, player, state } = setup(2);
    const first = events();
    const second = events();
    const third = events();
    player.appendBuffer(buffer(4), true, 0, first);
    player.appendBuffer(buffer(2), false, 0, second);
    player.appendBuffer(buffer(1), true, 0.3, third);
    expect(context.sources.map(source => source.start.mock.calls[0]?.[0])).toEqual([0.04, 2.04, 4.34]);
    expect(first.playing).not.toHaveBeenCalled();
    await context.moveTo(0.04);
    expect(first.playing).toHaveBeenCalledOnce();
    expect(first.playing.mock.calls[0]?.[0]()).toEqual({ position: 0, rate: 2, bufferMs: 4500 });
    expect(second.playing).not.toHaveBeenCalled();
    await context.moveTo(2.04);
    expect(first.advance).toHaveBeenCalledWith(2000);
    expect(first.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(second.playing).toHaveBeenCalledOnce();
    await context.moveTo(4.04);
    expect(second.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(third.playing).not.toHaveBeenCalled();
    await context.moveTo(4.34);
    expect(third.playing).toHaveBeenCalledOnce();
    const drained = player.drain();
    await context.moveTo(4.84);
    await drained;
    expect(third.ended).toHaveBeenCalledExactlyOnceWith(true);
    player.dispose();
    expect(state).not.toHaveBeenCalledWith('paused');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wakes the producer as soon as the remaining playable time falls below the target', async () => {
    const { context, player, abort } = setup();
    for (let index = 0; index < 4; index++) {
      await player.waitForCapacity();
      player.appendBuffer(buffer(5), false, 0, events());
    }
    const refill = vi.fn();
    const ready = player.waitForCapacity().then(refill);
    await context.moveTo(2.039);
    expect(refill).not.toHaveBeenCalled();
    await context.moveTo(2.05);
    await ready;
    expect(refill).toHaveBeenCalledOnce();
    expect(context.sources[0]?.onended).toBeTypeOf('function');
    abort.abort();
    for (const source of context.sources) {
      expect(source.stop).toHaveBeenCalledOnce();
      expect(source.disconnect).toHaveBeenCalledOnce();
    }
    await expect(player.waitForCapacity()).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reuses the decoded tail once and retains rate, gap and completion callbacks', async () => {
    const { context, player, state } = setup(2);
    const first = events();
    const second = events();
    const done = vi.fn();
    player.appendBuffer(buffer(4), true, 0, first);
    player.appendBuffer(buffer(2), false, 0.25, second);
    player.afterPlayed(done);
    const oldEnd = context.sources[0]!.onended;
    context.currentTime = 0.54;
    await vi.advanceTimersByTimeAsync(1_040);
    expect(state).toHaveBeenLastCalledWith('waiting');
    await vi.advanceTimersByTimeAsync(7_000);
    expect(emitPlaybackDiagnostic).toHaveBeenCalledExactlyOnceWith('clock_stall');
    expect(context.sources[0]?.stop).toHaveBeenCalledOnce();
    expect(context.sources[2]?.buffer).toBe(context.sources[0]?.buffer);
    expect(context.sources[2]?.start).toHaveBeenCalledWith(expect.closeTo(0.58), 1);
    expect(context.sources[3]?.start.mock.calls[0]?.[0]).toBeCloseTo(2.33);
    expect(player.info()?.position).toBe(1);
    expect(first.ended).not.toHaveBeenCalled();
    expect(second.playing).not.toHaveBeenCalled();
    oldEnd?.();
    context.currentTime = 4.34;
    window.dispatchEvent(new Event('pageshow'));
    await player.drain();
    expect(first.playing.mock.calls.map(([, , initial]) => initial)).toEqual([true, false]);
    expect(first.advance.mock.calls.map(([ms]) => ms)).toEqual([500, 1500]);
    expect(first.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(second.ended).toHaveBeenCalledExactlyOnceWith(true);
    expect(done).toHaveBeenCalledOnce();
    expect(state).not.toHaveBeenCalledWith('paused');
    player.dispose();
  });

  it('bounds retries before first sound and reports the blocked mark without advancing it', async () => {
    const { context, player } = setup();
    const first = { ...events(), mark: 'first' };
    player.appendBuffer(buffer(2), false, 0, first);
    const drained = expect(player.drain()).rejects.toMatchObject({
      code: 'audio_recovery_failed', engine: 'web_audio', mark: 'first', message: 'buffered audio stalled',
    });
    await vi.advanceTimersByTimeAsync(16_000);
    await drained;
    expect(context.sources).toHaveLength(2);
    expect(emitPlaybackDiagnostic).toHaveBeenCalledExactlyOnceWith('clock_stall');
    expect(first.playing).not.toHaveBeenCalled();
    expect(first.ended).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not resume a stalled queue after a manual pause, visibility change or stale resume', async () => {
    const { context, player, state, abort } = setup();
    player.appendBuffer(buffer(2), false, 0, events());
    await vi.advanceTimersByTimeAsync(7_999);
    player.pause();
    context.state = 'suspended';
    const ready = Promise.withResolvers<void>();
    context.resume.mockReturnValueOnce(ready.promise);
    const resumed = player.resume();
    player.pause();
    context.state = 'running';
    ready.resolve();
    expect(await resumed).toBe(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(context.sources).toHaveLength(1);
    expect(state).toHaveBeenLastCalledWith('paused');
    expect(emitPlaybackDiagnostic).not.toHaveBeenCalled();
    abort.abort();
  });

  it('keeps the audible offset and future gap through an interruption and rate change', async () => {
    const { context, player, interrupted, abort } = setup();
    const first = events();
    const second = events();
    player.appendBuffer(buffer(4), true, 0, first);
    player.appendBuffer(buffer(2), true, 0.3, second);
    await context.moveTo(1.04);
    expect(first.playing).toHaveBeenCalledOnce();
    context.state = 'interrupted';
    context.dispatchEvent(new Event('statechange'));
    expect(interrupted).toHaveBeenCalledOnce();
    const paused = vi.fn();
    const waiting = player.waitForCapacity().catch(paused);
    await vi.advanceTimersByTimeAsync(20000);
    expect(paused).not.toHaveBeenCalled();
    player.setRate(2);
    expect(await player.resume()).toBe(true);
    await waiting;
    expect(context.resume).toHaveBeenCalledOnce();
    expect(context.sources[2]?.start).toHaveBeenCalledWith(1.08, 1);
    expect(context.sources[3]?.start.mock.calls[0]?.[0]).toBeCloseTo(2.88);
    expect(context.sources[2]?.playbackRate.value).toBe(2);
    await context.moveTo(1.09);
    expect(first.playing.mock.calls.map(([, , firstStart]) => firstStart)).toEqual([true, false]);
    abort.abort();
    expect(first.ended).toHaveBeenCalledExactlyOnceWith(false);
    expect(second.playing).not.toHaveBeenCalled();
    expect(second.ended).not.toHaveBeenCalled();
  });
  it('times out a paused drain instead of hanging, then drains after resume', async () => {
    const { context, player } = setup();
    player.appendBuffer(buffer(2), false, 0, events());
    await context.moveTo(0.54);
    player.pause();
    let settled = false;
    const drained = player.drain(5_000).then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await drained).toBe(false);
    expect(await player.resume()).toBe(true);
    const again = player.drain(5_000);
    await context.moveTo(2.1);
    expect(await again).toBe(true);
    player.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not truncate a drain that is still playing', async () => {
    const { context, player } = setup();
    player.appendBuffer(buffer(8), false, 0, events());
    let settled = false;
    const drained = player.drain(1_000).then((value) => { settled = true; return value; });
    await context.moveTo(4);
    expect(settled).toBe(false);
    await context.moveTo(8.1);
    expect(await drained).toBe(true);
    player.dispose();
  });

  it('starts the paused-drain budget when pause lands mid-drain', async () => {
    const { context, player } = setup();
    player.appendBuffer(buffer(8), false, 0, events());
    let settled = false;
    const drained = player.drain(2_000).then((value) => { settled = true; return value; });
    await context.moveTo(3);
    expect(settled).toBe(false);
    player.pause();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await drained).toBe(false);
    player.dispose();
  });
});
