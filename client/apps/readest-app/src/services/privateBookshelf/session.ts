/**
 * Session storage for the own-protocol login — NEW CODE, not upstream.
 *
 * Access/refresh tokens are opaque values from OUR server. They are kept out of
 * URLs, out of the reader launch context and out of any reader event payload.
 * No third-party reader token is ever accepted or distributed here.
 *
 * Storage layout — every entry below is a SINGLE storage key, written with
 * one setItem, so a failed write (quota, privacy mode, process killed) can
 * never leave a half-updated mix of old and new tokens:
 *
 *  - Primary (`session-info`, localStorage): the whole session. Refresh
 *    tokens are single-use with family revocation on replay, so persisting a
 *    rotated session must be atomic: either the new pair lands completely or
 *    the previous entry is untouched. The pre-single-entry ACCESS/REFRESH
 *    keys are read once for migration and then removed.
 *  - Recovery (`session-recovery`, localStorage first, sessionStorage as
 *    fallback): written ONLY when the primary write of a rotated session
 *    fails. The old refresh token is already consumed server-side at that
 *    point; without a shared recovery entry, any other API instance (shelf,
 *    reader, companion window) reading the stale primary would replay the
 *    consumed token and revoke the whole login family. Keeping the recovery
 *    state in the storage layer — not in one API instance's memory — is what
 *    makes it visible to every instance in every window, and sessionStorage
 *    additionally survives a page refresh in the same tab when localStorage
 *    itself is the failing store.
 *  - Tombstone (replaces `session-info`): when the recovery entry could only
 *    land in sessionStorage (or nowhere), other windows cannot see it, so the
 *    stale primary is overwritten with a token-free tombstone. Other windows
 *    then see "no session" and force re-login instead of replaying the
 *    consumed token. The originating tab still resolves its session from
 *    sessionStorage (or, if even that failed, from one bounded in-memory
 *    fallback shared by every instance in this JS realm).
 *
 * Sensitive-data residency is deliberately minimal:
 *  - The consumed refresh token is NEVER retained in plaintext — only a
 *    non-credential fingerprint, used solely to recognise the stale primary
 *    entry it belongs to.
 *  - A recovery/tombstone entry lives at most SESSION_RECOVERY_TTL_MS (and
 *    never past the rotated access token's own expiry). Every loadSession()
 *    retries promoting the recovery session into the primary entry and
 *    deletes the recovery copy the moment that succeeds, so in the common
 *    transient-failure case the duplicate exists only until the next read by
 *    any instance. If the TTL lapses first, the stale primary is cleared
 *    with it and the user simply logs in again — the consumed token is never
 *    replayed, and no duplicate token pair is kept indefinitely just to
 *    paper over a persistently broken store.
 *  - Logout, account switch and a fresh login all delete recovery state; a
 *    recovery entry whose login no longer matches the primary entry (or
 *    whose primary entry is gone) is deleted on sight, never resurrected.
 */

import type { PublicUser } from './types';

const ACCESS_KEY = 'private-bookshelf:access-token';
const REFRESH_KEY = 'private-bookshelf:refresh-token';
const USER_KEY = 'private-bookshelf:current-user';
const SESSION_INFO_KEY = 'private-bookshelf:session-info';
const RECOVERY_KEY = 'private-bookshelf:session-recovery';

/**
 * Upper bound on recovery/tombstone residency. Long enough to ride out a
 * transient quota/privacy failure, a page refresh or opening a companion
 * window (promotion is retried on every load), short enough that a duplicate
 * token pair is never kept around for a store that stays broken — after this
 * the stale entry is cleared and the user logs in again.
 */
export const SESSION_RECOVERY_TTL_MS = 15 * 60 * 1000;

export type Session = {
  accessToken: string;
  refreshToken: string;
  loginId?: string;
  accessExpiresAt?: number;
};

/** Minimal storage surface, so tests can inject independent stores per window. */
export type SessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type SessionStorageOptions = {
  /** Per-tab store for the recovery fallback. Defaults to sessionStorage. */
  recoveryStorage?: SessionStorage | null;
  /** Clock override for tests. */
  now?: number;
};

