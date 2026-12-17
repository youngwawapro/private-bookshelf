import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import {
  SESSION_RECOVERY_TTL_MS,
  canPersistRotatedSession,
  clearSession,
  loadSession,
  persistRotatedSession,
  saveSession,
  type Session,
  type SessionStorage,
} from '@/services/privateBookshelf/session';

const SESSION_INFO_KEY = 'private-bookshelf:session-info';
const RECOVERY_KEY = 'private-bookshelf:session-recovery';
const ACCESS_KEY = 'private-bookshelf:access-token';
const REFRESH_KEY = 'private-bookshelf:refresh-token';

/**
 * One in-memory store. Sharing one instance between two "windows" models
 * localStorage; giving each window its own models sessionStorage.
 * `failWrite(key, value)` simulates quota/privacy write failures.
 */
function memoryStorage(
  initial: Record<string, string> = {},
  failWrite?: (key: string, value: string) => boolean,
) {
  const data = new Map(Object.entries(initial));
  const storage: SessionStorage & { data: Map<string, string> } = {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => {
      if (failWrite?.(key, value)) throw new Error('quota exceeded');
      data.set(key, value);
    }),
    removeItem: vi.fn((key: string) => { data.delete(key); }),
  };
  return storage;
}

const login1: Session = { accessToken: 'access-1', refreshToken: 'refresh-1', loginId: 'login-1' };
const rotated1: Session = { accessToken: 'access-2', refreshToken: 'refresh-2', loginId: 'login-1' };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearSession();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSession();
  localStorage.clear();
  sessionStorage.clear();
});

describe('single-entry session storage', () => {
  it('persists as one key write and removes legacy split keys', () => {
    const storage = memoryStorage({ [ACCESS_KEY]: 'old-access', [REFRESH_KEY]: 'old-refresh' });
    const saved = saveSession(rotated1, storage);
    // One write only: no intermediate state mixing old and new tokens.
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(storage.setItem).toHaveBeenCalledWith(SESSION_INFO_KEY, expect.any(String));
    expect(storage.data.has(ACCESS_KEY)).toBe(false);
    expect(storage.data.has(REFRESH_KEY)).toBe(false);
    expect(loadSession(storage)).toEqual(saved);
  });

  it('a failed save leaves the previous stored session completely untouched', () => {
    const storage = memoryStorage(
      { [SESSION_INFO_KEY]: JSON.stringify(login1) },
      () => true,
    );
    expect(() => saveSession(rotated1, storage)).toThrow('quota exceeded');
    expect(loadSession(storage)).toEqual(login1);
  });

  it('migrates legacy split keys to the single entry with a stable loginId', () => {
    const legacy = { [ACCESS_KEY]: 'legacy-access', [REFRESH_KEY]: 'legacy-refresh' };
    const windowA = memoryStorage(legacy);
    const windowB = memoryStorage(legacy);
    const first = loadSession(windowA);
    expect(first?.accessToken).toBe('legacy-access');
    expect(first?.refreshToken).toBe('legacy-refresh');
    expect(first?.loginId).toBeTruthy();
    // Every window derives the same loginId, hence the same refresh lock.
    expect(loadSession(windowB)?.loginId).toBe(first?.loginId);
    expect(windowA.data.has(ACCESS_KEY)).toBe(false);
    expect(windowA.data.has(REFRESH_KEY)).toBe(false);
    expect(JSON.parse(windowA.data.get(SESSION_INFO_KEY)!)).toEqual(first);
    expect(loadSession(windowA)).toEqual(first);
  });
});

