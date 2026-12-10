import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Backgrounds from '../src/Backgrounds.js';
import { normalizeBg, BG_DEFAULTS, categoryOptions, PHOTO_CATEGORIES, VIDEO_CATEGORIES } from '../public/ui/background-catalog.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-bg-'));
const quiet = { warn() {} };

const thumb = (id) => `https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/F${id}.jpg/1920px-F${id}.jpg`;
const page = (pageid, width, height) => ({
  pageid,
  title: `File:F${pageid}.jpg`,
  imageinfo: [{ width, height, thumburl: `${thumb(pageid)}?utm_source=commons.wikimedia.org` }],
});

// Stub fetch with a fake Wikimedia Commons API; returns the requests made.
function fakeCommons(t, pages, { status = 200, body } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url: new URL(String(url)), headers: opts?.headers || {} });
    return { ok: status === 200, status, json: async () => body ?? { query: { pages } } };
  });
  return calls;
}

test('photos: a random sample of a Commons category tree, big landscape photos only', async (t) => {
  const calls = fakeCommons(t, [
    page(1, 6000, 4000), // 1.5 — ok
    page(2, 4000, 4000), // square
    page(3, 9000, 3000), // panorama
    { pageid: 4, title: 'File:Broken.jpg' }, // no imageinfo
  ]);
  const bg = new Backgrounds(tmpDir(), quiet);
  const item = await bg.next('photos', 'mountains');
  assert.deepEqual(item, { kind: 'photo', id: 'commons:1', url: thumb(1) });
  assert.equal(await bg.next('photos', 'mountains') !== null, true); // pool refilled on demand

  const { url, headers } = calls[0];
  assert.equal(url.origin + url.pathname, 'https://commons.wikimedia.org/w/api.php');
  assert.equal(url.searchParams.get('gsrsort'), 'random');
  assert.equal(url.searchParams.get('iiurlwidth'), '1920');
  const search = url.searchParams.get('gsrsearch');
  const sources = PHOTO_CATEGORIES.find((c) => c.key === 'mountains').sources;
  assert.ok(sources.some((s) => search.startsWith(`deepcat:"${s}" `)), search);
  assert.match(search, /filew:>2999/);
  assert.match(headers['User-Agent'], /^RaspiCast\//);
});

test('photos: an API error gives null, not an exception', async (t) => {
  fakeCommons(t, [], { body: { error: { code: 'toomanyrequests', info: 'slow down' } } });
  assert.equal(await new Backgrounds(tmpDir(), quiet).next('photos', 'mix'), null);
});

test('photos: shown ones come back only when nothing new is left', async (t) => {
  fakeCommons(t, [page(1, 6000, 4000), page(2, 6000, 4000)]);
  const bg = new Backgrounds(tmpDir(), quiet);
  const first = await bg.next('photos', 'mix');
  const second = await bg.next('photos', 'mix');
  assert.notEqual(first.id, second.id);
  const third = await bg.next('photos', 'mix'); // both seen: repeats are allowed
  assert.ok(['commons:1', 'commons:2'].includes(third.id));
});

test('skipped / broken items are never picked again', async (t) => {
  fakeCommons(t, [page(1, 6000, 4000), page(2, 6000, 4000)]);
  const dir = tmpDir();
  const bg = new Backgrounds(dir, quiet);
  bg.reject('commons:1');
  for (let i = 0; i < 4; i += 1) assert.equal((await bg.next('photos', 'landscapes')).id, 'commons:2');
});

test('unknown mode → null', async () => {
  assert.equal(await new Backgrounds(tmpDir(), quiet).next('fireplaces', 'x'), null);
});

test('normalizeBg: old or broken settings become valid ones with only the current keys', () => {
  assert.deepEqual(normalizeBg({ mode: 'fireplaces', duration: 60, fireplace: '/bg/a.mp4' }), BG_DEFAULTS);
  assert.deepEqual(normalizeBg(null), BG_DEFAULTS);
  const set = { mode: 'videos', photoCategory: 'mix', videoCategory: 'trains', photoDuration: 15, videoDuration: 3600 };
  assert.deepEqual(normalizeBg({ ...set, extra: 1 }), set);
  assert.deepEqual(normalizeBg({ ...set, videoDuration: 15 }).videoDuration, BG_DEFAULTS.videoDuration);
});

test('catalog: unique keys, every category has sources / search terms, "Mix" last', () => {
  for (const [mode, cats] of [['photos', PHOTO_CATEGORIES], ['videos', VIDEO_CATEGORIES]]) {
    assert.equal(new Set(cats.map((c) => c.key)).size, cats.length);
    assert.equal(categoryOptions(mode).at(-1).value, 'mix');
  }
  for (const c of PHOTO_CATEGORIES) assert.ok(c.sources.length >= 1, c.key);
  for (const c of VIDEO_CATEGORIES) assert.ok(c.queries.length >= 2, c.key);
});
