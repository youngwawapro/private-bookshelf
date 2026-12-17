import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BOOK_CAST_VOICE,
  PrivateBookshelfTTSClient,
  MAX_UTTERANCE_CODE_POINTS,
  splitUtterance,
} from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import {
  registerPrivateBookshelfTTSClient,
  unregisterPrivateBookshelfTTSClient,
  hasPrivateBookshelfTTSClient,
  createPrivateBookshelfTTSClient,
  registerPrivateBookshelfBookIdResolver,
  unregisterPrivateBookshelfBookIdResolver,
  resolvePrivateBookshelfBookId,
  useDefaultPrivateBookshelfTTSClient,
} from '@/services/privateBookshelf/registerTTSClient';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { loadSession, saveSession } from '@/services/privateBookshelf/session';
import { TTSController } from '@/services/tts/TTSController';
import type { TTSClient } from '@/services/tts/TTSClient';
import { ApiError, PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { ChapterEnd } from '@/services/privateBookshelf/chapterAudioPlayer';
import { getRunningPcmContext } from '@/services/privateBookshelf/pcmStream';
import * as qualityDiagnostics from '@/services/privateBookshelf/playbackQuality';
import type { QualityBatch } from '@/services/privateBookshelf/qualityTypes';
import type { BookCastPlan, BookCastPlanInput, SpeechPlanInput, Voice } from '@/services/privateBookshelf/types';

vi.mock('@/services/privateBookshelf/pcmStream', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/privateBookshelf/pcmStream')>(),
  getRunningPcmContext: vi.fn(),
}));

const voices: Voice[] = [
  { id: 'zh-female-1', label: '女声', language: 'zh-CN', gender: 'female', provider: 'mock', formats: ['audio/x-wav'], enabled: true },
  { id: 'zh-male-1', label: '男声', language: 'zh-CN', gender: 'male', provider: 'mock', formats: ['audio/x-wav'], enabled: true },
];

function wavBytes(seconds = 0): ArrayBuffer {
  const length = seconds * 48_000;
  const buffer = new ArrayBuffer(44 + length);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + length, true);
  ascii(8, 'WAVE'); ascii(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true); view.setUint32(28, 48000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, length, true);
  if (length) new Uint8Array(buffer, 44).fill(4);
  return buffer;
}

/** Controllable HTMLAudioElement stand-in with the events the client uses. */
class FakeAudio extends EventTarget {
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onplaying: (() => void) | null = null;
  onpause: (() => void) | null = null;
  src = '';
  currentTime = 0;
  paused = false;
  ended = false;
  play = vi.fn(async () => { this.startPlaying(); });
  startPlaying() {
    this.paused = false;
    this.ended = false;
    this.onplaying?.();
    this.dispatchEvent(new Event('playing'));
  }
  pause = vi.fn(() => { this.paused = true; });
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
  load() { this.currentTime = 0; this.ended = false; }
  finish(notify = true) {
    this.ended = true;
    if (notify) {
      this.onended?.();
      this.dispatchEvent(new Event('ended'));
    }
  }
  fail() { this.onerror?.(); }
}

class FakeBufferSource {
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  start = vi.fn<(when: number, offset: number) => void>();
  stop = vi.fn();
  connect = vi.fn();
  disconnect = vi.fn();
}

function mockBufferedContext() {
  const sources: FakeBufferSource[] = [];
  const context = {
    currentTime: 0,
    state: 'running',
    destination: {},
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    decodeAudioData: vi.fn<(bytes: ArrayBuffer) => Promise<{ duration: number }>>().mockResolvedValue({ duration: 4 }),
    createBufferSource: () => {
      const source = new FakeBufferSource();
      sources.push(source);
      return source;
    },
  };
  vi.mocked(getRunningPcmContext).mockResolvedValue(context as unknown as AudioContext);
  return { context, sources };
}

describe('PrivateBookshelf speech authentication', () => {
  it('renews an expiring login once before submitting concurrent speech requests', async () => {
    let session = { accessToken: 'old', refreshToken: 'refresh', accessExpiresAt: Date.now() - 1 };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/refresh')) {
        return Response.json({ access_token: 'new', refresh_token: 'rotated', access_expires_in_ms: 60000 });
      }
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer new');
      return new Response(new Uint8Array([0]), { headers: { 'content-type': 'audio/wav' } });
    });
    const api = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' }, session: () => session,
      onSessionRefreshed: (next) => { session = { ...next, accessExpiresAt: next.accessExpiresAt ?? 0 }; },
      fetchImpl,
    });
    const speech = { text: '读一句。', voiceId: 'zh-female-1', bookId: 'book-test' };
    await Promise.all([api.speak(speech), api.speak(speech)]);
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/auth/refresh', '/api/tts/speak', '/api/tts/speak',
    ]);
  });

  it('does not send speech again when the POST receives a 401', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    const api = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' },
      session: () => ({ accessToken: 'old', refreshToken: 'refresh' }), fetchImpl,
    });
    await expect(api.speak({ text: '读一句。', voiceId: 'zh-female-1', bookId: 'book-test' }))
      .rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('routes reading-plan administration and never resends a paid audition after 401', async () => {
    const fetchImpl = vi.fn<(url: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ plan_revision_id: 'plan-a' }))
      .mockResolvedValueOnce(new Response('wav', { headers: { 'content-type': 'audio/wav' } }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const api = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' },
      session: () => ({ accessToken: 'old', refreshToken: 'refresh' }), fetchImpl,
    });
    await expect(api.readingPlanAdmin('test/book', '/diff', {}, { chapter: '2' })).resolves.toEqual({ plan_revision_id: 'plan-a' });
    const body = { chapter_ordinal: 2, start: 0, end: 2 };
    const signal = new AbortController().signal;
    expect((await api.readingPlanAudition('test/book', body, signal)).type).toBe('audio/wav');
    await expect(api.readingPlanAudition('test/book', body, signal)).rejects.toMatchObject({ status: 401 });
    const [diff, ...auditions] = fetchImpl.mock.calls;
    expect(new URL(String(diff?.[0])).pathname + new URL(String(diff?.[0])).search)
      .toBe('/api/admin/tts/books/test%2Fbook/reading-plan/diff?chapter=2');
    expect(auditions).toHaveLength(2);
    for (const [url, init] of auditions) {
      expect(new URL(String(url)).pathname).toBe('/api/admin/tts/books/test%2Fbook/reading-plan/audition');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal, body: JSON.stringify(body) });
    }
  });

  it('accepts cast plan callers with or without a playback UUID', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({}));
    const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example.org' }, session: () => null, fetchImpl });
    const range = { content_version: 1, chapter_ordinal: 1, source: 'text' as const, start: 0, end: 2 };
    const signal = new AbortController().signal;
    const playbackId = crypto.randomUUID();

    await api.planBookCast('book-1', range, signal);
    await api.planBookCast('book-1', { ...range, playback_id: playbackId, cast_revision_id: 'cast-a' }, signal);

    expect(fetchImpl.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.method, JSON.parse(String(init?.body))]))
      .toEqual([
        ['/api/books/book-1/book-cast/plan', 'POST', range],
        ['/api/books/book-1/book-cast/plan', 'POST', { ...range, playback_id: playbackId, cast_revision_id: 'cast-a' }],
      ]);
  });
});

