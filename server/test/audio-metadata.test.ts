import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { withImmediateTransaction } from '../src/db.ts';
import { segmentId } from '../src/tts/audio-identity.ts';
import { AUDIO_VALIDATION_VERSION } from '../src/tts/audio-metadata.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { SharedAudio, type SharedAudioKey } from '../src/tts/shared-audio.ts';
import { virtualWav } from '../src/tts/virtual-wav.ts';

const corrupt = { message: 'audio_corrupt' };

function key(book_id: string, start = 0): SharedAudioKey {
  return { book_id, content_version: 1, cast_revision_id: 'cast', chapter_ordinal: 1, source: 'text', start, end: start + 3 };
}

function wav(pcm: Buffer, extra = false): Buffer {
  const header = virtualWav([{ offset: 0, length: pcm.length }]).slices(0, 44)[Symbol.iterator]().next().value;
  assert.ok(Buffer.isBuffer(header));
  if (!extra) return Buffer.concat([header, pcm]);
  const junk = Buffer.from('4a554e4b0300000001020300', 'hex');
  header.writeUInt32LE(header.readUInt32LE(4) + junk.length, 4);
  return Buffer.concat([header.subarray(0, 12), junk, header.subarray(12), pcm]);
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-test-audio-metadata-'));
  const path = join(directory, 'index.sqlite');
  const db = new DatabaseSync(path);
  const otherDb = new DatabaseSync(path);
  const time = { now: 1_000, free: 10_000 };
  const options = { now: () => time.now, readLeaseMs: 100, minimumFreeBytes: 10, capacityBytes: 10_000,
    diskSpace: () => ({ capacityBytes: 10_000, freeBytes: time.free }) };
  const store = new SharedAudio(db, path, options);
  t.after(() => {
    otherDb.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const objectPath = (hash: string) => join(`${path}.audio`, hash);
  const put = (anchor: SharedAudioKey, audio: Buffer, contentType = 'audio/wav') => {
    assert.ok(store.put(anchor, { audio, contentType }));
    return createHash('sha256').update(audio).digest('hex');
  };
  const leases = () => Number(db.prepare("SELECT count(*) AS n FROM shared_audio_leases WHERE kind = 'read'").get()?.n);
  return { db, otherDb, path, options, store, put, objectPath, leases, time };
}

test('media uses one index per object and assembles virtual WAV ranges byte for byte', async (t) => {
  const { db, store, put, leases } = setup(t);
  const anchors = [key('chapter'), key('chapter', 3)];
  const audio = [Buffer.from([1, 2, 3, 4, 5, 6]), Buffer.from([7, 8, 9, 10])];
  const hashes = anchors.map((anchor, i) => put(anchor, wav(audio[i]!, i === 0)));
  assert.equal(put(key('shared'), wav(audio[0]!, true)), hashes[0]);
  const parts = await Promise.all(anchors.map((anchor) => store.indexMedia(anchor)));
  assert.deepEqual(parts, [{ hash: hashes[0], offset: 56, length: 6 }, { hash: hashes[1], offset: 44, length: 4 }]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_audio_media_metadata').get()?.n, 2);
  const fields = db.prepare(`SELECT format, sample_rate, channels, bits_per_sample, sample_count, validation_version, validated_at
    FROM shared_audio_media_metadata WHERE hash = ?`).get(hashes[0]!)!;
  assert.deepEqual(Object.values(fields), ['pcm', 24_000, 1, 16, 3, AUDIO_VALIDATION_VERSION, 1_000]);
  withImmediateTransaction(db, () => assert.equal(store.mediaCurrent(anchors[0]!, hashes[0]!), true));

  const virtual = virtualWav(parts.map((part) => part!));
  const expected = wav(Buffer.concat(audio));
  let random = 73;
  const next = () => (random = (random * 48271) % 2147483647) % (expected.length + 1);
  const ranges: Array<[number, number]> = [[0, expected.length], [42, 52], [expected.length - 1, expected.length]];
  for (let i = 0; i < 45; i++) {
    const first = next();
    const second = next();
    ranges.push([Math.min(first, second), Math.max(first, second)]);
  }
  for (const [start, end] of ranges) {
    const buffers: Buffer[] = [];
    for (const piece of virtual.slices(start, end)) {
      buffers.push(Buffer.isBuffer(piece) ? piece :
        await store.readMedia(anchors[piece.index]!, hashes[piece.index]!, piece.start, piece.end));
    }
    assert.deepEqual(Buffer.concat(buffers), expected.subarray(start, end));
  }
  assert.deepEqual(await store.readMedia(anchors[0]!, hashes[0]!, 0, 4), Buffer.from('RIFF'));
  assert.deepEqual(await store.readMedia(anchors[0]!, hashes[0]!, 62, 62), Buffer.alloc(0));
  await assert.rejects(store.readMedia(anchors[0]!, hashes[0]!, 60, 63), RangeError);
  await assert.rejects(store.readMedia(anchors[0]!, hashes[1]!, 0, 1), corrupt);
  assert.equal(leases(), 0);
  assert.deepEqual({ ...store.usage().playback_30_days }, { shared_requests: 0, live_requests: 0 });
});

test('legacy rows are indexed on demand across restarts and removed with their last object reference', async (t) => {
  const { db, otherDb, path, options, store, put, time, leases, objectPath } = setup(t);
  const first = key('first');
  const second = key('second');
  const third = key('third');
  const audio = wav(Buffer.from([1, 2]));
  const hash = put(first, audio);
  assert.equal(put(second, audio), hash);
  put(third, wav(Buffer.from([3, 4])));
  db.exec('DROP TABLE shared_audio_media_metadata');
  const migrated = new SharedAudio(otherDb, path, options);
  assert.equal(store.mediaCurrent(first, hash), false);
  assert.deepEqual(await migrated.indexMedia(first), { hash, offset: 44, length: 2 });
  time.now++;
  assert.deepEqual(await store.indexMedia(second), { hash, offset: 44, length: 2 });
  assert.equal(db.prepare('SELECT validated_at FROM shared_audio_media_metadata').get()?.validated_at, 1_000);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_audio_media_metadata').get()?.n, 1);
  withImmediateTransaction(db, () => store.removeBookReferences(first.book_id));
  assert.equal(store.reclaimUnreferenced(), 0);
  assert.equal(store.mediaCurrent(second, hash), true);
  withImmediateTransaction(db, () => store.removeBookReferences(second.book_id));
  assert.equal(store.reclaimUnreferenced(), audio.length);
  assert.equal(existsSync(objectPath(hash)), false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_audio_media_metadata').get()?.n, 0);
  assert.equal(leases(), 0);
});

test('separates unsupported and missing media from malformed RIFF', async (t) => {
  const { store, put, objectPath } = setup(t);
  const unsupported = key('unsupported');
  const oldWav = wav(Buffer.from([1, 2, 3, 0]));
  oldWav.writeUInt32LE(3, 40); // Odd-length 8-bit PCM with a pad byte.
  oldWav.writeUInt16LE(1, 32);
  oldWav.writeUInt16LE(8, 34);
  oldWav.writeUInt32LE(24_000, 28);
  put(unsupported, oldWav);
  assert.equal(await store.indexMedia(unsupported), null);
  const legacy = store.get(unsupported)!;
  assert.deepEqual(legacy.audio, oldWav);
  legacy.release();
  assert.equal(await store.indexMedia(key('no row')), null);
  const missing = key('missing');
  rmSync(objectPath(put(missing, wav(Buffer.from([99, 0])))));
  assert.equal(await store.indexMedia(missing), null);
  const truncated = wav(Buffer.from([1, 2])).subarray(0, 45);
  const odd = wav(Buffer.from([1, 2, 3, 0]));
  odd.writeUInt32LE(3, 40);
  const tooLarge = wav(Buffer.from([1, 2]));
  tooLarge.writeUInt32LE(0xffffffff, 4);
  for (const [i, bytes] of [wav(Buffer.alloc(0)), truncated, odd, tooLarge].entries()) {
    const anchor = key(`bad-${i}`);
    assert.equal(store.put(anchor, { audio: bytes, contentType: 'audio/wav' }), null);
    const path = objectPath(put(anchor, wav(Buffer.from([i, 0]))));
    writeFileSync(path, bytes);
    await assert.rejects(store.indexMedia(anchor), corrupt);
    assert.throws(() => store.get(anchor), corrupt);
  }
});

test('a missing indexed object invalidates every reference and allows a fresh reservation', (t) => {
  const { db, store, put, objectPath } = setup(t);
  const anchor = key('missing');
  const alias = key('alias');
  const bytes = wav(Buffer.from([1, 2]));
  const hash = put(anchor, bytes);
  assert.equal(put(alias, bytes), hash);
  store.markComplete(anchor, [anchor]);
  store.markComplete(alias, [alias]);
  rmSync(objectPath(hash));
  assert.equal(store.get(anchor), null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_audio_segments').get()?.n, 0);
  assert.equal(store.lookup(alias), null);
  assert.deepEqual(store.getCompleteOrdinals(alias), []);
  const write = store.reserve(alias, bytes.length)!;
  assert.ok(store.put(alias, { audio: bytes, contentType: 'audio/wav' }, write));
  write.release();
  assert.deepEqual(store.getCompleteOrdinals(alias), [1]);
  assert.equal(store.lookup(anchor), null);
});

test('same-length hash corruption quarantines all references and blocks paid fallback until revalidation', async (t) => {
  const { db, otherDb, path, options, store, put, leases, objectPath } = setup(t);
  const original = key('book');
  const inherited = { ...original, cast_revision_id: 'inherited' };
  const audio = wav(Buffer.from([1, 2, 3, 4]));
  const hash = put(original, audio);
  assert.equal(store.inheritRevision(inherited, [original.cast_revision_id]), 1);
  const mirror = new SharedAudio(otherDb, path, options);
  // Simulate a pre-migration recording with damage that preserves the file length.
  db.exec('DELETE FROM shared_audio_media_metadata');
  const tampered = Buffer.from(audio);
  tampered[tampered.length - 1] = 99;
  writeFileSync(objectPath(hash), tampered);
  await assert.rejects(store.indexMedia(original), corrupt);
  assert.equal(db.prepare('SELECT status FROM shared_audio_media_metadata').get()?.status, 'corrupt');
  assert.equal(mirror.mediaCurrent(inherited, hash), false);
  await assert.rejects(mirror.indexMedia(inherited), corrupt);
  await assert.rejects(mirror.readMedia(inherited, hash, 44, 45), corrupt);
  assert.throws(() => mirror.get(inherited), corrupt);
  assert.throws(() => mirror.lookup(inherited), corrupt);
  assert.throws(() => mirror.cachedRanges(inherited), corrupt);
  assert.throws(() => mirror.reserve(inherited), corrupt);
  const destination = { ...original, cast_revision_id: 'destination' };
  assert.throws(() => mirror.copyPart(original, destination), corrupt);
  assert.throws(() => mirror.inheritRevision(destination, [original.cast_revision_id]), corrupt);
  let paid = 0;
  const castAudio = new CastAudio(mirror, { canReplacePinnedVoice: () => false, speak: async () => {
    paid++;
    throw new Error('unexpected provider call');
  } });
  await assert.rejects(castAudio.generateShared(inherited, null, {
    bookId: inherited.book_id, userId: 'reader', voiceId: 'voice', text: '模拟。', rate: 1, format: DEFAULT_FORMAT,
    signal: new AbortController().signal, beforeAttempt: () => {},
  }, () => {}), corrupt);
  assert.equal(paid, 0);
  writeFileSync(objectPath(hash), audio);
  const restored = mirror.get(inherited)!;
  assert.deepEqual(await store.indexMedia(original), { hash, offset: 44, length: 4 });
  assert.deepEqual(restored.audio, audio);
  restored.release();
  assert.equal(leases(), 0);
});

test('a legacy read can quarantine a damaged object before any media indexing', async (t) => {
  const { db, store, put, objectPath, leases } = setup(t);
  const anchor = key('legacy');
  const hash = put(anchor, wav(Buffer.from([1, 2])));
  const shared = key('same object');
  assert.equal(put(shared, wav(Buffer.from([1, 2]))), hash);
  db.exec('DELETE FROM shared_audio_media_metadata');
  writeFileSync(objectPath(hash), wav(Buffer.from([8, 9])));
  assert.throws(() => store.get(anchor), corrupt);
  assert.equal(leases(), 0);
  await assert.rejects(store.indexMedia(shared), corrupt);
  assert.throws(() => store.lookup(shared), corrupt);
});

test('asynchronous reads reject expired leases, replaced files and changed bindings', async (t) => {
  const { db, store, put, objectPath, leases, time } = setup(t);
  const anchor = key('reader');
  const bytes = wav(Buffer.from([1, 2, 3, 4]));
  const hash = put(anchor, bytes);
  const replacement = put(key('new version'), wav(Buffer.from([10, 20, 30, 40])));
  const expired = store.readMedia(anchor, hash, 44, 48);
  assert.equal(leases(), 1);
  time.now += 100;
  await assert.rejects(expired, corrupt);
  assert.equal(leases(), 0);

  const replaced = store.readMedia(anchor, hash, 44, 48);
  const temporary = `${objectPath(hash)}.replacement`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, objectPath(hash));
  await assert.rejects(replaced, corrupt);
  assert.equal(leases(), 0);
  assert.equal(store.mediaCurrent(anchor, hash), false);
  assert.ok(await store.indexMedia(anchor));

  const changed = store.readMedia(anchor, hash, 44, 48);
  assert.equal(db.isTransaction, false);
  assert.equal(leases(), 1);
  time.free = 0;
  assert.equal(store.previewCleanup().protected.find(({ book_id }) => book_id === anchor.book_id)?.reason, 'read_lease');
  db.prepare('UPDATE shared_audio_segments SET hash = ? WHERE id = ?').run(replacement, segmentId(anchor));
  assert.equal(store.reclaimUnreferenced(), 0);
  assert.equal(existsSync(objectPath(hash)), true);
  await assert.rejects(changed, corrupt);
  assert.equal(leases(), 0);
  assert.equal(store.reclaimUnreferenced(), bytes.length);
  assert.equal(store.mediaCurrent(anchor, replacement), true);
});

test('an in-flight legacy index cannot describe a different object after a binding change', async (t) => {
  const { db, store, put, leases } = setup(t);
  const anchor = key('legacy');
  const original = put(anchor, wav(Buffer.from([1, 2])));
  const next = put(key('next'), wav(Buffer.from([3, 4])));
  db.prepare('DELETE FROM shared_audio_media_metadata WHERE hash = ?').run(original);
  const indexing = store.indexMedia(anchor);
  assert.equal(db.isTransaction, false);
  assert.equal(leases(), 1);
  db.prepare('UPDATE shared_audio_segments SET hash = ? WHERE id = ?').run(next, segmentId(anchor));
  await assert.rejects(indexing, corrupt);
  assert.equal(leases(), 0);
  assert.deepEqual(await store.indexMedia(anchor), { hash: next, offset: 44, length: 2 });
});

test('chapter media reader renews its leases while a slow download is still serving', async (t) => {
  const { db, store, put, leases, time } = setup(t);
  const anchor = key('slow download');
  const hash = put(anchor, wav(Buffer.from([1, 2, 3, 4])));
  assert.ok(await store.indexMedia(anchor));
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    await store.withMediaReader([anchor], [{ hash }], async (read) => {
      assert.deepEqual(await read(0, 44, 46), Buffer.from([1, 2]));
      // Backpressure stall: no chunk reads while the lease (100 ms) would
      // expire three times over; the serving interval must keep it live.
      for (let i = 0; i < 3; i++) {
        time.now += 60;
        t.mock.timers.tick(34);
      }
      assert.equal(leases(), 1);
      const expires = Number(db.prepare("SELECT expires FROM shared_audio_leases WHERE kind = 'read'").get()?.expires);
      assert.ok(expires > time.now, 'durable lease stays ahead of the stall');
      assert.deepEqual(await read(0, 46, 48), Buffer.from([3, 4]));
      // A download that keeps progressing slowly slides the lease too.
      for (let i = 0; i < 3; i++) {
        time.now += 60;
        assert.deepEqual(await read(0, 44, 48), Buffer.from([1, 2, 3, 4]));
      }
    });
    assert.equal(leases(), 0);

    // Renewal must not resurrect a lease that already expired.
    await assert.rejects(store.withMediaReader([anchor], [{ hash }], async (read) => {
      time.now += 101;
      t.mock.timers.tick(34);
      await read(0, 44, 48);
    }), corrupt);
    assert.equal(leases(), 0);
  } finally {
    t.mock.timers.reset();
  }
});
