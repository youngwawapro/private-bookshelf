/** Own-protocol adapter exports — NEW CODE, not upstream. */
export { normalizeBaseUrl, loadHostConfig, saveHostConfig, apiUrl } from './config';
export type { HostConfig } from './config';
export {
  loadSession, saveSession, clearSession,
  saveCurrentUser, loadCurrentUser,
} from './session';
export type { Session, CachedUser, SessionStorage, SessionStorageOptions } from './session';
export { PrivateBookshelfApi, ApiError } from './api';
export { PrivateBookshelfTTSClient, MAX_UTTERANCE_CODE_POINTS, splitUtterance } from './PrivateBookshelfTTSClient';
export {
  PrivateBookshelfTTSUnavailableError,
  PrivateBookshelfUnavailableTTSClient,
} from './PrivateBookshelfUnavailableTTSClient';
export {
  registerPrivateBookshelfTTSClient,
  unregisterPrivateBookshelfTTSClient,
  hasPrivateBookshelfTTSClient,
  registerPrivateBookshelfBookIdResolver,
  unregisterPrivateBookshelfBookIdResolver,
  resolvePrivateBookshelfBookId,
  createPrivateBookshelfTTSClient,
  useDefaultPrivateBookshelfTTSClient,
} from './registerTTSClient';
export type {
  PrivateBookshelfTTSBook,
  PrivateBookshelfTTSFactory,
  PrivateBookshelfBookIdResolver,
} from './registerTTSClient';
export type * from './types';
