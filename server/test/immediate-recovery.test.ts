import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { completeChapters, json, playbackFixture } from './playback-fixture.ts';
import { auth } from './helpers.ts';

async function missingClip(t: Parameters<typeof playbackFixture>[0], errors: number[]) {
  const text = completeChapters[1]![1]!;
  const fixture = await playbackFixture(t, {
    inventory: true, failSpeech: input => input === text ? errors.shift() : undefined,
  });
  const { app, bookPath, reader, send, calls } = fixture;
  const path = bookPath + '/book-cast';
  const scope = { content_version: 1, chapter_ordinal: 2, playback_id: randomUUID(),
    source: 'text', start: 0, end: text.length };
  const binding = await json<{ cast_revision_id: string; plan_revision_id: string; manifest_id: string }>(
    await send(path + '/plan', reader, { ...scope, plan_protocol: 1 }));
  const { cast_revision_id, plan_revision_id, manifest_id } = binding;
  const speak = () => send(path + '/speak', reader, { ...scope, cast_revision_id, plan_revision_id, manifest_id,
    rate: 1, sentence_start: 0 });
  return { ...fixture, speak, attempts: () => calls.filter(value => value === text).length,
    results: () => app.db.prepare("SELECT status FROM managed_tts_attempts WHERE source='immediate' ORDER BY rowid").all().map(r => r.status) };
}

test('one buffered cast POST never resends after a transient 503 that may already have been charged', async t => {
  const { app, speak, attempts, results } = await missingClip(t, [503]);
  const response = await speak();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'unavailable');
  assert.deepEqual(results(), ['uncertain']);
  const failure = app.db.prepare("SELECT upstream_status, failure_scope FROM managed_tts_attempts WHERE status='uncertain'").get();
  assert.equal(failure?.upstream_status, 503);
  assert.equal(failure?.failure_scope, 'provider');
  assert.equal(attempts(), 1, 'the inventory check must not turn into a second provider send');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM listening_progress').get()?.n, 0);
});

test('an uncertain upstream failure stops after the inventory check and preserves the single attempt', async t => {
  const { speak, attempts, results } = await missingClip(t, [503, 502, 503]);
  const response = await speak();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'unavailable');
  assert.equal(attempts(), 1);
  assert.deepEqual(results(), ['uncertain']);
});

test('a real segmented start in a missing last chapter stocks only future clips, not the skipped prefix', async t => {
  const sentences = ['微风吹过田野。', '天亮了。', '小船离开了码头。', '行人陆续出门。', '天边泛起了霞光。'];
  const { app, reader, send, bookPath, calls } = await playbackFixture(t, { inventory: true, missingSentences: sentences });
  const scope = { content_version: 1, chapter_ordinal: 3, playback_id: randomUUID() };
  const path = bookPath + '/book-cast';
  const start = sentences[0]!.length;
  const range = { source: 'text', start, end: start + sentences[1]!.length };
  const { cast_revision_id, plan_revision_id, manifest_id } = await json<{cast_revision_id:string;plan_revision_id:string;manifest_id:string}>(
    await send(path + '/plan', reader, { ...scope, ...range, plan_protocol: 1 }));
  const target = { ...scope, cast_revision_id, plan_revision_id, manifest_id, rate: 1 };
  const response = await send(path + '/speak', reader, { ...target, ...range, sentence_start: start });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.equal(calls.length, 4);
  const event = { ...target, sequence: 1, state: 'playing', played_ms: 0, clip: range };
  assert.equal((await send(path + '/activity', reader, event)).status, 200);
  for (let i=0; i<100 && calls.length<5; i++) await delay(50);
  assert.equal(calls[4], sentences[3]);
  assert.equal(calls.includes(sentences[0]!), false);
  assert.equal(calls.includes(sentences[2]!), false);
  assert.equal((await send(path + '/activity', reader, { ...target, state: 'ended', sequence: 2, played_ms: 30 })).status, 200);
  const missing = app.db.prepare("SELECT COUNT(*) AS n FROM tts_manifest_entries WHERE manifest_id=? AND state='missing'").get(manifest_id);
  assert.ok(Number(missing?.n) >= 3, 'heading, skipped prefix and immediate lookahead remain missing');
});

test('a quota rejection never enters immediate transient recovery', async t => {
  const { speak, attempts } = await missingClip(t, [402]);
  const response = await speak();
  assert.equal(response.status, 429);
  assert.equal((await response.json()).code, 'quota');
  assert.equal(attempts(), 1);
});