describe('shared recovery when the primary write fails', () => {
  it('is visible to another window/instance and never stores the consumed token', () => {
    // Primary session writes fail (quota); the smaller recovery entry lands.
    let primaryWritable = true;
    const shared = memoryStorage(
      { [SESSION_INFO_KEY]: JSON.stringify(login1) },
      (key) => key === SESSION_INFO_KEY && !primaryWritable,
    );
    primaryWritable = false;
    expect(persistRotatedSession(rotated1, login1.refreshToken, shared)).toBe('recovery');

    const recoveryRaw = shared.data.get(RECOVERY_KEY)!;
    expect(recoveryRaw).toBeTruthy();
    // Only a fingerprint of the consumed token is retained, never plaintext.
    expect(recoveryRaw).not.toContain(login1.refreshToken);
    expect(JSON.parse(recoveryRaw).consumedFingerprint).toBeTruthy();

    // A different window (own sessionStorage) sharing localStorage resolves
    // the successor instead of replaying the consumed refresh-1.
    const otherTab = memoryStorage();
    expect(loadSession(shared, { recoveryStorage: otherTab })).toEqual(rotated1);

    // Once the primary store recovers, the next load promotes the recovery
    // session into the single primary entry and deletes the duplicate.
    primaryWritable = true;
    expect(loadSession(shared, { recoveryStorage: otherTab })).toEqual(rotated1);
    expect(JSON.parse(shared.data.get(SESSION_INFO_KEY)!)).toEqual(rotated1);
    expect(shared.data.has(RECOVERY_KEY)).toBe(false);
  });

  it('survives several rotations against a still-failing primary store', () => {
    const shared = memoryStorage(
      { [SESSION_INFO_KEY]: JSON.stringify(login1) },
      (key) => key === SESSION_INFO_KEY,
    );
    const rotated2: Session = { accessToken: 'access-3', refreshToken: 'refresh-3', loginId: 'login-1' };
    expect(persistRotatedSession(rotated1, 'refresh-1', shared)).toBe('recovery');
    expect(persistRotatedSession(rotated2, 'refresh-2', shared)).toBe('recovery');
    // Primary still holds refresh-1 (two generations stale); load must still
    // resolve refresh-3, and neither consumed token is retained in plaintext.
    expect(loadSession(shared)).toEqual(rotated2);
    const recoveryRaw = shared.data.get(RECOVERY_KEY)!;
    expect(recoveryRaw).not.toContain('refresh-1');
    expect(recoveryRaw).not.toContain('refresh-2');
  });

  it('falls back to per-tab storage plus a token-free tombstone for other windows', () => {
    // localStorage rejects both the full session and the recovery entry;
    // only the small tombstone fits. sessionStorage accepts the recovery.
    const shared = memoryStorage(
      { [SESSION_INFO_KEY]: JSON.stringify(login1) },
      (key, value) => key === RECOVERY_KEY ||
        (key === SESSION_INFO_KEY && value.includes('access-2')),
    );
    const tab = memoryStorage();
    expect(persistRotatedSession(rotated1, 'refresh-1', shared, { recoveryStorage: tab }))
      .toBe('recovery');
    expect(tab.data.has(RECOVERY_KEY)).toBe(true);

    // Originating tab, including after a page refresh (fresh load, same
    // sessionStorage), resolves the rotated session.
    expect(loadSession(shared, { recoveryStorage: tab })).toEqual(rotated1);

    // Another window cannot see the per-tab recovery: it must see no
    // session (re-login) rather than the consumed refresh-1, and the
    // tombstone left in shared storage contains no tokens at all.
    const otherTab = memoryStorage();
    expect(loadSession(shared, { recoveryStorage: otherTab })).toBeNull();
    const tombstoneRaw = shared.data.get(SESSION_INFO_KEY)!;
    expect(tombstoneRaw).not.toContain('refresh-1');
    expect(tombstoneRaw).not.toContain('access-1');
    expect(tombstoneRaw).not.toContain('refresh-2');
  });

  it('expires recovery and clears the stale primary instead of replaying', () => {
    const now = 1_700_000_000_000;
    const shared = memoryStorage(
      { [SESSION_INFO_KEY]: JSON.stringify(login1) },
      (key) => key === SESSION_INFO_KEY,
    );
    expect(persistRotatedSession(rotated1, 'refresh-1', shared, { now })).toBe('recovery');
    expect(loadSession(shared, { now: now + SESSION_RECOVERY_TTL_MS - 1 })).toEqual(rotated1);
    // Past the bounded residency window: no session, and both the stale
    // primary (consumed token) and the recovery duplicate are gone.
    expect(loadSession(shared, { now: now + SESSION_RECOVERY_TTL_MS + 1 })).toBeNull();
    expect(shared.data.has(SESSION_INFO_KEY)).toBe(false);
    expect(shared.data.has(RECOVERY_KEY)).toBe(false);
  });
});

