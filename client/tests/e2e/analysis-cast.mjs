/**
 * P3 end-to-end: analysis worker, per-user cast bindings, multi-voice playback.
 *
 * Prerequisites: backend on :8787 with PBS_CORS_ORIGINS=http://127.0.0.1:3001
 * and static client on :3001 (see README.md). Run from the client directory:
 *   node tests/e2e/analysis-cast.mjs
 */
import { launchBrowser } from './_launch.mjs';
import assert from 'node:assert/strict';

const BASE = 'http://127.0.0.1:3001/readest/';
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const login = async () => {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.getByLabel('后台地址').fill('http://127.0.0.1:8787');
  await page.getByRole('button', { name: '保存' }).click();
  await page.getByLabel('用户名').fill('admin');
  await page.getByLabel('密码').fill('dev-admin-change-me');
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForTimeout(700);
};
await login();
const href = await page.locator('a[href*="read.html?book="]').first().getAttribute('href');
assert.ok(href);
const bookId = new URL(href, BASE).searchParams.get('book');
assert.ok(bookId);
console.log('[p3] book', bookId);

// 1) analysis worker: ensure -> ready, characters exist, cached for second user.
const ensure1 = await page.request.post(`http://127.0.0.1:8787/api/books/${bookId}/analysis:ensure`, {
  headers: { authorization: `Bearer ${await page.evaluate(() => JSON.parse(localStorage.getItem('private-bookshelf:session-info')).accessToken)}` },
  data: {},
});
const a = await ensure1.json();
console.log('[p3] ensure', a.status, a.job_id, a.analyzer_version);
assert.equal(a.status, 'ready');
const analysisRes = await page.request.get(`http://127.0.0.1:8787/api/books/${bookId}/analysis`, {
  headers: { authorization: `Bearer ${await page.evaluate(() => JSON.parse(localStorage.getItem('private-bookshelf:session-info')).accessToken)}` },
});
const analysis = await analysisRes.json();
assert.ok(analysis.characters.length >= 1);
assert.ok(analysis.segments.length >= 1);
console.log('[p3] characters', analysis.characters.map((c) => c.displayName).join('/'));

// 2) cast page renders characters and saves a binding.
await page.goto(new URL(`cast.html?book=${bookId}`, BASE).href, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
const castText = await page.locator('body').innerText();
assert.ok(castText.includes('人物配音'));
assert.ok(castText.includes('状态：ready'));
const selects = page.locator('select[aria-label$="音色"]');
const count = await selects.count();
console.log('[p3] character selects', count);
assert.ok(count >= 1);
const firstLabel = await selects.first().getAttribute('aria-label');
await selects.first().selectOption({ index: 1 });
await page.getByRole('button', { name: '保存配音' }).click();
await page.waitForTimeout(500);
const savedText = await page.locator('body').innerText();
assert.ok(savedText.includes('已保存'));
console.log('[p3] cast saved for', firstLabel);

// 3) read page multi-voice playback issues book_id-bound speak requests.
await page.goto(new URL(href, BASE).href, { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.getByLabel('多角色朗读').check();
const speakUrls = [];
page.on('request', (r) => { if (r.url().includes('/api/tts/speak')) speakUrls.push(r.postData() ?? ''); });
await page.getByRole('button', { name: '按人物配音朗读' }).click();
await page.waitForTimeout(4500);
console.log('[p3] speak requests', speakUrls.length);
assert.ok(speakUrls.length >= 1, 'multi-voice queue must synthesize at least one segment');
assert.ok(speakUrls.every((body) => body.includes('book_id')), 'every segment request must carry book_id');
console.log('[p3] console errors', errors.length, errors.slice(0, 2));
assert.equal(errors.length, 0);
await page.screenshot({ path: '/tmp/pbs-p3.png' });
await browser.close();
console.log('[p3] PASS');
