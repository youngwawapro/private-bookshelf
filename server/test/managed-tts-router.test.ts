import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { DEFAULT_FORMAT, TTS_STREAM_CONTENT_TYPE, TTS_STREAM_FORMAT } from '../src/tts/formats.ts';
import {
  ManagedTtsRouter, ManagedTtsRoutingError, SINGLE_SLOT_IMMEDIATE_GRACE_MS, type ManagedRoutingAccount, type ManagedRoutingGroup,
  type ManagedRoutingVoice, type ManagedRouterOptions, type ManagedSpeakRequest,
} from '../src/tts/managed-router.ts';
import { TtsProviderError, type SynthesisResult } from '../src/tts/provider.ts';
import { insertTtsAttempt, recoverExpiredTtsReservations, TTS_RESERVATION_MS, type TtsQuotaFile } from '../src/tts/tts-quota.ts';
import { listTtsAttemptUsage, trackUnmanagedTtsAttempt, TtsUsageError } from '../src/tts/usage.ts';
import { assertTtsPlanWorkDispatchable, commitTtsPlanWork, failTtsPlanWorkCommit,
  getTtsPlanWork, recoverTtsPlanWork, reserveTtsPlanWork } from '../src/tts/plan-work.ts';
import { withImmediateTransaction } from '../src/db.ts';

const START = Date.parse('2026-04-03T10:00:00Z');
const HOUR = 60 * 60_000;
const stamp = (time: number) => new Date(time).toISOString();
const audio: SynthesisResult = { audio: Buffer.from('audio'), contentType: 'audio/x-wav', provider: 'mock' };
const request: ManagedSpeakRequest = {
  voiceId: 'group:demo', bookId: 'book', userId: 'reader', text: '示例🌱',
  format: DEFAULT_FORMAT, rate: 1, beforeAttempt: () => {},
};

function fixture(t: TestContext, ids = ['a', 'b'], dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const accounts = new Map(ids.map((id): [string, ManagedRoutingAccount] => [id, {
    id, enabled: true, local: false, connectionKey: `private-${id}`, billing: 'auto', maxConcurrency: 1,
  }]));
  const voices = new Map(ids.map((id): [string, ManagedRoutingVoice] => [`voice-${id}`, {
    id: `voice-${id}`, label: id, provider: 'mock', providerVoiceId: `private-provider-voice-${id}`,
    accountId: id, visibility: 'standalone', enabled: true, gender: 'neutral', language: 'zh-CN', formats: [DEFAULT_FORMAT],
  }]));
  const group: ManagedRoutingGroup = {
    id: request.voiceId, listed: true, enabled: true, routing: 'order',
    members: [...voices.keys()].map((voiceId) => ({ voiceId, weight: 1 })),
  };
  const grants = new Set(ids);
  const clock = { now: START };
  const calls: string[] = [];
  const settings = {
    listRoutingAccounts: () => [...accounts.values()],
    getRoutingVoice: (id: string) => voices.get(id),
    getRoutingGroup: (id: string) => id === group.id ? group : null,
    canSendBook: (bookId: string, accountId: string) => bookId === 'book' && grants.has(accountId),
  };
  const makeRouter = (
    onSynthesize?: ManagedRouterOptions<ManagedRoutingAccount>['synthesize'], connection = db,
    synthesizeStream?: ManagedRouterOptions<ManagedRoutingAccount>['synthesizeStream'],
  ) => (
    new ManagedTtsRouter(connection, settings, {
      now: () => clock.now,
      synthesizeStream,
      async synthesize(account, input, signal) {
        calls.push(input.voice.id);
        return onSynthesize ? onSynthesize(account, input, signal) : audio;
      },
    })
  );
  return { db, accounts, voices, group, grants, calls, clock, makeRouter };
}

function tempDirectory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pbs-managed-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshot(account: ManagedRoutingAccount, dir: string, value: TtsQuotaFile) {
  account.quotaFile = join(dir, `${account.id}.json`);
  writeFileSync(account.quotaFile, JSON.stringify(value));
}

function errorCode(code: ManagedTtsRoutingError['code']) {
  return (error: unknown) => error instanceof ManagedTtsRoutingError && error.code === code;
}

function providerCode(code: TtsProviderError['code']) {
  return (error: unknown) => error instanceof TtsProviderError && error.code === code;
}

function deferred() {
  let resolve!: () => void;
  const waiting = new Promise<void>((done) => { resolve = done; });
  return { waiting, resolve };
}

const streamRequest = { ...request, voiceId: 'voice-a', format: TTS_STREAM_FORMAT };

function streamFixture(t: TestContext, synthesizeStream: NonNullable<ManagedRouterOptions<ManagedRoutingAccount>['synthesizeStream']>) {
  const f = fixture(t);
  f.voices.get('voice-a')!.provider = 'azure';
  f.accounts.get('a')!.connection = { provider: 'azure' };
  return { ...f, router: f.makeRouter(undefined, f.db, synthesizeStream) };
}

function pcm(stream: ReadableStream<Uint8Array>) {
  return { stream, contentType: TTS_STREAM_CONTENT_TYPE, provider: 'azure' };
}

test('native stream reserves concurrency until the consumer drains and finishes delivery', { timeout: 2000 }, async (t) => {
  const atFirstChunk = deferred();
  const atEof = deferred();
  const delivered = deferred();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let calls = 0;
  let checked = false;
  const { router } = streamFixture(t, async (account, input) => {
    calls++;
    assert.equal(checked, true);
    assert.equal(account.id, 'a');
    assert.equal(input.voice.id, 'voice-a');
    assert.equal(input.format, TTS_STREAM_FORMAT);
    return pcm(new ReadableStream({ start(controller) { source = controller; } }));
  });
  const speaking = router.speakStream({ ...streamRequest, beforeAttempt() { checked = true; } }, async ({ stream }) => {
    source.enqueue(Uint8Array.of(1, 2));
    const reader = stream.getReader();
    assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(1, 2) });
    atFirstChunk.resolve();
    assert.equal((await reader.read()).done, true);
    atEof.resolve();
    await delivered.waiting;
  });
  await atFirstChunk.waiting;
  assert.equal(router.listUsage().attempts[0].status, 'pending');
  await assert.rejects(router.speakStream(streamRequest, async () => {}), errorCode('capacity'));
  assert.equal(calls, 1);
  source.close();
  await atEof.waiting;
  assert.equal(router.listUsage().attempts[0].status, 'pending');
  delivered.resolve();
  await speaking;
  const [attempt] = router.listUsage().attempts;
  assert.equal(attempt.status, 'succeeded');
  assert.equal(attempt.requested_chars, 3);
  assert.equal(attempt.group_id, null);
  assert.equal(attempt.book_id, 'book');
  assert.equal(attempt.provider, 'azure');
});

test('native stream rejects incompatible and unauthorized targets before provider invocation', async (t) => {
  const f = streamFixture(t, async () => { assert.fail('unexpected provider call'); });
  const { router } = f;
  const consume = async () => { assert.fail('unexpected consumer call'); };
  await assert.rejects(f.makeRouter().speakStream(streamRequest, consume), errorCode('unsupported_format'));
  await assert.rejects(router.speak(streamRequest), errorCode('unsupported_format'));
  await assert.rejects(router.speakStream({ ...streamRequest, format: DEFAULT_FORMAT }, consume), errorCode('unsupported_format'));
  await assert.rejects(router.speakStream({ ...streamRequest, requireStorage: true }, consume), errorCode('unsupported_format'));
  await assert.rejects(router.speakStream({ ...streamRequest, castAssigned: true }, consume), errorCode('unsupported_format'));
  await assert.rejects(router.speakStream({ ...streamRequest, voiceId: f.group.id }, consume), errorCode('voice_not_found'));
  await assert.rejects(router.speakStream({ ...streamRequest, voiceId: 'voice-b' }, consume), errorCode('voice_not_found'));
  const voice = f.voices.get('voice-a')!;
  voice.visibility = 'group_only';
  await assert.rejects(router.speakStream({ ...streamRequest, admin: true, bookId: null }, consume), errorCode('voice_not_found'));
  voice.visibility = 'standalone';
  const account = f.accounts.get('a')!;
  account.connection = undefined;
  await assert.rejects(router.speakStream(streamRequest, consume), errorCode('no_candidate'));
  account.connection = { provider: 'azure' };
  account.enabled = false;
  await assert.rejects(router.speakStream(streamRequest, consume), errorCode('no_candidate'));
  account.enabled = true;
  await assert.rejects(router.speakStream({ ...streamRequest, beforeAttempt: undefined }, consume), /requires beforeAttempt/);
  const denial = new Error('ACL revoked');
  await assert.rejects(router.speakStream({ ...streamRequest, beforeAttempt() { throw denial; } }, consume),
    (error) => error === denial);
  await assert.rejects(router.speakStream({ ...streamRequest, beforeAttempt() { f.grants.delete('a'); } }, consume),
    errorCode('no_candidate'));
  assert.deepEqual(router.listUsage().attempts, []);
});

test('native stream treats delivery failure and early return as uncertain without holding the account', async (t) => {
  let calls = 0;
  let canceled = 0;
  const { router } = streamFixture(t, async () => {
    calls++;
    return pcm(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1, 2)); },
      cancel() { canceled++; },
    }));
  });
  const failure = new TtsProviderError('unavailable');
  await assert.rejects(router.speakStream(streamRequest, async ({ stream }) => {
    for await (const _chunk of stream) throw failure;
  }), (error) => error === failure);
  await assert.rejects(router.speakStream(streamRequest, async ({ stream }) => {
    await stream.getReader().read();
  }), { name: 'AbortError' });
  assert.equal(calls, 2);
  assert.equal(canceled, 2);
  const usage = router.listUsage();
  assert.deepEqual(usage.attempts.map(({ status, error }) => ({ status, error })), [
    { status: 'uncertain', error: 'canceled' }, { status: 'uncertain', error: 'canceled' },
  ]);
  assert.deepEqual(usage.accounts[0].holds, []);
});