describe('rotation preflight when no store accepts writes', () => {
  it('fails closed only when neither shared nor per-tab storage is writable', () => {
    const blocked = memoryStorage({ [SESSION_INFO_KEY]: JSON.stringify(login1) }, () => true);
    const blockedTab = memoryStorage({}, () => true);
    expect(canPersistRotatedSession(blocked, { recoveryStorage: blockedTab })).toBe(false);
    // A writable per-tab store (recovery + tombstone) is enough to proceed.
    expect(canPersistRotatedSession(blocked, { recoveryStorage: memoryStorage() })).toBe(true);
    // A writable shared store is enough on its own.
    const writable = memoryStorage({ [SESSION_INFO_KEY]: JSON.stringify(login1) });
    expect(canPersistRotatedSession(writable, { recoveryStorage: blockedTab })).toBe(true);
    // Nothing stored: not storage-backed, caller's in-memory responsibility.
    expect(canPersistRotatedSession(memoryStorage(), { recoveryStorage: blockedTab })).toBe(true);
  });
});

describe('session lifecycle: switch, logout, superseded rotation', () => {
  function withRecovery() {
    const shared = memoryStorage(
      { [SESSION_INFO_KEY]: JSON.stringify(login1) },
      (key, value) => key === SESSION_INFO_KEY && value.includes('access-2'),
    );
    const tab = memoryStorage();
    expect(persistRotatedSession(rotated1, 'refresh-1', shared, { recoveryStorage: tab }))
      .toBe('recovery');
    return { shared, tab };
  }

  it('account switch deletes recovery state and wins over it', () => {
    const { shared, tab } = withRecovery();
    const login2: Session = { accessToken: 'access-b', refreshToken: 'refresh-b', loginId: 'login-2' };
    saveSession(login2, shared, { recoveryStorage: tab });
    expect(shared.data.has(RECOVERY_KEY)).toBe(false);
    expect(tab.data.has(RECOVERY_KEY)).toBe(false);
    expect(loadSession(shared, { recoveryStorage: tab })).toEqual(login2);
  });

  it('a primary entry replaced by another login deletes stale recovery on load', () => {
    const { shared, tab } = withRecovery();
    const login2: Session = { accessToken: 'access-b', refreshToken: 'refresh-b', loginId: 'login-2' };
    shared.data.set(SESSION_INFO_KEY, JSON.stringify(login2));
    expect(loadSession(shared, { recoveryStorage: tab })).toEqual(login2);
    expect(shared.data.has(RECOVERY_KEY)).toBe(false);
  });

  it('logout clears primary and recovery; a vanished primary never resurrects it', () => {
    const { shared, tab } = withRecovery();
    clearSession(shared, { recoveryStorage: tab });
    expect(loadSession(shared, { recoveryStorage: tab })).toBeNull();
    expect(shared.data.has(RECOVERY_KEY)).toBe(false);
    expect(tab.data.has(RECOVERY_KEY)).toBe(false);

    // Logout in another window removes only the shared primary; this tab's
    // recovery copy must be dropped, not resurrected.
    const second = withRecovery();
    second.shared.data.delete(SESSION_INFO_KEY);
    expect(loadSession(second.shared, { recoveryStorage: second.tab })).toBeNull();
    expect(second.shared.data.has(RECOVERY_KEY)).toBe(false);
  });

  it('a rotation finishing after an account switch does not overwrite it', () => {
    const login2: Session = { accessToken: 'access-b', refreshToken: 'refresh-b', loginId: 'login-2' };
    const shared = memoryStorage({ [SESSION_INFO_KEY]: JSON.stringify(login2) });
    expect(persistRotatedSession(rotated1, 'refresh-1', shared)).toBe('superseded');
    expect(loadSession(shared)).toEqual(login2);
    expect(shared.data.has(RECOVERY_KEY)).toBe(false);
  });
});