describe('PrivateBookshelfTTSClient', () => {
  let api: { capabilities: ReturnType<typeof vi.fn>; voices: ReturnType<typeof vi.fn>; speak: ReturnType<typeof vi.fn> };
  let fakeAudio: FakeAudio;
  let createAudio: (url: string) => HTMLAudioElement;

  beforeEach(() => {
    localStorage.clear();
    api = {
      capabilities: vi.fn().mockResolvedValue({ capabilities: {} }),
      voices: vi.fn().mockResolvedValue(voices),
      speak: vi.fn(async (...[, onDispatch]: Parameters<PrivateBookshelfApi['speak']>) => {
        onDispatch?.();
        return { audio: wavBytes(), contentType: 'audio/x-wav' };
      }),
    };
    fakeAudio = new FakeAudio();
    createAudio = vi.fn(() => fakeAudio as unknown as HTMLAudioElement);
    vi.spyOn(window.URL, 'createObjectURL').mockReturnValue('blob:pbs-test');
    vi.spyOn(window.URL, 'revokeObjectURL').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.mocked(getRunningPcmContext).mockReset().mockResolvedValue(undefined);
    unregisterPrivateBookshelfTTSClient();
    unregisterPrivateBookshelfBookIdResolver();
    localStorage.clear();
  });

  const makeClient = (bookId?: string) => new PrivateBookshelfTTSClient(
    api as unknown as PrivateBookshelfApi,
    { bookId, createAudio },
  );

  it('ignores unconsumed warm-up audio and attaches failed delivery IDs to interruptions', async () => {
    const reportPlaybackQuality = vi.fn<(book: string, batch: QualityBatch) => Promise<void>>(async () => {});
    api.capabilities.mockResolvedValue({ capabilities: { playback_quality_v1: true } });
    const client = new PrivateBookshelfTTSClient({ ...api, reportPlaybackQuality } as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', contentVersion: 'v1:hash', createAudio,
    });
    await client.init();
    const signal = new AbortController().signal;
    await client.speak('预取。', signal, true).next();
    expect(reportPlaybackQuality).not.toHaveBeenCalled();
    client.beginQuality(2);
    const error = new ApiError(503, 'synthesis failed', 'capacity');
    error.deliveryId = crypto.randomUUID();
    api.speak.mockRejectedValueOnce(error);
    const result = await client.speak('实际消费。', signal).next();
    expect(result.value).toMatchObject({ code: 'error' });
    expect(api.speak).toHaveBeenCalledTimes(2);
    expect(createAudio).not.toHaveBeenCalled();
    expect(reportPlaybackQuality).toHaveBeenCalledOnce();
    const batch = reportPlaybackQuality.mock.calls[0]?.[1];
    expect(batch).toMatchObject({ state: 'error', chapter_ordinal: 2, played_ms: 0, hits: 0, misses: 0 });
    expect(batch?.events).toEqual([
      expect.objectContaining({ kind: 'start' }),
      expect.objectContaining({ kind: 'interruption', reason: 'capacity', delivery_id: error.deliveryId }),
    ]);
    await client.shutdown();
  });

  it('keeps telemetry dormant when the capability is absent', async () => {
    const reportPlaybackQuality = vi.fn();
    const client = new PrivateBookshelfTTSClient({ ...api, reportPlaybackQuality } as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', contentVersion: 'v1:hash', createAudio, qualityIntent: { chapter: 1, at: performance.now() },
    });
    await client.init();
    client.beginQuality(1);
    const result = client.speak('正常播放。', new AbortController().signal).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
    fakeAudio.finish();
    await expect(result).resolves.toMatchObject({ value: { code: 'end' } });
    await client.shutdown();
    expect(reportPlaybackQuality).not.toHaveBeenCalled();
  });

  it('initializes from the server voice catalog and picks a zh voice', async () => {
    const client = makeClient();
    expect(await client.init()).toBe(true);
    expect(client.getVoiceId()).toBe('zh-female-1');
    expect((await client.getAllVoices()).map((v) => v.id)).toEqual(['zh-female-1', 'zh-male-1']);
    expect((await client.getVoices('zh')).flatMap((g) => g.voices.map((v) => v.id)))
      .toEqual(['zh-female-1', 'zh-male-1']);
  });

  it('keeps the saved single voice through controller initialization when cast is ready', async () => {
    const bookCast = vi.fn().mockResolvedValue({ ready: true });
    const onVoiceChanged = vi.fn();
    const client = new PrivateBookshelfTTSClient({ ...api, bookCast } as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', contentVersion: 'v1:hash', enableBookCast: true,
      initialVoiceId: 'zh-male-1', onVoiceChanged,
    });
    registerPrivateBookshelfTTSClient(async () => client);
    const controller = new TTSController(null, {} as never);
    try {
      await controller.init();
      await controller.setLang('en');
      await controller.setRate(1.5);
      expect(controller.getVoiceId()).toBe('zh-male-1');
      expect((await client.getAllVoices()).map((voice) => voice.id)).toContain(BOOK_CAST_VOICE);
      await controller.stop();
      expect(onVoiceChanged).not.toHaveBeenCalled();
    } finally {
      controller.detachView();
      await controller.shutdown();
    }
  });

  it('keeps the saved cast choice until the book makes it available again', async () => {
    const bookCast = vi.fn().mockResolvedValueOnce({ ready: false }).mockResolvedValueOnce({ ready: true });
    const onVoiceChanged = vi.fn();
    const onCastStatus = vi.fn();
    const client = new PrivateBookshelfTTSClient({ ...api, bookCast } as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', contentVersion: 'v1:hash', enableBookCast: true,
      initialVoiceId: BOOK_CAST_VOICE, onVoiceChanged, onCastStatus,
    });

    expect(await client.init()).toBe(true);
    expect(client.getVoiceId()).toBe('zh-female-1');
    expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('重新选择音色'));
    await client.setVoice(BOOK_CAST_VOICE);
    expect(client.getVoiceId()).toBe('zh-female-1');
    await client.shutdown();

    expect(await client.init()).toBe(true);
    expect(client.usesBookCast()).toBe(true);
    expect(onCastStatus).toHaveBeenLastCalledWith('');
    expect(onVoiceChanged).not.toHaveBeenCalled();
  });

  it.each(['missing', 'disabled'])('lets the reader adopt the active default for a %s saved voice', async (availability) => {
    const onVoiceChanged = vi.fn();
    const onCastStatus = vi.fn();
    const initialVoiceId = 'zh-male-1';
    const catalog = [voices[0]!];
    if (availability === 'disabled') catalog.push({ ...voices[1]!, enabled: false });
    api.voices.mockResolvedValue(catalog);
    const client = new PrivateBookshelfTTSClient(api as unknown as PrivateBookshelfApi, {
      createAudio, initialVoiceId, onVoiceChanged, onCastStatus,
    });

    expect(await client.init()).toBe(true);
    const pending = client.speak('试读。', new AbortController().signal).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
    expect(api.speak).toHaveBeenCalledWith(expect.objectContaining({ voiceId: 'zh-female-1' }));
    expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('重新选择音色'));
    await client.setVoice(initialVoiceId);
    expect(onVoiceChanged).not.toHaveBeenCalled();

    const selected = client.setVoice('zh-female-1');
    expect(onVoiceChanged).toHaveBeenCalledExactlyOnceWith('zh-female-1');
    await selected;
    await client.setVoice('zh-female-1');
    expect(onVoiceChanged).toHaveBeenCalledOnce();
    expect(onCastStatus).toHaveBeenLastCalledWith('');
    expect(fakeAudio.pause).not.toHaveBeenCalled();
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');

    api.voices.mockResolvedValue(voices);
    expect(await client.init()).toBe(true);
    expect(client.getVoiceId()).toBe('zh-female-1');
  });

  it('saves an explicit change once and ignores selections after switching books', async () => {
    const session = new AbortController();
    const onVoiceChanged = vi.fn();
    const client = new PrivateBookshelfTTSClient(api as unknown as PrivateBookshelfApi, {
      initialVoiceId: 'zh-female-1', onVoiceChanged, sessionSignal: session.signal,
    });
    expect(await client.init()).toBe(true);
    await client.setVoice('zh-female-1');
    expect(onVoiceChanged).not.toHaveBeenCalled();
    const selected = client.setVoice('zh-male-1');
    expect(onVoiceChanged).toHaveBeenCalledExactlyOnceWith('zh-male-1');
    await selected;
    session.abort();
    await client.setVoice('zh-female-1');
    expect(client.getVoiceId()).toBe('zh-male-1');
    expect(onVoiceChanged).toHaveBeenCalledOnce();
  });

  it('fails init when every catalog voice is disabled', async () => {
    api.voices.mockResolvedValue([{ ...voices[0]!, enabled: false }]);
    const client = makeClient();
    expect(await client.init()).toBe(false);
    expect(client.getVoiceId()).toBe('');
    expect(await client.getAllVoices()).toEqual([]);
  });

  it('sends book_id and yields end only after playback finishes', async () => {
    const client = makeClient('book-1');
    await client.init();
    const iter = client.speak('<speak>你好 <mark name="m1"/>世界</speak>', new AbortController().signal);
    const pending = iter.next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(1));
    expect(api.speak).toHaveBeenCalledWith(expect.objectContaining({
      text: '你好 世界', voiceId: 'zh-female-1', bookId: 'book-1',
    }));
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');
    expect(createAudio).toHaveBeenCalledTimes(1);
  });

  it('preloads without creating an Audio element, then reuses the cached result', async () => {
    const client = makeClient();
    await client.init();
    const ssml = '<speak>预取一句</speak>';
    const codes: string[] = [];
    for await (const event of client.speak(ssml, new AbortController().signal, true)) codes.push(event.code);
    expect(codes).toEqual(['end']);
    expect(createAudio).not.toHaveBeenCalled();
    expect(api.speak).toHaveBeenCalledTimes(1);
    // A real speak of the same SSML reuses the prefetched bytes.
    const iter = client.speak(ssml, new AbortController().signal);
    const pending = iter.next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(1));
    expect(api.speak).toHaveBeenCalledTimes(1);
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');
  });

  it.each(['advance', 'jump'] as const)('starts one same-chapter request on playing and reuses it on %s', async (action) => {
    const client = makeClient('book-1');
    await client.init();
    const firstPlay = Promise.withResolvers<void>();
    const secondAudio = Promise.withResolvers<{ audio: ArrayBuffer; contentType: string }>();
    fakeAudio.play.mockReturnValueOnce(firstPlay.promise);
    api.speak.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/x-wav' })
      .mockImplementationOnce((_options, onDispatch) => { onDispatch(); return secondAudio.promise; });
    const firstSignal = new AbortController();
    const first = client.speakWithLookahead('<speak>标题</speak>', firstSignal.signal, '<speak>第一段。</speak>', 1).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
    expect(api.speak).toHaveBeenCalledOnce();
    firstPlay.resolve();
    await Promise.resolve();
    expect(api.speak).toHaveBeenCalledOnce();
    fakeAudio.startPlaying();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledTimes(2));
    expect(api.speak.mock.lastCall?.[0].text).toBe('第一段。');
    expect(createAudio).toHaveBeenCalledOnce();
    if (action === 'advance') fakeAudio.finish();
    firstSignal.abort();
    await client.stop(true, action === 'advance');
    expect((await first).value?.code).toBe('end');
    const second = client.speakWithLookahead('<speak>第一段。</speak>', new AbortController().signal, '<speak>第二段。</speak>', 1).next();
    expect(api.speak).toHaveBeenCalledTimes(2);
    expect(api.speak.mock.lastCall?.[0].signal.aborted).toBe(false);
    secondAudio.resolve({ audio: wavBytes(), contentType: 'audio/x-wav' });
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledTimes(3));
    expect(fakeAudio.play).toHaveBeenCalledTimes(2);
    expect(api.speak.mock.lastCall?.[0].text).toBe('第二段。');
    fakeAudio.finish();
    expect((await second).value?.code).toBe('end');
    await client.shutdown();
  });

  it('sends Qwen only original UTF-16 anchors and keeps one same-chapter lookahead', async () => {
    const firstText = '甲'.repeat(239) + '𠀀乙。';
    const secondText = '正文。';
    const text = `${firstText}\n\n${secondText}`;
    const doc = new DOMParser().parseFromString(`<p>${firstText}</p><p>${secondText}</p>`, 'text/html');
    const marks = [...doc.querySelectorAll('p')].map((element, index) => {
      const range = doc.createRange();
      range.selectNodeContents(element);
      return { chapter: 3, mark: String(index), range };
    });
    const post = vi.fn((_body: Record<string, unknown>) => new Response(wavBytes()));
    const chapterRequest = vi.fn(() => Response.json({ chapter: { ordinal: 3, title: '第三章', text } }));
    const anchoredApi = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' }, session: () => ({ accessToken: 'test', refreshToken: 'test-refresh' }),
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/capabilities') return Response.json({ capabilities: { anchor_speech: true } });
        if (url.pathname === '/api/voices') return Response.json({ voices: [{ ...voices[0], provider: 'qwen' }] });
        if (url.pathname === '/api/books/book-1/chapters/3') {
          expect(url.searchParams.get('content_version')).toBe('v1:test');
          return chapterRequest();
        }
        expect(url.pathname).toBe('/api/tts/speak');
        return post(JSON.parse(String(init?.body)));
      },
    });
    const client = new PrivateBookshelfTTSClient(anchoredApi, { bookId: 'book-1', contentVersion: 'v1:test', createAudio });
    expect(await client.init()).toBe(true);
    expect(client.usesSpeechAnchor()).toBe(true);
    const signal = new AbortController().signal;
    const onMark = vi.fn();
    const playStarted = Promise.withResolvers<void>();
    fakeAudio.play.mockReturnValueOnce(playStarted.promise);
    const first = client.speakAnchored([marks[0]!], signal, onMark, async () => marks[1]).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
    expect(post).toHaveBeenCalledOnce();
    playStarted.resolve();
    fakeAudio.startPlaying();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(onMark.mock.calls).toEqual([['0']]);
    fakeAudio.finish();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    fakeAudio.finish();
    expect((await first).value).toEqual({ code: 'end' });
    await client.stop(true, true);

    const nextChapter = vi.fn(async () => ({ ...marks[0]!, chapter: 4 }));
    const last = client.speakAnchored([marks[1]!], signal, onMark, nextChapter).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(3));
    expect(nextChapter).not.toHaveBeenCalled();
    fakeAudio.finish();
    expect((await last).value).toEqual({ code: 'end' });
    expect(chapterRequest).toHaveBeenCalledOnce();
    const base = { book_id: 'book-1', content_version: 'v1:test', voice_id: 'zh-female-1', rate: 1, chapter_ordinal: 3, source: 'text' };
    expect(post.mock.calls.map(([body]) => body)).toEqual([
      { ...base, start: 0, end: 239 },
      { ...base, start: 239, end: firstText.length },
      { ...base, start: firstText.length + 2, end: text.length },
    ]);
    expect(onMark.mock.calls).toEqual([['0'], ['1']]);
    await client.shutdown();
  });

  it('surfaces unaligned chapter text and range-less selections without sending speech', async () => {
    const chapter = vi.fn().mockResolvedValue({ ordinal: 2, title: '第二章', text: '服务端正文。' });
    const onCastStatus = vi.fn();
    const client = new PrivateBookshelfTTSClient({
      ...api, chapter, capabilities: async () => ({ capabilities: { anchor_speech: true } }),
    } as unknown as PrivateBookshelfApi, { bookId: 'book-1', contentVersion: 'v1:test', createAudio, onCastStatus });
    const doc = new DOMParser().parseFromString('<p>客户端正文。</p>', 'text/html');
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector('p')!);
    expect(await client.init()).toBe(true);
    const signal = new AbortController().signal;
    expect((await client.speakAnchored([{ chapter: 2, mark: '0', range }], signal, vi.fn()).next()).value)
      .toMatchObject({ code: 'error', message: expect.stringContaining('无法核对') });

    const view = {
      tts: null,
      book: { sections: [{ id: 'OPS/chapter-2.xhtml', createDocument: async () => doc }] },
      language: { isCJK: true },
      renderer: { primaryIndex: 0, getContents: () => [{ index: 0, doc }] },
    };
    const controller = new TTSController(null, view as never);
    registerPrivateBookshelfTTSClient(async () => client);
    try {
      await controller.init();
      const cleanedUp = vi.fn();
      await controller.speak('<speak><mark name="-1"/>选中的文字</speak>', true, cleanedUp);
      await vi.waitFor(() => expect(cleanedUp).toHaveBeenCalledOnce());
      expect(controller.state).toBe('stopped');
      expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('从正文起播'));
      expect(chapter).toHaveBeenCalledOnce();
      expect(api.speak).not.toHaveBeenCalled();
    } finally {
      await controller.shutdown();
    }
  });

  it('keeps a speculative failure until its block is due without synthesizing it again', async () => {
    const onStatus = vi.fn();
    const client = new PrivateBookshelfTTSClient(api as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', createAudio, onCastStatus: onStatus,
    });
    await client.init();
    api.speak.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/x-wav' })
      .mockImplementationOnce(async (_options, onDispatch) => { onDispatch(); throw new ApiError(429, 'quota exceeded', 'quota'); });
    const signal = new AbortController().signal;
    const first = client.speakWithLookahead('已开始。', signal, '下一句。').next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledTimes(2));
    fakeAudio.finish();
    expect((await first).value?.code).toBe('end');
    expect(onStatus.mock.calls.every(([message]) => message === '')).toBe(true);
    await client.stop(true, true);

    const error = (await client.speakWithLookahead('下一句。', signal, '第三句。').next()).value;
    expect(error).toEqual({ code: 'error', message: '朗读额度已用完。请等待额度恢复，或联系管理员。' });
    expect(onStatus).toHaveBeenLastCalledWith(error.message);
    expect(api.speak).toHaveBeenCalledTimes(2);
    expect(fakeAudio.play).toHaveBeenCalledOnce();
  });

  it.each(['stop', 'jump', 'voice', 'session', 'failure'] as const)('aborts pending lookahead on %s and ignores late audio', async (reason) => {
    const session = new AbortController();
    const client = new PrivateBookshelfTTSClient(api as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', sessionSignal: session.signal, createAudio,
    });
    await client.init();
    const deferred = Promise.withResolvers<{ audio: ArrayBuffer; contentType: string }>();
    api.speak.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/x-wav' })
      .mockReturnValueOnce(deferred.promise);
    const pending = client.speakWithLookahead('正在播放。', new AbortController().signal, '还未播放。').next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledTimes(2));
    const prefetchSignal = api.speak.mock.lastCall?.[0].signal as AbortSignal;
    if (reason === 'stop') await client.stop();
    if (reason === 'jump') await client.stop(true);
    if (reason === 'voice') await client.setVoice('zh-male-1');
    if (reason === 'session') session.abort();
    if (reason === 'failure') fakeAudio.fail();
    expect((await pending).value?.code).toBe(reason === 'failure' ? 'error' : 'end');
    expect(prefetchSignal.aborted).toBe(true);
    deferred.resolve({ audio: wavBytes(), contentType: 'audio/x-wav' });
    await Promise.resolve();
    expect(createAudio).toHaveBeenCalledOnce();
    expect(api.speak).toHaveBeenCalledTimes(2);
  });

  it('fills the slot with the next transport chunk before looking at the next block', async () => {
    api.voices.mockResolvedValue([{ ...voices[0]!, max_text_codepoints: 2 }]);
    const client = makeClient();
    await client.init();
    const pending = client.speakWithLookahead('甲乙丙丁', new AbortController().signal, '下段').next();
    await vi.waitFor(() => expect(api.speak.mock.calls.map(([request]) => request.text)).toEqual(['甲乙', '丙丁']));
    expect(fakeAudio.play).toHaveBeenCalledOnce();
    fakeAudio.finish();
    await vi.waitFor(() => expect(api.speak.mock.calls.map(([request]) => request.text)).toEqual(['甲乙', '丙丁', '下段']));
    expect(fakeAudio.play).toHaveBeenCalledTimes(2);
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');
    await client.shutdown();
  });

  it('only accepts voice ids from the server catalog', async () => {
    const client = makeClient();
    await client.init();
    await client.setVoice('internal-provider-voice-name');
    expect(client.getVoiceId()).toBe('zh-female-1');
    await client.setVoice('zh-male-1');
    expect(client.getVoiceId()).toBe('zh-male-1');
  });

  it('pause / resume / stop control the current audio element', async () => {
    const client = makeClient();
    await client.init();
    void client.speak('<speak>播放中</speak>', new AbortController().signal).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(1));
    expect(await client.pause()).toBe(true);
    expect(fakeAudio.pause).toHaveBeenCalled();
    expect(await client.resume()).toBe(true);
    await client.stop();
    expect(await client.pause()).toBe(false);
  });

  it('keeps speech paused during synthesis and plays the prepared audio on resume', async () => {
    const ready = Promise.withResolvers<void>();
    api.speak.mockImplementationOnce(async () => {
      await ready.promise;
      return { audio: wavBytes(), contentType: 'audio/x-wav' };
    });
    const client = makeClient();
    await client.init();
    const pending = client.speak('准备中暂停。', new AbortController().signal).next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledOnce());
    expect(await client.pause()).toBe(true);
    ready.resolve();
    await vi.waitFor(() => expect(createAudio).toHaveBeenCalledOnce());
    expect(fakeAudio.play).not.toHaveBeenCalled();
    expect(await client.resume()).toBe(true);
    expect(fakeAudio.play).toHaveBeenCalledOnce();
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');
    // Resume replays the prepared audio; it never re-synthesizes (no double billing).
    expect(api.speak).toHaveBeenCalledOnce();
  });

  it('sounds prepared speech when resumed before synthesis finishes', async () => {
    const ready = Promise.withResolvers<void>();
    api.speak.mockImplementationOnce(async () => {
      await ready.promise;
      return { audio: wavBytes(), contentType: 'audio/x-wav' };
    });
    const client = makeClient();
    await client.init();
    const pending = client.speak('准备中恢复。', new AbortController().signal).next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledOnce());
    expect(await client.pause()).toBe(true);
    expect(await client.resume()).toBe(true);
    ready.resolve();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');
    expect(api.speak).toHaveBeenCalledOnce();
  });

  it('surfaces a synthesis error that lands while paused during preparation', async () => {
    const ready = Promise.withResolvers<void>();
    api.speak.mockImplementationOnce(async () => {
      await ready.promise;
      throw new Error('synthesis failed');
    });
    const client = makeClient();
    await client.init();
    const pending = client.speak('准备中出错。', new AbortController().signal).next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledOnce());
    expect(await client.pause()).toBe(true);
    ready.resolve();
    expect((await pending).value?.code).toBe('error');
    expect(api.speak).toHaveBeenCalledOnce();
    expect(await client.pause()).toBe(false);
  });

  it('never sounds the previous book after a switch stops preparation-paused speech', async () => {
    const ready = Promise.withResolvers<void>();
    api.speak.mockImplementationOnce(async () => {
      await ready.promise;
      return { audio: wavBytes(), contentType: 'audio/x-wav' };
    });
    const client = makeClient('book-1');
    await client.init();
    const pending = client.speak('旧书准备中。', new AbortController().signal).next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledOnce());
    expect(await client.pause()).toBe(true);
    // Switching books stops speech on the old client first.
    await client.stop();
    ready.resolve();
    await pending;
    expect(fakeAudio.play).not.toHaveBeenCalled();
    // A stray resume after the switch must not resurrect the old book's audio.
    expect(await client.resume()).toBe(false);
    expect(fakeAudio.play).not.toHaveBeenCalled();
    // The new book/chapter takes over cleanly and sounds immediately.
    const next = client.speak('新书第一句。', new AbortController().signal).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
    fakeAudio.finish();
    expect((await next).value?.code).toBe('end');
  });

  it('a long preparation pause does not block the next chapter from taking over', async () => {
    const ready = Promise.withResolvers<void>();
    api.speak.mockImplementationOnce(async () => {
      await ready.promise;
      return { audio: wavBytes(), contentType: 'audio/x-wav' };
    });
    const client = makeClient('book-1');
    await client.init();
    const pending = client.speak('长暂停准备中。', new AbortController().signal).next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledOnce());
    expect(await client.pause()).toBe(true);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
    try {
      ready.resolve();
      await vi.waitFor(() => expect(createAudio).toHaveBeenCalledOnce());
      expect(fakeAudio.play).not.toHaveBeenCalled();
      // Abandon the long-paused sentence; the next chapter must sound at once,
      // unaffected by the stale pause intent.
      await client.stop();
      await pending;
      const next = client.speak('新章第一句。', new AbortController().signal).next();
      await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
      fakeAudio.finish();
      expect((await next).value?.code).toBe('end');
    } finally {
      clock.mockRestore();
    }
  });

  it('plays the same response through WebAudio when the media element is blocked', async () => {
    const { context, sources } = mockBufferedContext();
    const bytes = wavBytes();
    api.speak.mockResolvedValue({ audio: bytes, contentType: 'audio/wav', localRate: true });
    fakeAudio.play.mockRejectedValue(new DOMException('gesture required', 'NotAllowedError'));
    const onAudioStarted = vi.fn();
    const client = new PrivateBookshelfTTSClient(api as unknown as PrivateBookshelfApi, { createAudio, onAudioStarted });
    await client.init();
    await client.setRate(1.5);
    const completed = vi.fn();
    const pending = client.speak('播放中。', new AbortController().signal).next().then(completed);
    await vi.waitFor(() => expect(sources[0]?.start).toHaveBeenCalledWith(0, 0));
    const decoded = context.decodeAudioData.mock.calls[0]![0];
    expect(decoded).toEqual(bytes);
    expect(decoded).not.toBe(bytes);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:pbs-test');
    expect(onAudioStarted).toHaveBeenCalledOnce();
    expect(sources[0]?.playbackRate.value).toBe(1.5);
    expect(completed).not.toHaveBeenCalled();

    context.currentTime = 0.5;
    expect(await client.pause()).toBe(true);
    expect(sources[0]?.stop).toHaveBeenCalledOnce();
    expect(sources[0]?.onended).toBeNull();
    context.currentTime = 2;
    expect(await client.resume()).toBe(true);
    expect(sources[1]?.start).toHaveBeenCalledWith(2, 0.75);
    expect(sources[1]?.playbackRate.value).toBe(1.5);
    expect(completed).not.toHaveBeenCalled();
    sources[1]?.onended?.();
    await pending;
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ value: { code: 'end' } }));
    expect(onAudioStarted).toHaveBeenCalledOnce();
    expect(api.speak).toHaveBeenCalledOnce();
  });

  it.each(['decoding', 'playing'] as const)('cancels blocked-media fallback while %s', async (stage) => {
    const { context, sources } = mockBufferedContext();
    const decoded = Promise.withResolvers<{ duration: number }>();
    if (stage === 'decoding') context.decodeAudioData.mockReturnValueOnce(decoded.promise);
    fakeAudio.play.mockRejectedValue(new DOMException('gesture required', 'NotAllowedError'));
    const client = makeClient();
    await client.init();
    const pending = client.speak('取消。', new AbortController().signal).next();
    await vi.waitFor(() => expect(context.decodeAudioData).toHaveBeenCalledOnce());
    if (stage === 'playing') await vi.waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
    await client.stop();
    expect((await pending).value?.code).toBe('end');
    decoded.resolve({ duration: 4 });
    await Promise.resolve();
    if (stage === 'decoding') expect(sources).toHaveLength(0);
    else {
      expect(sources[0]?.stop).toHaveBeenCalledOnce();
      expect(sources[0]?.onended).toBeNull();
    }
    expect(await client.resume()).toBe(false);
    expect(api.speak).toHaveBeenCalledOnce();
  });

  it('surfaces media errors other than autoplay denial without a fallback', async () => {
    fakeAudio.play.mockRejectedValue(new DOMException('invalid audio format', 'NotSupportedError'));
    const client = makeClient();
    await client.init();
    const result = await client.speak('播放失败。', new AbortController().signal).next();
    expect(result.value?.code).toBe('error');
    expect(getRunningPcmContext).not.toHaveBeenCalled();
    expect(api.speak).toHaveBeenCalledOnce();
  });

  it('reports capabilities and aborts cleanly', async () => {
    const client = makeClient();
    await client.init();
    expect(client.getCapabilities().wordBoundaries).toBe(false);
    expect(client.getGranularities()).toEqual(['sentence']);
    const controller = new AbortController();
    const iter = client.speak('<speak>取消</speak>', controller.signal);
    const pending = iter.next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(1));
    controller.abort();
    expect((await pending).value?.code).toBe('end');
  });

  it('stops the active audio and prevents more speech when the Reader session is cancelled', async () => {
    const session = new AbortController();
    const client = new PrivateBookshelfTTSClient(api as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', contentVersion: 'a'.repeat(64), sessionSignal: session.signal, createAudio,
    });
    await client.init();
    const playback = new AbortController().signal;
    const pending = client.speak('<speak>旧正文</speak>', playback).next();
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());

    session.abort();

    expect((await pending).value?.code).toBe('end');
    expect(fakeAudio.pause).toHaveBeenCalled();
    expect(fakeAudio.src).toBe('');
    expect((await client.speak('<speak>下一句</speak>', playback).next()).value?.code).toBe('end');
    expect(api.speak).toHaveBeenCalledOnce();
  });

  it('uses the common transport limit advertised by a managed voice group', async () => {
    api.voices.mockResolvedValue([{ ...voices[0]!, id: 'group/story', provider: 'group', kind: 'group', max_text_codepoints: 240 }]);
    const client = makeClient('book-1');
    await client.init();
    const text = '雨'.repeat(240) + '风'.repeat(240) + '雪'.repeat(10);
    for await (const event of client.speak(`<speak>${text}</speak>`, new AbortController().signal, true)) {
      expect(event.code).toBe('end');
    }
    const requests = api.speak.mock.calls.map(([request]) => request as { text: string; voiceId: string });
    expect(requests.map((request) => request.text.length)).toEqual([240, 240, 10]);
    expect(requests.every((request) => request.voiceId === 'group/story')).toBe(true);
  });

  async function makePlannedSingle(text = '甲。乙。丙。', title = '', reportQuality?: PrivateBookshelfApi['reportPlaybackQuality']) {
    const planSpeech = vi.fn(async (_bookId: string, request: SpeechPlanInput) => ({
      content_version: request.content_version, chapter_ordinal: request.chapter_ordinal, source: request.source,
      plan_revision_id: request.plan_revision_id ?? `plan-${request.chapter_ordinal}`,
      parts: [{ start: request.start, end: request.end }], next_offset: null as number | null,
    }));
    api.capabilities.mockResolvedValue({ capabilities: { anchor_speech: true, reading_plan_v1: true, playback_quality_v1: !!reportQuality } });
    const chapter = vi.fn(async (_bookId: string, ordinal: number) => ({ ordinal, title, text }));
    const onCastStatus = vi.fn();
    const client = new PrivateBookshelfTTSClient({ ...api, planSpeech, chapter } as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', contentVersion: 'v1:hash', createAudio, onCastStatus, reportQuality,
    });
    expect(await client.init()).toBe(true);
    const doc = new DOMParser().parseFromString('<p></p>', 'text/html');
    doc.querySelector('p')!.textContent = text;
    function mark(start: number, end: number, ordinal = 1) {
      const range = doc.createRange();
      const text = doc.querySelector('p')!.firstChild!;
      range.setStart(text, start);
      range.setEnd(text, end);
      return { chapter: ordinal, mark: `s${start}`, range };
    }
    return { client, planSpeech, mark, onCastStatus };
  }

  it('plays only planned ranges and reuses one buffered clip across a natural handover', async () => {
    const { client, planSpeech, mark } = await makePlannedSingle();
    const signal = new AbortController().signal;
    const onMark = vi.fn();
    planSpeech.mockImplementationOnce(async (_id, input) => ({
      content_version: input.content_version, chapter_ordinal: 1, source: 'text', plan_revision_id: 'plan-1',
      parts: [{ start: 0, end: 2 }], next_offset: 2,
    }));
    const first = client.speakAnchored([mark(0, 4)], signal, onMark, async () => mark(4, 6)).next();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledTimes(2));
    const id = planSpeech.mock.calls[0]![1].playback_id;
    expect(planSpeech.mock.calls[0]![1]).toEqual({
      chapter_ordinal: 1, source: 'text', start: 0, end: 4, mode: 'buffered',
      content_version: 'v1:hash', playback_id: id, voice_id: 'zh-female-1', plan_revision_id: undefined,
    });
    expect(planSpeech.mock.calls[1]![1]).toMatchObject({ start: 2, end: 4, plan_revision_id: 'plan-1', playback_id: id });
    expect(onMark.mock.calls).toEqual([['s0']]);
    fakeAudio.finish();
    await vi.waitFor(() => expect(api.speak).toHaveBeenCalledTimes(3));
    fakeAudio.finish();
    expect((await first).value?.code).toBe('end');
    await client.stop(true, true);
    const second = client.speakAnchored([mark(4, 6)], signal, onMark).next();
    await vi.waitFor(() => expect(onMark.mock.calls).toEqual([['s0'], ['s4']]));
    expect(api.speak.mock.calls.map(([request]) => request.anchor)).toEqual([0, 2, 4].map((start) => ({
      chapter_ordinal: 1, source: 'text', start, end: start + 2, playback_id: id, plan_revision_id: 'plan-1',
    })));
    fakeAudio.finish();
    expect((await second).value?.code).toBe('end');
    const nextChapter = client.speakAnchored([mark(0, 2, 2)], signal, onMark).next();
    await vi.waitFor(() => expect(fakeAudio.onended).toBeTypeOf('function'));
    expect(planSpeech.mock.lastCall?.[1]).toMatchObject({ chapter_ordinal: 2, playback_id: id, plan_revision_id: undefined });
    fakeAudio.finish();
    expect((await nextChapter).value?.code).toBe('end');
    await client.shutdown();
  });

  it('buffers several planned marks by playable seconds and cancels an in-flight refill on stop', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    const { client, mark } = await makePlannedSingle('甲。乙。丙。丁。戊。己。');
    const onMark = vi.fn();
    const onAbort = vi.fn();
    for (let i = 0; i < 5; i++) api.speak.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/wav' });
    api.speak.mockImplementationOnce((request) => {
      request.signal.addEventListener('abort', onAbort, { once: true });
      return new Promise(() => undefined);
    });
    const marks = [0, 2, 4, 6, 8, 10].map(start => mark(start, start + 2));
    marks[1] = { ...marks[1]!, gapBeforeSec: 0.3 } as typeof marks[number];
    const pending = client.speakAnchored(marks, new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    expect(getRunningPcmContext).toHaveBeenCalledWith(1200);
    expect(api.speak).toHaveBeenCalledTimes(5);
    expect(sources.map(source => source.start.mock.calls[0]?.[0])).toEqual([0.04, 4.34, 8.34, 12.34, 16.34]);
    expect(onMark).not.toHaveBeenCalled();
    expect(createAudio).not.toHaveBeenCalled();
    context.currentTime = 0.04;
    await vi.advanceTimersByTimeAsync(40);
    expect(onMark).toHaveBeenCalledExactlyOnceWith('s0');
    context.currentTime = 2.05;
    await vi.advanceTimersByTimeAsync(2010);
    expect(api.speak).toHaveBeenCalledTimes(6);
    expect(onMark).toHaveBeenCalledOnce();
    await client.stop();
    await pending;
    expect(onAbort).toHaveBeenCalledOnce();
    expect(sources.every(source => source.stop.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the absolute API retry deadline without quality reporting and clears it for other failures', async () => {
    const client = makeClient('book-1');
    const error = new ApiError(429, 'rate limited', 'rate_limit');
    error.retryAtMs = Date.now() + 15_000;
    expect(client.playbackRetryAt).toBe(0);
    client.finishQuality('error', error);
    expect(client.playbackRetryAt).toBe(error.retryAtMs);
    client.finishQuality('error', new Error('audio playback failed'));
    expect(client.playbackRetryAt).toBe(0);
    client.finishQuality('error', new Error('PCM stream interrupted', { cause: error }));
    expect(client.playbackRetryAt).toBe(error.retryAtMs);
    client.finishQuality('error');
    expect(client.playbackRetryAt).toBe(0);
  });

  it('hands the unplayed WAV tail to the unlocked output without replaying marks or requesting speech again', async () => {
    vi.useFakeTimers();
    const diagnostic = vi.spyOn(qualityDiagnostics, 'emitPlaybackDiagnostic');
    const { context, sources } = mockBufferedContext();
    const { client, mark } = await makePlannedSingle();
    api.speak.mockResolvedValue({ audio: wavBytes(4), contentType: 'audio/wav' });
    const audio = document.createElement('audio');
    const play = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'currentSrc', 'get').mockImplementation(() => audio.src);
    vi.spyOn(audio, 'readyState', 'get').mockReturnValue(4);
    vi.spyOn(audio, 'paused', 'get').mockReturnValue(false);
    client.takeUnlockedAudio = vi.fn(() => audio);
    client.onContinuousState = vi.fn();
    const onMark = vi.fn();
    const pending = client.speakAnchored([mark(0, 2), mark(2, 4), mark(4, 6)], new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    context.currentTime = 5.04;
    await vi.advanceTimersByTimeAsync(8_100);
    expect(onMark.mock.calls).toEqual([['s0'], ['s2']]);
    expect(client.getContinuousPlaybackInfo()).toMatchObject({ position: 5, duration: 12 });
    expect(sources[1]?.stop).toHaveBeenCalledOnce();
    expect(sources[2]?.stop).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledOnce();
    expect(diagnostic.mock.calls).toEqual([['clock_stall'], ['web_audio_fallback']]);
    audio.currentTime = 1;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(client.getContinuousPlaybackInfo()?.position).toBe(6);
    expect(await client.pause()).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(play).toHaveBeenCalledOnce();
    expect(await client.resume()).toBe(true);
    audio.currentTime = 7;
    audio.dispatchEvent(new Event('timeupdate'));
    expect((await pending).value).toMatchObject({ code: 'end' });
    expect(onMark.mock.calls).toEqual([['s0'], ['s2'], ['s4']]);
    expect(api.speak.mock.calls.map(([request]) => request.anchor.start)).toEqual([0, 2, 4]);
    expect(context.decodeAudioData).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a terminal system interruption if the replacement native clock never starts', async () => {
    vi.useFakeTimers();
    const report = vi.fn<PrivateBookshelfApi['reportPlaybackQuality']>().mockResolvedValue(undefined);
    const { sources } = mockBufferedContext();
    const { client, mark } = await makePlannedSingle('甲。乙。', '', report);
    client.beginQuality(1);
    api.speak.mockResolvedValue({ audio: wavBytes(4), contentType: 'audio/wav' });
    const audio = document.createElement('audio');
    const play = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    client.takeUnlockedAudio = () => audio;
    const onMark = vi.fn();
    const pending = client.speakAnchored([mark(0, 2), mark(2, 4)], new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(16_000);
    expect((await pending).value).toMatchObject({ code: 'error', mark: 's0', message: expect.stringContaining('音频播放停滞') });
    expect(onMark).not.toHaveBeenCalled();
    expect(play).toHaveBeenCalledOnce();
    expect(sources).toHaveLength(2);
    expect(api.speak).toHaveBeenCalledTimes(2);
    expect(report.mock.calls.flatMap(([, batch]) => batch.events)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'clock_stall' }),
      expect.objectContaining({ kind: 'web_audio_fallback' }),
      expect.objectContaining({ kind: 'interruption', reason: 'system' }),
    ]));
    expect(report.mock.lastCall?.[1]).toMatchObject({ state: 'error', played_ms: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns the unplayed mark when a clock failure overtakes a later prefetched error', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    const { client, mark } = await makePlannedSingle();
    const onMark = vi.fn();
    api.speak.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/wav' })
      .mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/wav' })
      .mockRejectedValueOnce(new ApiError(429, 'quota', 'quota'));
    const pending = client.speakAnchored([mark(0, 2), mark(2, 4), mark(4, 6)], new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    context.currentTime = 1.04;
    await vi.advanceTimersByTimeAsync(16_100);
    expect((await pending).value).toMatchObject({ code: 'error', mark: 's0', message: expect.stringContaining('音频播放停滞') });
    expect(onMark.mock.calls).toEqual([['s0']]);
    expect(sources).toHaveLength(4);
    expect(context.decodeAudioData).toHaveBeenCalledTimes(2);
    expect(api.speak).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drains ready speech and reports a failed prefetched mark without highlighting or retrying it', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    const { client, mark } = await makePlannedSingle();
    const onMark = vi.fn();
    api.speak.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/wav' })
      .mockRejectedValueOnce(new ApiError(429, 'quota', 'quota'));
    const settled = vi.fn();
    const result = client.speakAnchored([mark(0, 2), mark(2, 4), mark(4, 6)],
      new AbortController().signal, onMark).next().then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.speak).toHaveBeenCalledTimes(2);
    expect(settled).not.toHaveBeenCalled();
    expect(onMark).not.toHaveBeenCalled();
    context.currentTime = 4.05;
    sources[0]?.onended?.();
    await result;
    expect(onMark).toHaveBeenCalledExactlyOnceWith('s0');
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ code: 'error', mark: 's2' }) }));
    expect(api.speak).toHaveBeenCalledTimes(2);
  });

  it('honors the paragraph gap and pause on the media-element fallback', async () => {
    vi.useFakeTimers();
    const diagnostic = vi.spyOn(qualityDiagnostics, 'emitPlaybackDiagnostic');
    const { client, mark } = await makePlannedSingle();
    const onMark = vi.fn();
    const result = client.speakAnchored([mark(0, 2), { ...mark(2, 4), gapBeforeSec: 0.3 }],
      new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.speak).toHaveBeenCalledTimes(2);
    fakeAudio.finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(await client.pause()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(onMark).toHaveBeenCalledExactlyOnceWith('s0');
    expect(await client.resume()).toBe(true);
    await vi.advanceTimersByTimeAsync(201);
    expect(onMark.mock.calls).toEqual([['s0'], ['s2']]);
    fakeAudio.finish();
    expect((await result).value?.code).toBe('end');
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith('web_audio_fallback');
  });

  it('uses the paid response in the media element when a continuous clip cannot decode', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    context.decodeAudioData.mockRejectedValueOnce(new DOMException('unsupported format', 'EncodingError'));
    const { client, mark } = await makePlannedSingle();
    const onMark = vi.fn();
    const pending = client.speakAnchored([mark(0, 2), { ...mark(2, 4), gapBeforeSec: 0.3 }],
      new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.speak).toHaveBeenCalledOnce();
    expect(fakeAudio.play).toHaveBeenCalledOnce();
    expect(onMark).toHaveBeenCalledExactlyOnceWith('s0');
    fakeAudio.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.speak).toHaveBeenCalledTimes(2);
    expect(sources[0]?.start).toHaveBeenCalledWith(0.3, 0);
    expect(onMark).toHaveBeenCalledOnce();
    context.currentTime = 4.31;
    sources[0]?.onended?.();
    expect((await pending).value?.code).toBe('end');
    expect(onMark.mock.calls).toEqual([['s0'], ['s2']]);
  });

  it('reuses the unlocked element and recovers a third clip whose play promise never settles', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    vi.mocked(getRunningPcmContext).mockResolvedValueOnce(undefined).mockResolvedValueOnce(context as unknown as AudioContext)
      .mockResolvedValueOnce(undefined);
    const { client, mark } = await makePlannedSingle('甲。乙。丙。丁。');
    const unlocked = new FakeAudio();
    const blocked = Promise.withResolvers<void>();
    unlocked.play.mockImplementationOnce(async () => unlocked.startPlaying())
      .mockImplementationOnce(async () => unlocked.startPlaying())
      .mockReturnValueOnce(blocked.promise);
    client.takeUnlockedAudio = vi.fn(() => unlocked as unknown as HTMLAudioElement);
    const onMark = vi.fn();
    const signal = new AbortController().signal;
    const pending = client.speakAnchored([mark(0, 2), mark(2, 4), mark(4, 6)], signal, onMark, async () => mark(6, 8)).next();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.speak).toHaveBeenCalledTimes(2);
    unlocked.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.speak).toHaveBeenCalledTimes(3);
    unlocked.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(unlocked.play).toHaveBeenCalledTimes(3);
    expect(onMark.mock.calls).toEqual([['s0'], ['s2']]);
    expect(api.speak).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(context.decodeAudioData).toHaveBeenCalledOnce();
    expect(sources[0]?.start).toHaveBeenCalledWith(0, 0);
    expect(onMark.mock.calls).toEqual([['s0'], ['s2'], ['s4']]);
    expect(api.speak).toHaveBeenCalledTimes(4);
    blocked.reject(new DOMException('previous source released', 'AbortError'));
    sources[0]?.onended?.();
    expect((await pending).value?.code).toBe('end');

    await client.stop(true, true);
    const next = client.speakAnchored([mark(6, 8)], signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    expect(unlocked.play).toHaveBeenCalledTimes(4);
    expect(client.takeUnlockedAudio).toHaveBeenCalledOnce();
    expect(createAudio).not.toHaveBeenCalled();
    expect(api.speak.mock.calls.map(([request]) => request.anchor.start)).toEqual([0, 2, 4, 6]);
    unlocked.finish();
    expect((await next).value?.code).toBe('end');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses media progress to start prefetch and the ended flag to advance when events are missing', async () => {
    vi.useFakeTimers();
    const { client, mark } = await makePlannedSingle();
    const onMark = vi.fn();
    fakeAudio.play.mockResolvedValueOnce(undefined);
    const pending = client.speakAnchored([mark(0, 2), mark(2, 4)], new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.speak).toHaveBeenCalledOnce();
    expect(onMark).not.toHaveBeenCalled();
    fakeAudio.currentTime = 0.5;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onMark.mock.calls).toEqual([['s0']]);
    expect(api.speak).toHaveBeenCalledTimes(2);
    fakeAudio.finish(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onMark.mock.calls).toEqual([['s0'], ['s2']]);
    expect(api.speak).toHaveBeenCalledTimes(2);
    fakeAudio.onended?.(); // A queued event from the previous source must not finish this clip.
    expect(fakeAudio.onended).toBeTypeOf('function');
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');
    expect(getRunningPcmContext).toHaveBeenCalledOnce();
  });

  it('recovers a stalled single clip from its last position and reports a second stall without resending speech', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    vi.mocked(getRunningPcmContext).mockResolvedValueOnce(undefined);
    const { client, mark, onCastStatus } = await makePlannedSingle();
    const onMark = vi.fn();
    const pending = client.speakAnchored([mark(0, 2)], new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    fakeAudio.currentTime = 1.25;
    await vi.advanceTimersByTimeAsync(7_000);
    expect(context.decodeAudioData).not.toHaveBeenCalled();
    expect(await client.pause()).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(context.decodeAudioData).not.toHaveBeenCalled();
    expect(await client.resume()).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sources[0]?.start).toHaveBeenCalledWith(0, 1.25);
    expect(onMark).toHaveBeenCalledExactlyOnceWith('s0');
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await pending).value).toMatchObject({ code: 'error', message: expect.stringContaining('音频播放停滞') });
    expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('再按播放'));
    expect(api.speak).toHaveBeenCalledOnce();
    expect(context.decodeAudioData).toHaveBeenCalledOnce();
    expect(sources[0]?.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['plan', 'speak'])('renews a single plan after %s expiry without resending paid speech', async (step) => {
    const { client, planSpeech, mark } = await makePlannedSingle();
    const expired = new ApiError(409, 'request failed: 409', 'plan_changed');
    (step === 'plan' ? planSpeech : api.speak).mockRejectedValueOnce(expired);
    const read = () => client.speakAnchored([mark(2, 4)], new AbortController().signal, vi.fn()).next();
    let pending = read();
    if (step === 'speak') {
      expect((await pending).value).toMatchObject({ code: 'error', message: expect.stringContaining('再按播放') });
      expect(api.speak).toHaveBeenCalledOnce();
      expect(planSpeech).toHaveBeenCalledOnce();
      pending = read();
    }
    await vi.waitFor(() => expect(fakeAudio.onended).toBeTypeOf('function'));
    expect(planSpeech).toHaveBeenCalledTimes(2);
    const [stale, fresh] = planSpeech.mock.calls.map(([, request]) => request);
    expect(fresh).toMatchObject({ start: 2, end: 4, plan_revision_id: undefined });
    expect(fresh?.playback_id).not.toBe(stale?.playback_id);
    expect(api.speak).toHaveBeenCalledTimes(step === 'plan' ? 1 : 2);
    fakeAudio.finish();
    expect((await pending).value?.code).toBe('end');
    await client.shutdown();
  });

  async function makeCastClient(readingPlan = false) {
    const publication = { revision: 'cast-a' };
    const castApi = {
      ...api,
      capabilities: vi.fn().mockResolvedValue({ capabilities: { anchor_speech: true, reading_plan_v1: readingPlan } }),
      voices: vi.fn().mockResolvedValue([...voices]),
      bookCast: vi.fn().mockResolvedValue({ ready: true }),
      chapter: vi.fn(async (_bookId: string, ordinal: number) => ({ ordinal, title: '', text: '甲。乙。' })),
      planBookCast: vi.fn(async (bookId: string, input: BookCastPlanInput, _signal?: AbortSignal): Promise<BookCastPlan> => {
        const plan = {
          book_id: bookId, chapter_ordinal: input.chapter_ordinal, source: input.source,
          content_version: input.content_version, fallback: 'sentence' as const, cast_revision_id: input.cast_revision_id ?? publication.revision,
          parts: [{ start: input.start, end: input.end, character_id: null }], next_offset: null,
        };
        return readingPlan ? { ...plan, plan_protocol: 1, plan_revision_id: `plan-${input.chapter_ordinal}`, manifest_id: null, cacheable: false } : plan;
      }),
      speakBookCast: vi.fn(async (...[, , , onDispatch]: Parameters<PrivateBookshelfApi['speakBookCast']>):
        ReturnType<PrivateBookshelfApi['speakBookCast']> => {
        onDispatch?.();
        return { audio: wavBytes(), contentType: 'audio/x-wav' };
      }),
      updateBookCastActivity: vi.fn().mockResolvedValue(undefined),
    };
    const onCastStatus = vi.fn();
    const onContentVersionConflict = vi.fn();
    const onAudioStarted = vi.fn();
    const client = new PrivateBookshelfTTSClient(castApi as unknown as PrivateBookshelfApi, {
      bookId: 'book-1', contentVersion: 'v1:hash', enableBookCast: true, createAudio, onCastStatus, onContentVersionConflict, onAudioStarted,
    });
    await client.init();
    await client.setVoice(BOOK_CAST_VOICE);
    const doc = new DOMParser().parseFromString('<p>甲。乙。</p>', 'text/html');
    const castMark = (chapter: number, sentence = 0) => {
      const range = doc.createRange();
      const text = doc.querySelector('p')!.firstChild!;
      range.setStart(text, sentence * 2);
      range.setEnd(text, sentence * 2 + 2);
      return { chapter, mark: `s${sentence}`, range };
    };
    const read = (chapter: number, sentence = 0) =>
      client.speakBookCast([castMark(chapter, sentence)], new AbortController().signal, vi.fn()).next();
    const finish = async (pending: ReturnType<typeof read>) => {
      await vi.waitFor(() => expect(fakeAudio.onended).toBeTypeOf('function'));
      fakeAudio.finish();
      expect((await pending).value?.code).toBe('end');
    };
    return { client, castApi, publication, onCastStatus, onContentVersionConflict, onAudioStarted, castMark, read, finish };
  }

  async function virtualFixture() {
    const fixture = await makeCastClient(true);
    const { castApi, client, castMark } = fixture;
    vi.stubGlobal('navigator', { locks: { request: vi.fn() }, userAgent: '' });
    const status = { ready: true, book_id: 'book-1', content_version: 1, cast_revision_id: 'cast-a' };
    castApi.bookCast.mockReset().mockResolvedValue(status);
    castApi.capabilities.mockResolvedValue({ capabilities: { reading_plan_v1: true, virtual_chapter_v1: true } });
    const receipt = Promise.withResolvers<{ ok: true; completed: boolean }>();
    const virtual = Object.assign(castApi, {
      playbackLoginId: vi.fn(() => 'login'),
      withPlaybackLock: vi.fn((_id: string, fn: () => Promise<unknown>) => fn()),
      createPlaybackSession: vi.fn<PrivateBookshelfApi['createPlaybackSession']>(async (book_id, body) => ({
        ...body, book_id, mode: 'virtual', sid: `sid-${body.chapter_ordinal}`, duration_ms: 2000,
        start_position_ms: 0, expires_at: Date.now() + 360_000, plan_revision_id: 'plan', manifest_id: 'manifest',
      })),
      playbackTimeline: vi.fn(async () => ({ next_cursor: null, parts: [0, 1].map(index => ({
        index, source: 'text', start: index * 2, end: index * 2 + 2, sentence_start: index * 2,
        start_sample: index * 24000, end_sample: (index + 1) * 24000,
      })) })),
      playbackSource: vi.fn(async () => new Blob([wavBytes(2)])),
      playbackProcessState: vi.fn(async () => ({ state: 'closed' })),
      deletePlaybackSession: vi.fn(async () => {}),
      postPlaybackActivity: vi.fn<PrivateBookshelfApi['postPlaybackActivity']>(async (_sid, body) =>
        body.state === 'completed' ? receipt.promise : { ok: true, sequence: body.sequence, expires_at: Date.now() + 360_000 }),
    });
    expect(await client.init()).toBe(true);
    const signal = new AbortController();
    const ended = vi.fn<(end: ChapterEnd) => void>();
    const play = (chapter: number, end?: ChapterEnd) => client.speakBookCast([castMark(chapter)], signal.signal,
      vi.fn(), castMark(chapter, 1), vi.fn(), ended, () => true,
      end && { chapter, end, current: () => !signal.signal.aborted }).next();
    const finishChapter = async () => {
      const pending = play(1);
      await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
      fakeAudio.currentTime = 1;
      fakeAudio.dispatchEvent(new Event('timeupdate'));
      fakeAudio.currentTime = 2;
      fakeAudio.finish();
      expect((await pending).value).toMatchObject({ code: 'end' });
      expect(ended).toHaveBeenCalledOnce();
      return ended.mock.calls[0]![0];
    };
    return { ...fixture, virtual, status, signal, receipt, play, finishChapter, ended };
  }

  it('uses one cast lookup for first audio and hands off once despite a hanging completion', async () => {
    const { virtual, receipt, client, signal, finishChapter, onAudioStarted, play, ended } = await virtualFixture();
    const end = await finishChapter();
    expect(virtual.bookCast).toHaveBeenCalledOnce();
    expect(onAudioStarted).toHaveBeenCalledTimes(2); // Both audible positions still reach ReaderHost.
    expect(end.existingOnly).toBe(true);
    const next = play(2, end);
    await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(2));
    receipt.resolve({ ok: true, completed: true });
    await end.settled;
    expect(end.completed).toBeUndefined();
    expect(ended).toHaveBeenCalledOnce();
    expect(virtual.createPlaybackSession.mock.calls.map(([, body]) => body.chapter_ordinal)).toEqual([1, 2]);
    expect(virtual.planBookCast).not.toHaveBeenCalled();
    expect(virtual.speakBookCast).not.toHaveBeenCalled();
    signal.abort();
    await next;
    await client.shutdown();
  });

  it.each(['virtual', 'segmented', 'failed', 'canceled'] as const)(
    'does not cancel an in-flight create on old session_expired and only plays a validated successor (%s)', async mode => {
      const { virtual, client, signal, finishChapter, receipt, play, ended } = await virtualFixture();
      const end = await finishChapter();
      const release = Promise.withResolvers<void>();
      const create = virtual.createPlaybackSession.getMockImplementation()!;
      virtual.createPlaybackSession.mockImplementationOnce(async (...args) => {
        const next = await create(...args);
        await release.promise;
        if (mode === 'failed') throw new ApiError(404, 'revoked');
        return mode === 'segmented' ? { mode, reason: 'incomplete_audio' } : next;
      });
      const next = play(2, end);
      await vi.waitFor(() => expect(virtual.createPlaybackSession).toHaveBeenCalledTimes(2));
      receipt.reject(new ApiError(409, 'expired', 'session_expired'));
      await end.settled;
      const request = virtual.createPlaybackSession.mock.calls[1]![2];
      expect(request.aborted).toBe(false);
      expect(end.completed).toBeUndefined();
      expect(fakeAudio.play).toHaveBeenCalledOnce();
      if (mode === 'canceled') signal.abort();
      release.resolve();
      if (mode === 'virtual') {
        await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(2));
        expect(client.getVirtualPlaybackInfo()?.sessionId).toBe('sid-2');
        signal.abort();
      }
      const result = await next;
      if (mode === 'segmented' || mode === 'failed') expect(result.value?.code).toBe('error');
      expect(ended).toHaveBeenCalledOnce();
      expect(fakeAudio.play).toHaveBeenCalledTimes(mode === 'virtual' ? 2 : 1);
      expect(virtual.createPlaybackSession).toHaveBeenCalledTimes(2);
      expect(virtual.planBookCast).not.toHaveBeenCalled();
      expect(virtual.speakBookCast).not.toHaveBeenCalled();
      expect(virtual.speak).not.toHaveBeenCalled();
      await client.shutdown();
    },
  );

  it.each([[404, 'not_found'], [403, 'forbidden'], [409, 'content_changed'], [409, 'cast_changed'], [409, undefined]] as const)(
    'aborts a pending successor on an explicit old chapter refusal (%i %s)', async (status, code) => {
      const { virtual, client, finishChapter, receipt, play } = await virtualFixture();
      const end = await finishChapter();
      const release = Promise.withResolvers<void>();
      const create = virtual.createPlaybackSession.getMockImplementation()!;
      virtual.createPlaybackSession.mockImplementationOnce(async (...args) => { await release.promise; return create(...args); });
      const next = play(2, end);
      await vi.waitFor(() => expect(virtual.createPlaybackSession).toHaveBeenCalledTimes(2));
      receipt.reject(new ApiError(status, 'refused', code));
      await end.settled;
      expect(virtual.createPlaybackSession.mock.calls[1]![2].aborted).toBe(true);
      release.resolve();
      expect((await next).value?.code).toBe('error');
      expect(fakeAudio.play).toHaveBeenCalledOnce();
      expect(virtual.planBookCast).not.toHaveBeenCalled();
      expect(virtual.speakBookCast).not.toHaveBeenCalled();
      await client.shutdown();
    },
  );

  it.each(['lost', 'refused', 'cast_changed', 'canceled', 'incomplete'] as const)(
    'keeps missing next audio gated by the terminal receipt (%s)', async fault => {
      const { client, virtual, signal, receipt, finishChapter, play } = await virtualFixture();
      const end = await finishChapter();
      if (fault === 'cast_changed') virtual.createPlaybackSession.mockRejectedValueOnce(new ApiError(409, 'changed', 'cast_changed'));
      else virtual.createPlaybackSession.mockResolvedValueOnce({ mode: 'segmented', reason: 'incomplete_audio' });
      const next = play(2, end);
      await vi.waitFor(() => expect(virtual.createPlaybackSession).toHaveBeenCalledTimes(2));
      expect(virtual.planBookCast).not.toHaveBeenCalled();
      if (fault === 'canceled') signal.abort();
      if (fault === 'lost') receipt.reject(new TypeError('lost'));
      else if (fault === 'refused') receipt.reject(new ApiError(404, 'revoked'));
      else receipt.resolve({ ok: true, completed: false });
      if (fault === 'incomplete') {
        await vi.waitFor(() => expect(virtual.speakBookCast).toHaveBeenCalled());
        expect(end.completed).toBe(false);
        signal.abort();
      }
      const result = await next;
      if (fault !== 'incomplete') {
        if (fault !== 'canceled') expect(result.value?.code).toBe('error');
        expect(virtual.planBookCast).not.toHaveBeenCalled();
        expect(virtual.speakBookCast).not.toHaveBeenCalled();
        expect(virtual.speak).not.toHaveBeenCalled();
      }
      expect(virtual.createPlaybackSession).toHaveBeenCalledTimes(2);
      await client.shutdown();
    },
  );

  it('drops the initial cast and never submits a request under a different login', async () => {
    const { virtual, client, play } = await virtualFixture();
    virtual.playbackLoginId.mockReturnValue('another-login');
    expect((await play(1)).value?.code).toBe('error');
    expect(virtual.bookCast).toHaveBeenCalledOnce();
    expect(virtual.createPlaybackSession).not.toHaveBeenCalled();
    expect(virtual.speakBookCast).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('refreshes an obsolete first cast exactly once and never retries a refused second create', async () => {
    const { virtual, play, client, status } = await virtualFixture();
    virtual.createPlaybackSession.mockRejectedValue(new ApiError(409, 'changed', 'cast_changed'));
    virtual.bookCast.mockResolvedValue({ ...status, cast_revision_id: 'cast-b' });
    expect((await play(1)).value?.code).toBe('error');
    expect(virtual.bookCast).toHaveBeenCalledTimes(2);
    expect(virtual.createPlaybackSession.mock.calls.map(([, body]) => body.cast_revision_id)).toEqual(['cast-a', 'cast-b']);
    expect(virtual.speakBookCast).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it.each([
    [new ApiError(503, 'Fish unavailable', 'unavailable'), '服务暂时异常'],
    [new ApiError(503, 'synthesis failed'), '服务暂时异常'],
    [new ApiError(503, 'synthesis failed', 'no_candidate'), '服务暂时异常'],
    [new ApiError(503, 'synthesis failed', 'capacity'), '服务正忙'],
    [new ApiError(429, 'synthesis failed', 'rate_limit'), '限流'],
    [new ApiError(429, 'synthesis failed', 'quota'), '额度已用完'],
    [new ApiError(401, 'synthesis failed'), '返回书架重新登录'],
    [new ApiError(403, 'synthesis failed'), '没有朗读权限'],
    [new ApiError(503, 'synthesis failed', 'auth'), '服务授权异常'],
    [new ApiError(503, 'synthesis failed', 'invalid_input'), '重新定位到正文'],
    [new ApiError(422, 'synthesis failed', 'speech_too_long'), '朗读限制'],
    [new ApiError(409, 'synthesis failed', 'voice_unavailable'), '选择其他音色'],
    [new TypeError('Failed to fetch'), '检查网络'],
  ])('gives actionable cast feedback for %s without resending synthesis', async (error, hint) => {
    const { client, castApi, onCastStatus, read } = await makeCastClient();
    castApi.speakBookCast.mockRejectedValueOnce(error);
    try {
      const result = (await read(1)).value;
      expect(result).toEqual({ code: 'error', mark: 's0', message: expect.stringContaining(hint) });
      expect(onCastStatus).toHaveBeenLastCalledWith(result?.message);
      expect(castApi.speakBookCast).toHaveBeenCalledOnce();
      expect(castApi.updateBookCastActivity.mock.calls.map(([, report]) => report.state)).toEqual(['ended']);
    } finally {
      await client.shutdown();
    }
  });

  it.each(['start', 'stop', 'error'] as const)('shows preparation only for the consumed clip and clears it on %s', async (outcome) => {
    const { client, castApi, castMark, onCastStatus } = await makeCastClient();
    const nextAudio = Promise.withResolvers<{ audio: ArrayBuffer; contentType: string }>();
    const signal = new AbortController().signal;
    castApi.speakBookCast.mockImplementationOnce(async () => ({ audio: wavBytes(), contentType: 'audio/x-wav' }))
      .mockImplementationOnce(async (_book, _input, _signal, onDispatch) => {
        onDispatch?.();
        return nextAudio.promise;
      });
    vi.useFakeTimers();
    try {
      const first = client.speakBookCast([castMark(1)], signal, vi.fn(), castMark(1, 1)).next();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
      expect(onCastStatus.mock.calls.every(([message]) => message === '')).toBe(true);
      fakeAudio.finish();
      expect((await first).value?.code).toBe('end');

      fakeAudio.play.mockResolvedValueOnce(undefined);
      const second = client.speakBookCast([castMark(1, 1)], signal, vi.fn()).next();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(onCastStatus).toHaveBeenLastCalledWith('');
      await vi.advanceTimersByTimeAsync(1);
      expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('正在准备朗读音频'));
      if (outcome === 'start') {
        nextAudio.resolve({ audio: wavBytes(), contentType: 'audio/x-wav' });
        await vi.advanceTimersByTimeAsync(0);
        expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('正在准备朗读音频'));
        fakeAudio.startPlaying();
        expect(onCastStatus).toHaveBeenLastCalledWith('');
        fakeAudio.finish();
      } else if (outcome === 'stop') {
        await client.stop();
        nextAudio.resolve({ audio: wavBytes(), contentType: 'audio/x-wav' });
        expect(onCastStatus).toHaveBeenLastCalledWith('');
      } else {
        nextAudio.reject(new ApiError(503, 'synthesis failed', 'unavailable'));
      }
      expect((await second).value?.code).toBe(outcome === 'error' ? 'error' : 'end');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onCastStatus).toHaveBeenLastCalledWith(outcome === 'error' ? expect.stringContaining('服务暂时异常') : '');
      expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
    } finally {
      await client.shutdown();
      vi.useRealTimers();
    }
  });

  it.each(['cast', 'single'] as const)('joins an iPhone %s title to its prefetched body and leaves natural handover unpaused', async (mode) => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone)');
    const diagnostic = vi.spyOn(qualityDiagnostics, 'emitPlaybackDiagnostic');
    const cast = mode === 'cast' ? await makeCastClient(true) : undefined;
    const single = cast ? undefined : await makePlannedSingle('甲。乙。', '标题');
    const client = cast?.client ?? single!.client;
    const response = { audio: wavBytes(2), contentType: 'audio/wav' };
    if (cast) {
      cast.castApi.chapter.mockResolvedValueOnce({ ordinal: 1, title: '标题', text: '甲。乙。' });
      cast.castApi.speakBookCast.mockResolvedValue(response);
    } else {
      api.speak.mockResolvedValue(response);
    }
    const audio = document.createElement('audio');
    const play = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'currentSrc', 'get').mockImplementation(() => audio.src);
    vi.spyOn(audio, 'readyState', 'get').mockReturnValue(4);
    vi.spyOn(audio, 'paused', 'get').mockReturnValue(false);
    client.takeUnlockedAudio = vi.fn(() => audio);
    client.onContinuousState = vi.fn();
    const body = cast?.castMark(1) ?? single!.mark(0, 2);
    const doc = body.range.startContainer.ownerDocument!;
    const heading = doc.createElement('h1');
    heading.textContent = '标题';
    doc.body.prepend(heading);
    const range = doc.createRange();
    range.selectNodeContents(heading.firstChild!);
    const onMark = vi.fn();
    const marks = [{ chapter: 1, mark: 'heading', range }, { ...body, allowLookahead: false }];
    const signal = new AbortController().signal;
    const result = (cast ? client.speakBookCast(marks, signal, onMark) : client.speakAnchored(marks, signal, onMark)).next();
    await vi.advanceTimersByTimeAsync(0);
    const sources = cast ? cast.castApi.speakBookCast.mock.calls.map(([, request]) => request.source)
      : api.speak.mock.calls.map(([request]) => request.anchor.source);
    expect(sources).toEqual(['heading', 'text']);
    expect(play).toHaveBeenCalledOnce();
    expect(client.takeUnlockedAudio).toHaveBeenCalledOnce();
    expect(getRunningPcmContext).not.toHaveBeenCalled();
    expect(onMark).not.toHaveBeenCalled();
    audio.currentTime = 0.1;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(onMark.mock.calls).toEqual([['heading']]);
    expect(client.getContinuousPlaybackInfo()).toMatchObject({ position: 0.1, duration: 4 });
    audio.currentTime = 4;
    audio.dispatchEvent(new Event('timeupdate'));
    expect((await result).value?.code).toBe('end');
    expect(onMark.mock.calls).toEqual([['heading'], ['s0']]);
    expect(client.onContinuousState).not.toHaveBeenCalledWith('paused');
    expect(diagnostic).not.toHaveBeenCalledWith('web_audio_fallback');
    expect(client.getContinuousPlaybackInfo()).toBeNull();
    await client.shutdown();
  });

  it('splices shared cast audio and live synthesis and records activity only as it plays', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    context.decodeAudioData.mockResolvedValue({ duration: 1 });
    const { client, castApi, castMark, onAudioStarted } = await makeCastClient(true);
    castApi.speakBookCast.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/wav', cacheHit: true })
      .mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/wav', cacheHit: false });
    const onMark = vi.fn();
    const result = client.speakBookCast([castMark(1), castMark(1, 1)], new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
    expect(sources[1]?.start).toHaveBeenCalledWith(1.04, 0);
    expect(castApi.updateBookCastActivity).not.toHaveBeenCalled();
    context.currentTime = 0.04;
    await vi.advanceTimersByTimeAsync(40);
    expect(onMark).toHaveBeenCalledExactlyOnceWith('s0');
    expect(onAudioStarted).toHaveBeenCalledOnce();
    context.currentTime = 1.04;
    sources[0]?.onended?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(onMark.mock.calls).toEqual([['s0'], ['s1']]);
    context.currentTime = 2.04;
    sources[1]?.onended?.();
    expect((await result).value?.code).toBe('end');
    await vi.advanceTimersByTimeAsync(0);
    const reports = castApi.updateBookCastActivity.mock.calls.map(([, payload]) => payload);
    expect(reports.filter(({ clip }) => clip).map(({ cache_hit }) => cache_hit)).toEqual([true, false]);
    expect(reports.filter(({ cache_hit }) => cache_hit).reduce((ms, report) => ms + report.played_ms, 0)).toBe(1000);
    expect(reports.at(-1)).toMatchObject({ state: 'completed', played_ms: 1000, cache_hit: false });
    expect(createAudio).not.toHaveBeenCalled();
  });

  it('prefetches one cast clip on playing and counts it only when it starts', async () => {
    const { client, castApi, castMark, onAudioStarted } = await makeCastClient();
    const firstPlay = Promise.withResolvers<void>();
    fakeAudio.play.mockReturnValueOnce(firstPlay.promise);
    const firstMark = castMark(1);
    const secondMark = castMark(1, 1);
    const onMark = vi.fn();
    const signal = new AbortController().signal;
    try {
      const first = client.speakBookCast([firstMark], signal, onMark, secondMark).next();
      await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
      expect(onMark).not.toHaveBeenCalled();
      expect(castApi.updateBookCastActivity).not.toHaveBeenCalled();
      expect(castApi.planBookCast).toHaveBeenCalledOnce();
      firstPlay.resolve();
      await Promise.resolve();
      expect(castApi.speakBookCast).toHaveBeenCalledOnce();
      expect(castApi.updateBookCastActivity).not.toHaveBeenCalled();
      fakeAudio.startPlaying();
      await vi.waitFor(() => expect(castApi.speakBookCast).toHaveBeenCalledTimes(2));
      expect(onMark.mock.calls).toEqual([[firstMark.mark]]);
      expect(castApi.updateBookCastActivity.mock.calls.map(([, activity]) => activity.clip))
        .toEqual([{ source: 'text', start: 0, end: 2 }]);
      expect(onMark.mock.invocationCallOrder[0]).toBeLessThan(onAudioStarted.mock.invocationCallOrder[0]!);
      const [firstPlan, secondPlan] = castApi.planBookCast.mock.calls;
      expect(secondPlan?.[1]).toMatchObject({ chapter_ordinal: 1, cast_revision_id: 'cast-a', playback_id: firstPlan?.[1].playback_id });
      fakeAudio.finish();
      expect((await first).value?.code).toBe('end');
      await client.stop(true, true);

      const second = client.speakBookCast([secondMark], signal, onMark, castMark(2)).next();
      await vi.waitFor(() => expect(onMark.mock.calls).toEqual([[firstMark.mark], [secondMark.mark]]));
      expect(castApi.planBookCast).toHaveBeenCalledTimes(2);
      expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
      expect(castApi.speakBookCast.mock.lastCall?.[1]).toEqual({
        content_version: 1, chapter_ordinal: 1, source: 'text', cast_revision_id: 'cast-a',
        playback_id: firstPlan?.[1].playback_id, start: 2, end: 4, sentence_start: 2, rate: 1,
      });
      expect(castApi.updateBookCastActivity.mock.lastCall?.[1]).toMatchObject({
        state: 'playing', sequence: 2, clip: { source: 'text', start: 2, end: 4 },
      });
      fakeAudio.finish();
      expect((await second).value?.code).toBe('end');
      expect(castApi.updateBookCastActivity.mock.lastCall?.[1]).toMatchObject({ state: 'completed', chapter_ordinal: 1 });
      expect(castApi.chapter).toHaveBeenCalledOnce();
    } finally {
      await client.shutdown();
    }
  });

  it('defers a changed cast mark to its live range and keeps the chapter revision', async () => {
    const { client, castApi, castMark, finish } = await makeCastClient();
    const firstMark = castMark(1);
    const secondMark = { ...castMark(1, 1), allowLookahead: false };
    secondMark.range.setEnd(secondMark.range.endContainer, 3);
    const onMark = vi.fn();
    try {
      const pending = client.speakBookCast([firstMark, secondMark], new AbortController().signal, onMark).next();
      await vi.waitFor(() => expect(onMark.mock.calls).toEqual([[firstMark.mark]]));
      expect(castApi.planBookCast).toHaveBeenCalledOnce();
      expect(castApi.speakBookCast).toHaveBeenCalledOnce();
      fakeAudio.finish();
      await vi.waitFor(() => expect(onMark.mock.calls).toEqual([[firstMark.mark], [secondMark.mark]]));
      expect(castApi.planBookCast.mock.lastCall?.[1]).toMatchObject({ start: 2, end: 3, cast_revision_id: 'cast-a' });
      await finish(pending);
    } finally {
      await client.shutdown();
    }
  });

  it('retains the failed cast sentence and rate-limit deadline when clearing a drained queue', async () => {
    vi.useFakeTimers();
    const { context, sources } = mockBufferedContext();
    const { client, castApi, castMark } = await makeCastClient(true);
    const onMark = vi.fn();
    const error = new ApiError(429, 'rate limited', 'rate_limit');
    error.retryAtMs = Date.now() + 30_000;
    castApi.speakBookCast.mockResolvedValueOnce({ audio: wavBytes(4), contentType: 'audio/wav' })
      .mockRejectedValueOnce(error);
    const result = client.speakBookCast([castMark(1), castMark(1, 1)], new AbortController().signal, onMark).next();
    await vi.advanceTimersByTimeAsync(0);
    context.currentTime = 4.05;
    sources[0]?.onended?.();
    expect((await result).value).toMatchObject({ code: 'error', mark: 's1' });
    expect(client.playbackRetryAt).toBe(error.retryAtMs);
    expect(onMark).toHaveBeenCalledExactlyOnceWith('s0');
    expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
    await client.shutdown();
  });

  it('reports a prefetched cast audio error when the clip is reached without retrying it', async () => {
    const { client, castApi, castMark, onCastStatus } = await makeCastClient();
    const deferred = Promise.withResolvers<{ audio: ArrayBuffer; contentType: string }>();
    const mark = castMark(1);
    mark.range.setEnd(mark.range.endContainer, 4);
    castApi.planBookCast.mockResolvedValueOnce({
      book_id: 'book-1', content_version: 1, chapter_ordinal: 1, source: 'text', fallback: 'sentence',
      cast_revision_id: 'cast-a', parts: [{ start: 0, end: 2, character_id: null }], next_offset: 2,
    });
    castApi.speakBookCast.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/x-wav' })
      .mockReturnValueOnce(deferred.promise);
    const onMark = vi.fn();
    try {
      const pending = client.speakBookCast([mark], new AbortController().signal, onMark).next();
      await vi.waitFor(() => expect(castApi.speakBookCast).toHaveBeenCalledTimes(2));
      deferred.reject(new ApiError(409, 'request failed: 409', 'cast_changed'));
      await Promise.resolve();
      expect(onCastStatus.mock.calls.every(([message]) => message === '')).toBe(true);
      expect(onMark).toHaveBeenCalledOnce();
      fakeAudio.finish();
      expect((await pending).value?.code).toBe('error');
      expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('请再按播放'));
      expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
      expect(castApi.updateBookCastActivity.mock.calls.map(([, activity]) => activity.clip))
        .toEqual([{ source: 'text', start: 0, end: 2 }]);
    } finally {
      await client.shutdown();
    }
  });

  it('cancels an unsent cast clip when paused while its plan is pending', async () => {
    const { client, castApi, castMark } = await makeCastClient();
    const plan = Promise.withResolvers<BookCastPlan>();
    const deferred = {
      book_id: 'book-1', content_version: 1, chapter_ordinal: 1, source: 'text' as const,
      fallback: 'sentence' as const, cast_revision_id: 'cast-a', next_offset: null,
      parts: [{ start: 2, end: 4, character_id: null }],
    };
    const first = castMark(1);
    const second = castMark(1, 1);
    fakeAudio.play.mockResolvedValueOnce(undefined);
    try {
      const pending = client.speakBookCast([first, second], new AbortController().signal, vi.fn()).next();
      await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledOnce());
      castApi.planBookCast.mockReturnValueOnce(plan.promise);
      fakeAudio.startPlaying();
      await vi.waitFor(() => expect(castApi.planBookCast).toHaveBeenCalledTimes(2));
      const planSignal = castApi.planBookCast.mock.lastCall?.[2] as AbortSignal;
      expect(await client.pause()).toBe(true);
      expect(planSignal.aborted).toBe(true);
      plan.resolve(deferred);
      await Promise.resolve();
      expect(castApi.speakBookCast).toHaveBeenCalledOnce();
      expect(await client.resume()).toBe(true);
      fakeAudio.finish();
      await vi.waitFor(() => expect(castApi.speakBookCast).toHaveBeenCalledTimes(2));
      expect(castApi.planBookCast).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => expect(fakeAudio.onended).toBeTypeOf('function'));
      fakeAudio.finish();
      expect((await pending).value?.code).toBe('end');
    } finally {
      await client.shutdown();
    }
  });

  it('reuses dispatched cast audio after pause and speed change, with the same plan binding', async () => {
    const { client, castApi, castMark } = await makeCastClient(true);
    const nextAudio = Promise.withResolvers<{ audio: ArrayBuffer; contentType: string }>();
    castApi.speakBookCast.mockResolvedValueOnce({ audio: wavBytes(), contentType: 'audio/x-wav' })
      .mockReturnValueOnce(nextAudio.promise);
    const mark = castMark(1);
    mark.range.setEnd(mark.range.endContainer, 4);
    const binding = { cast_revision_id: 'cast-a', plan_revision_id: 'plan-1', manifest_id: null };
    castApi.planBookCast.mockResolvedValueOnce({
      book_id: 'book-1', content_version: 1, chapter_ordinal: 1, source: 'text', fallback: 'sentence',
      ...binding, cacheable: false, plan_protocol: 1, parts: [{ start: 0, end: 2, character_id: null }], next_offset: 2,
    });
    try {
      const pending = client.speakBookCast([mark], new AbortController().signal, vi.fn()).next();
      await vi.waitFor(() => expect(castApi.speakBookCast).toHaveBeenCalledTimes(2));
      const markDispatched = castApi.speakBookCast.mock.lastCall?.[3] as (() => void);
      markDispatched();
      const [first, second] = castApi.planBookCast.mock.calls.map(([, request]) => request);
      expect(first).toMatchObject({ plan_protocol: 1, start: 0, end: 4 });
      expect(first).not.toHaveProperty('plan_revision_id');
      expect(second).toMatchObject({ ...binding, playback_id: first?.playback_id, plan_protocol: 1, start: 2, end: 4 });
      expect(await client.pause()).toBe(true);
      await client.setRate(1.5);
      expect(await client.resume()).toBe(true);
      fakeAudio.finish();
      nextAudio.resolve({ audio: wavBytes(), contentType: 'audio/x-wav' });
      await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(3));
      expect(castApi.updateBookCastActivity.mock.calls.map(([, activity]) => activity.state))
        .toEqual(['playing', 'paused', 'playing', 'playing']);
      fakeAudio.finish();
      expect((await pending).value?.code).toBe('end');
      expect(castApi.updateBookCastActivity.mock.calls.map(([, activity]) => activity.state))
        .toEqual(['playing', 'paused', 'playing', 'playing', 'completed']);
      for (const [, activity] of castApi.updateBookCastActivity.mock.calls) {
        expect(activity).toMatchObject({ ...binding, playback_id: first?.playback_id });
        expect(activity).not.toHaveProperty('plan_protocol');
      }
      expect(castApi.planBookCast).toHaveBeenCalledTimes(2);
      expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
      expect(castApi.updateBookCastActivity.mock.lastCall?.[1]).toMatchObject({ rate: 1.5 });
      for (const [, request] of castApi.speakBookCast.mock.calls) {
        expect(request).toMatchObject({ ...binding, playback_id: first?.playback_id, sentence_start: 0, rate: 1 });
        expect(request).not.toHaveProperty('plan_protocol');
      }
    } finally {
      await client.shutdown();
    }
  });

  it('reports each clip that started, in order, when stop races with queued activity', async () => {
    const { client, castApi, castMark } = await makeCastClient();
    const firstReport = Promise.withResolvers<void>();
    castApi.updateBookCastActivity.mockReturnValueOnce(firstReport.promise);
    try {
      const pending = client.speakBookCast([castMark(1), castMark(1, 1)], new AbortController().signal, vi.fn()).next();
      await vi.waitFor(() => expect(castApi.updateBookCastActivity).toHaveBeenCalledOnce());
      fakeAudio.finish();
      await vi.waitFor(() => expect(fakeAudio.play).toHaveBeenCalledTimes(2));
      await client.stop();
      await pending;
      expect(castApi.updateBookCastActivity.mock.lastCall?.[2].aborted).toBe(false);
      firstReport.resolve();
      await vi.waitFor(() => expect(castApi.updateBookCastActivity).toHaveBeenCalledTimes(3));
      expect(castApi.updateBookCastActivity.mock.calls.map(([, { state, sequence, clip }]) => ({ state, sequence, clip })))
        .toEqual([
          { state: 'playing', sequence: 1, clip: { source: 'text', start: 0, end: 2 } },
          { state: 'playing', sequence: 2, clip: { source: 'text', start: 2, end: 4 } },
          { state: 'ended', sequence: 3, clip: undefined },
        ]);
    } finally {
      firstReport.resolve();
      await client.shutdown();
    }
  });

  it('reports actual wall-clock deltas and ignores a late activity response after stop', async () => {
    const { client, castApi, read } = await makeCastClient();
    const activity = Promise.withResolvers<void>();
    castApi.speakBookCast.mockResolvedValue({ audio: wavBytes(), contentType: 'audio/x-wav', localRate: true, cacheHit: true });
    try {
      await client.setRate(2);
      const speech = read(1);
      await vi.waitFor(() => expect(castApi.updateBookCastActivity).toHaveBeenCalledOnce());
      fakeAudio.currentTime = 1.2;
      await client.pause();
      await vi.waitFor(() => expect(castApi.updateBookCastActivity).toHaveBeenCalledTimes(2));
      castApi.updateBookCastActivity.mockReturnValueOnce(activity.promise);
      await client.resume();
      await vi.waitFor(() => expect(castApi.updateBookCastActivity).toHaveBeenCalledTimes(3));
      const inFlight = castApi.updateBookCastActivity.mock.lastCall?.[2] as AbortSignal;
      fakeAudio.currentTime = 2.2;
      await client.stop();
      await speech;
      expect(inFlight.aborted).toBe(true);
      await vi.waitFor(() => expect(castApi.updateBookCastActivity).toHaveBeenCalledTimes(4));
      activity.resolve();
      expect(castApi.updateBookCastActivity.mock.calls.map(([, report]) => report)).toMatchObject([
        { sequence: 1, state: 'playing', rate: 2, played_ms: 0, cache_hit: true, clip: { source: 'text', start: 0, end: 2 } },
        { sequence: 2, state: 'paused', rate: 2, played_ms: 600, cache_hit: true },
        { sequence: 3, state: 'playing', rate: 2, played_ms: 0, cache_hit: true },
        { sequence: 4, state: 'ended', rate: 2, played_ms: 500, cache_hit: true },
      ]);
    } finally {
      await client.shutdown();
    }
  });

  it('drops a stale cast plan before retrying the query and records no completion on stop', async () => {
    const { client, castApi, read, finish } = await makeCastClient(true);
    try {
      await finish(read(1));
      castApi.planBookCast.mockRejectedValueOnce(new ApiError(409, 'request failed: 409', 'plan_changed'));
      const pending = read(1, 1);
      await vi.waitFor(() => expect(fakeAudio.onended).toBeTypeOf('function'));
      const [, expired, fresh] = castApi.planBookCast.mock.calls.map(([, request]) => request);
      expect(expired).toMatchObject({ plan_protocol: 1, plan_revision_id: 'plan-1', manifest_id: null });
      expect(fresh).toMatchObject({ plan_protocol: 1, start: 2, end: 4 });
      expect(fresh).not.toHaveProperty('plan_revision_id');
      expect(fresh?.playback_id).not.toBe(expired?.playback_id);
      expect(castApi.speakBookCast).toHaveBeenCalledTimes(2);
      await client.stop();
      await pending;
      expect(castApi.updateBookCastActivity.mock.calls.map(([, activity]) => activity.state))
        .toEqual(['playing', 'playing', 'ended']);
    } finally {
      await client.shutdown();
    }
  });

  it('keeps the active chapter revision across handover and pause, then binds the latest revision on chapter changes', async () => {
    const { client, castApi, publication, read, finish } = await makeCastClient();
    try {
      await finish(read(1));
      const playbackId = castApi.planBookCast.mock.calls[0]![1].playback_id;
      expect(playbackId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
      publication.revision = 'cast-b';
      await client.stop(true);
      await client.setVoice(BOOK_CAST_VOICE);

      const completion = Promise.withResolvers<void>();
      castApi.updateBookCastActivity.mockImplementation((_bookId, activity) =>
        activity.state === 'completed' ? completion.promise : Promise.resolve());
      const lastSentence = read(1, 1);
      await vi.waitFor(() => expect(fakeAudio.onended).toBeTypeOf('function'));
      expect(await client.pause()).toBe(true);
      expect(await client.resume()).toBe(true);
      fakeAudio.finish();
      await vi.waitFor(() => expect(castApi.updateBookCastActivity).toHaveBeenLastCalledWith('book-1', expect.objectContaining({
        chapter_ordinal: 1, content_version: 1, cast_revision_id: 'cast-a', playback_id: playbackId, state: 'completed',
      }), expect.any(AbortSignal)));
      const nextChapter = read(2);
      await Promise.resolve();
      expect(castApi.planBookCast).toHaveBeenCalledTimes(2);
      completion.resolve();
      expect((await lastSentence).value?.code).toBe('end');
      await finish(nextChapter);
      await finish(read(1));

      expect(castApi.planBookCast.mock.calls.map(([, input]) => [input.chapter_ordinal, input.playback_id, input.cast_revision_id]))
        .toEqual([[1, playbackId, undefined], [1, playbackId, 'cast-a'], [2, playbackId, undefined], [1, playbackId, undefined]]);
      expect(castApi.speakBookCast.mock.calls.map(([, input]) => [input.playback_id, input.cast_revision_id]))
        .toEqual([[playbackId, 'cast-a'], [playbackId, 'cast-a'], [playbackId, 'cast-b'], [playbackId, 'cast-b']]);

      await finish(read(1, 1));
      publication.revision = 'cast-c';
      await finish(read(1));
      expect(castApi.planBookCast.mock.lastCall?.[1]).toMatchObject({ playback_id: playbackId, cast_revision_id: undefined });
      expect(castApi.speakBookCast.mock.lastCall?.[1].cast_revision_id).toBe('cast-c');
    } finally {
      await client.shutdown();
    }
  });

  it('uses fresh UUIDs after explicit stop and after leaving cast mode', async () => {
    const { client, castApi, read, finish } = await makeCastClient();
    try {
      await finish(read(1));
      await client.stop();
      await finish(read(1));
      await client.setVoice('zh-male-1');
      await client.setVoice(BOOK_CAST_VOICE);
      await finish(read(1));

      const plans = castApi.planBookCast.mock.calls.map(([, input]) => input);
      expect(new Set(plans.map((input) => input.playback_id)).size).toBe(3);
      expect(plans.every((input) => input.cast_revision_id === undefined)).toBe(true);
      expect(castApi.updateBookCastActivity.mock.calls.filter(([, activity]) => activity.state === 'ended')
        .map(([, activity]) => activity.playback_id)).toEqual(plans.slice(0, 2).map((input) => input.playback_id));
    } finally {
      await client.shutdown();
    }
  });

  it.each(['planBookCast', 'speakBookCast'] as const)('clears an expired cast binding reported by %s and waits for Play', async (method) => {
    const { client, castApi, onCastStatus, read, finish } = await makeCastClient();
    try {
      await finish(read(1));
      const playbackId = castApi.planBookCast.mock.calls[0]![1].playback_id;
      castApi[method].mockRejectedValueOnce(new ApiError(409, 'request failed: 409', 'cast_changed'));

      expect((await read(1, 1)).value?.code).toBe('error');
      expect(onCastStatus).toHaveBeenLastCalledWith(expect.stringContaining('请再按播放'));
      expect(castApi.planBookCast).toHaveBeenCalledTimes(2);
      expect(castApi.speakBookCast).toHaveBeenCalledTimes(method === 'planBookCast' ? 1 : 2);

      await finish(read(1, 1));
      expect(castApi.planBookCast.mock.calls[2]![1]).toMatchObject({
        playback_id: expect.not.stringMatching(playbackId!), cast_revision_id: undefined,
      });
    } finally {
      await client.shutdown();
    }
  });

  it('still asks to reopen when the book content version changes', async () => {
    const { client, castApi, onContentVersionConflict, read } = await makeCastClient();
    try {
      castApi.planBookCast.mockRejectedValueOnce(new ApiError(409, 'book content version changed'));
      await read(1);
      expect(onContentVersionConflict).toHaveBeenCalledOnce();
      await read(1);
      expect(castApi.planBookCast).toHaveBeenCalledOnce();
      expect(castApi.speakBookCast).not.toHaveBeenCalled();
    } finally {
      await client.shutdown();
    }
  });

  it('preserves cast playback when the controller pauses before audio is available', async () => {
    const { client, castApi, read, finish } = await makeCastClient();
    const controller = new TTSController(null, {} as never);
    registerPrivateBookshelfTTSClient(async () => client);
    await controller.init();
    try {
      await finish(read(1));
      const playbackId = castApi.planBookCast.mock.calls[0]![1].playback_id;
      controller.state = 'playing';
      await controller.setVoice(BOOK_CAST_VOICE, 'zh-CN');
      expect(controller.state).toBe('playing');
      await controller.pause();
      expect(controller.state).toBe('stop-paused');
      await finish(read(1, 1));
      expect(castApi.planBookCast.mock.calls[1]![1]).toMatchObject({ playback_id: playbackId, cast_revision_id: 'cast-a' });
    } finally {
      await client.shutdown();
    }
  });

  it('splits over-limit text at the server code-point limit and sends it serially', async () => {
    const client = makeClient('book-1');
    await client.init();
    const text = '汉'.repeat(MAX_UTTERANCE_CODE_POINTS + 505);
    const codes: string[] = [];
    for await (const event of client.speak(`<speak>${text}</speak>`, new AbortController().signal, true)) {
      codes.push(event.code);
    }
    expect(codes).toEqual(['end']);
    const requests = api.speak.mock.calls.map((call) => call[0] as {
      text: string;
      bookId?: string;
    });
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.text).join('')).toBe(text);
    expect(requests.every((request) => Array.from(request.text).length <= MAX_UTTERANCE_CODE_POINTS))
      .toBe(true);
    expect(requests.every((request) => request.bookId === 'book-1')).toBe(true);
  });
});