type RecoveryEntry = {
  v: 1;
  session: Session;
  /** Fingerprint of the consumed refresh token; never the token itself. */
  consumedFingerprint: string;
  /**
   * Fingerprint of the stale primary entry this recovery supersedes. After
   * several rotations against a still-failing primary store, the primary
   * entry can be several generations behind the consumed token; this single
   * extra fingerprint (refreshed on each rotation, same TTL) is what lets
   * loadSession recognise that stale entry without retaining a history of
   * consumed tokens.
   */
  supersededFingerprint?: string;
  expiresAt: number;
};

type TombstoneEntry = {
  v: 1;
  tombstone: true;
  loginId?: string;
  consumedFingerprint: string;
  expiresAt: number;
};

/**
 * Deterministic non-credential fingerprint (two cyrb53 hashes). Used for the
 * legacy loginId below and to recognise a stale primary entry without
 * retaining the consumed refresh token. A collision could at worst force a
 * re-login or a promotion of the matching recovery session; it cannot mint
 * or reveal a credential, and at ~106 bits it is negligible in practice.
 */
function fingerprint(value: string): string {
  const hash = (seed: number): string => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < value.length; i++) {
      const ch = value.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  };
  return `${hash(0)}${hash(0x9e3779b9)}`;
}

/**
 * Stable cross-window identity for a legacy session that predates loginId.
 * Derived deterministically from the refresh token so every window migrating
 * the same stored session agrees on the same loginId (and therefore the same
 * Web Lock name for refresh) without any coordination. Once the migrated
 * session is persisted the loginId is carried across rotations like any other.
 */
function withLoginId(session: Session): Session {
  return typeof session.loginId === 'string' && session.loginId.length > 0
    ? session
    : { ...session, loginId: `legacy-${fingerprint(session.refreshToken)}` };
}

function sameLogin(a: Session, b: Session): boolean {
  if (a.loginId && b.loginId) return a.loginId === b.loginId;
  return a.refreshToken === b.refreshToken;
}

/**
 * Last-resort recovery for the degenerate case where BOTH web stores reject
 * the recovery write. One entry, shared by every API instance in this realm
 * (never a per-instance set of consumed tokens), fingerprint-only for the
 * consumed token, and bounded by the same TTL. Only used with the default
 * browser stores; injected stores in tests stay fully isolated.
 */
let memoryRecovery: RecoveryEntry | null = null;

type ResolvedStores = {
  primary: SessionStorage;
  recovery: SessionStorage | null;
  isDefault: boolean;
  now: number;
};

function resolveStores(
  storage?: SessionStorage,
  options?: SessionStorageOptions,
): ResolvedStores | null {
  let primary = storage;
  let isDefault = false;
  if (!primary) {
    if (typeof window === 'undefined') return null;
    try { primary = window.localStorage; } catch { return null; }
    isDefault = true;
  }
  let recovery = options?.recoveryStorage;
  if (recovery === undefined && isDefault && typeof window !== 'undefined') {
    try { recovery = window.sessionStorage; } catch { recovery = null; }
  }
  return { primary, recovery: recovery ?? null, isDefault, now: options?.now ?? Date.now() };
}

function notifySessionChanged(stores: ResolvedStores): void {
  // Same-window instances do not receive a `storage` event for their own
  // document's writes (and sessionStorage recovery is invisible to them
  // otherwise); this event is how shelf/reader/companion instances in one
  // window learn to re-read the shared storage state.
  if (stores.isDefault && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('pbs:session'));
  }
}

function tryRemove(storage: SessionStorage | null, key: string): void {
  try { storage?.removeItem(key); } catch { /* retried on next load */ }
}

function removeLegacyKeys(primary: SessionStorage): void {
  // Best effort: a stale legacy key is ignored once the single entry exists
  // and removal is retried on the next save/load, so a failure here must not
  // fail a session write that already landed.
  tryRemove(primary, ACCESS_KEY);
  tryRemove(primary, REFRESH_KEY);
}

