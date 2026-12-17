/**
 * Chapter reading + listen page — NEW CODE, not upstream.
 *
 * The server returns chapter text (not EPUB files); this page renders that
 * text directly and plays audio only through the own `/api/tts/speak`.
 * Every synthesis request carries `book_id`, so the server enforces
 * canRead(user, book) before spending any provider budget.
 *
 * Route (static export): /readest/read.html
 */
import '@/utils/polyfill';
import Head from 'next/head';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError, PrivateBookshelfApi, loadHostConfig, loadSession,
  type ChapterRef, type Voice, type Chapter,
} from '@/services/privateBookshelf';
import type { ReadingProgress } from '@/services/privateBookshelf/api';
import {
  isPrivateReader, isReaderAccessDenied, privateReaderUrl, privateShelfUrl, progressChapterTitle, resumeChapter,
} from '@/services/privateBookshelf/readerHost';
import { SourceLink } from '@/components/privateBookshelf/SourceLink';
import { ChapterFoliateView, type FoliateChapter } from '@/components/privateBookshelf/ChapterFoliateView';
import { playSegments, planSegments } from '@/services/privateBookshelf/multiVoiceQueue';
import { attachMediaSession, setPlaybackState, updateMediaMetadata } from '@/services/privateBookshelf/mediaSession';
import type { AnalysisResult, CastBinding } from '@/services/privateBookshelf/types';

