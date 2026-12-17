import '@/utils/polyfill';
import Head from 'next/head';
import { useRouter } from 'next/router';
import { Button, Input, Select } from '@headlessui/react';
import { BookOpen, ChevronLeft, ChevronRight, CircleUserRound, ListFilter, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ShelfBookCover, scopeShelfCover, type ShelfCoverLoader } from '@/components/privateBookshelf/ShelfBookCover';
import { ShelfBookDetail } from '@/components/privateBookshelf/ShelfBookDetail';
import { ShelfFeatured } from '@/components/privateBookshelf/ShelfFeatured';
import { ShelfAccountLinks, ShelfSettings } from '@/components/privateBookshelf/ShelfSettings';
import s from '@/components/privateBookshelf/Shelf.module.css';
import {
  PrivateBookshelfApi, ApiError, loadHostConfig, saveHostConfig, loadSession, saveSession,
  clearSession, saveCurrentUser, loadCurrentUser, type Book, type Capabilities, type PublicUser, type Session,
} from '@/services/privateBookshelf';
import { nowPlaying as getNowPlaying, useNowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { isPrivateReader, privateReaderUrl, privateShelfUrl } from '@/services/privateBookshelf/readerHost';

type Stage = 'loading' | 'setup' | 'login' | 'ready';

function bookUrl(id: string) {
  return isPrivateReader ? privateReaderUrl(id) : `/readest/read.html?book=${encodeURIComponent(id)}`;
}

function normalizeSearch(text: string) {
  return text.normalize('NFKC').trim().toLowerCase();
}

function bookFromHash(hash: string): string | null {
  const match = /^#book\/([^/]+)$/u.exec(hash);
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); }
  catch { return null; }
}

function isCurrentShelfSession(baseUrl: string, shelfSession: Session) {
  if (loadHostConfig()?.baseUrl !== baseUrl) return false;
  const current = loadSession();
  if (!current) return false;
  return shelfSession.loginId
    ? shelfSession.loginId === current.loginId
    : shelfSession.refreshToken === current.refreshToken;
}

