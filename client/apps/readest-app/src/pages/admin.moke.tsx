import '@/utils/polyfill';
import Head from 'next/head';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ApiError, PrivateBookshelfApi, clearSession, loadHostConfig, loadSession,
  type AdminBook, type AdminUser, type BookCategory, type BookGroup, type ImportedBook,
} from '@/services/privateBookshelf';
import { AdminBooks, BookDetail, BookStatus, ManualBook, bookHref, type BookFilters } from '@/components/privateBookshelf/AdminBooks';
import { AdminBookVersions } from '@/components/privateBookshelf/AdminBookVersions';
import { AdminAudit } from '@/components/privateBookshelf/AdminAudit';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import type { AdminBookTaskQuery, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';
import { AdminBookCast } from '@/components/privateBookshelf/AdminBookCast';
import { AdminAiProviders, AdminAiSettings } from '@/components/privateBookshelf/AdminAiProviders';
import { AdminAiBook, AdminAiJobs, AdminImportedAiStatus } from '@/components/privateBookshelf/AdminAiJobs';
import { AdminBookAudio } from '@/components/privateBookshelf/AdminAudioBook';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { AdminAudioStorage } from '@/components/privateBookshelf/AdminAudioStorage';
import { AdminPlaybackQuality } from '@/components/privateBookshelf/AdminPlaybackQuality';
import type { QualityQuery, QualitySection } from '@/services/privateBookshelf/qualityTypes';
import { AdminCollections, GroupDetail, groupHref } from '@/components/privateBookshelf/AdminCollections';
import { AdminCleanupProfiles } from '@/components/privateBookshelf/AdminCleanupProfiles';
import { AdminMembers, BookAccess, MemberDetail, accessSettings, memberHref } from '@/components/privateBookshelf/AdminMembers';
import { AdminEmpty, AdminTitle, type AdminMutation } from '@/components/privateBookshelf/AdminUi';
import { AdminTtsGroups, AdminTtsProviders } from '@/components/privateBookshelf/AdminTts';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';
import { AdminLayout } from '@/components/privateBookshelf/AdminLayout';
import { AdminBookImports } from '@/components/privateBookshelf/AdminBookImports';

type AdminData = { books: AdminBook[]; categories: BookCategory[]; groups: BookGroup[]; users: AdminUser[] };
type AdminResource = keyof AdminData;
type AdminError = { message: string; switchAccount?: boolean; read?: boolean };
const emptyData: AdminData = { books: [], categories: [], groups: [], users: [] };
const resources = (route: string): AdminResource[] => {
  const [section, id, tab] = route.split('?')[0]!.split('/');
  switch (section) {
    case 'home': return ['books', 'categories', 'groups', 'users'];
    case 'books': return !id ? ['books', 'categories'] : ['versions', 'characters', 'cast', 'audio'].includes(tab ?? '')
      ? ['books'] : ['books', 'categories', 'groups', 'users'];
    case 'upload': return ['books', 'categories', 'users'];
    case 'collections': return id ? ['books', 'groups', 'users'] : ['books', 'categories', 'groups'];
    case 'new-group': return ['books'];
    case 'users': return id ? ['books', 'groups', 'users'] : ['users'];
    case 'new-user': return ['books', 'groups'];
    case 'playback-quality': return ['books', 'users'];
    case 'jobs': return id ? [] : ['books'];
    case 'tasks': case 'storage': case 'audio-jobs': return ['books'];
    default: return [];
  }
};
const sessionId = (session: ReturnType<typeof loadSession>) => session?.loginId ?? session?.refreshToken ?? null;

function errorMessage(failure: unknown, loading: boolean): AdminError {
  const status = failure instanceof ApiError ? failure.status : 0;
  if (status === 401) return { message: '登录已过期，请重新登录管理员账号。', switchAccount: true };
  if (status === 403) return { message: '当前账号没有管理权限，请切换到管理员账号。', switchAccount: true };
  if (loading) return { message: '暂时无法读取管理数据，请重试。', read: true };
  if (failure instanceof ApiError && failure.code === 'book_changed') return { message: '书名或正文版本已变化，请核对书籍后重新确认删除。' };
  if (status === 400 || status === 422) return { message: '操作失败，请检查表单内容。' };
  if (status === 404) return { message: '该项目已不存在，请刷新管理数据后重试。' };
  if (status === 409) return { message: '操作与现有记录冲突，请检查名称是否重复或项目是否仍在使用。' };
  if (status === 413) return { message: '文件超过大小限制。' };
  if (status === 415) return { message: '文件格式不受支持，请选择 PNG、JPEG 或 WebP。' };
  return { message: '操作失败，请检查网络连接后重试。' };
}

function decodeId(value: string | undefined) {
  try { return decodeURIComponent(value ?? ''); }
  catch { return ''; }
}

function AdminOverview({ data }: { data: AdminData }) {
  const published = data.books.filter((book) => book.enabled).length;
  const members = data.users.filter((user) => user.role === 'member');
  return <>
    <AdminTitle title='管理概览' description='查看书库的上架情况和读者账号。'
      actions={<a href='#upload' className='pbs-admin-button primary'>导入书籍</a>} />
    <div className='pbs-admin-grid metrics'>
      <section className='pbs-admin-panel pbs-admin-metric'><h2>已上架</h2><strong>{published}</strong>
        <small>书库共 {data.books.length} 本</small></section>
      <section className='pbs-admin-panel pbs-admin-metric'><h2>未上架</h2><strong>{data.books.length - published}</strong>
        <small>包括停用或待启用的书籍</small></section>
      <section className='pbs-admin-panel pbs-admin-metric'><h2>读者成员</h2><strong>{members.length}</strong>
        <small>{members.filter((member) => !member.disabled).length} 位已启用</small></section>
    </div>
    <div className='pbs-admin-grid'>
      <section className='pbs-admin-panel pbs-admin-stack'><h2>书库管理</h2>
        <p className='pbs-admin-caption'>更新书籍资料和上架状态，维护 {data.categories.length} 个分类与 {data.groups.length} 个分组。</p>
        <div className='pbs-admin-actions'><a href='#books' className='pbs-admin-button'>查看书库</a>
          <a href='#collections' className='pbs-admin-button'>管理分类与分组</a></div>
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'><h2>成员与权限</h2>
        <p className='pbs-admin-caption'>配置指定书籍、分组与年龄限制，并查看服务端计算的可读结果。</p>
        <a href='#users' className='pbs-admin-button'>管理成员</a>
      </section>
    </div>
  </>;
}

function ImportSection({ api, data, active, busy, onLibraryChanged, mutateBook, mutateMember }: {
  api: PrivateBookshelfApi; data: AdminData; active: boolean; busy: boolean; onLibraryChanged: () => Promise<boolean>;
  mutateBook: AdminMutation; mutateMember: AdminMutation;
}) {
  const [receipts, setReceipts] = useState<ImportedBook[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const imported = receipts.find((item) => item.id === selectedId);
  const [grantUserId, setGrantUserId] = useState('');
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const book = data.books.find((item) => item.id === imported?.id) ?? imported;
  const eligible = (user: AdminUser) => user.role === 'member' && !user.disabled && accessSettings(user).access_scope === 'selected';
  const members = data.users.filter(eligible);
  const member = members.find((item) => item.id === grantUserId);

  useEffect(() => { if (imported) resultHeading.current?.focus(); }, [imported]);

  async function onConfirmed(books: ImportedBook[]) {
    setReceipts((current) => [...books, ...current]);
    setSelectedId(books[0]!.id);
    setGrantUserId('');
    await onLibraryChanged();
  }

  return <>
    <AdminTitle title='导入书籍' description='逐本核对目录、正文和书籍资料，可单独确认，也可将审核过的书加入批量确认。'
      actions={<a href='#manual' className='pbs-admin-button'>手动录入</a>} />
    <div className='pbs-admin-grid detail'>
      <AdminBookImports api={api} categories={data.categories} disabled={busy} onConfirmed={onConfirmed} />
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2 ref={resultHeading} tabIndex={-1}>授权与启用</h2>
        {receipts.length > 1 && <label className='pbs-admin-field'>本次已入库书籍
          <select value={selectedId} disabled={busy} onChange={(event) => {
            setSelectedId(event.target.value);
            setGrantUserId('');
          }}>
            {receipts.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>}
        {!book ? <p className='pbs-admin-caption'>确认入库后，可在此授予成员阅读权限并上架书籍。</p>
          : <>
            <div role='status' className='pbs-admin-actions'><strong>《{book.title}》已入库</strong><BookStatus enabled={book.enabled} /></div>
            {(imported?.start_ordinal ?? 1) > 1 && <p>预览第 {imported?.start_ordinal} 章成为入库第 1 章。</p>}
            {active && <AdminImportedAiStatus key={book.id} api={api} bookId={book.id} />}
            <p className='pbs-admin-caption'>上架后，访问范围和年龄限制均满足的成员可以阅读。指定范围的成员可通过直接书单或分组获授此书。</p>
            {members.length ? <label className='pbs-admin-field'>指定书单用户
              <select aria-label='指定书单用户' value={grantUserId} disabled={busy} onChange={(event) => setGrantUserId(event.target.value)}>
                <option value=''>选择已有用户</option>
                {members.map((user) => <option key={user.id} value={user.id}>{user.username}</option>)}
              </select>
            </label> : <p className='pbs-admin-caption'>暂无启用且使用指定范围的成员。</p>}
            {member && (member.allowed_book_ids.includes(book.id) ? <p>该用户的直接书单已有此书。</p>
              : <button type='button' className='pbs-admin-button' disabled={busy} onClick={() => void mutateMember(async () => {
                const latest = (await api.adminUsers()).find((user) => user.id === member.id);
                if (!latest || !eligible(latest)) throw new ApiError(409, 'member changed');
                if (!latest.allowed_book_ids.includes(book.id)) {
                  await api.adminUpdateUser(latest.id, { allowed_book_ids: [...latest.allowed_book_ids, book.id] });
                }
              }, '已加入该用户的指定书单。')}>加入指定书单</button>)}
            <div className='pbs-admin-actions'>
              <a href={`#new-user/${encodeURIComponent(book.id)}`}>为这本书新建指定书单用户</a>
              <a href='#collections'>管理书籍分组</a>
            </div>
            <div className='pbs-admin-actions'>
              <a className='pbs-admin-button' href={bookHref(book.id)}>查看书籍资料与可读范围</a>
              {!book.enabled && <button type='button' className='pbs-admin-button primary' disabled={busy}
                onClick={() => void mutateBook(() => api.adminUpdateBook(book.id, { enabled: true }), '书籍已启用。')}>启用这本书</button>}
            </div>
          </>}
      </section>
    </div>
  </>;
}

export default function AdminPage() {
  const [api, setApi] = useState<PrivateBookshelfApi | null>();
  const [data, setData] = useState<Partial<AdminData>>({});
  const [sourceUrl, setSourceUrl] = useState<string | null>();
  const [error, setError] = useState<AdminError | null>(null);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [writing, setWriting] = useState(false);
  const [route, setRoute] = useState('home');
  const [openedImport, setOpenedImport] = useState(false);
  const [taskVersion, setTaskVersion] = useState(0);
  const [sessionVersion, setSessionVersion] = useState(0);
  const bookFilters = useRef<BookFilters>({ query: '', status: '', category: '', age: '', format: '' });
  const activeApi = useRef<PrivateBookshelfApi | null>(null);
  const activeRoute = useRef({ name: 'home', controller: new AbortController() });
  const denied = useRef(false);
  const stale = useRef(new Set<AdminResource>());
  const fresh = useRef(new Set<AdminResource>());
  const mutating = useRef(false);
  const refreshSequence = useRef(0);

  const clearData = useCallback(() => {
    ++refreshSequence.current;
    activeRoute.current.controller.abort();
    activeRoute.current.controller = new AbortController();
    fresh.current.clear();
    stale.current.clear();
    setData({});
    setNotice('');
    setLoading(false);
    setOpenedImport(false);
    bookFilters.current = { query: '', status: '', category: '', age: '', format: '' };
  }, []);

  const deny = useCallback((status: number) => {
    denied.current = true;
    clearData();
    setError(errorMessage(new ApiError(status, 'admin session rejected'), true));
  }, [clearData]);

  useEffect(() => {
    const host = loadHostConfig();
    let mounted = true;
    if (host) void new PrivateBookshelfApi({ host, session: () => null }).capabilities()
      .then((caps) => { if (mounted) setSourceUrl(caps.source_url); }).catch(() => undefined);
    let identity: string | null | undefined;
    const syncSession = () => {
      const session = loadSession();
      const id = sessionId(session);
      if (id === identity) return;
      identity = id;
      activeApi.current = null;
      clearData();
      setSessionVersion((version) => version + 1);
      denied.current = false;
      mutating.current = false;
      setWriting(false);
      if (!host || !session) {
        setApi(null);
        setError({ message: host ? '请返回书架，用管理员账号登录后进入后台。' : '尚未配置后台地址。' });
        return;
      }
      let boundId = id;
      let renewedToken: string | undefined;
      const readSignals = new WeakMap<Headers, AbortSignal>();
      const getSession = () => {
        const latest = loadSession();
        return activeApi.current === client && sessionId(latest) === boundId ? latest : null;
      };
      const client = new PrivateBookshelfApi({ host, session: getSession, onSessionRefreshed: (latest) => {
        if (!getSession()) return;
        // rotate() already persisted via the shared storage layer.
        identity = boundId = sessionId(latest);
        renewedToken = latest.accessToken;
      }, fetchImpl: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const isAdmin = path.startsWith('/api/admin/') || path === '/api/tts/usage';
        const isRenewal = path === '/api/auth/refresh';
        if ((isAdmin || isRenewal) && (!getSession() || denied.current)) throw new DOMException('Session changed', 'AbortError');
        if (isAdmin && (!init?.method || init.method === 'GET')) {
          const headers = init?.headers as Headers;
          const routeSignal = readSignals.get(headers) ?? activeRoute.current.controller.signal;
          readSignals.set(headers, routeSignal);
          const signal = init?.signal ? AbortSignal.any([routeSignal, init.signal]) : routeSignal;
          init = { ...init, signal, cache: 'no-store' };
        }
        const response = await fetch(input, init);
        init?.signal?.throwIfAborted();
        if ((isAdmin || isRenewal) && !getSession()) throw new DOMException('Session changed', 'AbortError');
        if (isRenewal && (response.status === 400 || response.status === 401 || response.status === 403)) deny(401);
        if (isAdmin && response.status === 403) deny(403);
        if (isAdmin && response.status === 401 && renewedToken &&
            new Headers(init?.headers).get('authorization') === `Bearer ${renewedToken}`) deny(401);
        if (isAdmin && response.ok) renewedToken = undefined;
        return response;
      } });
      activeApi.current = client;
      setApi(client);
      setError(null);
      setLoading(true);
      if (activeRoute.current.name === 'upload') setOpenedImport(true);
    };
    const syncRoute = () => {
      syncSession();
      const hashRoute = window.location.hash.slice(1) || 'home';
      const next = hashRoute.replace(/^(books\/[^/]+)\/tts$/, '$1/cast');
      if (next !== hashRoute) window.history.replaceState(window.history.state, '', `#${next}`);
      if (next === activeRoute.current.name) return;
      activeRoute.current.controller.abort();
      activeRoute.current = { name: next, controller: new AbortController() };
      ++refreshSequence.current;
      setError((current) => current?.read ? null : current);
      if (next === 'upload' && activeApi.current && !denied.current) setOpenedImport(true);
      if (next.startsWith('books/')) setNotice('');
      setRoute(next);
    };
    const events = ['storage', 'pbs:session', 'focus'] as const;
    syncRoute();
    window.addEventListener('hashchange', syncRoute);
    for (const event of events) window.addEventListener(event, syncSession);
    return () => {
      mounted = false;
      activeApi.current = null;
      activeRoute.current.controller.abort();
      window.removeEventListener('hashchange', syncRoute);
      for (const event of events) window.removeEventListener(event, syncSession);
    };
  }, [clearData, deny]);

  const refresh = useCallback(async (force: AdminResource[] = []) => {
    if (!api || api !== activeApi.current || denied.current) return false;
    const sequence = ++refreshSequence.current;
    const needed = resources(activeRoute.current.name).filter((key) => force.includes(key) || !fresh.current.has(key));
    setLoading(needed.length > 0);
    if (!needed.length) return true;
    for (const key of needed) fresh.current.delete(key);
    const read = { books: () => api.adminBooks(), categories: () => api.adminCategories(),
      groups: () => api.adminBookGroups(), users: () => api.adminUsers() };
    try {
      const entries = await Promise.all(needed.map(async (key) => [key, await read[key]()] as const));
      if (sequence !== refreshSequence.current) return false;
      for (const key of needed) {
        fresh.current.add(key);
        stale.current.delete(key);
      }
      setData((current) => ({ ...current, ...Object.fromEntries(entries) }));
      setError((current) => current?.read ? null : current);
      return true;
    } catch (failure) {
      if (sequence !== refreshSequence.current) return false;
      const nextError = errorMessage(failure, true);
      if (nextError.switchAccount) deny((failure as ApiError).status);
      else setError(nextError);
      return false;
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [api, deny]);

  useEffect(() => { void refresh(); }, [refresh, route]);
  const ready = !!api && !error?.switchAccount;
  const pageRoute = /^playback-quality(?:\/|\?|$)/.test(route) ? route.split('?', 1)[0]! : route;
  const qualitySearch = route.includes('?') ? route.slice(route.indexOf('?') + 1) : undefined;
  const required = resources(pageRoute);
  const busy = writing || required.some((key) => stale.current.has(key));

  const invalidate = async (affected: AdminResource[], tasks = false) => {
    if (api !== activeApi.current || denied.current) return false;
    for (const key of affected) {
      fresh.current.delete(key);
      if (data[key] !== undefined) stale.current.add(key);
    }
    if (tasks) setTaskVersion((version) => version + 1);
    return refresh();
  };

  const mutate = (affected: AdminResource[], tasks = false): AdminMutation => async (work, success) => {
    if (mutating.current || busy || api !== activeApi.current || denied.current) return false;
    mutating.current = true;
    setWriting(true);
    setError(null);
    setNotice('');
    try {
      await work();
      if (api !== activeApi.current || denied.current) return false;
      setNotice(success);
      await invalidate(affected, tasks);
      return api === activeApi.current && !denied.current;
    } catch (failure) {
      if (api !== activeApi.current || denied.current) return false;
      const nextError = errorMessage(failure, false);
      if (failure instanceof ApiError && nextError.switchAccount) deny(failure.status);
      else setError(nextError);
      return false;
    } finally {
      if (api === activeApi.current) {
        mutating.current = false;
        setWriting(false);
      }
    }
  };
  const mutateBook = mutate(['books']);
  const mutateMember = mutate(['users']);
  const refreshBookContent = () => invalidate(['books'], true);

  const [section, pathId, subpage, detailId] = pageRoute.split('/');
  const bookTab = subpage === 'versions' || subpage === 'characters' || subpage === 'cast' || subpage === 'audio'
    ? subpage : undefined;
  const regenerateSubject = bookTab === 'audio' && detailId === 'regenerate' ? decodeId(route.split('/')[4]) : '';
  const regenerateCharacter = regenerateSubject === 'narration' ? null : regenerateSubject || undefined;
  const current = section === 'manual' ? 'books' : section === 'new-user' ? 'users' : section === 'new-group' ? 'collections'
    : section === 'analysis-settings' ? 'ai-providers' : section;
  const coverLoad = useCallback((id: string, signal: AbortSignal) => api!.adminBookCover(id, signal), [api]);
  const loadTasks = useCallback((query: AdminTaskQuery) => api!.adminTasks(query), [api]);
  const loadTaskBooks = useCallback((query: AdminBookTaskQuery) => api!.adminTaskBooks(query), [api]);
  const loadPlaybackQuality = useCallback((section: QualitySection, query?: QualityQuery, id?: string) =>
    api!.adminPlaybackQuality(section, query, id), [api]);
  let content: ReactNode;
  const view = { ...emptyData, ...data };
  if (api && ready && required.every((key) => data[key] !== undefined)) {
    const { books, categories, groups, users } = view;
    const book = section === 'books' && pathId ? books.find(({ id }) => id === decodeId(pathId)) : undefined;
    const user = section === 'users' && pathId ? users.find(({ id }) => id === decodeId(pathId)) : undefined;
    const group = section === 'collections' && pathId === 'groups' ? groups.find(({ id }) => id === decodeId(subpage)) : undefined;
    if (section === 'home') content = <AdminOverview data={view} />;
    if (section === 'tasks' && !pathId) content = <AdminTasks key={taskVersion} load={loadTasks} loadBookTasks={loadTaskBooks} books={books} />;
    if (section === 'ai-providers') content = <AdminAiProviders key={route} api={api} accountId={decodeId(pathId)} />;
    if (section === 'analysis-settings') content = <AdminAiSettings api={api} />;
    if (section === 'jobs') content = <AdminAiJobs key={route} api={api} books={books} jobId={decodeId(pathId)} />;
    if (section === 'speech' && (!pathId || pathId === 'account')) {
      content = <AdminTtsProviders key={route} api={api} accountId={decodeId(subpage)} />;
    }
    if (section === 'voice-groups' && (!pathId || pathId === 'new' || pathId === 'edit')) {
      content = <AdminTtsGroups key={route} api={api} groupId={decodeId(subpage)} creating={pathId === 'new'} />;
    }
    if (section === 'tts-usage') content = <AdminTtsUsage api={api} />;
    if (section === 'audit' && !pathId) content = <AdminAudit api={api} />;
    if (section === 'audio-jobs') content = <AdminAudioJobs key={route} api={api} books={books}
      initialBookId={decodeId(pathId)} jobId={decodeId(subpage) || undefined} />;
    if (section === 'storage') content = <AdminAudioStorage api={api} books={books} />;
    if (section === 'playback-quality' && !detailId) {
      const qualitySection = pathId === 'live' || pathId === 'sessions' || pathId === 'incidents' ? pathId
        : !pathId ? 'overview' : undefined;
      const qualityId = decodeId(subpage);
      if (qualitySection && (!subpage || (qualityId && (qualitySection === 'sessions' || qualitySection === 'incidents')))) {
        content = <AdminPlaybackQuality section={qualitySection} id={qualityId || undefined}
          search={qualitySearch} load={loadPlaybackQuality} books={books} users={users} />;
      }
    }
    if (section === 'books' && !pathId) content = <AdminBooks books={books} categories={categories}
      loadCover={coverLoad} initialFilters={bookFilters.current} onFiltersChange={(next) => { bookFilters.current = next; }} />;
    if (book) content = <BookDetail key={book.id} book={book} categories={categories} groups={groups} busy={busy} mutate={mutateBook}
      update={(id, fields) => api.adminUpdateBook(id, fields)}
      onDelete={async (input) => {
        const removed = await mutate(['books', 'groups', 'users'], true)(async () => {
          try { await api.adminDeleteBookPermanently(book.id, input); }
          catch (failure) {
            if (failure instanceof ApiError && (failure.status === 404 || failure.code === 'book_changed')) await refresh(['books']);
            throw failure;
          }
        }, '书籍已永久删除。');
        if (removed && activeRoute.current.name === route) window.location.hash = 'books';
        return removed;
      }}
      covers={{ load: coverLoad, upload: (id, file) => api.adminSetBookCover(id, file), remove: (id) => api.adminDeleteBookCover(id) }}
      access={<BookAccess api={api} books={books} book={book} users={users} groups={groups} />}
      tab={bookTab}
      characters={<AdminAiBook key={book.id} api={api} book={book} jobId={decodeId(detailId)} />}
      cast={<AdminBookCast api={api} book={book} />}
      audio={<AdminBookAudio key={route} api={api} book={book} regenerateCharacter={regenerateCharacter} />}
      versions={<AdminBookVersions api={api} book={book} active={bookTab === 'versions'} busy={busy} refreshAdmin={refreshBookContent} />} />;
    if (section === 'manual') content = <ManualBook busy={busy} create={async (input) => {
      if (await mutate(['books'], true)(() => api.adminCreateBook(input), '书籍已创建。') && activeRoute.current.name === route) {
        window.location.hash = 'books';
      }
    }} />;
    if (section === 'cleanup-profiles' && !pathId) content = <AdminCleanupProfiles api={api} />;
    if (section === 'collections' && !pathId) content = <AdminCollections books={books} categories={categories} groups={groups} busy={busy}
      mutate={mutate(['books', 'categories'])}
      categoryActions={{ create: (input) => api.adminCreateCategory(input), update: (id, input) => api.adminUpdateCategory(id, input),
        remove: (id) => api.adminDeleteCategory(id) }} />;
    if (section === 'new-group' || group) content = <GroupDetail key={group?.id ?? 'new-group'} group={group} books={books} busy={busy}
      granteeCount={group ? users.filter((member) => {
        const access = accessSettings(member);
        return member.role === 'member' && access.access_scope === 'selected' && access.allowed_group_ids.includes(group.id);
      }).length : 0}
      save={async (input) => {
        if (group) await mutate(['groups'])(() => api.adminUpdateBookGroup(group.id, input), '分组已保存。');
        else {
          let id = '';
          if (await mutate(['groups'])(async () => { id = (await api.adminCreateBookGroup(input)).id; }, '分组已创建。') &&
              activeRoute.current.name === route) window.location.hash = groupHref(id);
        }
      }} remove={group ? async () => {
        const removed = await mutate(['groups', 'users'])(() => api.adminDeleteBookGroup(group.id), '分组已删除。');
        if (removed && activeRoute.current.name === route) window.location.hash = 'collections';
        return removed;
      } : undefined} />;
    if (section === 'users' && !pathId) content = <AdminMembers users={users} />;
    if (section === 'new-user' || user) content = <MemberDetail key={route} api={api} user={user} books={books} groups={groups}
      initialBookId={section === 'new-user' ? books.find(({ id }) => id === decodeId(pathId))?.id : undefined}
      busy={busy} mutate={mutateMember} onCreate={async (input) => {
        let id = '';
        if (await mutateMember(async () => { id = (await api.adminCreateUser(input)).id; }, '用户已创建。') &&
            activeRoute.current.name === route) window.location.hash = memberHref(id);
      }} />;
    if (!content && section !== 'upload') content = <>
      <AdminTitle title='页面不可用' />
      <section className='pbs-admin-panel'><AdminEmpty>所选项目不存在或已被移除。</AdminEmpty></section>
    </>;
  }

  return <>
    <Head><title>后台管理 · 私有书架</title><meta name='viewport' content='width=device-width, initial-scale=1, viewport-fit=cover' /></Head>
    <AdminLayout key={sessionVersion} current={current} route={pageRoute} ready={ready} sourceUrl={sourceUrl}>
      {!ready && <AdminTitle title='后台管理' />}
      <div className='pbs-admin-feedback'>
        {error && <p role='alert' className='pbs-admin-message error'>{error.message}</p>}
        {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
        {error?.switchAccount && <button className='pbs-admin-button primary' type='button' onClick={async () => {
          const id = sessionId(loadSession());
          try { await api?.logout(); }
          finally {
            if (sessionId(loadSession()) === id) clearSession();
            window.location.assign('/readest/');
          }
        }}>切换账号</button>}
        {api && error && !error.switchAccount && <button className='pbs-admin-button' type='button' disabled={writing || loading}
          onClick={() => void refresh(error.read ? [] : required)}>刷新管理数据</button>}
        {loading && <p role='status'>正在读取管理数据…</p>}
      </div>
      {content}
      {api && ready && openedImport && data.books && data.categories && data.users && <div hidden={section !== 'upload'}>
        <ImportSection api={api} data={view} active={section === 'upload'} busy={busy} onLibraryChanged={refreshBookContent}
          mutateBook={mutateBook} mutateMember={mutateMember} />
      </div>}
    </AdminLayout>
  </>;
}
