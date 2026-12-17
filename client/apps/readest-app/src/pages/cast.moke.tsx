/**
 * Character voice casting page — NEW CODE, not upstream.
 *
 * The server owns all analysis. This page only calls `ensureAnalysis`,
 * displays the returned `characters[]`, and writes the current user's
 * `cast[]` bindings back. No prompts, models or analysis SDKs live here.
 *
 * Route (static export): /readest/cast.html
 */
import '@/utils/polyfill';
import Head from 'next/head';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  PrivateBookshelfApi, loadHostConfig, loadSession,
  type Voice, type CastBinding,
} from '@/services/privateBookshelf';
import type { AnalysisResult } from '@/services/privateBookshelf/types';
import { SourceLink } from '@/components/privateBookshelf/SourceLink';

function readBookId(): string | null {
  if (typeof window === 'undefined') return null;
  const value = new URLSearchParams(window.location.search).get('book');
  return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

export default function CastPage() {
  const bookId = useMemo(readBookId, []);
  const api = useMemo(() => {
    const host = loadHostConfig();
    if (!host) return null;
    return new PrivateBookshelfApi({ host, session: loadSession });
  }, []);

  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [cast, setCast] = useState<CastBinding[]>([]);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!api || !bookId) {
      setError(!api ? '尚未配置后台地址。' : '缺少书籍 id。');
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const [result, catalog, existingCast, caps] = await Promise.all([
          api.ensureAnalysis(bookId).then(() => api.analysis(bookId)),
          api.voices(),
          api.getCast(bookId),
          api.capabilities(),
        ]);
        if (cancelled) return;
        setAnalysis(result);
        setVoices(catalog);
        setCast(existingCast);
        setSourceUrl(caps.source_url);
        if (result.status !== 'ready') setError(result.error ?? '分析尚未完成，请稍后重试。');
      } catch {
        if (!cancelled) setError('无法读取分析结果或音色目录，请检查登录状态与书籍权限。');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, bookId]);

  const bindingFor = (characterId: string): CastBinding | undefined =>
    cast.find((entry) => entry.characterId === characterId);

  const updateBinding = useCallback((characterId: string, patch: Partial<CastBinding>) => {
    setSaved(false);
    setCast((current) => {
      const rest = current.filter((entry) => entry.characterId !== characterId);
      const previous = current.find((entry) => entry.characterId === characterId);
      const next = {
        characterId,
        voiceId: patch.voiceId ?? previous?.voiceId ?? '',
        rate: patch.rate ?? previous?.rate ?? 1,
      };
      return next.voiceId ? [...rest, next] : rest;
    });
  }, []);

  const onSave = async () => {
    if (!api || !bookId) return;
    setBusy(true);
    setError(null);
    try {
      const savedCast = await api.putCast(bookId, cast);
      setCast(savedCast);
      setSaved(true);
    } catch {
      setError('保存配音失败，请检查音色是否可用。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Head>
        <title>人物配音 · 私有书架</title>
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <link rel='icon' href='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E%3Ctext y=%2213%22 font-size=%2213%22%3E%F0%9F%93%9A%3C/text%3E%3C/svg%3E' />
      </Head>
      <main style={styles.page}>
        <header style={styles.header}>
          <a href={bookId ? `/readest/read.html?book=${encodeURIComponent(bookId)}` : '/readest/index.html'} style={styles.link}>
            ← 返回阅读
          </a>
          <SourceLink url={sourceUrl} />
        </header>
        <h1 style={styles.h1}>人物配音</h1>
        <p style={styles.note}>
          人物、对白归属与切分全部由服务端分析并按书共享；这里只保存<b>当前用户</b>的音色绑定。
        </p>
        {error && <p style={styles.error}>{error}</p>}
        {!analysis ? (
          <p>正在读取分析结果…</p>
        ) : (
          <>
            <p style={styles.status}>
              状态：{analysis.status} · 分析器 {analysis.analyzer_version} ·
              {' '}{analysis.characters.length} 个人物 / {analysis.segments.length} 个片段
            </p>
            <section style={styles.card}>
              {analysis.characters.map((character) => {
                const binding = bindingFor(character.characterId);
                return (
                  <div key={character.characterId} style={styles.rowItem}>
                    <div style={styles.character}>
                      <strong>{character.displayName}</strong>
                      <span style={styles.meta}>{character.genderHint} · {character.description}</span>
                    </div>
                    <select aria-label={`${character.displayName} 音色`} style={styles.select}
                      value={binding?.voiceId ?? ''}
                      onChange={(e) => updateBinding(character.characterId, { voiceId: e.target.value })}>
                      <option value=''>（使用默认音色）</option>
                      {voices.map((voice) => (
                        <option key={voice.id} value={voice.id}>{voice.label} · {voice.gender}</option>
                      ))}
                    </select>
                    <label style={styles.rateLabel}>
                      语速 {(binding?.rate ?? 1).toFixed(1)}×
                      <input aria-label={`${character.displayName} 语速`} type='range'
                        min='0.5' max='2' step='0.1' value={binding?.rate ?? 1}
                        onChange={(e) => updateBinding(character.characterId, { rate: Number(e.target.value) })} />
                    </label>
                  </div>
                );
              })}
            </section>
            <div style={styles.row}>
              <button style={styles.button} disabled={busy} onClick={() => void onSave()}>
                {busy ? '保存中…' : '保存配音'}
              </button>
              {saved && <span style={styles.ok}>已保存（仅对当前用户生效）</span>}
            </div>
          </>
        )}
      </main>
    </>
  );
}

const styles = {
  page: { maxWidth: 820, margin: '0 auto', padding: '24px 16px', fontFamily: 'system-ui, sans-serif', color: '#1f2937' },
  header: { display: 'flex', justifyContent: 'space-between', marginBottom: 16 },
  link: { color: '#2563eb', textDecoration: 'none', fontSize: 14 },
  h1: { fontSize: 24, margin: '0 0 6px' },
  note: { color: '#6b7280', fontSize: 13, lineHeight: 1.7 },
  status: { fontSize: 13, color: '#374151' },
  card: { border: '1px solid #e5e7eb', borderRadius: 10, padding: 12, margin: '12px 0', background: '#fff' },
  rowItem: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: '10px 0', borderBottom: '1px solid #f3f4f6' },
  character: { display: 'flex', flexDirection: 'column', minWidth: 180, flex: 1 },
  meta: { color: '#6b7280', fontSize: 12 },
  select: { padding: '7px 9px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 14, minWidth: 190 },
  rateLabel: { fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 },
  row: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' },
  button: { padding: '8px 16px', border: 0, borderRadius: 6, background: '#2563eb', color: '#fff', cursor: 'pointer' },
  ok: { color: '#15803d', fontSize: 13 },
  error: { color: '#b91c1c', fontSize: 14 },
} satisfies Record<string, React.CSSProperties>;