function clearRecoveryEntries(stores: ResolvedStores): void {
  tryRemove(stores.primary, RECOVERY_KEY);
  if (stores.recovery && stores.recovery !== stores.primary) {
    tryRemove(stores.recovery, RECOVERY_KEY);
  }
  if (stores.isDefault) memoryRecovery = null;
}

function isSession(value: unknown): value is Session {
  const session = value as Session | null;
  return Boolean(session) &&
    typeof session?.accessToken === 'string' && session.accessToken.length > 0 &&
    typeof session?.refreshToken === 'string' && session.refreshToken.length > 0;
}

type PrimaryEntry =
  | { kind: 'session'; session: Session; legacy: boolean }
  | { kind: 'tombstone'; tombstone: TombstoneEntry }
  | null;

function readPrimary(primary: SessionStorage): PrimaryEntry {
  try {
    const raw = primary.getItem(SESSION_INFO_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Session & Partial<TombstoneEntry>;
      if (parsed?.tombstone === true && typeof parsed.consumedFingerprint === 'string' &&
          typeof parsed.expiresAt === 'number') {
        return { kind: 'tombstone', tombstone: parsed as TombstoneEntry };
      }
      if (isSession(parsed)) return { kind: 'session', session: parsed, legacy: false };
    }
  } catch { /* corrupt entry: legacy keys below may still be usable */ }
  try {
    const accessToken = primary.getItem(ACCESS_KEY);
    const refreshToken = primary.getItem(REFRESH_KEY);
    if (accessToken && refreshToken) {
      return { kind: 'session', session: { accessToken, refreshToken }, legacy: true };
    }
  } catch { /* storage unreadable */ }
  return null;
}

function readRecovery(storage: SessionStorage | null): RecoveryEntry | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(RECOVERY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RecoveryEntry;
    if (parsed?.v === 1 && isSession(parsed.session) &&
        typeof parsed.consumedFingerprint === 'string' &&
        typeof parsed.expiresAt === 'number') {
      return { ...parsed, session: withLoginId(parsed.session) };
    }
  } catch { /* corrupt recovery is dropped by the caller */ }
  return null;
}

type RecoveryCandidate = { entry: RecoveryEntry; source: 'primary' | 'tab' | 'memory' };

function recoveryCandidates(stores: ResolvedStores): RecoveryCandidate[] {
  const candidates: RecoveryCandidate[] = [];
  const fromPrimary = readRecovery(stores.primary);
  if (fromPrimary) candidates.push({ entry: fromPrimary, source: 'primary' });
  if (stores.recovery && stores.recovery !== stores.primary) {
    const fromTab = readRecovery(stores.recovery);
    if (fromTab && fromTab.session.refreshToken !== fromPrimary?.session.refreshToken) {
      candidates.push({ entry: fromTab, source: 'tab' });
    }
  }
  if (stores.isDefault && memoryRecovery &&
      !candidates.some((c) => c.entry.session.refreshToken === memoryRecovery!.session.refreshToken)) {
    candidates.push({ entry: memoryRecovery, source: 'memory' });
  }
  return candidates;
}

function deleteCandidate(stores: ResolvedStores, candidate: RecoveryCandidate): void {
  if (candidate.source === 'primary') tryRemove(stores.primary, RECOVERY_KEY);
  else if (candidate.source === 'tab') tryRemove(stores.recovery, RECOVERY_KEY);
  else if (stores.isDefault) memoryRecovery = null;
}

/** Try to land the recovery session in the primary entry; true on success. */
function promote(stores: ResolvedStores, session: Session): boolean {
  try {
    stores.primary.setItem(SESSION_INFO_KEY, JSON.stringify(session));
  } catch {
    return false;
  }
  removeLegacyKeys(stores.primary);
  clearRecoveryEntries(stores);
  notifySessionChanged(stores);
  return true;
}