describe('Reader book hash -> server book id resolver', () => {
  afterEach(() => {
    unregisterPrivateBookshelfTTSClient();
    unregisterPrivateBookshelfBookIdResolver();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('splits long text on code points without cutting surrogate pairs', () => {
    const emoji = '😀';
    const text = emoji.repeat(MAX_UTTERANCE_CODE_POINTS + 17);
    const chunks = splitUtterance(text);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => Array.from(chunk).length <= MAX_UTTERANCE_CODE_POINTS))
      .toBe(true);
    expect(chunks.join('')).toBe(text);
  });

  it('passes the resolved full server id to the factory, never the view key', async () => {
    const created = { name: 'private-bookshelf' };
    const resolver = vi.fn((hash: string) =>
      hash === 'readerhash' ? 'server-book-123' : null,
    );
    registerPrivateBookshelfBookIdResolver(resolver);
    const factory = vi.fn().mockResolvedValue(created);
    registerPrivateBookshelfTTSClient(factory);

    expect(await resolvePrivateBookshelfBookId('readerhash')).toBe('server-book-123');
    expect(await createPrivateBookshelfTTSClient({
      bookKey: 'readerhash-a1b2c3d',
    })).toBe(created);
    expect(factory).toHaveBeenCalledWith({
      bookKey: 'readerhash-a1b2c3d',
      bookHash: 'readerhash',
      bookId: 'server-book-123',
    });
  });

  it('prefers an explicit bookId and leaves bookId absent when unmapped', async () => {
    registerPrivateBookshelfBookIdResolver(() => 'mapped-id');
    const factory = vi.fn().mockResolvedValue({ name: 'private-bookshelf' });
    registerPrivateBookshelfTTSClient(factory);

    await createPrivateBookshelfTTSClient({ bookHash: 'readerhash', bookId: 'explicit-id' });
    expect(factory).toHaveBeenLastCalledWith({
      bookHash: 'readerhash',
      bookId: 'explicit-id',
    });

    unregisterPrivateBookshelfBookIdResolver();
    await createPrivateBookshelfTTSClient({ bookHash: 'readerhash' });
    expect(factory.mock.calls[1]?.[0]).not.toHaveProperty('bookId');
  });

  it('drops an old book resolution if the host changes while it is pending', async () => {
    const oldFactory = vi.fn();
    const newFactory = vi.fn();
    const { promise, resolve } = Promise.withResolvers<string>();
    registerPrivateBookshelfBookIdResolver(() => promise);
    registerPrivateBookshelfTTSClient(oldFactory);
    const pending = createPrivateBookshelfTTSClient({ bookHash: 'readerhash' });
    registerPrivateBookshelfTTSClient(newFactory);
    resolve('old-book');

    expect(await pending).toBeNull();
    expect(oldFactory).not.toHaveBeenCalled();
    expect(newFactory).not.toHaveBeenCalled();
  });

  it('does not call the registered factory after its pending start is cancelled', async () => {
    const factory = vi.fn();
    const book = Promise.withResolvers<string>();
    const startup = new AbortController();
    registerPrivateBookshelfBookIdResolver(() => book.promise);
    registerPrivateBookshelfTTSClient(factory);
    const pending = createPrivateBookshelfTTSClient({ bookHash: 'readerhash', signal: startup.signal });
    startup.abort();
    book.resolve('resolved-book');
    expect(await pending).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it('binds the default client to the session active at creation, not a later account', async () => {
    saveHostConfig('https://shelf.example');
    saveSession({ accessToken: 'token-a', refreshToken: 'refresh-a' });
    const contentVersion = 'a'.repeat(64);
    const calls: { url: string; auth: string | null; body?: BodyInit | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get(['auth', 'orization'].join('')) ?? null, body: init?.body });
      if (url.endsWith('/api/voices')) {
        return new Response(JSON.stringify({ voices }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/tts/speak')) {
        return new Response(wavBytes(), {
          status: 200,
          headers: { 'content-type': 'audio/x-wav' },
        });
      }
      return new Response('not found', { status: 404 });
    }));
    registerPrivateBookshelfBookIdResolver(() => 'server-book-123');
    useDefaultPrivateBookshelfTTSClient();

    const client = await createPrivateBookshelfTTSClient({ bookHash: 'readerhash', contentVersion });
    expect(client).not.toBeNull();
    expect(calls[0]?.auth).toBe('Bearer token-a');

    // Another account logs in after this view created its client.
    saveSession({ accessToken: 'token-b', refreshToken: 'refresh-b' });
    const codes: string[] = [];
    for await (const event of client!.speak(
      '<speak>旧视图测试</speak>',
      new AbortController().signal,
      true,
    )) {
      codes.push(event.code);
    }
    expect(codes).toEqual(['end']);
    const speakCall = calls.find((call) => call.url.endsWith('/api/tts/speak'));
    expect(speakCall?.auth).toBe('Bearer token-a');
    expect(JSON.parse(speakCall?.body as string)).toMatchObject({ content_version: contentVersion });
    expect(loadSession()?.accessToken).toBe('token-b');
  });
});