function readBookId(): string | null {
  if (typeof window === 'undefined') return null;
  const value = new URLSearchParams(window.location.search).get('book');
  // Book ids are server-generated opaque ids; keep the surface narrow.
  return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

function versionMessage(error: unknown, fallback: string) {
  return error instanceof ApiError && error.status === 409 && error.message === 'book content version changed'
    ? '这本书已发布新正文，请刷新后继续阅读或朗读。' : fallback;
}

function LegacyReaderLink() {
  useEffect(() => {
    const id = readBookId();
    window.location.replace(id ? privateReaderUrl(id) : privateShelfUrl);
  }, []);
  return <a href={privateShelfUrl}>返回书架</a>;
}

export default function ReadPage() {
  return isPrivateReader ? <LegacyReaderLink /> : <PrivateBookshelfReader />;
}

function PrivateBookshelfReader() {
  const bookId = useMemo(readBookId, []);
  const [chapters, setChapters] = useState<ChapterRef[]>([]);
  const [chapter, setChapter] = useState<Chapter | null>(null);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [voiceId, setVoiceId] = useState('');
  const [rate, setRate] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [renderMode, setRenderMode] = useState<'text' | 'foliate'>('text');
  const [foliateChapters, setFoliateChapters] = useState<FoliateChapter[] | null>(null);
  const [foliateLoading, setFoliateLoading] = useState(false);
  const [foliateError, setFoliateError] = useState<string | null>(null);
  const [bookTitle, setBookTitle] = useState('私有书架');
  const [cast, setCast] = useState<CastBinding[]>([]);
  const [multiVoice, setMultiVoice] = useState(false);
  const [progressStatus, setProgressStatus] = useState<string | null>(null);
  const selectChapter = useRef<(ordinal: number) => void>(() => {});
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [busyAnalysis, setBusyAnalysis] = useState(false);
  const multiVoiceAbort = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);

  const api = useMemo(() => {
    const host = loadHostConfig();
    if (!host) return null;
    return new PrivateBookshelfApi({ host, session: loadSession });
  }, []);

  useEffect(() => {
    if (!api || !bookId) {
      setError(!api ? '尚未配置后台地址。' : '缺少书籍 id。');
      return;
    }
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let chapterRead: AbortController | undefined;
    let pending: ReadingProgress | undefined;
    let saving = false;
    const loseAccess = () => {
      lifetime.abort();
      audioRef.current?.pause();
      multiVoiceAbort.current?.abort();
      setPlaying(false);
      setChapter(null);
      setChapters([]);
      setFoliateChapters(null);
      setAnalysis(null);
      setError('登录已失效或书籍已不可读。');
    };
    const save = async (chapter: Chapter) => {
      pending = { chapter: chapter.ordinal, position: 0, cfi: null, chapter_title: progressChapterTitle(chapter.title) };
      if (saving) return;
      saving = true;
      try {
        while (pending && !signal.aborted) {
          const progress = pending;
          pending = undefined;
          await api.saveReadingProgress(bookId, progress, signal);
          if (!signal.aborted) setProgressStatus(null);
        }
      } catch (error) {
        pending = undefined;
        if (!signal.aborted) {
          if (isReaderAccessDenied(error)) loseAccess();
          else setProgressStatus('阅读进度暂未保存。继续阅读后将重新同步。');
        }
      } finally {
        saving = false;
      }
    };
    const openChapter = async (ordinal: number, userSelected: boolean) => {
      chapterRead?.abort();
      const request = chapterRead = new AbortController();
      const chapterSignal = AbortSignal.any([request.signal, signal]);
      try {
        const result = await api.chapter(bookId, ordinal, undefined, chapterSignal);
        if (chapterSignal.aborted) return;
        setChapter(result);
        setError(null);
        if (userSelected) void save(result);
      } catch (error) {
        if (!chapterSignal.aborted) setError(versionMessage(error, '章节读取失败或无权访问。'));
      }
    };
    selectChapter.current = (ordinal) => { void openChapter(ordinal, true); };
    (async () => {
      try {
        const [list, catalog, caps, detail, progress] = await Promise.all([
          api.chapters(bookId, signal), api.voices(), api.capabilities(), api.book(bookId, signal),
          api.getProgress(bookId, signal).catch(error => {
            if (isReaderAccessDenied(error)) throw error;
            return null;
          }),
        ]);
        if (signal.aborted) return;
        setChapters(list);
        setVoices(catalog);
        setVoiceId(catalog[0]?.id ?? '');
        setSourceUrl(caps.source_url);
        setBookTitle(detail.title);
        api.getCast(bookId).then((bindings) => { if (!signal.aborted) setCast(bindings); }).catch(() => undefined);
        const title = progress?.chapter_title?.trim();
        const matches = title ? list.filter(item => item.title.trim() === title).map(item => item.ordinal) : [];
        if (list.length) await openChapter(resumeChapter(progress, list.length, matches), false);
        else setError('这本书没有可读正文。');
      } catch (error) {
        if (signal.aborted) return;
        if (isReaderAccessDenied(error)) loseAccess();
        else setError('无法读取章节或音色目录，请检查登录状态与书籍权限。');
      }
    })();
    return () => {
      lifetime.abort();
      selectChapter.current = () => {};
      multiVoiceAbort.current?.abort();
      const player = audioRef.current;
      if (player) { player.pause(); player.src = ''; }
      const url = objectUrlRef.current;
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, bookId]);

  const onSelectChapter = (ordinal: number) => selectChapter.current(ordinal);

  const onEnableFoliate = useCallback(async () => {
    if (!api || !bookId || foliateChapters) {
      setRenderMode('foliate');
      return;
    }
    setFoliateLoading(true);
    setFoliateError(null);
    try {
      const loaded: FoliateChapter[] = [];
      for (const ref of chapters) {
        const full = await api.chapter(bookId, ref.ordinal, chapter?.content_version);
        loaded.push({ title: full.title, text: full.text });
      }
      setFoliateChapters(loaded);
      setRenderMode('foliate');
    } catch (error) {
      setFoliateError(versionMessage(error, '无法加载完整章节，分页阅读不可用；已保留纯文本模式。'));
    } finally {
      setFoliateLoading(false);
    }
  }, [api, bookId, chapter?.content_version, chapters, foliateChapters]);

  const onStopMultiVoice = useCallback(() => {
    multiVoiceAbort.current?.abort();
    multiVoiceAbort.current = null;
    setPlaying(false);
  }, []);

  const onSpeakMultiVoice = useCallback(async () => {
    if (!api || !bookId || !chapter || !voiceId) return;
    setError(null);
    setBusyAnalysis(true);
    try {
      await api.ensureAnalysis(bookId);
      const result = await api.analysis(bookId);
      if (result.status !== 'ready') {
        setError('人物分析尚未完成，请稍后重试。');
        return;
      }
      setAnalysis(result);
      const segments = planSegments({
        analysis: result, chapterId: chapter.id, chapterText: chapter.text,
        cast, defaultVoiceId: voiceId, defaultRate: rate,
      });
      if (!segments.length) {
        setError('本章没有可朗读的片段。');
        return;
      }
      const controller = new AbortController();
      multiVoiceAbort.current = controller;
      setPlaying(true);
      const outcome = await playSegments({
        segments,
        getCast: () => cast,
        defaultVoiceId: voiceId,
        defaultRate: rate,
        signal: controller.signal,
        speak: async ({ text, voiceId: segmentVoiceId, rate: segmentRate, signal }) => {
          const { audio, contentType } = await api.speak({
            text, voiceId: segmentVoiceId, rate: segmentRate, bookId, signal,
            contentVersion: chapter.content_version,
          });
          const url = URL.createObjectURL(new Blob([audio], { type: contentType }));
          try {
            await new Promise<void>((resolve, reject) => {
              const player = new Audio(url);
              const detach = attachMediaSession(player, { onPause: () => setPlaybackState('paused') });
              updateMediaMetadata({ title: chapter.title, album: bookTitle });
              player.onended = () => { detach(); setPlaybackState('none'); resolve(); };
              player.onerror = () => { detach(); setPlaybackState('none'); reject(new Error('audio playback failed')); };
              signal?.addEventListener('abort', () => { player.pause(); detach(); resolve(); }, { once: true });
              void player.play().catch(reject);
            });
          } finally {
            URL.revokeObjectURL(url);
          }
        },
      });
      if (!outcome.aborted) setError(null);
    } catch (error) {
      setError(versionMessage(error, '多角色朗读失败：请确认该书在你的可见范围内。'));
    } finally {
      multiVoiceAbort.current = null;
      setPlaying(false);
      setBusyAnalysis(false);
    }
  }, [api, bookId, chapter, voiceId, rate, cast]);

  const onSpeak = useCallback(async () => {
    if (!api || !bookId || !chapter || !voiceId) return;
    setPlaying(true);
    setError(null);
    try {
      const { audio, contentType } = await api.speak({
        text: chapter.text,
        voiceId,
        rate,
        bookId,
        contentVersion: chapter.content_version,
      });
      const previous = objectUrlRef.current;
      if (previous) URL.revokeObjectURL(previous);
      const url = URL.createObjectURL(new Blob([audio], { type: contentType }));
      objectUrlRef.current = url;
      let player = audioRef.current;
      if (!player) {
        player = new Audio();
        audioRef.current = player;
        attachMediaSession(player);
      }
      updateMediaMetadata({ title: chapter.title, album: bookTitle });
      setPlaybackState('playing');
      player.src = url;
      player.onended = () => { setPlaying(false); setPlaybackState('none'); };
      player.onerror = () => { setPlaying(false); setPlaybackState('none'); setError('音频播放失败。'); };
      await player.play();
    } catch (error) {
      setPlaying(false);
      setError(versionMessage(error, '朗读失败：请确认该书在你的可见范围内，且音色可用。'));
    }
  }, [api, bookId, chapter, voiceId, rate, audioRef, objectUrlRef]);

  return (
    <>
      <Head>
        <title>阅读 · 私有书架</title>
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <link rel='icon' href='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E%3Ctext y=%2213%22 font-size=%2213%22%3E%F0%9F%93%9A%3C/text%3E%3C/svg%3E' />
      </Head>
      <main style={styles.page}>
        <header style={styles.header}>
          <a href='/readest/index.html' style={styles.link}>← 返回书架</a>
          <div style={styles.row}>
            {/* Stable first frame: bookId is only available after hydration,
                so render the link unconditionally with a fallback href. */}
            <a style={styles.link}
              href={bookId ? `/readest/cast.html?book=${encodeURIComponent(bookId)}` : '/readest/index.html'}>
              人物配音设置
            </a>
            <SourceLink url={sourceUrl} />
          </div>
        </header>
        {error && <p style={styles.error}>{error}</p>}
        {progressStatus && <p role='status'>{progressStatus}</p>}

        <section style={styles.card}>
          <h2 style={styles.h2}>章节</h2>
          <div style={styles.row}>
            {chapters.map((item) => (
              <button key={item.id} style={chapter?.ordinal === item.ordinal ? styles.button : styles.buttonGhost}
                onClick={() => onSelectChapter(item.ordinal)}>
                {item.title}
              </button>
            ))}
          </div>
        </section>

        <section style={styles.card}>
          <div style={styles.rowSpace}>
            <h2 style={styles.h2}>{chapter?.title ?? '正文'}</h2>
            <div style={styles.row}>
              <button style={renderMode === 'text' ? styles.button : styles.buttonGhost}
                onClick={() => setRenderMode('text')}>纯文本</button>
              <button style={renderMode === 'foliate' ? styles.button : styles.buttonGhost}
                disabled={foliateLoading}
                onClick={() => void onEnableFoliate()}>
                {foliateLoading ? '生成中…' : '分页阅读'}
              </button>
            </div>
          </div>
          {foliateError && <p style={styles.error}>{foliateError}</p>}
          {renderMode === 'text' ? (
            <article style={styles.text}>
              {chapter ? chapter.text : '正在加载章节…'}
            </article>
          ) : foliateChapters ? (
            <ChapterFoliateView
              chapters={foliateChapters}
              bookTitle={bookTitle}
              onError={(reason) => setFoliateError(`分页阅读初始化失败：${reason}；可切回纯文本。`)}
            />
          ) : (
            <p style={styles.note}>正在准备分页视图…</p>
          )}
        </section>

        <section style={styles.card}>
          <h2 style={styles.h2}>听书</h2>
          <p style={styles.note}>音色只来自服务端目录；朗读始终携带 book_id 以便服务端校验书权限。</p>
          <div style={styles.row}>
            <select aria-label='音色' value={voiceId}
              onChange={(e) => setVoiceId(e.target.value)} style={styles.input}>
              {voices.map((voice) => (
                <option key={voice.id} value={voice.id}>{voice.label} · {voice.gender}</option>
              ))}
            </select>
            <label style={styles.label}>语速 {rate.toFixed(1)}×</label>
            <input aria-label='语速' type='range' min='0.5' max='2' step='0.1'
              value={rate} onChange={(e) => setRate(Number(e.target.value))} />
            <button style={styles.button} disabled={playing || !chapter || !voiceId}
              onClick={() => void onSpeak()}>{playing ? '播放中…' : '朗读本章'}</button>
          </div>
          <div style={{ ...styles.row, marginTop: 12 }}>
            <label style={styles.label}>
              <input type='checkbox' checked={multiVoice}
                onChange={(e) => setMultiVoice(e.target.checked)} /> 多角色朗读
            </label>
            {multiVoice && (
              <>
                <button style={styles.button}
                  disabled={playing || busyAnalysis || !chapter || !voiceId}
                  onClick={() => void onSpeakMultiVoice()}>
                  {busyAnalysis ? '分析中…' : '按人物配音朗读'}
                </button>
                <button style={styles.buttonGhost} disabled={!playing} onClick={onStopMultiVoice}>停止</button>
              </>
            )}
          </div>
          {analysis && (
            <p style={styles.note}>
              分析状态 {analysis.status} · {analysis.characters.length} 个人物 /{' '}
              {analysis.segments.length} 个片段（按书共享，读取仍过服务端权限）
            </p>
          )}
        </section>
      </main>
    </>
  );
}

const styles = {
  page: { maxWidth: 760, margin: '0 auto', padding: '24px 16px', fontFamily: 'system-ui, sans-serif', color: '#1f2937' },
  header: { display: 'flex', justifyContent: 'space-between', marginBottom: 16 },
  link: { color: '#2563eb', textDecoration: 'none', fontSize: 14 },
  h2: { fontSize: 18, margin: '0 0 10px' },
  card: { border: '1px solid #e5e7eb', borderRadius: 10, padding: 16, marginBottom: 16, background: '#fff' },
  row: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
  rowSpace: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
  input: { flex: 1, minWidth: 160, padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 14 },
  button: { padding: '8px 16px', border: 0, borderRadius: 6, background: '#2563eb', color: '#fff', cursor: 'pointer' },
  buttonGhost: { padding: '8px 14px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer' },
  text: { whiteSpace: 'pre-wrap', lineHeight: 1.9, fontSize: 16, margin: 0 },
  note: { color: '#6b7280', fontSize: 13, margin: '0 0 10px' },
  label: { fontSize: 13 },
  error: { color: '#b91c1c', fontSize: 14 },
} satisfies Record<string, React.CSSProperties>;
