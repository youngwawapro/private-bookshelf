/**
 * Opt-in bridge from the own protocol into upstream's TTSController — NEW CODE.
 *
 * The fork's shelf/reader pages use `PrivateBookshelfApi.speak` directly. This
 * module is for a build that wants the upstream controller's sentence queue,
 * highlighting and playback machinery to drive the own server instead.
 *
 * Nothing is registered by default: `TTSController.init()` keeps its original
 * Edge / Native / WebSpeech behaviour unless a caller explicitly invokes
 * `registerPrivateBookshelfTTSClient()` or `useDefaultPrivateBookshelfTTSClient()`.
 * No global state is mutated at import time. No credential or endpoint is accepted here.
 *
 * Book identity: the Reader's book hash is not necessarily the server book id.
 * A host that owns that mapping registers an explicit resolver. The resolver
 * receives only the stable Reader hash; the temporary per-view `bookKey` is
 * passed through for diagnostics and is never used as the server id.
 */
import type { TTSClient } from '../tts/TTSClient';
import { PrivateBookshelfApi } from './api';
import { loadHostConfig } from './config';
import { loadSession } from './session';
import { PrivateBookshelfTTSClient, type PlaybackQualityIntent } from './PrivateBookshelfTTSClient';

export type PrivateBookshelfTTSBook = {
  /** Stable Reader book hash (the part of bookKey before the view suffix). */
  bookHash?: string;
  /** Ephemeral per-view key. Never sent to the server. */
  bookKey?: string;
  /** Full server book id resolved from `bookHash`, when available. */
  bookId?: string;
  /** Content version from the response that supplied the book file. */
  contentVersion?: string;
  qualityIntent?: PlaybackQualityIntent;
  signal?: AbortSignal;
};

export type PrivateBookshelfTTSFactory = (
  options: PrivateBookshelfTTSBook,
) => Promise<TTSClient | null>;

/**
 * Explicit Reader-hash -> server-book-id mapping owned by the host.
 *
 * Return `null`/`undefined` when the book is not mapped; the default factory
 * then refuses to synthesize book text rather than guessing from `bookKey`.
 */
export type PrivateBookshelfBookIdResolver = (
  bookHash: string,
) => string | null | undefined | Promise<string | null | undefined>;

let factory: PrivateBookshelfTTSFactory | null = null;
let bookIdResolver: PrivateBookshelfBookIdResolver | null = null;

export function registerPrivateBookshelfTTSClient(custom: PrivateBookshelfTTSFactory): void {
  factory = custom;
}

export function getPrivateBookshelfTTSClient(client: TTSClient): PrivateBookshelfTTSClient | null {
  return client instanceof PrivateBookshelfTTSClient ? client : null;
}

export function getPrivateBookshelfCastClient(client: TTSClient): PrivateBookshelfTTSClient | null {
  const own = getPrivateBookshelfTTSClient(client);
  return own?.usesBookCast() ? own : null;
}

export function unregisterPrivateBookshelfTTSClient(): void {
  factory = null;
}

export function hasPrivateBookshelfTTSClient(): boolean {
  return factory !== null;
}

export function registerPrivateBookshelfBookIdResolver(
  resolver: PrivateBookshelfBookIdResolver,
): void {
  bookIdResolver = resolver;
}

export function unregisterPrivateBookshelfBookIdResolver(): void {
  bookIdResolver = null;
}

function normalizeBookId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reader hash -> full server book id. Missing mapping/resolver returns
 * `undefined`; it never falls back to splitting the temporary bookKey.
 */
export async function resolvePrivateBookshelfBookId(
  bookHash: string | null | undefined,
): Promise<string | undefined> {
  if (!bookHash || !bookIdResolver) return undefined;
  return normalizeBookId(await bookIdResolver(bookHash));
}

function readerHashFromBookKey(bookKey: string | undefined): string | undefined {
  if (!bookKey) return undefined;
  return bookKey.split('-')[0] || undefined;
}

/**
 * Creates the explicitly registered client. Returns null when no factory is
 * registered (the upstream engine chain then remains untouched).
 *
 * When a resolver is registered, `bookId` is filled before the factory sees
 * the options. An explicit `bookId` always wins. No server id is ever derived
 * from the temporary `bookKey`.
 */
export async function createPrivateBookshelfTTSClient(
  options: PrivateBookshelfTTSBook = {},
): Promise<TTSClient | null> {
  if (!factory || options.signal?.aborted) return null;
  const currentFactory = factory;
  const bookHash = options.bookHash ?? readerHashFromBookKey(options.bookKey);
  const bookId = normalizeBookId(options.bookId)
    ?? (await resolvePrivateBookshelfBookId(bookHash));
  if (factory !== currentFactory || options.signal?.aborted) return null;
  const resolved: PrivateBookshelfTTSBook = { ...options };
  if (bookHash) resolved.bookHash = bookHash;
  if (bookId) resolved.bookId = bookId;
  return currentFactory(resolved);
}

/**
 * Registers a client backed by the configured own-server origin. Call this
 * only from an explicit opt-in path (e.g. a private host build); it never
 * exposes the base URL, session or provider internals to the controller.
 *
 * Passing a resolver is the preferred host integration: the default factory
 * then receives the full server book id for the Reader hash. Without a book
 * id it refuses to create a client, so book text can never be synthesized
 * without the server's ACL gate.
 */
export function useDefaultPrivateBookshelfTTSClient(
  resolver?: PrivateBookshelfBookIdResolver,
): void {
  if (resolver) registerPrivateBookshelfBookIdResolver(resolver);
  registerPrivateBookshelfTTSClient(async (options) => {
    const host = loadHostConfig();
    const initialSession = loadSession();
    if (!host || !initialSession || !options.bookId) return null;

    // Bind this client to the login it was created for, but resolve that
    // login's current tokens through the shared storage layer on every
    // request: a rotation by the shelf/reader (including one that only
    // landed in the shared recovery entry) is adopted here, while a logout
    // or account switch in any window ends this client instead of letting
    // it borrow — or overwrite — the newer account's session.
    const loginId = initialSession.loginId;
    const api = new PrivateBookshelfApi({
      host,
      session: () => {
        const current = loadSession();
        return current && loginId && current.loginId === loginId ? current : null;
      },
    });
    const client = new PrivateBookshelfTTSClient(api, {
      bookId: options.bookId, contentVersion: options.contentVersion, qualityIntent: options.qualityIntent,
    });
    return (await client.init(options.signal)) ? client : null;
  });
}