test('native stream aborts while a consumer is blocked delivering audio', { timeout: 2000 }, async (t) => {
  const waitingForDelivery = deferred();
  const letDeliveryEnd = deferred();
  let canceled = false;
  const { router } = streamFixture(t, async () => pcm(new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2)); },
    cancel() { canceled = true; },
  })));
  const abort = new AbortController();
  const speaking = router.speakStream({ ...streamRequest, signal: abort.signal }, async ({ stream }) => {
    await stream.getReader().read();
    waitingForDelivery.resolve();
    await letDeliveryEnd.waiting;
  });
  await waitingForDelivery.waiting;
  abort.abort();
  try {
    await assert.rejects(speaking, { name: 'AbortError' });
    assert.equal(canceled, true);
    const usage = router.listUsage();
    assert.equal(usage.attempts[0].status, 'uncertain');
    assert.equal(usage.attempts[0].error, 'canceled');
    assert.deepEqual(usage.accounts[0].holds, []);
  } finally {
    letDeliveryEnd.resolve();
  }
});

test('native stream gives caller cancellation precedence over an opening provider error', async (t) => {
  const abort = new AbortController();
  const reason = new Error('client disconnected');
  let calls = 0;
  const { router } = streamFixture(t, async () => {
    calls++;
    abort.abort(reason);
    throw new TtsProviderError('unavailable', { uncertain: true });
  });
  await assert.rejects(router.speakStream({ ...streamRequest, signal: abort.signal }, async () => {
    assert.fail('unexpected consumer call');
  }), (error) => error === reason);
  assert.equal(calls, 1);
  const usage = router.listUsage();
  assert.equal(usage.attempts[0].status, 'uncertain');
  assert.equal(usage.attempts[0].error, 'canceled');
  assert.deepEqual(usage.accounts[0].holds, []);
});

test('native stream preserves uncertain upstream body failures and never retries', async (t) => {
  let calls = 0;
  const { router } = streamFixture(t, async () => {
    calls++;
    return pcm(new ReadableStream({ pull(controller) { controller.error(new TtsProviderError('timeout', { uncertain: true })); } }));
  });
  await assert.rejects(router.speakStream(streamRequest, async ({ stream }) => {
    await stream.getReader().read();
  }), providerCode('timeout'));
  assert.equal(calls, 1);
  const usage = router.listUsage();
  assert.equal(usage.attempts[0].status, 'uncertain');
  assert.equal(usage.attempts[0].error, 'timeout');
  assert.equal(usage.accounts[0].holds[0].code, 'timeout');
});

test('filters disabled accounts and voices, formats, book grants and trusted upstream limits', async (t) => {
  const f = fixture(t, ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  f.accounts.get('a')!.enabled = false;
  f.voices.get('voice-b')!.visibility = 'disabled';
  f.voices.get('voice-c')!.formats = ['another-format'];
  f.grants.delete('d');
  const dir = tempDirectory(t);
  snapshot(f.accounts.get('e')!, dir, { as_of: stamp(START - 1000), balance: { currency: 'USD', remaining: 0 } });
  snapshot(f.accounts.get('f')!, dir, {
    as_of: stamp(START - 1000), windows: [{ period: '5h', unit: 'seconds', used_percent: 100 }],
  });
  f.voices.get('voice-g')!.visibility = 'group_only';
  const router = f.makeRouter();
  await router.speak(request);
  assert.deepEqual(f.calls, ['voice-g']);
  const usage = router.listUsage();
  assert.deepEqual(usage.attempts.map(({ account_id, voice_id, group_id, requested_chars, status }) => (
    { account_id, voice_id, group_id, requested_chars, status }
  )), [{ account_id: 'g', voice_id: 'voice-g', group_id: request.voiceId, requested_chars: 3, status: 'succeeded' }]);
  assert.equal(usage.accounts.find(({ account_id }) => account_id === 'g')?.status, 'unknown');
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-g' }), errorCode('voice_not_found'));
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-c' }), errorCode('unsupported_format'));
  f.group.listed = false;
  await assert.rejects(router.speak(request), errorCode('voice_not_found'));
  await assert.rejects(router.speak({ ...request, admin: true }), errorCode('voice_not_found'));
  assert.equal((await router.speak({ ...request, castAssigned: true })).actualVoiceId, 'voice-g');
  await assert.rejects(router.speak({ ...request, castAssigned: true, voiceId: 'voice-g' }), errorCode('voice_not_found'));
  await router.speak({ ...request, bookId: null, admin: true });
  await router.speak({ ...request, voiceId: 'voice-g', bookId: null, admin: true });
  assert.equal(router.listUsage().attempts[0].group_id, null);
});

test('book cast can retain the last actual voice or wait for it instead of switching', async (t) => {
  const f = fixture(t);
  const router = f.makeRouter();
  const assigned = { ...request, castAssigned: true, preferredVoiceId: 'voice-b' };
  assert.equal((await router.speak(assigned)).actualVoiceId, 'voice-b');
  f.accounts.get('b')!.enabled = false;
  await assert.rejects(router.speak({ ...assigned, keepVoice: true }), errorCode('no_candidate'));
  assert.equal((await router.speak(assigned)).actualVoiceId, 'voice-a');
  assert.deepEqual(f.calls, ['voice-b', 'voice-a']);
});

test('a waiting foreground cast gets the released account before the next background job', { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  for (const account of f.accounts.values()) account.allowStorage = true;
  const provider = deferred();
  const job = { ...request, castAssigned: true, background: true, requireStorage: true, preferredVoiceId: 'voice-a', keepVoice: true };
  const foreground = { ...job, background: false };
  const router = f.makeRouter(async (_account, input) => {
    if (input.text === '占用') await provider.waiting;
    return audio;
  });
  const active = router.speak({ ...job, text: '占用' });
  const waiting = router.speak(foreground);
  try {
    assert.deepEqual(f.calls, ['voice-a']);
    assert.deepEqual(router.listUsage().attempts.map(({ status, requested_chars }) => [status, requested_chars]), [['pending', 2]]);
    provider.resolve();
    await active;
    await assert.rejects(router.speak(job), errorCode('capacity'));
    assert.equal((await router.speak({ ...job, keepVoice: false })).accountId, 'b');
    assert.equal((await waiting).accountId, 'a');
    assert.deepEqual(f.calls, ['voice-a', 'voice-b', 'voice-a']);
    assert.deepEqual(router.listUsage().attempts.map(({ account_id, status, requested_chars }) => [account_id, status, requested_chars]), [
      ['a', 'succeeded', 3], ['b', 'succeeded', 3], ['a', 'succeeded', 2],
    ]);
  } finally {
    provider.resolve();
    await Promise.allSettled([active, waiting]);
  }
});

test('canceling foreground waiters releases their account claims independently without billing', { timeout: 2000 }, async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  const provider = deferred();
  const job = { ...request, castAssigned: true, background: true, requireStorage: true };
  const router = f.makeRouter(async () => { await provider.waiting; return audio; });
  const active = router.speak(job);
  const first = new AbortController();
  const second = new AbortController();
  const waiting = [first, second].map(({ signal }) => router.speak({ ...job, background: false, signal }));
  try {
    const canceled = new Error('reader left');
    first.abort(canceled);
    await assert.rejects(waiting[0], (error) => error === canceled);
    provider.resolve();
    await active;
    await assert.rejects(router.speak(job), errorCode('capacity'));
    second.abort();
    await assert.rejects(waiting[1], { name: 'AbortError' });
    assert.equal((await router.speak(job)).accountId, 'a');
    assert.deepEqual(f.calls, ['voice-a', 'voice-a']);
    assert.deepEqual(router.listUsage().attempts.map(({ status }) => status), ['succeeded', 'succeeded']);
  } finally {
    first.abort();
    second.abort();
    provider.resolve();
    await Promise.allSettled([active, ...waiting]);
  }
});

test('foreground wait rechecks account grants and reader access without charging for a revoked request', { timeout: 2000 }, async (t) => {
  for (const revoked of ['account grant', 'reader access']) {
    await t.test(revoked, async (t) => {
      const f = fixture(t, ['a']);
      const provider = deferred();
      const router = f.makeRouter(async () => { await provider.waiting; return audio; });
      const active = router.speak({ ...request, background: true });
      const denial = new Error('reader access revoked');
      let canRead = true;
      const waiting = router.speak({ ...request, castAssigned: true, beforeAttempt() {
        if (!canRead) throw denial;
      } });
      try {
        if (revoked === 'account grant') f.grants.delete('a');
        else canRead = false;
        provider.resolve();
        await active;
        await assert.rejects(waiting, revoked === 'account grant' ? errorCode('no_candidate') : (error) => error === denial);
        assert.deepEqual(f.calls, ['voice-a']);
        assert.deepEqual(router.listUsage().attempts.map(({ status }) => status), ['succeeded']);
      } finally {
        provider.resolve();
        await Promise.allSettled([active, waiting]);
      }
    });
  }
});

test('busy accounts blocked by quota or cooldown do not trigger a foreground wait', { timeout: 1000 }, async (t) => {
  const f = fixture(t);
  const [a, b] = [...f.accounts.values()];
  b.maxConcurrency = 2;
  a.allowStorage = b.allowStorage = true;
  const provider = deferred();
  const router = f.makeRouter(async (_account, input) => {
    if (input.text === '冷却') throw new TtsProviderError('rate_limit');
    await provider.waiting;
    return audio;
  });
  const active = ['voice-a', 'voice-b'].map((voiceId) => router.speak({ ...request, voiceId, background: true }));
  try {
    await assert.rejects(router.speak({ ...request, voiceId: 'voice-b', text: '冷却' }), providerCode('rate_limit'));
    b.maxConcurrency = 1;
    snapshot(a, tempDirectory(t), { as_of: stamp(START), balance: { currency: 'USD', remaining: 0 } });
    await assert.rejects(router.speak({ ...request, castAssigned: true }), errorCode('rate_limit'));
    await assert.rejects(router.speak({ ...request, background: true, requireStorage: true }), errorCode('rate_limit'));
    assert.deepEqual(f.calls, ['voice-a', 'voice-b', 'voice-b']);
    assert.deepEqual(router.listUsage().attempts.map(({ status }) => status), ['rejected', 'pending', 'pending']);
  } finally {
    provider.resolve();
    await Promise.all(active);
  }
});