/** Clear every trace of a session whose recovery window has lapsed. */
function expireStaleSession(stores: ResolvedStores): void {
  tryRemove(stores.primary, SESSION_INFO_KEY);
  removeLegacyKeys(stores.primary);
  tryRemove(stores.primary, USER_KEY);
  clearRecoveryEntries(stores);
  notifySessionChanged(stores);
}

export function loadSession(
  storage?: SessionStorage,
  options?: SessionStorageOptions,
): Session | null {
  const stores = resolveStores(storage, options);
  if (!stores) return null;
  const primary = readPrimary(stores.primary);
  const candidates = recoveryCandidates(stores);

  if (!primary) {
    // Logout / clear in any window wins: recovery state is never resurrected
    // once the primary entry is gone.
    if (candidates.length > 0) clearRecoveryEntries(stores);
    return null;
  }

  if (primary.kind === 'tombstone') {
    const { tombstone } = primary;
    const match = candidates.find(({ entry }) =>
      (entry.consumedFingerprint === tombstone.consumedFingerprint ||
       entry.supersededFingerprint === tombstone.consumedFingerprint) &&
      (!tombstone.loginId || entry.session.loginId === tombstone.loginId));
    // Recovery state for any other login is stale (account switched).
    for (const candidate of candidates) {
      if (candidate !== match) deleteCandidate(stores, candidate);
    }
    if (match && match.entry.expiresAt > stores.now) {
      // This tab holds the rotated session; retry promotion so other
      // windows can see it in the primary entry again.
      promote(stores, match.entry.session);
      return match.entry.session;
    }
    if (tombstone.expiresAt <= stores.now || (match && match.entry.expiresAt <= stores.now)) {
      expireStaleSession(stores);
    }
    // Within the window but no local recovery copy (another window rotated
    // and only its tab could store the result): report no session rather
    // than replaying the consumed token. The tombstone stays until expiry
    // or a fresh login overwrites it.
    return null;
  }

  const identified = withLoginId(primary.session);
  const primaryFingerprint = fingerprint(identified.refreshToken);
  // Fingerprint equality with this exact primary entry is the identity
  // proof (a legacy session's derived loginId changes across rotation, so
  // loginId alone cannot be required here); a switched account's primary
  // entry cannot match another login's consumed/superseded fingerprints.
  const match = candidates.find(({ entry }) =>
    entry.session.refreshToken !== identified.refreshToken &&
    (entry.consumedFingerprint === primaryFingerprint ||
     entry.supersededFingerprint === primaryFingerprint));
  // Every other candidate is redundant sensitive data: a different login
  // (account switched), this same rotation already in the primary entry, or
  // a recovery copy superseded by a later rotation that landed there.
  for (const candidate of candidates) {
    if (candidate !== match) deleteCandidate(stores, candidate);
  }
  if (match) {
    // Primary still holds a consumed token; the recovery entry is the only
    // copy of its successor.
    if (match.entry.expiresAt <= stores.now) {
      // Recovery window lapsed: clear the stale entry instead of ever
      // presenting the consumed token again.
      expireStaleSession(stores);
      return null;
    }
    promote(stores, match.entry.session);
    return match.entry.session;
  }

  if (primary.legacy || identified !== primary.session) {
    // Migrate legacy split keys / fill in loginId as one single-entry write.
    // Best effort: the deterministic loginId matches across windows even if
    // this write fails, and migration retries on the next load.
    try {
      stores.primary.setItem(SESSION_INFO_KEY, JSON.stringify(identified));
      removeLegacyKeys(stores.primary);
    } catch { /* in-memory session is still usable */ }
  } else if (stores.primary.getItem(ACCESS_KEY) !== null ||
             stores.primary.getItem(REFRESH_KEY) !== null) {
    removeLegacyKeys(stores.primary);
  }
  return identified;
}

/**
 * Persist a session as ONE atomic key write. Returns the session as stored
 * (loginId filled in for legacy sessions). Throws only if that single write
 * fails, in which case the previously stored session is left untouched.
 * A successful save is the new authority (fresh login, account switch or a
 * landed rotation), so any recovery state is deleted with it.
 */