describe('API instances share recovery through the storage layer', () => {
  it('a second instance adopts the rotated session and never replays the consumed token', async () => {
    saveSession(login1);
    // The rotated primary write fails once; recovery must carry it.
    const realSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage, key: string, value: string,
    ) {
      if (key === SESSION_INFO_KEY && value.includes('access-2')) {
        throw new Error('quota exceeded');
      }
      return realSetItem.call(this, key, value);
    });

    const refreshBodies: string[] = [];
    let acceptedAccess = 'access-2'; // access-1 already expired server-side
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        const presented = JSON.parse(String(init?.body)).refresh_token as string;
        refreshBodies.push(presented);
        const generation = Number(presented.split('-')[1]) + 1;
        return Response.json({
          access_token: `access-${generation}`,
          refresh_token: `refresh-${generation}`,
          access_expires_in_ms: 60_000,
        });
      }
      const authorization = new Headers(init?.headers).get('authorization');
      return authorization === `Bearer ${acceptedAccess}`
        ? Response.json({ books: [] })
        : new Response(null, { status: 401 });
    });

    // Shelf instance: bound getter re-reads shared storage.
    const shelf = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' },
      session: loadSession,
      onSessionRefreshed: () => { throw new Error('view went away'); },
      fetchImpl,
    });
    await expect(shelf.books()).resolves.toEqual([]);
    // Rotation landed in shared recovery despite the primary failure and
    // the throwing callback.
    expect(loadSession()?.refreshToken).toBe('refresh-2');

    // Reader/companion instance created before the rotation, still holding
    // the stale session in its getter: it must adopt refresh-2/access-2
    // from storage rather than presenting consumed refresh-1 again.
    const stale = { ...login1 };
    const reader = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' },
      session: () => stale,
      fetchImpl,
    });
    await expect(reader.books()).resolves.toEqual([]);
    expect(refreshBodies).toEqual(['refresh-1']);

    // Force another rotation from the reader: it presents refresh-2.
    acceptedAccess = 'access-3';
    await expect(reader.books()).resolves.toEqual([]);
    expect(refreshBodies).toEqual(['refresh-1', 'refresh-2']);
    expect(loadSession()?.refreshToken).toBe('refresh-3');
  });

  it('does not consume the refresh token when no store accepts writes', async () => {
    saveSession(login1);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    const fetchImpl = vi.fn(async () => new Response(null, { status: 401 }));
    const api = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' },
      session: loadSession,
      fetchImpl,
    });
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    // Only the books request went out; /api/auth/refresh was never called,
    // so refresh-1 remains unconsumed and the stored session is intact.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(loadSession()).toEqual(login1);
  });

  it('discards a rotation that finishes after storage switched accounts', async () => {
    saveSession(login1);
    const login2: Session = { accessToken: 'access-b', refreshToken: 'refresh-b', loginId: 'login-2' };
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        saveSession(login2); // account switch in another window mid-refresh
        return Response.json({
          access_token: 'access-2', refresh_token: 'refresh-2', access_expires_in_ms: 60_000,
        });
      }
      return new Response(null, { status: 401 });
    });
    const api = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' },
      session: loadSession,
      fetchImpl,
    });
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    expect(loadSession()).toEqual(login2);
    expect(localStorage.getItem(RECOVERY_KEY)).toBeNull();
    expect(sessionStorage.getItem(RECOVERY_KEY)).toBeNull();
  });
});