test('foreground capacity timeout clears the account claim and creates no attempt', { timeout: 12_000 }, async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  const provider = deferred();
  const job = { ...request, castAssigned: true, background: true, requireStorage: true };
  const router = f.makeRouter(async () => { await provider.waiting; return audio; });
  const active = router.speak(job);
  try {
    await assert.rejects(router.speak({ ...job, background: false }), errorCode('capacity'));
    assert.deepEqual(f.calls, ['voice-a']);
    assert.deepEqual(router.listUsage().attempts.map(({ status }) => status), ['pending']);
  } finally {
    provider.resolve();
    await active;
  }
  assert.equal((await router.speak(job)).accountId, 'a');
  assert.deepEqual(router.listUsage().attempts.map(({ status }) => status), ['succeeded', 'succeeded']);
});

test('foreground fallback does not enter a capacity wait after a provider was called', { timeout: 1000 }, async (t) => {
  const f = fixture(t);
  const provider = deferred();
  const router = f.makeRouter(async (account) => {
    if (account.id === 'a') throw new TtsProviderError('unavailable');
    await provider.waiting;
    return audio;
  });
  const active = router.speak({ ...request, voiceId: 'voice-b', background: true });
  try {
    await assert.rejects(router.speak({ ...request, castAssigned: true }), providerCode('unavailable'));
    assert.deepEqual(f.calls, ['voice-b', 'voice-a']);
    assert.deepEqual(router.listUsage().attempts.map(({ status }) => status), ['rejected', 'pending']);
  } finally {
    provider.resolve();
    await active;
  }
});

test('storage permission respects format, book access and the selected voice in a group', async (t) => {
  const f = fixture(t);
  const router = f.makeRouter();
  const voice = { ...request, voiceId: 'voice-a', requireStorage: true };
  const job = { ...request, castAssigned: true, background: true, requireStorage: true };
  f.accounts.get('a')!.allowStorage = false;
  await assert.rejects(router.speak(voice), errorCode('voice_storage_disabled'));
  await assert.rejects(router.speak(job), errorCode('voice_storage_disabled'));
  await assert.rejects(router.speak({ ...voice, format: 'another-format' }), errorCode('unsupported_format'));
  f.grants.delete('a');
  await assert.rejects(router.speak(voice), errorCode('no_candidate'));
  f.grants.add('a');
  f.accounts.get('a')!.enabled = false;
  await assert.rejects(router.speak(voice), errorCode('no_candidate'));
  f.accounts.get('a')!.enabled = true;
  assert.deepEqual(f.calls, []);
  assert.deepEqual(router.listUsage().attempts, []);

  f.accounts.get('b')!.allowStorage = true;
  const preferred = { ...job, preferredVoiceId: 'voice-a' };
  assert.equal((await router.speak(preferred)).actualVoiceId, 'voice-b');
  await assert.rejects(router.speak({ ...preferred, keepVoice: true }), errorCode('voice_storage_disabled'));
  f.group.routing = 'manual';
  f.group.manualVoiceId = 'voice-a';
  await assert.rejects(router.speak(job), errorCode('voice_storage_disabled'));
  assert.deepEqual(f.calls, ['voice-b']);
  const live = await router.speak({ ...request, castAssigned: true });
  assert.equal(live.actualVoiceId, 'voice-a');
  assert.equal(live.storageAllowed, false);
});

test('a storage-enabled candidate remains eligible for a retry after quota or concurrency clears', async (t) => {
  const f = fixture(t);
  const { accounts, clock } = f;
  const account = accounts.get('b')!;
  account.allowStorage = true;
  snapshot(account, tempDirectory(t), { as_of: stamp(START - 1000), windows: [
    { period: '5h', unit: 'characters', exhausted: true, reset_at: stamp(START + 1000) },
  ] });
  const job = { ...request, castAssigned: true, background: true, requireStorage: true };
  const provider = deferred();
  const router = f.makeRouter(async () => { await provider.waiting; return audio; });
  await assert.rejects(router.speak(job), (error) => errorCode('quota')(error) &&
    (error as { retryAt?: string }).retryAt === stamp(START + 1000));
  clock.now += 1000;
  const active = router.speak(job);
  try {
    await assert.rejects(router.speak(job), errorCode('capacity'));
    assert.equal(router.canReplacePinnedVoice(job, 'voice-b', new ManagedTtsRoutingError('capacity')), false);
    const denied = new ManagedTtsRoutingError('voice_storage_disabled');
    assert.equal(router.canReplacePinnedVoice(job, 'voice-a', denied), true);
    await assert.rejects(router.speak({ ...job, excludedVoiceId: 'voice-a' }), errorCode('capacity'));
  } finally {
    provider.resolve();
    await active;
  }
  assert.equal((await router.speak({ ...job, excludedVoiceId: 'voice-a' })).actualVoiceId, 'voice-b');
  assert.deepEqual(f.calls, ['voice-b', 'voice-b']);
});

test('chapter rebuild requires a known rejection and an eligible substitute; concurrency and uncertain billing do not trigger it', async (t) => {
  const f = fixture(t);
  for (const account of f.accounts.values()) account.allowStorage = true;
  const job = { ...request, background: true, requireStorage: true, castAssigned: true };
  const speaking = deferred();
  const router = f.makeRouter(async () => { await speaking.waiting; return audio; });
  const busy = router.speak({ ...job, preferredVoiceId: 'voice-a', keepVoice: true });
  const blocked = new ManagedTtsRoutingError('no_candidate');
  assert.equal(router.canReplacePinnedVoice(job, 'voice-a', blocked), false);
  speaking.resolve();
  await busy;
  assert.equal(router.canReplacePinnedVoice(job, 'voice-a', new TtsProviderError('timeout', { uncertain: true })), false);
  assert.equal(router.canReplacePinnedVoice(job, 'voice-a', new TtsProviderError('quota')), true);
  f.grants.delete('b');
  assert.equal(router.canReplacePinnedVoice(job, 'voice-a', new TtsProviderError('quota')), false);
  f.grants.add('b');
  f.accounts.get('a')!.enabled = false;
  assert.equal(router.canReplacePinnedVoice(job, 'voice-a', blocked), true);
  assert.equal((await router.speak({ ...job, excludedVoiceId: 'voice-a' })).actualVoiceId, 'voice-b');
  f.group.routing = 'manual';
  f.group.manualVoiceId = 'voice-a';
  assert.equal(router.canReplacePinnedVoice(job, 'voice-a', blocked), false);
});