export function saveSession(
  session: Session,
  storage?: SessionStorage,
  options?: SessionStorageOptions,
): Session {
  const stores = resolveStores(storage, options);
  if (!stores) throw new Error('no storage available');
  const identified = withLoginId(session);
  stores.primary.setItem(SESSION_INFO_KEY, JSON.stringify(identified));
  removeLegacyKeys(stores.primary);
  clearRecoveryEntries(stores);
  notifySessionChanged(stores);
  return identified;
}

export type PersistRotatedResult =
  | 'stored'      // primary entry updated atomically
  | 'recovery'    // primary failed; shared recovery entry written
  | 'tombstone'   // only the tombstone + in-memory fallback could be kept
  | 'unavailable' // every store rejected writes; in-memory fallback only
  | 'superseded'  // storage now belongs to a different login; discarded
  | 'unbound';    // no stored session for this login (not storage-backed)

/**
 * Persist a rotated session whose predecessor refresh token has ALREADY been
 * consumed server-side. This is the storage-layer half of rotation, shared by
 * every API instance: it must never throw the new tokens away and never
 * overwrite a different login that took over storage mid-rotation.
 */
export function persistRotatedSession(
  updated: Session,
  consumedRefreshToken: string,
  storage?: SessionStorage,
  options?: SessionStorageOptions,
): PersistRotatedResult {
  const stores = resolveStores(storage, options);
  if (!stores) return 'unavailable';
  const identified = withLoginId(updated);
  const primary = readPrimary(stores.primary);
  if (!primary) return 'unbound';
  if (primary.kind === 'tombstone') {
    if (primary.tombstone.loginId && identified.loginId &&
        primary.tombstone.loginId !== identified.loginId) return 'superseded';
  } else if (!sameLogin(withLoginId(primary.session), identified) &&
             fingerprint(primary.session.refreshToken) !== fingerprint(consumedRefreshToken)) {
    return 'superseded';
  }

  try {
    stores.primary.setItem(SESSION_INFO_KEY, JSON.stringify(identified));
    removeLegacyKeys(stores.primary);
    clearRecoveryEntries(stores);
    notifySessionChanged(stores);
    return 'stored';
  } catch { /* fall through to the shared recovery entry */ }

  const expiresAt = Math.max(
    stores.now + 60_000,
    Math.min(
      stores.now + SESSION_RECOVERY_TTL_MS,
      identified.accessExpiresAt ?? Number.POSITIVE_INFINITY,
    ),
  );
  const entry: RecoveryEntry = {
    v: 1,
    session: identified,
    consumedFingerprint: fingerprint(consumedRefreshToken),
    supersededFingerprint: primary.kind === 'tombstone'
      ? primary.tombstone.consumedFingerprint
      : fingerprint(primary.session.refreshToken),
    expiresAt,
  };
  const serialized = JSON.stringify(entry);

  // Cross-window first: a localStorage recovery entry is visible to shelf,
  // reader and companion windows alike.
  try {
    stores.primary.setItem(RECOVERY_KEY, serialized);
    if (stores.isDefault) memoryRecovery = null;
    notifySessionChanged(stores);
    return 'recovery';
  } catch { /* try the per-tab store */ }

  let tabStored = false;
  if (stores.recovery && stores.recovery !== stores.primary) {
    try {
      stores.recovery.setItem(RECOVERY_KEY, serialized);
      tabStored = true;
    } catch { /* fall through to tombstone / memory */ }
  }
  if (!tabStored && stores.isDefault) memoryRecovery = entry;

  // Other windows cannot see a per-tab (or in-memory) recovery entry, so the
  // stale primary must not remain replayable there: replace it with a
  // token-free tombstone. The stale entry's refresh token is consumed and
  // worthless except as a replay hazard, so nothing usable is lost.
  const tombstone: TombstoneEntry = {
    v: 1,
    tombstone: true,
    loginId: identified.loginId,
    consumedFingerprint: entry.consumedFingerprint,
    expiresAt,
  };
  try {
    stores.primary.setItem(SESSION_INFO_KEY, JSON.stringify(tombstone));
    removeLegacyKeys(stores.primary);
    notifySessionChanged(stores);
    return tabStored ? 'recovery' : 'tombstone';
  } catch {
    notifySessionChanged(stores);
    return tabStored ? 'recovery' : 'unavailable';
  }
}