export default function PrivateBookshelfHome() {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>('loading');
  const [baseUrl, setBaseUrl] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('');
  const [configError, setConfigError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [connectionCheck, setConnectionCheck] = useState(0);
  const [username, setUsername] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [books, setBooks] = useState<Book[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [search, setSearch] = useState('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [booksSession, setBooksSession] = useState<Session | null>(null);
  const [booksLoading, setBooksLoading] = useState(true);
  const [booksError, setBooksError] = useState('');
  const [booksAttempt, setBooksAttempt] = useState(0);
  const [recentId, setRecentId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const searchField = useRef<HTMLInputElement>(null);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const nowPlaying = useNowPlaying();
  const loginId = booksSession?.loginId;
  const legacyLogin = loginId ? undefined : booksSession?.refreshToken;

  const getShelfSession = useCallback(() => {
    if (loadHostConfig()?.baseUrl !== baseUrl) return null;
    const current = loadSession();
    if (!current) return null;
    return (loginId ? current.loginId === loginId : current.refreshToken === legacyLogin) ? current : null;
  }, [baseUrl, loginId, legacyLogin]);

  const api = useMemo(() => {
    if (!baseUrl) return null;
    return new PrivateBookshelfApi({
      host: { baseUrl },
      session: getShelfSession,
      // rotate() already persisted via the shared storage layer; adopt the
      // rotated session for this shelf view only.
      onSessionRefreshed: (session) => {
        if (!getShelfSession()) return;
        setBooksSession(session);
      },
    });
  }, [baseUrl, getShelfSession]);

  useEffect(() => {
    const host = loadHostConfig();
    if (!host) {
      setStage('setup');
      return;
    }
    setBaseUrl(host.baseUrl);
    setBaseUrlInput(host.baseUrl);
    const session = loadSession();
    setBooksSession(session);
    if (session) setUser(loadCurrentUser());
    setStage(session ? 'ready' : 'login');
  }, []);

  useEffect(() => {
    const syncDetail = () => setDetailId(bookFromHash(window.location.hash));
    syncDetail();
    window.addEventListener('hashchange', syncDetail);
    return () => window.removeEventListener('hashchange', syncDetail);
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    setConnectionError('');
    api.capabilities().then((result) => {
      if (active) setCapabilities(result);
    }).catch(() => {
      if (!active) return;
      setCapabilities(null);
      setConnectionError('无法连接后台，请检查地址与服务状态。');
    });
    return () => { active = false; };
  }, [api, connectionCheck]);

  useEffect(() => {
    if (!api || stage !== 'ready') return;
    let active = true;
    setBooksLoading(true);
    setBooksError('');
    const attemptedSession = getShelfSession();
    api.books().then((result) => {
      if (!active || !getShelfSession()) return;
      const playing = getNowPlaying();
      if (playing && !result.some(book => book.id === playing.bookId)) {
        window.dispatchEvent(new Event('pbs:replace'));
      }
      setBooks(result);
      setCategoryFilter((current) => current && result.some((book) => book.category_id === current && book.category_name) ? current : '');
    }).catch((error) => {
      if (!active) return;
      if (error instanceof ApiError && error.status === 401) {
        const currentSession = getShelfSession();
        if (!currentSession) return;
        if (currentSession && currentSession.refreshToken !== attemptedSession?.refreshToken) {
          setBooksAttempt((attempt) => attempt + 1);
          return;
        }
        settingsDialog.current?.close();
        clearSession();
        setUser(null);
        setBooks([]);
        setBooksSession(null);
        setLoginError('登录已过期，请重新登录。');
        setStage('login');
        return;
      }
      setBooksError('无法读取书目，请稍后重试。');
    }).finally(() => {
      if (active) setBooksLoading(false);
    });
    return () => { active = false; };
  }, [api, getShelfSession, stage, booksAttempt]);

  const canPrefetchReader = isPrivateReader && stage === 'ready' && books.length > 0;
  useEffect(() => {
    if (!canPrefetchReader) return;
    // Preload the reader's public route assets while the user browses the shelf.
    void router.prefetch('/reader').catch(() => {});
  }, [canPrefetchReader, router]);

  const coverScope = JSON.stringify(books.filter(book => book.has_cover).map(book => book.id).sort());
  const loadCover = useMemo<ShelfCoverLoader | undefined>(() => {
    if (!api || (!loginId && !legacyLogin)) return undefined;
    // The loader identity also changes when the authorized cover set changes.
    return scopeShelfCover(async (id, signal) => {
      if (!getShelfSession()) return null;
      const blob = await api.bookCover(id, signal);
      return getShelfSession() ? blob : null;
    }, baseUrl, loginId);
  }, [api, baseUrl, getShelfSession, loginId, legacyLogin, coverScope]);

  useEffect(() => {
    if (!booksSession) return;
    const syncSession = () => {
      if (isCurrentShelfSession(baseUrl, booksSession)) return;
      const nextHost = loadHostConfig()?.baseUrl ?? '';
      const session = loadSession();
      settingsDialog.current?.close();
      setSettingsOpen(false);
      setBooks([]);
      setBooksError('');
      setCategoryFilter('');
      setSearch('');
      setUser(session ? loadCurrentUser() : null);
      setBooksSession(session);
      setBooksLoading(true);
      if (nextHost !== baseUrl) {
        setCapabilities(null);
        setBaseUrl(nextHost);
        setBaseUrlInput(nextHost);
      }
      setStage(nextHost ? session ? 'ready' : 'login' : 'setup');
      setBooksAttempt((attempt) => attempt + 1);
    };
    window.addEventListener('storage', syncSession);
    window.addEventListener('pbs:session', syncSession);
    syncSession();
    return () => {
      window.removeEventListener('storage', syncSession);
      window.removeEventListener('pbs:session', syncSession);
    };
  }, [baseUrl, booksSession]);

  const recentKey = isPrivateReader && user ? `private-bookshelf:recent:${JSON.stringify([baseUrl, user.id])}` : '';
  useEffect(() => {
    try {
      setRecentId(recentKey ? localStorage.getItem(recentKey) : null);
    } catch {
      setRecentId(null);
    }
  }, [recentKey]);

  const onLogout = () => {
    void api?.logout();
    settingsDialog.current?.close();
    clearSession();
    setUser(null);
    setBooks([]);
    setBooksSession(null);
    setStage('login');
  };

  const onSaveBaseUrl = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setConfigError('');
    try {
      const host = saveHostConfig(baseUrlInput);
      setBaseUrlInput(host.baseUrl);
      if (host.baseUrl === baseUrl) {
        setConnectionCheck((attempt) => attempt + 1);
        return;
      }
      onLogout();
      setPassphrase('');
      setLoginError('');
      setCapabilities(null);
      if (document.getElementById('private-reader-policy')) {
        window.location.replace(privateShelfUrl);
        return;
      }
      setBaseUrl(host.baseUrl);
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : '后台地址无效。');
    }
  };

  const onLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!api || loggingIn) return;
    setLoginError('');
    setLoggingIn(true);
    try {
      const result = await api.login(username, passphrase);
      saveSession(result.session);
      saveCurrentUser(result.user);
      setBooksSession(result.session);
      setUser(result.user);
      setPassphrase('');
      setCategoryFilter('');
      setSearch('');
      setBooksLoading(true);
      setBooksError('');
      setStage('ready');
    } catch {
      setLoginError('登录失败，请检查账号与后台地址。');
    } finally {
      setLoggingIn(false);
    }
  };

  const rememberBook = (id: string) => {
    if (!recentKey) return;
    setRecentId(id);
    try {
      localStorage.setItem(recentKey, id);
    } catch {
      // Reading is still available when local storage cannot be written.
    }
  };

  const openSettings = () => {
    setBaseUrlInput(baseUrl);
    setConfigError('');
    // A native modal makes even the visible playback bar inert. Leave it
    // operable while the rest of the shelf is inert during listening.
    if (nowPlaying) settingsDialog.current?.show();
    else settingsDialog.current?.showModal();
    setSettingsOpen(true);
  };
  const reloadBooks = useCallback(() => setBooksAttempt((attempt) => attempt + 1), []);
  const removeBook = useCallback((id: string) => {
    if (!getShelfSession()) return;
    setBooks(current => current.filter(book => book.id !== id));
    if (getNowPlaying()?.bookId === id) window.dispatchEvent(new Event('pbs:replace'));
  }, [getShelfSession]);
  const categories = useMemo(() => {
    const names = new Map<string, string>();
    for (const book of books) {
      if (book.category_id && book.category_name) names.set(book.category_id, book.category_name);
    }
    return Array.from(names).sort(([, a], [, b]) => a.localeCompare(b, 'zh-CN'));
  }, [books]);
  const terms = normalizeSearch(search).split(/\s+/u).filter(Boolean);
  const filtered = terms.length > 0 || !!categoryFilter;
  const playingBook = books.find((book) => book.id === nowPlaying?.bookId);
  const featured = filtered ? undefined : playingBook ?? books.find((book) => book.id === recentId);
  const visibleBooks = books.filter((book) => {
    if (book === featured || (categoryFilter && book.category_id !== categoryFilter)) return false;
    if (!terms.length) return true;
    const title = normalizeSearch(book.title);
    const author = normalizeSearch(book.author);
    return terms.every((term) => title.includes(term) || author.includes(term));
  });
  const ready = stage === 'ready';
  const hostForm = (
    <form className={s['form']} onSubmit={onSaveBaseUrl}>
      <label>后台地址<Input value={baseUrlInput} placeholder='http://127.0.0.1:8787' inputMode='url'
        required onChange={(event) => setBaseUrlInput(event.target.value)} /></label>
      <Button className={s['primary']} type='submit'>保存</Button>
      {configError && <p className={s['error']} role='alert'>{configError}</p>}
    </form>
  );
  const accountLinks = <ShelfAccountLinks ready={ready} admin={user?.role === 'admin'}
    sourceUrl={capabilities?.source_url ?? null} onLogout={onLogout} />;

  return (
    <>
      <Head>
        <title>私有书架 · Private Bookshelf</title>
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <meta name='description' content='在自己的服务器上阅读和听书。' />
        <meta name='theme-color' media='(prefers-color-scheme: light)' content='#ffffff' />
        <meta name='theme-color' media='(prefers-color-scheme: dark)' content='#101b19' />
        <meta name='apple-mobile-web-app-title' content='私有书架' />
        <link rel='manifest' href={`${privateShelfUrl}private-bookshelf.webmanifest`} />
        <link rel='icon' href={`${privateShelfUrl}favicon.ico`} />
        <link rel='apple-touch-icon' sizes='256x256' href={`${privateShelfUrl}apple-touch-icon.png`} />
      </Head>
      <main className={s['page']}>
        <div className={s['shell']} id='books' inert={settingsOpen || undefined}>
          <header className={s['header']}>
            {ready && detailId && <a className={s['icon']} href='#books' aria-label='返回书架'><ChevronLeft /></a>}
            <h1>{ready ? detailId ? '书籍详情' : '我的书架' : '私有书架'}</h1>
            {ready && !detailId && books.length > 0 && (
              <div className={s['search']} role='search' aria-label='查找书籍'>
                <Search aria-hidden='true' />
                <Input ref={searchField} type='search' aria-label='搜索书籍' placeholder='搜索书名或作者'
                  value={search} onChange={(event) => setSearch(event.target.value)} />
                {search && <Button className={s['icon']} aria-label='清除搜索' onClick={() => {
                  setSearch('');
                  searchField.current?.focus();
                }}><X size={18} /></Button>}
              </div>
            )}
            {baseUrl && <Button className={s['icon']} disabled={loggingIn} aria-haspopup='dialog' aria-label='设置'
              title='设置' onClick={openSettings}><CircleUserRound size={25} /></Button>}
          </header>

          {stage === 'loading' && <p role='status'>正在打开书架…</p>}
          {(stage === 'login' || stage === 'setup') && (
            <section className={s['auth']}>
              <BookOpen size={36} aria-hidden='true' />
              {stage === 'setup' ? <>
                <h2>连接书架</h2>
                <p>请输入服务器的 HTTP 或 HTTPS 根地址。</p>
                {hostForm}
              </> : <>
                <h2>登录</h2>
                {connectionError && <p className={s['error']} role='status'>{connectionError}</p>}
                {capabilities && <p>已连接 {capabilities.name}</p>}
                <form className={s['form']} onSubmit={onLogin}>
                  <label>用户名<Input autoComplete='username' required value={username}
                    onChange={(event) => setUsername(event.target.value)} /></label>
                  <label>密码<Input autoComplete='current-password' type='password' required value={passphrase}
                    onChange={(event) => setPassphrase(event.target.value)} /></label>
                  <Button className={s['primary']} type='submit' disabled={loggingIn}>{loggingIn ? '登录中…' : '登录'}</Button>
                  {loginError && <p className={s['error']} role='alert'>{loginError}</p>}
                </form>
              </>}
            </section>
          )}
          {ready && detailId && api && booksSession && (
            <ShelfBookDetail key={detailId}
              bookId={detailId} api={api} loadCover={loadCover} readerHref={bookUrl(detailId)} resumeAvailable={isPrivateReader}
              nowPlaying={nowPlaying?.bookId === detailId ? nowPlaying : null} isCurrent={getShelfSession}
              onOpen={() => rememberBook(detailId)} onSessionExpired={reloadBooks} onUnavailable={removeBook} />
          )}
          {ready && !detailId && (
            <section aria-labelledby='books-heading'>
              {featured && api && <ShelfFeatured key={JSON.stringify([recentKey, featured.id])} book={featured}
                api={api} loadCover={loadCover} nowPlaying={playingBook ? nowPlaying : null} isCurrent={getShelfSession}
                onSessionExpired={reloadBooks} onUnavailable={removeBook}
                readerHref={bookUrl(featured.id)} onOpen={() => rememberBook(featured.id)} />}
              <div className={s['listHeading']}>
                <h2 id='books-heading' aria-label='可读书籍'>
                  {categories.find(([id]) => id === categoryFilter)?.[1] ?? '全部书籍'}
                </h2>
                {categories.length > 0 && <div className={s['category']}>
                  <ListFilter size={21} aria-hidden='true' />
                  <Select aria-label='分类' title='分类' value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
                    <option value=''>全部书籍</option>
                    {categories.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </Select>
                </div>}
              </div>
              {!booksLoading && !booksError && filtered && <p role='status'>
                {visibleBooks.length ? `找到 ${visibleBooks.length} 本书` : '没有符合条件的书籍。'}
              </p>}
              {booksLoading && <p role='status'>正在读取书目…</p>}
              {booksError && <div className={s['row']}>
                <p className={s['error']} role='alert'>{booksError}</p>
                <Button className={s['secondary']} onClick={reloadBooks}>重试</Button>
              </div>}
              {visibleBooks.length > 0 && (
                <ul className={s['books']} role='list'>
                  {visibleBooks.map((book) => {
                    const metadata = [book.author, book.category_name, book.age_min !== null && `${book.age_min}+`]
                      .filter(Boolean).join(' · ');
                    const metadataId = metadata ? `book-meta-${encodeURIComponent(book.id)}` : undefined;
                    return <li key={book.id}>
                      <a className='book-link' aria-label={book.title} aria-describedby={metadataId}
                        href={bookUrl(book.id)} onClick={() => rememberBook(book.id)}>
                        <ShelfBookCover bookId={book.id} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
                        <span className={s['label']}>
                          <strong>{book.title}</strong>
                          {metadata && <small id={metadataId}>{metadata}</small>}
                        </span>
                      </a>
                      <a className={s['icon']} aria-label={`查看《${book.title}》详情`} title='详情' href={`#book/${encodeURIComponent(book.id)}`}>
                        <ChevronRight size={19} />
                      </a>
                    </li>;
                  })}
                </ul>
              )}
              {!booksLoading && !booksError && books.length === 0 && <p>暂无可读书籍。</p>}
            </section>
          )}
          {baseUrl && !settingsOpen && <footer>{accountLinks}</footer>}
        </div>
        {baseUrl && <dialog ref={settingsDialog} aria-labelledby='settings-heading'
          onKeyDown={event => { if (event.key === 'Escape') settingsDialog.current?.close(); }} onClose={() => setSettingsOpen(false)}>
          <header className={s['header']}>
            <Button className={s['icon']} aria-label='关闭' onClick={() => settingsDialog.current?.close()}><ChevronLeft /></Button>
            <h2 id='settings-heading'>设置</h2>
            <span className={s['badge']}>{connectionError ? '未连接' : capabilities ? '已连接' : '连接中…'}</span>
          </header>
          {settingsOpen && <ShelfSettings api={ready ? api : null} user={user} capabilities={capabilities}
            connectionError={connectionError} hostForm={hostForm} hasPlayer={!!playingBook}
            onClose={() => settingsDialog.current?.close()}>{accountLinks}</ShelfSettings>}
        </dialog>}
      </main>
      <style jsx global>{`body { margin: 0; }`}</style>
    </>
  );
}