test('rechecks ACL and edition before fallback and releases the reservation if preflight fails', async (t) => {
  const f = fixture(t);
  f.db.exec('CREATE TABLE preflight_audit (checks INTEGER NOT NULL)');
  const editionChanged = new Error('edition changed');
  let checks = 0;
  const router = f.makeRouter(async () => { throw new TtsProviderError('unavailable'); });
  await assert.rejects(router.speak({
    ...request,
    beforeAttempt() {
      checks++;
      f.db.prepare('INSERT INTO preflight_audit VALUES (?)').run(checks);
      if (checks === 2) throw editionChanged;
    },
  }), (error) => error === editionChanged);
  assert.deepEqual(f.calls, ['voice-a']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM preflight_audit').get()?.count, 2);
  assert.deepEqual(router.listUsage().attempts.map(({ voice_id, status }) => [voice_id, status]), [['voice-a', 'rejected']]);
});

test('stopping a caller records a possible charge without holding its healthy account', async (t) => {
  const f = fixture(t, ['a']);
  const entered = deferred();
  const caller = new AbortController();
  const router = f.makeRouter(async (_account, _input, signal) => {
    if (f.calls.length > 1) return audio;
    entered.resolve();
    return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const issued = router.speak({ ...request, signal: caller.signal });
  await entered.waiting;
  caller.abort();
  await assert.rejects(issued, { name: 'AbortError' });
  assert.equal(router.listUsage().attempts[0].status, 'uncertain');
  assert.equal(router.listUsage().attempts[0].error, 'canceled');
  assert.deepEqual(router.listUsage().accounts[0].holds, []);
  assert.equal((await router.speak(request)).actualVoiceId, 'voice-a');
});

test('only explicit failures can fall back, with three distinct account attempts at most', async (t) => {
  const f = fixture(t, ['a', 'b', 'c', 'd']);
  f.voices.set('voice-a2', { ...f.voices.get('voice-a')!, id: 'voice-a2' });
  f.group.members = [{ voiceId: 'voice-a' }, { voiceId: 'voice-a2' }, ...f.group.members.slice(1)];
  const router = f.makeRouter(async () => { throw new TtsProviderError('unavailable'); });
  await assert.rejects(router.speak(request), providerCode('unavailable'));
  assert.deepEqual(f.calls, ['voice-a', 'voice-b', 'voice-c']);
  assert.equal(router.listUsage().attempts.length, 3);
});

test('402, 429 and auth failures have distinct account holds', async (t) => {
  const f = fixture(t, ['a', 'b', 'c', 'd']);
  const dir = tempDirectory(t);
  const failures = new Map<string, TtsProviderError>([
    ['a', new TtsProviderError('quota')],
    ['b', new TtsProviderError('rate_limit', { retryAt: stamp(START + 5000) })],
    ['c', new TtsProviderError('auth')],
  ]);
  const router = f.makeRouter(async (account) => {
    const error = failures.get(account.id);
    if (error) throw error;
    return audio;
  });
  await assert.rejects(router.speak(request), providerCode('auth'));
  const holdFor = (id: string) => router.listUsage().accounts.find((account) => account.account_id === id)!.holds;
  assert.deepEqual(holdFor('a'), [{ code: 'quota', retry_at: null }]);
  assert.deepEqual(holdFor('b'), [{ code: 'rate_limit', retry_at: stamp(START + 5000) }]);
  assert.deepEqual(holdFor('c'), [{ code: 'auth', retry_at: null }]);
  await router.speak(request);
  assert.equal(f.calls.at(-1), 'voice-d');
  f.clock.now += 6000;
  failures.delete('b');
  await router.speak(request);
  assert.equal(f.calls.at(-1), 'voice-b');
  snapshot(f.accounts.get('a')!, dir, {
    as_of: stamp(START + 1000), balance: { currency: 'USD', remaining: 20 },
  });
  failures.delete('a');
  await router.speak(request);
  assert.equal(f.calls.at(-1), 'voice-a');
  assert.deepEqual(holdFor('a'), []);
  f.accounts.get('c')!.connection = { provider: 'qwen', apiKey: 'rotated-test-credential' };
  failures.delete('c');
  await router.speak({ ...request, voiceId: 'voice-c' });
  assert.deepEqual(holdFor('c'), []);
});

test('Fish 402 holds follow the dispatched tier across model switches and router restarts', async (t) => {
  const f = fixture(t, ['a']);
  const account = f.accounts.get('a')!;
  account.connection = { provider: 'fish', model: 's3-pro' };
  f.voices.get('voice-a')!.provider = 'fish';
  const calls = deferred();
  const rejectPaid = deferred();
  const router = f.makeRouter(async () => {
    calls.resolve();
    await rejectPaid.waiting;
    throw new TtsProviderError('quota', { status: 402 });
  });
  const paid = assert.rejects(router.speak(request), providerCode('quota'));
  await calls.waiting;
  account.connection.model = 's3-pro-free';
  rejectPaid.resolve();
  await paid;
  assert.deepEqual(router.listUsage().accounts[0].holds, []);

  const restarted = f.makeRouter();
  await restarted.speak(request);
  account.connection.model = 's3-pro';
  await assert.rejects(restarted.speak(request), errorCode('quota'));

  account.connection.model = 's3-pro-free';
  const retryAt = stamp(START + 5000);
  const free = f.makeRouter(async () => { throw new TtsProviderError('quota', { status: 402, retryAt }); });
  await assert.rejects(free.speak(request), providerCode('quota'));
  assert.deepEqual(restarted.listUsage().accounts[0].holds, [{ code: 'quota', retry_at: retryAt }]);
  f.clock.now += 5000;
  await restarted.speak(request);
  account.connection.model = 's3-pro';
  await assert.rejects(restarted.speak(request), errorCode('quota'));
  assert.equal(f.calls.length, 4);
});

test('a fresh funded Fish wallet releases only the paid 402 hold on routing', async (t) => {
  const f = fixture(t, ['a']);
  const account = f.accounts.get('a')!;
  account.connection = { provider: 'fish', model: 's3-pro-free' };
  account.billing = 'payg';
  f.voices.get('voice-a')!.provider = 'fish';
  const failing = f.makeRouter(async () => { throw new TtsProviderError('quota', { status: 402 }); });
  await assert.rejects(failing.speak(request), providerCode('quota'));
  account.connection.model = 's3-pro';
  await assert.rejects(failing.speak(request), providerCode('quota'));

  const dir = tempDirectory(t);
  const router = f.makeRouter();
  f.clock.now += 1000;
  snapshot(account, dir, { as_of: stamp(START), balance: { currency: 'USD', remaining: 20 } });
  await assert.rejects(router.speak(request), errorCode('quota'));
  snapshot(account, dir, { as_of: stamp(f.clock.now), balance: { currency: 'USD', remaining: 0 } });
  await assert.rejects(router.speak(request), errorCode('quota'));
  snapshot(account, dir, { as_of: stamp(f.clock.now), balance: { currency: 'USD', remaining: 20 } });
  const countHolds = () => f.db.prepare('SELECT COUNT(*) AS count FROM managed_tts_holds').get()?.count;
  assert.deepEqual(router.listUsage().accounts[0].holds, []);
  assert.equal(countHolds(), 2);
  await router.speak(request);
  assert.equal(countHolds(), 1);
  account.connection.model = 's3-pro-free';
  await assert.rejects(router.speak(request), errorCode('quota'));
  assert.equal(f.calls.length, 3);
});

test('a Fish free 402 leaves paid eligible and an account snapshot cannot release the free hold', async (t) => {
  const f = fixture(t, ['a']);
  const account = f.accounts.get('a')!;
  account.connection = { provider: 'fish', model: 's3-pro-free' };
  f.voices.get('voice-a')!.provider = 'fish';
  const router = f.makeRouter(async () => { throw new TtsProviderError('quota', { status: 402 }); });
  await assert.rejects(router.speak(request), providerCode('quota'));
  account.connection.model = 's3-pro';
  f.clock.now += 1000;
  snapshot(account, tempDirectory(t), { as_of: stamp(f.clock.now), balance: { currency: 'USD', remaining: 20 } });
  const restarted = f.makeRouter();
  await restarted.speak(request);
  account.connection.model = 's3-pro-free';
  await assert.rejects(restarted.speak(request), errorCode('quota'));
  assert.equal(f.calls.length, 2);
});

test('Fish remains blocked by shared auth and rate-limit holds after changing tiers', async (t) => {
  const f = fixture(t, ['a']);
  const account = f.accounts.get('a')!;
  account.connection = { provider: 'fish', model: 's3-pro' };
  f.voices.get('voice-a')!.provider = 'fish';
  let failure = new TtsProviderError('rate_limit', { status: 429, retryAt: stamp(START + 5000) });
  const router = f.makeRouter(async () => { throw failure; });
  await assert.rejects(router.speak(request), providerCode('rate_limit'));
  account.connection.model = 's3-pro-free';
  await assert.rejects(router.speak(request), { code: 'rate_limit', retryAt: stamp(START + 5000) });
  f.clock.now += 5000;
  failure = new TtsProviderError('auth', { status: 401 });
  await assert.rejects(router.speak(request), providerCode('auth'));
  account.connection.model = 's3-pro';
  assert.deepEqual(router.listUsage().accounts[0].holds, [{ code: 'auth', retry_at: null }]);
  await assert.rejects(router.speak(request), errorCode('no_candidate'));
  assert.equal(f.calls.length, 2);
});

test('old Fish quota holds stay active on the configured tier and survive switching away and back', async (t) => {
  const f = fixture(t, ['a', 'b']);
  f.db.exec(`CREATE TABLE managed_tts_holds (
    account_id TEXT NOT NULL, connection_key TEXT NOT NULL, code TEXT NOT NULL,
    blocked_at INTEGER NOT NULL, retry_at INTEGER, PRIMARY KEY (account_id, connection_key, code)
  )`);
  const retryAt = START + 5000;
  const a = f.accounts.get('a')!;
  const b = f.accounts.get('b')!;
  a.connection = { provider: 'fish', model: 's3-pro' };
  b.connection = { provider: 'fish', model: 's3-pro-free' };
  for (const [account, until] of [[a, null], [b, retryAt]] as const) {
    f.voices.get(`voice-${account.id}`)!.provider = 'fish';
    const key = createHash('sha256').update(JSON.stringify([account.connectionKey, null])).digest('hex');
    f.db.prepare('INSERT INTO managed_tts_holds VALUES (?, ?, ?, ?, ?)').run(account.id, key, 'quota', START - 1000, until);
  }
  const router = f.makeRouter();
  const paid = { ...request, voiceId: 'voice-a' };
  const free = { ...request, voiceId: 'voice-b' };
  assert.deepEqual(router.listUsage().accounts.map(({ holds }) => holds), [
    [{ code: 'quota', retry_at: null }], [{ code: 'quota', retry_at: stamp(retryAt) }],
  ]);
  await assert.rejects(router.speak(paid), errorCode('quota'));
  await assert.rejects(router.speak(free), { code: 'quota', retryAt: stamp(retryAt) });
  a.connection.model = 's3-pro-free';
  b.connection.model = 's3-pro';
  const restarted = f.makeRouter();
  await restarted.speak(paid);
  await restarted.speak(free);
  a.connection.model = 's3-pro';
  b.connection.model = 's3-pro-free';
  await assert.rejects(restarted.speak(paid), errorCode('quota'));
  await assert.rejects(restarted.speak(free), { code: 'quota', retryAt: stamp(retryAt) });
  f.clock.now = retryAt;
  await restarted.speak(free);
  snapshot(a, tempDirectory(t), { as_of: stamp(f.clock.now), balance: { currency: 'USD', remaining: 20 } });
  await restarted.speak(paid);
  assert.equal(f.calls.length, 4);
});

test('buffered cast recovery checks authorization and uses a new inventory hit before resending', async t => {
  const f = fixture(t, ['a']);
  const router = f.makeRouter(async () => { throw new TtsProviderError('unavailable', { uncertain: true }); });
  let checks = 0;
  const item = await router.speak({ ...request, castAssigned: true, beforeAttempt() { checks++; },
    recoverClip: () => ({ ...audio, actualVoiceId: 'voice-a', accountId: 'a', storageAllowed: true }) });
  assert.ok(checks >= 2);
  assert.equal(item.recoveredFromInventory, true);
  assert.equal(f.calls.length, 1);
  assert.equal(router.listUsage().attempts[0].status, 'uncertain');
});

test('buffered cast recovery never resends after an uncertain failure, but a proven not-sent failure may resend', async t => {
  const f = fixture(t, ['a']);
  let sends = 0;
  const router = f.makeRouter(async () => {
    sends++;
    if (sends === 1) throw new TtsProviderError('unavailable', { uncertain: true });
    return audio;
  });
  await assert.rejects(router.speak({ ...request, castAssigned: true, recoverClip: () => null }),
    providerCode('unavailable'));
  assert.equal(f.calls.length, 1, 'an uncertain send may already have been charged and must not be repeated');
  assert.deepEqual(router.listUsage().attempts.map(({ status }) => status), ['uncertain']);
  assert.deepEqual(router.listUsage().summary.by_status.uncertain, { requests: 1, chars: 3 },
    'the possibly-charged attempt stays separately recorded in the provider attempt ledger');

  const g = fixture(t, ['a']);
  g.group.routing = 'manual';
  g.group.manualVoiceId = 'voice-a';
  let provenSends = 0;
  const proven = g.makeRouter(async () => {
    provenSends++;
    if (provenSends === 1) {
      throw new TtsProviderError('unavailable', { uncertain: false, delivery: 'not_sent', scope: 'network' });
    }
    return audio;
  });
  const item = await proven.speak({ ...request, castAssigned: true,
    recoverClip: () => { g.clock.now += 1_000; return null; } });
  assert.equal(item.actualVoiceId, 'voice-a');
  assert.equal(g.calls.length, 2, 'a proven not-sent failure was never charged and may be resent once');
  assert.deepEqual(proven.listUsage().attempts.map(({ status }) => status).sort(), ['rejected', 'succeeded']);
});

test('cancel during recovery, an explicit long hold and revoked authorization prevent another cast send', async t => {
  const f = fixture(t, ['a']);
  const controller = new AbortController();
  const router = f.makeRouter(async () => {
    setImmediate(() => controller.abort());
    throw new TtsProviderError('unavailable', { uncertain: true });
  });
  const live = { ...request, castAssigned: true, recoverClip: () => null };
  await assert.rejects(router.speak({ ...live, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.calls.length, 1);
  const g = fixture(t, ['a']);
  const held = g.makeRouter(async () => { throw new TtsProviderError('unavailable', { uncertain: true, retryAt: stamp(START + 60_000) }); });
  await assert.rejects(held.speak(live), providerCode('unavailable'));
  assert.equal(g.calls.length, 1);
  const h = fixture(t, ['a']);
  let authorized = true;
  const revoked = h.makeRouter(async () => { authorized = false; throw new TtsProviderError('timeout', { uncertain: true }); });
  await assert.rejects(revoked.speak({ ...live, beforeAttempt() { if (!authorized) throw new Error('revoked'); } }), /revoked/);
  assert.equal(h.calls.length, 1);
});

test('unknown upstream charge records the actual failure, reserves estimated local usage and never falls back', async (t) => {
  const f = fixture(t);
  const dir = tempDirectory(t);
  snapshot(f.accounts.get('a')!, dir, {
    as_of: stamp(START - 1000), windows: [{ period: 'month', unit: 'characters', used: 3, limit: 6 }],
  });
  const router = f.makeRouter(async (account) => {
    if (account.id === 'a') throw new TtsProviderError('timeout', { uncertain: true });
    return audio;
  });
  await assert.rejects(router.speak(request), providerCode('timeout'));
  assert.deepEqual(f.calls, ['voice-a']);
  const usage = router.listUsage();
  assert.deepEqual(usage.attempts.map(({ account_id, voice_id, group_id, status, error }) => (
    { account_id, voice_id, group_id, status, error }
  )), [{ account_id: 'a', voice_id: 'voice-a', group_id: request.voiceId, status: 'uncertain', error: 'timeout' }]);
  assert.equal(usage.accounts[0].windows[0].effective_used, 6);
  assert.equal(usage.accounts[0].windows[0].exhausted, true);
});

test('SQLite reservations share concurrency and 5-hour, weekly and monthly character capacity across connections', async (t) => {
  const dir = tempDirectory(t);
  const dbPath = join(dir, 'usage.sqlite');
  const f = fixture(t, ['a'], dbPath);
  const otherDb = new DatabaseSync(dbPath);
  t.after(() => otherDb.close());
  const account = f.accounts.get('a')!;
  const window = { as_of: stamp(START - 1000), windows: [
    { period: '5h', unit: 'characters', used: 5, limit: 10 },
    { period: 'week', unit: 'characters', used: 5, limit: 50 },
    { period: 'month', unit: 'characters', used: 5, limit: 100 },
    { period: '5h', unit: 'seconds', used: 2, limit: 3 },
  ] } satisfies TtsQuotaFile;
  snapshot(account, dir, window);
  const provider = deferred();
  const router = f.makeRouter(async () => { await provider.waiting; return audio; });
  const otherRouter = f.makeRouter(undefined, otherDb);
  const active = router.speak(request);
  await assert.rejects(otherRouter.speak(request), errorCode('quota'));
  account.maxConcurrency = 2;
  await assert.rejects(otherRouter.speak(request), errorCode('quota'));
  const pending = otherRouter.listUsage().accounts[0].windows;
  assert.equal(pending[0].reserved_chars, 3);
  assert.equal(pending[1].reserved_chars, 3);
  assert.equal(pending[2].reserved_chars, 3);
  assert.equal(pending[3].effective_used, 2);
  assert.equal(pending[3].usage_unknown, true);
  provider.resolve();
  await active;
  assert.equal(router.listUsage().accounts[0].windows[0].local_chars, 3);
  await assert.rejects(otherRouter.speak(request), errorCode('quota'));
  f.clock.now += 2000;
  snapshot(account, dir, { ...window, as_of: stamp(START + 1000) });
  assert.equal(otherRouter.listUsage().accounts[0].windows[0].local_chars, 0);
  await otherRouter.speak(request);
  assert.equal(f.calls.length, 2);
});

test('a newer snapshot still includes outstanding reservations, and expired reservations become uncertain', async (t) => {
  const f = fixture(t, ['a']);
  const dir = tempDirectory(t);
  const account = f.accounts.get('a')!;
  const provider = deferred();
  const router = f.makeRouter(async () => { await provider.waiting; return audio; });
  const active = router.speak(request);
  f.clock.now += 5000;
  snapshot(account, dir, {
    as_of: stamp(START + 1000), windows: [{ period: 'month', unit: 'characters', used: 5, limit: 20 }],
  });
  assert.equal(router.listUsage().accounts[0].windows[0].reserved_chars, 3);
  f.clock.now += TTS_RESERVATION_MS;
  const beforeMaintenance = router.listUsage();
  assert.equal(beforeMaintenance.accounts[0].windows[0].reserved_chars, 3);
  assert.equal(beforeMaintenance.attempts[0].status, 'pending', 'usage queries are read-only');
  recoverExpiredTtsReservations(f.db, f.clock.now);
  const usage = router.listUsage();
  assert.equal(usage.accounts[0].windows[0].reserved_chars, 0);
  assert.equal(usage.accounts[0].windows[0].local_chars, 3);
  assert.equal(usage.attempts[0].status, 'uncertain');
  provider.resolve();
  await active;
  assert.equal(router.listUsage().attempts[0].status, 'succeeded');
});

test('usage normalizes upstream windows and never serializes arbitrary fields, credentials or raw voice IDs', async (t) => {
  const f = fixture(t);
  const dir = tempDirectory(t);
  const account = f.accounts.get('a')!;
  snapshot(account, dir, {
    as_of: stamp(START - 1000), windows: [
      { period: '5h', unit: 'seconds', used: 42, limit: 100, reset_at: stamp(START + HOUR) },
      { period: 'week', unit: 'characters', used: 2 },
      { period: 'month', unit: 'credits', used_percent: 25 },
      { period: 'day', unit: 'tokens', used_percent: 100, reset_at: stamp(START) },
    ], balance: { currency: 'USD', remaining: 2 },
  });
  const original = JSON.parse(readFileSync(account.quotaFile!, 'utf8'));
  original.secret = 'private-extra-data';
  original.windows[0].secret = 'private-extra-window-data';
  writeFileSync(account.quotaFile!, JSON.stringify(original));
  const router = f.makeRouter();
  await router.speak({ ...request, voiceId: 'voice-a' });
  const usage = router.listUsage();
  assert.deepEqual(usage.accounts[0].windows.map(({ period, unit, used, limit, effective_used }) => (
    [period, unit, used, limit, effective_used]
  )), [['5h', 'seconds', 42, 100, 42], ['week', 'characters', 2, null, null], ['month', 'credits', null, null, null]]);
  assert.deepEqual(usage.accounts[0].balance, { currency: 'USD', unit: null, remaining: 2, insufficient: false,
    effective_remaining: 2, usage_unknown: true });
  assert.equal(usage.accounts[1].status, 'unknown');
  assert.doesNotMatch(JSON.stringify(usage), /private-|reader|示例|quotaFile/);
});

test('routes order, smart, usage, weekly pace, free and manual using eligible members', async (t) => {
  const f = fixture(t);
  const dir = tempDirectory(t);
  snapshot(f.accounts.get('a')!, dir, { as_of: stamp(START - 1000), windows: [
    { period: 'week', unit: 'percent', used_percent: 10, reset_at: stamp(START + 2 * HOUR) },
  ] });
  snapshot(f.accounts.get('b')!, dir, { as_of: stamp(START - 1000), windows: [
    { period: 'week', unit: 'percent', used_percent: 30, reset_at: stamp(START + HOUR) },
  ] });
  f.voices.get('voice-b')!.free = true;
  f.group.manualVoiceId = 'voice-b';
  const router = f.makeRouter();
  for (const [routing, expected] of [
    ['order', 'voice-a'], ['smart', 'voice-b'], ['usage', 'voice-a'],
    ['pace', 'voice-b'], ['free', 'voice-b'], ['manual', 'voice-b'],
  ] as const) {
    f.group.routing = routing;
    await router.speak(request);
    assert.equal(f.calls.at(-1), expected, routing);
  }
  f.grants.delete('b');
  await assert.rejects(router.speak(request), errorCode('no_candidate'));
});

test('book and provider filters page through dispatched attempts and count fallback separately', async (t) => {
  const f = fixture(t, ['a', 'b']);
  f.accounts.get('a')!.connection = { provider: 'azure' };
  f.accounts.get('b')!.connection = { provider: 'fish' };
  const router = f.makeRouter(async ({ id }) => {
    if (id === 'a') throw new TtsProviderError('quota');
    return audio;
  });
  f.clock.now = Date.parse('2026-04-30T23:59:59Z');
  await router.speak({ ...request, beforeAttempt() {
    assert.equal(router.listUsage().summary.requests, f.calls.length);
    f.clock.now = Date.parse('2026-05-01T00:00:00Z');
  } });
  await router.speak({ ...request, bookId: null, voiceId: 'voice-b' });
  const params = new URLSearchParams({ book_id: 'book', month: '2026-05', limit: '1' });
  const first = router.listUsage(params);
  assert.deepEqual(first.attempts.map(({ provider, status }) => [provider, status]), [['fish', 'succeeded']]);
  assert.deepEqual(first.summary, { requests: 2, chars: 6, by_status: {
    pending: { requests: 0, chars: 0 }, succeeded: { requests: 1, chars: 3 },
    rejected: { requests: 1, chars: 3 }, uncertain: { requests: 0, chars: 0 },
  } });
  params.set('cursor', first.next_cursor!);
  const second = router.listUsage(params);
  assert.deepEqual(second.attempts.map(({ provider, status }) => [provider, status]), [['azure', 'rejected']]);
  assert.deepEqual(second.summary, first.summary);
  assert.equal(second.next_cursor, null);
  assert.equal(router.listUsage(new URLSearchParams('provider=fish&book_id=book&month=2026-04')).summary.requests, 0);
  assert.equal(router.listUsage(new URLSearchParams('provider=fish&book_id=book&month=2026-05')).summary.requests, 1);
  assert.equal(router.listUsage(new URLSearchParams('book_id=&group_id=')).summary.requests, 1);
  assert.equal(router.listUsage(new URLSearchParams('from=2026-05-01&to=2026-05-02')).summary.requests, 3);
  assert.equal(router.listUsage(new URLSearchParams('to=2026-05-01')).summary.requests, 0);
  for (const filter of ['cursor=garbage', 'month=2026-13', 'from=2026-02-30', 'limit=101', 'status=charged']) {
    assert.throws(() => router.listUsage(new URLSearchParams(filter)),
      (error) => error instanceof TtsUsageError && error.status === 400);
  }
});

test('legacy attempt migration retains timestamps and explicitly leaves attribution unknown', async (t) => {
  const f = fixture(t, ['a']);
  f.db.exec(`CREATE TABLE managed_tts_attempts (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, voice_id TEXT NOT NULL, group_id TEXT, user_id TEXT NOT NULL,
    requested_chars INTEGER NOT NULL, started_at INTEGER NOT NULL, lease_until INTEGER NOT NULL, finished_at INTEGER,
    status TEXT NOT NULL, error TEXT, latency_ms INTEGER
  )`);
  f.db.prepare(`INSERT INTO managed_tts_attempts VALUES ('legacy', 'a', 'voice-a', NULL, 'reader', 5, ?, ?, ?, 'succeeded', NULL, 2)`)
    .run(START - 2, START + TTS_RESERVATION_MS, START);
  const router = f.makeRouter();
  await router.speak(request);
  const usage = f.makeRouter().listUsage(new URLSearchParams('book_id_missing=1&provider_missing=1'));
  assert.deepEqual(usage.attempts, [{
    id: 'legacy', account_id: 'a', voice_id: 'voice-a', group_id: null, book_id: null, provider: null,
    source: null, budget: null, requested_chars: 5, status: 'succeeded', error: null, started_at: stamp(START - 2),
    finished_at: stamp(START), work_key: null, request_bytes: null, estimates: null, render_digest: null,
  }]);
  assert.equal(router.listUsage(new URLSearchParams('book_id=book')).summary.requests, 1);
});

test('uncertain attempts still count toward local usage', async (t) => {
  const f = fixture(t, ['a']);
  const router = f.makeRouter(async () => { throw new TtsProviderError('timeout', { uncertain: true }); });
  snapshot(f.accounts.get('a')!, tempDirectory(t), {
    as_of: stamp(START - 1), windows: [{ period: 'month', unit: 'characters', used: 0, limit: 100 }],
  });
  await assert.rejects(router.speak(request), providerCode('timeout'));
  f.clock.now += 20_000;
  await assert.rejects(router.speak(request), providerCode('timeout'));
  const usage = router.listUsage();
  assert.equal(usage.summary.requests, 2);
  assert.deepEqual(usage.summary.by_status.uncertain, { requests: 2, chars: 6 });
});

test('legacy routing records the actual adapter and book without entering managed quota', async (t) => {
  const f = fixture(t, ['a']);
  f.makeRouter();
  const attempt = { provider: 'qwen', bookId: 'book-2', voiceId: 'voice-a', userId: 'reader', chars: 3 };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(trackUnmanagedTtsAttempt(f.db, { ...attempt, signal: controller.signal }, async () => {
    assert.fail('synthesis invoked after abort');
  }), { name: 'AbortError' });
  assert.equal(await trackUnmanagedTtsAttempt(f.db, attempt, async () => audio), audio);
  await assert.rejects(trackUnmanagedTtsAttempt(f.db, attempt, async () => { throw new TtsProviderError('quota'); }),
    providerCode('quota'));
  const usage = listTtsAttemptUsage(f.db, new URLSearchParams('book_id=book-2&provider=qwen'));
  assert.deepEqual(usage.attempts.map(({ status, book_id, account_id }) => [status, book_id, account_id]), [
    ['rejected', 'book-2', 'legacy:qwen'], ['succeeded', 'book-2', 'legacy:qwen'],
  ]);
  assert.equal(usage.summary.chars, 6);
});

test('candidate size and same-unit quota are evaluated per voice even on the same account', async (t) => {
  const f = fixture(t);
  const account = f.accounts.get('a')!;
  account.connection = { provider: 'fish' };
  account.speechMeters = [{ unit: 'credits', basis: 'request_bytes', multiplier: 1 }];
  f.voices.get('voice-b')!.accountId = 'a';
  f.voices.get('voice-a')!.providerVoiceId = 'x'.repeat(140);
  f.voices.get('voice-b')!.providerVoiceId = 'fish-default';
  const provider = deferred();
  account.maxConcurrency = 2;
  const router = f.makeRouter(async (_, input) => {
    assert.equal(input.prepared?.originalChars, 3);
    await provider.waiting;
    return audio;
  });
  const dir = tempDirectory(t);
  snapshot(account, dir, { as_of: stamp(START - 1), windows: [
    { period: '5h', unit: 'characters', used: 0, limit: 1 },
    { period: 'day', unit: 'percent', used_percent: 100 },
    { period: 'week', unit: 'credits', used: 0, limit: 105 },
  ] });
  const active = router.speak(request);
  assert.deepEqual(f.calls, ['voice-b']);
  assert.equal(router.listUsage().accounts[0].windows[0].usage_unknown, true);
  assert.ok(router.listUsage().accounts[0].windows[2].reserved_usage! > 0);
  await assert.rejects(router.speak(request), errorCode('quota'));
  provider.resolve();
  const result = await active;
  const [attempt] = router.listUsage().attempts;
  assert.equal(attempt.requested_chars, 3);
  assert.equal(attempt.estimates?.find(({ unit }) => unit === 'credits')?.amount, attempt.request_bytes);
  assert.equal(attempt.render_digest, result.renderDigest);
  assert.equal(attempt.work_key, null);
  account.maxRequestBytes = 8;
  await assert.rejects(router.speak(request), errorCode('speech_too_long'));
  assert.equal(router.listUsage().summary.requests, 1);
});

test('a confirmed pronunciation rejection is terminal and leaves no account hold', async (t) => {
  const f = fixture(t);
  for (const account of f.accounts.values()) account.allowStorage = true;
  const router = f.makeRouter(async () => { throw new TtsProviderError('pronunciation_unsupported'); });
  const job = { ...request, castAssigned: true, background: true, requireStorage: true, workKey: 'reading' };
  await assert.rejects(router.speak(job), (error) => {
    assert.equal(router.canReplacePinnedVoice(job, 'voice-a', error), false);
    return providerCode('pronunciation_unsupported')(error);
  });
  assert.deepEqual(f.calls, ['voice-a']);
  assert.equal(getTtsPlanWork(f.db, job.workKey)?.state, 'ready');
  assert.deepEqual(router.listUsage().accounts[0].holds, []);
  assert.equal(router.listUsage().attempts[0].status, 'rejected');
});

test('shared work restores unsent reservations, then recovers expired dispatch across connections', async (t) => {
  const path = join(tempDirectory(t), 'shared.sqlite');
  const f = fixture(t, ['a'], path);
  const otherDb = new DatabaseSync(path);
  t.after(() => otherDb.close());
  f.accounts.get('a')!.allowStorage = true;
  const provider = deferred();
  const router = f.makeRouter(async () => { await provider.waiting; return audio; });
  const other = f.makeRouter(undefined, otherDb);
  const job = { ...request, workKey: 'shared', jobId: 'job' };
  withImmediateTransaction(f.db, () => {
    insertTtsAttempt(f.db, { id: 'unsent', workKey: job.workKey, accountId: 'a', voiceId: 'voice-a', provider: 'mock',
      groupId: null, bookId: 'book', userId: 'reader', chars: 3 }, START);
    reserveTtsPlanWork(f.db, { ...job, bookId: 'book' }, 'unsent', START);
  });
  assert.equal(getTtsPlanWork(otherDb, job.workKey)?.state, 'reserved');
  f.clock.now += TTS_RESERVATION_MS;
  recoverTtsPlanWork(otherDb, f.clock.now);
  assert.equal(getTtsPlanWork(otherDb, job.workKey)?.attempt_id, null);
  f.db.exec('CREATE TABLE test_preflight (attempt_started INTEGER)');
  await assert.rejects(router.speak({ ...job, beforeAttempt() {
    assert.equal(f.db.isTransaction, true);
    f.db.exec('INSERT INTO test_preflight VALUES (1)');
    throw new Error('preflight failed');
  } }), /preflight failed/);
  assert.deepEqual(f.db.prepare('SELECT * FROM test_preflight').all(), []);
  assert.equal(getTtsPlanWork(otherDb, job.workKey)?.job_id, null);
  assert.equal(router.listUsage().summary.requests, 0);
  const call = router.speak(job);
  const oldAttempt = getTtsPlanWork(otherDb, job.workKey)!.attempt_id!;
  assert.equal(getTtsPlanWork(otherDb, job.workKey)?.state, 'dispatched');
  await assert.rejects(other.speak(job), errorCode('capacity'));
  f.clock.now += TTS_RESERVATION_MS;
  recoverTtsPlanWork(otherDb, f.clock.now);
  assert.equal(getTtsPlanWork(otherDb, job.workKey)?.state, 'ready');
  assert.equal(other.listUsage().attempts[0].status, 'uncertain');
  const retry = await other.speak(job);
  provider.resolve();
  await assert.rejects(call, errorCode('capacity'));
  assert.equal(other.listUsage().attempts.find(({ id }) => id === oldAttempt)?.status, 'succeeded');
  assert.equal(commitTtsPlanWork(f.db, { workKey: job.workKey, attemptId: oldAttempt, committedHash: 'stale' }), false);
  assert.equal(commitTtsPlanWork(f.db, { workKey: job.workKey, attemptId: retry.attemptId!, committedHash: 'current' }), true);
});

test('upgrade releases blocked work without touching a live reservation or a committed object', async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  f.db.exec(`CREATE TABLE tts_plan_work (
    work_key TEXT PRIMARY KEY, book_id TEXT, manifest_id TEXT, attempt_id TEXT, job_id TEXT, retry_job_id TEXT,
    state TEXT, committed_hash TEXT, updated_at INTEGER);
    INSERT INTO tts_plan_work (work_key, book_id, attempt_id, job_id, state, committed_hash) VALUES
      ('blocked', 'book', 'old', 'job', 'reconciliation_required', NULL),
      ('busy', 'book', 'live', 'job', 'dispatched', NULL),
      ('stored', 'book', 'prior', 'job', 'completed', 'audio');`);
  const router = f.makeRouter();
  assert.equal(getTtsPlanWork(f.db, 'blocked')?.state, 'ready');
  assert.equal(getTtsPlanWork(f.db, 'busy')?.state, 'dispatched');
  assert.equal(getTtsPlanWork(f.db, 'stored')?.committed_hash, 'audio');
  const retry = await router.speak({ ...request, workKey: 'blocked', jobId: 'job' });
  assert.notEqual(retry.attemptId, 'old');
  assert.equal(f.calls.length, 1);
});

test('foreground uncertainty preserves the attempt and cooldown but releases the work key', async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  const router = f.makeRouter(async () => { throw new TtsProviderError('unavailable', { uncertain: true }); });
  const free = { ...request, workKey: 'free' };
  await assert.rejects(router.speak(free), providerCode('unavailable'));
  const freeId = getTtsPlanWork(f.db, free.workKey)!.attempt_id!;
  assert.equal(getTtsPlanWork(f.db, free.workKey)?.state, 'ready');
  assert.equal(router.listUsage().attempts.find(({ id }) => id === freeId)?.status, 'uncertain');
  assert.equal(router.listUsage().accounts[0].holds[0].code, 'unavailable');
  f.clock.now += 20_000;
  assert.notEqual((await f.makeRouter().speak(free)).attemptId, freeId);
});

test('a failed commit preserves usage and allows a new attempt without accepting stale commits', async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  const router = f.makeRouter();
  const work = { ...request, workKey: 'shared' };
  const { attemptId } = await router.speak(work);
  const attempt = { workKey: work.workKey, attemptId: attemptId! };
  assert.equal(failTtsPlanWorkCommit(f.db, attempt, f.clock.now), true);
  assert.equal(router.listUsage().attempts[0].status, 'succeeded');
  const retry = await router.speak(work);
  assert.equal(failTtsPlanWorkCommit(f.db, attempt, f.clock.now), false);
  await assert.rejects(router.speak(work), errorCode('capacity'));
  const current = { workKey: work.workKey, attemptId: retry.attemptId!, committedHash: 'audio', manifestId: 'manifest' };
  assert.throws(() => withImmediateTransaction(f.db, () => {
    assert.equal(commitTtsPlanWork(f.db, current), true);
    throw new Error('object transaction rolled back');
  }), /object transaction rolled back/);
  assert.equal(getTtsPlanWork(f.db, work.workKey)?.state, 'awaiting_commit');
  assert.equal(commitTtsPlanWork(f.db, current), true);
  assert.equal(getTtsPlanWork(f.db, work.workKey)?.committed_hash, 'audio');
  assert.equal(getTtsPlanWork(f.db, work.workKey)?.manifest_id, 'manifest');
  assertTtsPlanWorkDispatchable(f.db, { workKey: work.workKey, bookId: 'book' }, f.clock.now);
  const refill = await router.speak(work);
  assert.notEqual(refill.attemptId, retry.attemptId);
  assert.equal(getTtsPlanWork(f.db, work.workKey)?.committed_hash, null);
  assert.equal(f.db.prepare('SELECT committed_hash FROM managed_tts_attempts WHERE id = ?').get(retry.attemptId!)?.committed_hash, 'audio');
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
});

test('rotate follows order, weight interleaves configured shares, and fast uses actual recent latency', async (t) => {
  const f = fixture(t);
  const router = f.makeRouter(async (account) => {
    f.clock.now += account.id === 'a' ? 150 : 60;
    return audio;
  });
  f.group.routing = 'rotate';
  for (let index = 0; index < 3; index++) await router.speak(request);
  assert.deepEqual(f.calls.splice(0), ['voice-a', 'voice-b', 'voice-a']);
  f.group.routing = 'weight';
  f.group.members = [{ voiceId: 'voice-a', weight: 3 }, { voiceId: 'voice-b', weight: 1 }];
  for (let index = 0; index < 4; index++) await router.speak(request);
  assert.deepEqual(f.calls.splice(0), ['voice-a', 'voice-a', 'voice-b', 'voice-a']);
  f.group.routing = 'fast';
  await router.speak(request);
  assert.deepEqual(f.calls, ['voice-b']);
});

test('R1 dispatch budget persists by background job and work key, never resets on failed publication, and resets after a valid commit', async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  let success = true;
  const router = f.makeRouter(async () => {
    if (!success) throw new TtsProviderError('invalid_input');
    return audio;
  });
  const job = { ...request, voiceId: 'voice-a', background: true, requireStorage: true, jobId: 'job-1', workKey: 'segment-1' };
  const first = await router.speak(job);
  assert.equal(first.attemptId !== undefined, true);
  // Provider success alone is not a valid shared inventory commit.
  assert.equal(failTtsPlanWorkCommit(f.db, { workKey: job.workKey, attemptId: first.attemptId! }, f.clock.now), true);
  success = false;
  for (let index = 1; index < 11; index++) {
    await assert.rejects(router.speak(job), providerCode('invalid_input'));
  }
  assert.equal(f.calls.length, 11, 'one uncommitted success plus ten failed dispatches');
  await assert.rejects(router.speak(job), errorCode('dispatch_limit'));
  assert.equal(f.calls.length, 11, 'budget exhaustion makes no provider call');
  // A fresh router instance cannot reset the durable budget.
  await assert.rejects(f.makeRouter(async () => audio).speak(job), errorCode('dispatch_limit'));
  assert.equal(f.calls.length, 11);
  // Interactive requests have no durable 11-dispatch budget: repetitive manual replays must not be
  // permanently blocked by one live work key, including when nothing is stored.
  success = true;
  for (let index = 0; index < 12; index++) {
    assert.equal((await router.speak({ ...request, voiceId: 'voice-a' })).accountId, 'a');
  }
  const live = await router.speak({ ...request, voiceId: 'voice-a', requireStorage: true, workKey: 'live:segment-1' });
  assert.equal(live.accountId, 'a');
  assert.equal(f.calls.length, 24);
  // A valid commit resets the same target budget so later refill can dispatch again.
  f.clock.now += SINGLE_SLOT_IMMEDIATE_GRACE_MS + 1;
  const resetJob = { ...request, voiceId: 'voice-a', background: true, requireStorage: true, jobId: 'job-2', workKey: 'segment-2' };
  for (let index = 0; index < 2; index++) {
    const result = await router.speak(resetJob);
    assert.equal(commitTtsPlanWork(f.db, { workKey: resetJob.workKey, attemptId: result.attemptId!, committedHash: `hash-${index}` }), true);
  }
  assert.equal(f.calls.length, 26);
});

test('R2 returns the known recovery time and blocking reason without dispatching during quota or rate waits', async (t) => {
  const f = fixture(t, ['a']);
  const dir = tempDirectory(t);
  const account = f.accounts.get('a')!;
  snapshot(account, dir, {
    as_of: stamp(START - 1000), windows: [{ period: '5h', unit: 'characters', used: 0, limit: 100, reset_at: stamp(START + HOUR) }],
  });
  const router = f.makeRouter(async () => { throw new TtsProviderError('quota'); });
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-a' }), (error) => {
    assert.ok(error instanceof TtsProviderError && error.code === 'quota');
    assert.equal(error.retryAt, stamp(START + HOUR));
    return true;
  });
  const dispatches = f.calls.length;
  assert.equal(dispatches, 1);
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-a' }), (error) => {
    assert.ok(error instanceof ManagedTtsRoutingError && error.code === 'quota');
    assert.equal((error as { retryAt?: string }).retryAt, stamp(START + HOUR));
    return true;
  });
  assert.equal(f.calls.length, dispatches, 'waiting on an existing quota hold does not dispatch');
  assert.equal(router.listUsage().accounts[0].holds[0].retry_at, stamp(START + HOUR));

  const g = fixture(t, ['a']);
  const exhausted = tempDirectory(t);
  snapshot(g.accounts.get('a')!, exhausted, {
    as_of: stamp(START - 1000), windows: [{ period: '5h', unit: 'characters', used: 10, limit: 10, reset_at: stamp(START + HOUR) }],
  });
  const blocked = g.makeRouter();
  await assert.rejects(blocked.speak({ ...request, voiceId: 'voice-a' }), (error) => {
    assert.ok(error instanceof ManagedTtsRoutingError && error.code === 'quota');
    assert.equal((error as { retryAt?: string }).retryAt, stamp(START + HOUR));
    return true;
  });
  assert.equal(g.calls.length, 0, 'a known exhausted snapshot blocks before dispatch');
});