/**
 * Preflight for rotation: is there anywhere the successor session could be
 * persisted/shared? Rewriting an existing entry with its identical value
 * probes writability at the size that matters (quota accounting for an
 * overwrite differs from a brand-new key, so a dummy probe would misjudge
 * exactly the quota-full case recovery exists for).
 *
 * If neither store accepts writes, rotate() must NOT consume the single-use
 * refresh token: the successor could only live in one instance's memory,
 * a page refresh would lose it, and another window would replay the
 * consumed token. Failing closed leaves the family intact for a later
 * retry or re-login. An unbound session (nothing in shared storage) is the
 * caller's in-memory responsibility and always passes.
 */
export function canPersistRotatedSession(
  storage?: SessionStorage,
  options?: SessionStorageOptions,
): boolean {
  const stores = resolveStores(storage, options);
  if (!stores) return false;
  if (!readPrimary(stores.primary)) return true;
  const rewrite = (store: SessionStorage | null, key: string): boolean => {
    if (!store) return false;
    try {
      const raw = store.getItem(key);
      if (raw === null) return false;
      store.setItem(key, raw);
      return true;
    } catch {
      return false;
    }
  };
  if (rewrite(stores.primary, SESSION_INFO_KEY) ||
      rewrite(stores.primary, ACCESS_KEY) ||
      rewrite(stores.primary, RECOVERY_KEY)) return true;
  // Per-tab recovery plus a token-free tombstone in shared storage still
  // protects other windows, so a writable tab store is enough to proceed.
  if (rewrite(stores.recovery, RECOVERY_KEY)) return true;
  if (!stores.recovery) return false;
  try {
    stores.recovery.setItem(RECOVERY_KEY, '');
    stores.recovery.removeItem(RECOVERY_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop recovery state for one login (e.g. the server rejected its refresh):
 * the rotated session is dead, so retaining a duplicate only adds residency.
 */
export function clearSessionRecovery(
  loginId?: string,
  storage?: SessionStorage,
  options?: SessionStorageOptions,
): void {
  const stores = resolveStores(storage, options);
  if (!stores) return;
  if (loginId && !recoveryCandidates(stores).some((c) => c.entry.session.loginId === loginId)) return;
  clearRecoveryEntries(stores);
}

export function clearSession(
  storage?: SessionStorage,
  options?: SessionStorageOptions,
): void {
  const stores = resolveStores(storage, options);
  if (!stores) return;
  tryRemove(stores.primary, SESSION_INFO_KEY);
  removeLegacyKeys(stores.primary);
  tryRemove(stores.primary, USER_KEY);
  clearRecoveryEntries(stores);
  notifySessionChanged(stores);
}

/**
 * Cached PUBLIC user shape for UI only (e.g. showing the admin entry after a
 * page reload). It is never an authorization decision: every /api/admin/*
 * call is still checked server-side. Stored separately from tokens.
 */
export type CachedUser = PublicUser;

export function saveCurrentUser(
  user: CachedUser,
  storage?: Pick<Storage, 'setItem'>,
): void {
  if (!storage) {
    if (typeof window === 'undefined') return;
    storage = window.localStorage;
  }
  storage.setItem(USER_KEY, JSON.stringify(user));
}

export function loadCurrentUser(storage?: Pick<Storage, 'getItem'>): CachedUser | null {
  if (!storage) {
    if (typeof window === 'undefined') return null;
    storage = window.localStorage;
  }
  const raw = storage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CachedUser;
    if (parsed && typeof parsed.id === 'string' &&
        (parsed.role === 'admin' || parsed.role === 'member')) return parsed;
  } catch { /* ignore corrupt cache */ }
  return null;
}