describe('opt-in TTSController bridge', () => {
  afterEach(() => {
    unregisterPrivateBookshelfTTSClient();
    unregisterPrivateBookshelfBookIdResolver();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('is disabled by default and does not change the upstream engine chain', async () => {
    expect(hasPrivateBookshelfTTSClient()).toBe(false);
    expect(await createPrivateBookshelfTTSClient()).toBeNull();
  });

  it('creates the registered client only after an explicit opt-in', async () => {
    const created = { name: 'private-bookshelf' };
    const factory = vi.fn().mockResolvedValue(created);
    registerPrivateBookshelfTTSClient(factory);
    expect(hasPrivateBookshelfTTSClient()).toBe(true);
    expect(await createPrivateBookshelfTTSClient({ bookId: 'b' })).toBe(created);
    expect(factory).toHaveBeenCalledWith({ bookId: 'b' });
    unregisterPrivateBookshelfTTSClient();
    expect(await createPrivateBookshelfTTSClient()).toBeNull();
  });
});

function makePrivateClient(): TTSClient {
  const client = {
    name: 'private-bookshelf',
    initialized: true,
    init: vi.fn().mockResolvedValue(true),
    shutdown: vi.fn().mockResolvedValue(undefined),
    speak: vi.fn(async function* () {
      yield { code: 'end' as const };
    }),
    pause: vi.fn().mockResolvedValue(true),
    resume: vi.fn().mockResolvedValue(true),
    stop: vi.fn().mockResolvedValue(undefined),
    setPrimaryLang: vi.fn(),
    setRate: vi.fn().mockResolvedValue(undefined),
    setPitch: vi.fn().mockResolvedValue(undefined),
    setVoice: vi.fn().mockResolvedValue(undefined),
    getAllVoices: vi.fn().mockResolvedValue([
      { id: 'v1', name: '中文女声', lang: 'zh-CN' },
    ]),
    getVoices: vi.fn().mockResolvedValue([]),
    getGranularities: vi.fn().mockReturnValue(['sentence']),
    getCapabilities: vi.fn().mockReturnValue({
      wordBoundaries: false,
      mediaClock: false,
      gapControl: false,
      liveRateChange: false,
      textHighlight: true,
    }),
    getVoiceId: vi.fn().mockReturnValue('v1'),
    getSpeakingLang: vi.fn().mockReturnValue('zh-CN'),
  };
  return client as unknown as TTSClient;
}

describe('private mode TTSController', () => {
  afterEach(() => {
    unregisterPrivateBookshelfTTSClient();
    unregisterPrivateBookshelfBookIdResolver();
    localStorage.clear();
  });

  const makeController = () => {
    const controller = new TTSController(null, {} as never, false);
    controller.bookKey = 'readerhash-a1b2c3d';
    return controller;
  };

  it('cancels a slow private client factory when playback is stopped', async () => {
    const client = makePrivateClient();
    const factoryResult = Promise.withResolvers<TTSClient>();
    const factory = vi.fn((_options: { signal?: AbortSignal }) => factoryResult.promise);
    registerPrivateBookshelfTTSClient(factory);
    const controller = makeController();
    const init = controller.init();
    const stoppedInit = expect(init).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
    await controller.stop();
    expect(factory.mock.calls[0]![0].signal?.aborted).toBe(true);
    factoryResult.resolve(client);
    await stoppedInit;
    expect(client.shutdown).toHaveBeenCalledOnce();
    expect(client.getAllVoices).not.toHaveBeenCalled();
    expect(client.speak).not.toHaveBeenCalled();
    expect(controller.ttsClient).not.toBe(client);
  });

  it('uses only the registered private client and disables preload/download fallbacks', async () => {
    const client = makePrivateClient();
    registerPrivateBookshelfBookIdResolver(() => 'server-book-123');
    const factory = vi.fn().mockResolvedValue(client);
    registerPrivateBookshelfTTSClient(factory);
    const controller = makeController();
    const edgeInit = vi.spyOn(controller.ttsEdgeClient, 'init');
    const webInit = vi.spyOn(controller.ttsWebClient, 'init');
    const edgeVoices = vi.spyOn(controller.ttsEdgeClient, 'getVoices');
    const webVoices = vi.spyOn(controller.ttsWebClient, 'getVoices');

    await controller.init();
    expect(factory).toHaveBeenCalledWith({
      bookHash: 'readerhash',
      bookKey: 'readerhash-a1b2c3d',
      bookId: 'server-book-123',
      signal: expect.any(AbortSignal),
    });
    expect(controller.ttsClient).toBe(client);
    expect(edgeInit).not.toHaveBeenCalled();
    expect(webInit).not.toHaveBeenCalled();

    expect(await controller.getVoices('zh')).toEqual([{
      id: 'private-bookshelf',
      name: '私有书架',
      voices: [{ id: 'v1', name: '中文女声', lang: 'zh-CN' }],
    }]);
    expect(edgeVoices).not.toHaveBeenCalled();
    expect(webVoices).not.toHaveBeenCalled();

    await controller.preloadSSML('<speak>不应预取</speak>', new AbortController().signal);
    await controller.preloadNextSSML();
    expect(client.speak).not.toHaveBeenCalled();
    expect(controller.canDownload()).toBe(false);
    expect(controller.getTTSDownloader()).toBeNull();

    controller.detachView();
    await controller.shutdown();
    expect(client.shutdown).toHaveBeenCalled();
  });

  it('keeps failed private resume paused and coalesces repeated Play commands', async () => {
    const client = makePrivateClient();
    const resume = vi.mocked(client.resume).mockResolvedValueOnce(false);
    registerPrivateBookshelfTTSClient(async () => client);
    const controller = makeController();
    await controller.init();
    controller.detachView();
    try {
      controller.state = 'paused';
      await Promise.all([controller.start(), controller.start()]);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(controller.state).toBe('paused');

      await controller.start();
      expect(resume).toHaveBeenCalledTimes(2);
      expect(controller.state).toBe('playing');
    } finally {
      await controller.shutdown();
    }
  });

  it('delegates exact time, sentence stepping, and paused rate changes to the virtual client', async () => {
    const client = Object.assign(makePrivateClient(), {
      getVirtualPlaybackInfo: vi.fn<() => {
        sessionId: string; position: number; duration: number; measuredFraction: number;
      } | null>().mockReturnValue(null),
      seekVirtualTime: vi.fn().mockReturnValue(true),
      stepVirtualSentence: vi.fn().mockReturnValue(true),
    });
    registerPrivateBookshelfTTSClient(async () => client);
    const controller = makeController();
    await controller.init();
    controller.detachView();
    try {
      expect(controller.supportsPlaybackInfo()).toBe(false);
      client.getVirtualPlaybackInfo.mockReturnValue({
        sessionId: 'chapter-one', position: 3.2, duration: 101, measuredFraction: 1,
      });
      expect(controller.supportsPlaybackInfo()).toBe(true);
      expect(controller.getPlaybackInfo()).toMatchObject({ sessionId: 'chapter-one', position: 3.2 });
      await controller.seekToTime(4.25);
      expect(client.seekVirtualTime).toHaveBeenCalledWith(4.25);
      client.seekVirtualTime.mockReturnValue(false);
      await expect(controller.seekToTime(8)).rejects.toThrow('Virtual playback seek failed');
      await controller.forward();
      await controller.backward();
      expect(client.stepVirtualSentence.mock.calls).toEqual([[1], [-1]]);
      controller.state = 'paused';
      await controller.setRate(1.5);
      expect(controller.state).toBe('paused');
      expect(controller.getPlaybackInfo()?.playbackRate).toBe(1.5);
      expect(client.stop).not.toHaveBeenCalled();
    } finally {
      await controller.shutdown();
    }
  });

  it('publishes a virtual range and skips remaining Foliate paragraphs on virtual chapter end', async () => {
    const docs = ['<p>第一句。</p><p>同章的下一段。</p>', '<p>第二章第一句。</p>'].map((html) =>
      new DOMParser().parseFromString(html, 'text/html'),
    );
    const view = {
      tts: null,
      book: { sections: docs.map((doc, i) => ({
        id: `OPS/chapter-${i + 1}.xhtml`, createDocument: async () => doc,
      })) },
      language: { isCJK: true },
      renderer: { primaryIndex: 0, getContents: () => [{ index: 0, doc: docs[0] }] },
      getCFI: vi.fn().mockReturnValue('epubcfi(/6/2)'),
    };
    const client = new PrivateBookshelfTTSClient({} as PrivateBookshelfApi);
    vi.spyOn(client, 'init').mockResolvedValue(true);
    vi.spyOn(client, 'getAllVoices').mockResolvedValue([{ id: 'cast', name: 'Cast', lang: 'zh-CN' }]);
    vi.spyOn(client, 'usesBookCast').mockReturnValue(true);
    const info = { sessionId: 'one', position: 0, duration: 100, measuredFraction: 1, playbackRate: 1 };
    const clock = vi.spyOn(client, 'getVirtualPlaybackInfo').mockReturnValue(null);
    const speak = vi.spyOn(client, 'speakBookCast').mockImplementationOnce(async function* (
      _marks, _signal, _mark, _lookahead, virtualMark, virtualEnd,
    ) {
      clock.mockReturnValue(info);
      client.onVirtualState?.(false);
      client.onVirtualState?.(true);
      const range = docs[0]!.createRange();
      range.selectNodeContents(docs[0]!.querySelectorAll('p')[1]!);
      virtualMark?.(range, { text: range.toString(), sectionLabel: 'Chapter 1', paragraphStart: true });
      virtualEnd?.(new ChapterEnd(Promise.resolve({ ok: true, completed: true })));
      clock.mockReturnValue(null);
      yield { code: 'end' };
    }).mockImplementation(async function* (_marks, signal) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      yield { code: 'end' };
    });
    registerPrivateBookshelfTTSClient(async () => client);
    const controller = new TTSController(null, view as never);
    const position = vi.fn();
    controller.addEventListener('tts-position', position);
    try {
      await controller.init();
      await controller.initViewTTS();
      const range = docs[0]!.createRange();
      range.selectNodeContents(docs[0]!.querySelector('p')!);
      await controller.speak(controller.startFromRange(range)!);
      await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
      expect(speak.mock.calls.map(([marks]) => marks[0]?.chapter)).toEqual([1, 2]);
      expect(position).toHaveBeenCalledWith(expect.objectContaining({
        detail: expect.objectContaining({ cfi: 'epubcfi(/6/2)', sectionIndex: 0 }),
      }));
    } finally {
      await controller.shutdown();
    }
  });

  it('aborts the start without falling back when the private factory is unavailable', async () => {
    registerPrivateBookshelfTTSClient(vi.fn().mockResolvedValue(null));
    const controller = makeController();
    const edgeInit = vi.spyOn(controller.ttsEdgeClient, 'init');
    const webInit = vi.spyOn(controller.ttsWebClient, 'init');

    await expect(controller.init()).rejects.toThrow(/私有语音不可用/);
    expect(edgeInit).not.toHaveBeenCalled();
    expect(webInit).not.toHaveBeenCalled();
    expect(controller.ttsClient.name).toBe('private-bookshelf-unavailable');
    expect(controller.terminated).toBe(true);

    const events: string[] = [];
    for await (const event of controller.ttsClient.speak(
      '<speak>失败提示</speak>',
      new AbortController().signal,
    )) {
      events.push(`${event.code}:${event.message ?? ''}`);
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatch(/^error:私有语音不可用/);
  });
});