test('R2 reports rate-limit recovery and the earliest candidate wake time', async (t) => {
  const f = fixture(t, ['a', 'b']);
  const dir = tempDirectory(t);
  snapshot(f.accounts.get('a')!, dir, {
    as_of: stamp(START - 1000), windows: [{ period: '5h', unit: 'characters', used: 10, limit: 10, reset_at: stamp(START + HOUR) }],
  });
  snapshot(f.accounts.get('b')!, dir, {
    as_of: stamp(START - 1000), windows: [{ period: '5h', unit: 'characters', used: 0, limit: 100 }],
  });
  const router = f.makeRouter(async (account) => {
    if (account.id === 'b') throw new TtsProviderError('rate_limit', { retryAt: stamp(START + 5000) });
    return audio;
  });
  await assert.rejects(router.speak(request), (error) => {
    assert.ok(error instanceof TtsProviderError && error.code === 'rate_limit');
    assert.equal(error.retryAt, stamp(START + 5000));
    return true;
  });
  const calls = f.calls.length;
  await assert.rejects(router.speak(request), (error) => {
    assert.ok(error instanceof ManagedTtsRoutingError && error.code === 'rate_limit');
    assert.equal((error as { retryAt?: string }).retryAt, stamp(START + 5000));
    return true;
  });
  assert.equal(f.calls.length, calls);
});

test('U1 usage queries are strictly read-only for reservations, plan work and quota holds', async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  const provider = deferred();
  const router = f.makeRouter(async () => { await provider.waiting; return audio; });
  const job = { ...request, voiceId: 'voice-a', background: true, requireStorage: true, jobId: 'job', workKey: 'pending-work' };
  const active = router.speak(job);
  try {
    assert.equal(getTtsPlanWork(f.db, job.workKey)?.state, 'dispatched');
    f.clock.now += TTS_RESERVATION_MS;
    const usage = router.listUsage();
    assert.equal(usage.attempts[0].status, 'pending', 'reading usage must not expire the reservation');
    assert.equal(getTtsPlanWork(f.db, job.workKey)?.state, 'dispatched');
    assert.equal(listTtsAttemptUsage(f.db).attempts[0].status, 'pending');
    // Usage maintenance expires the attempt reservation but leaves production work recovery to the scheduler.
    recoverExpiredTtsReservations(f.db, f.clock.now);
    assert.equal(router.listUsage().attempts[0].status, 'uncertain');
    assert.equal(getTtsPlanWork(f.db, job.workKey)?.state, 'dispatched');
    recoverTtsPlanWork(f.db, f.clock.now);
    assert.equal(getTtsPlanWork(f.db, job.workKey)?.state, 'ready');
  } finally {
    provider.resolve();
    await Promise.allSettled([active]);
  }
});

test('U4 records source and budget attribution for immediate, background and preview calls with filters', async (t) => {
  const f = fixture(t, ['a']);
  f.accounts.get('a')!.allowStorage = true;
  f.accounts.get('a')!.maxConcurrency = 2;
  const router = f.makeRouter();
  await router.speak({ ...request, voiceId: 'voice-a' });
  await router.speak({ ...request, voiceId: 'voice-a', background: true, requireStorage: true, jobId: 'job-u4', workKey: 'u4-work' });
  await router.speak({ ...request, voiceId: 'voice-a', preview: true });
  const usage = router.listUsage();
  assert.deepEqual(usage.attempts.map(({ source, budget }) => [source, budget]), [
    ['preview', 'admin'], ['background', 'public'], ['immediate', 'personal'],
  ]);
  assert.deepEqual(router.listUsage(new URLSearchParams('source=preview')).attempts.map(({ source }) => source), ['preview']);
  assert.deepEqual(router.listUsage(new URLSearchParams('budget=public')).attempts.map(({ budget }) => budget), ['public']);
  assert.equal(router.listUsage(new URLSearchParams('source=immediate')).summary.requests, 1);
  assert.equal(router.listUsage(new URLSearchParams('budget=admin')).summary.requests, 1);
  for (const invalid of ['source=legacy', 'budget=free']) {
    assert.throws(() => router.listUsage(new URLSearchParams(invalid)),
      (error) => error instanceof TtsUsageError && error.status === 400);
  }
});

test('canStore and in-flight storage revocation prevent publishing while retaining real usage', async (t) => {
  const f = fixture(t, ['a']);
  const account = f.accounts.get('a')!;
  const router = f.makeRouter(async () => {
    account.allowStorage = false;
    return audio;
  });
  assert.equal(router.canStore('book', 'a'), false);
  account.allowStorage = true;
  assert.equal(router.canStore('book', 'a'), true);
  assert.equal(router.canStore('missing', 'a'), false);
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-a', background: true, requireStorage: true,
    jobId: 'job', workKey: 'revoked-during-call' }), errorCode('voice_storage_disabled'));
  assert.equal(f.calls.length, 1);
  const usage = router.listUsage();
  assert.equal(usage.attempts[0].status, 'succeeded');
  assert.equal(getTtsPlanWork(f.db, 'revoked-during-call')?.state, 'ready');

  const g = fixture(t, ['a']);
  g.accounts.get('a')!.allowStorage = true;
  const live = g.makeRouter(async () => { g.accounts.get('a')!.allowStorage = false; return audio; });
  const result = await live.speak({ ...request, voiceId: 'voice-a' });
  assert.equal(result.storageAllowed, false);

  const h = fixture(t, ['a']);
  h.accounts.get('a')!.allowStorage = true;
  const preflight = h.makeRouter();
  await assert.rejects(preflight.speak({ ...request, voiceId: 'voice-a', background: true, requireStorage: true,
    jobId: 'job', workKey: 'revoked-before-send', beforeAttempt() {
      h.accounts.get('a')!.allowStorage = false;
    } }), errorCode('voice_storage_disabled'));
  assert.equal(h.calls.length, 0);
  assert.deepEqual(preflight.listUsage().attempts, []);
});

test('R4 input errors isolate the target while voice errors do not cool the account or sibling voices', async (t) => {
  const f = fixture(t, ['a']);
  f.voices.set('voice-b', { ...f.voices.get('voice-a')!, id: 'voice-b' });
  f.accounts.get('a')!.maxConcurrency = 2;
  let failure: TtsProviderError = new TtsProviderError('invalid_input');
  const router = f.makeRouter(async (_, input) => {
    if (input.voice.id === 'voice-a') throw failure;
    return audio;
  });
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-a' }), providerCode('invalid_input'));
  assert.deepEqual(router.listUsage().accounts[0].holds, []);
  assert.equal((await router.speak({ ...request, voiceId: 'voice-b' })).actualVoiceId, 'voice-b');
  assert.equal(f.calls.length, 2);

  failure = new TtsProviderError('voice_unavailable');
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-a' }), providerCode('voice_unavailable'));
  assert.deepEqual(router.listUsage().accounts[0].holds, [], 'voice failures must not hold the whole account');
  assert.equal((await router.speak({ ...request, voiceId: 'voice-b' })).actualVoiceId, 'voice-b');
  await assert.rejects(router.speak({ ...request, voiceId: 'voice-a' }), (error) => {
    const code = (error as { code?: string }).code;
    return code === 'no_candidate' || code === 'voice_unavailable';
  });

  const g = fixture(t, ['a', 'b']);
  const network = g.makeRouter(async (account) => {
    if (account.id === 'a') throw new TtsProviderError('unavailable', { uncertain: false, delivery: 'not_sent', scope: 'network' });
    return audio;
  });
  const result = await network.speak(request);
  assert.equal(result.accountId, 'b');
  assert.deepEqual(g.calls, ['voice-a', 'voice-b']);
  assert.deepEqual(network.listUsage().attempts.map(({ status }) => status), ['succeeded', 'rejected']);
});

test('background concurrency leaves capacity for immediate callers and single-slot accounts still run background when idle', async (t) => {
  const f = fixture(t, ['a']);
  const account = f.accounts.get('a')!;
  account.allowStorage = true;
  account.maxConcurrency = 2;
  const provider = deferred();
  const router = f.makeRouter(async (_, input) => {
    if (input.text === '后台占用') await provider.waiting;
    return audio;
  });
  const background = router.speak({ ...request, voiceId: 'voice-a', background: true, requireStorage: true,
    jobId: 'bg', workKey: 'bg-work', text: '后台占用' });
  try {
    await assert.rejects(router.speak({ ...request, voiceId: 'voice-a', background: true, requireStorage: true,
      jobId: 'bg2', workKey: 'bg-work-2' }), errorCode('capacity'));
    const immediate = await router.speak({ ...request, voiceId: 'voice-a', text: '即时' });
    assert.equal(immediate.accountId, 'a');
  } finally {
    provider.resolve();
    await background;
  }

  const g = fixture(t, ['a']);
  g.accounts.get('a')!.allowStorage = true;
  g.accounts.get('a')!.maxConcurrency = 1;
  const idle = g.makeRouter();
  assert.equal((await idle.speak({ ...request, voiceId: 'voice-a', background: true, requireStorage: true,
    jobId: 'idle-bg', workKey: 'idle-work' })).accountId, 'a');
});

test('single-slot accounts keep a bounded immediate grace window before background dispatch', async (t) => {
  const f = fixture(t, ['a']);
  const account = f.accounts.get('a')!;
  account.allowStorage = true;
  account.maxConcurrency = 1;
  const router = f.makeRouter();
  await router.speak({ ...request, voiceId: 'voice-a' });
  assert.equal(f.calls.length, 1);
  const background = { ...request, voiceId: 'voice-a', background: true, requireStorage: true,
    jobId: 'grace-job', workKey: 'grace-work' };
  await assert.rejects(router.speak(background), (error) => {
    assert.ok(error instanceof ManagedTtsRoutingError && error.code === 'capacity');
    assert.equal((error as { retryAt?: string }).retryAt, stamp(START + SINGLE_SLOT_IMMEDIATE_GRACE_MS));
    return true;
  });
  assert.equal(f.calls.length, 1, 'background does not steal the slot during immediate grace');
  await router.speak({ ...request, voiceId: 'voice-a' });
  f.clock.now += SINGLE_SLOT_IMMEDIATE_GRACE_MS - 1;
  await assert.rejects(router.speak(background), errorCode('capacity'));
  f.clock.now += 1;
  assert.equal((await router.speak(background)).accountId, 'a');
  assert.equal(f.calls.length, 3);
});
