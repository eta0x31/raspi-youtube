import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Backgrounds from '../src/Backgrounds.js';
import { normalizeBg, BG_DEFAULTS, categoryOptions, PHOTO_CATEGORIES, VIDEO_CATEGORIES } from '../public/ui/background-catalog.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-bg-'));
const quiet = { warn() {} };

const photo = (id, width, height) => ({ id, width, height, src: { original: `https://images.pexels.com/photos/${id}/x.jpeg` } });

// Stub fetch with a fake Pexels API; returns the requested URLs.
function fakePexels(t, photos, { status = 200 } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url: String(url), auth: opts?.headers?.Authorization });
    return {
      ok: status === 200,
      status,
      json: async () => ({ total_results: photos.length, photos }),
    };
  });
  return calls;
}

test('photos: no key, no search', async (t) => {
  const calls = fakePexels(t, [photo(1, 6000, 4000)]);
  const bg = new Backgrounds(tmpDir(), quiet);
  assert.equal(bg.hasPexelsKey, false);
  assert.equal(await bg.next('photos', 'street'), null);
  assert.equal(calls.length, 0);
});

test('photos: an invalid key is not stored', async (t) => {
  fakePexels(t, [], { status: 401 });
  const dir = tmpDir();
  const bg = new Backgrounds(dir, quiet);
  assert.deepEqual(await bg.setPexelsKey('nope'), { ok: false, error: 'invalid key' });
  assert.equal(bg.hasPexelsKey, false);
});

test('photos: only big landscape photos, scaled for the TV, key kept on disk', async (t) => {
  const calls = fakePexels(t, [
    photo(1, 6000, 4000), // 1.5 — ok
    photo(2, 2000, 1200), // too small
    photo(3, 4000, 4000), // square
    photo(4, 8000, 2000), // panorama
  ]);
  const dir = tmpDir();
  const bg = new Backgrounds(dir, quiet);
  assert.deepEqual(await bg.setPexelsKey(' KEY '), { ok: true });
  assert.equal(new Backgrounds(dir, quiet).hasPexelsKey, true);

  const item = await bg.next('photos', 'street');
  assert.deepEqual(item, {
    kind: 'photo',
    id: 'pexels:1',
    url: 'https://images.pexels.com/photos/1/x.jpeg?auto=compress&cs=tinysrgb&w=1920',
  });
  const search = new URL(calls.at(-1).url);
  assert.equal(calls.at(-1).auth, 'KEY');
  assert.equal(search.pathname, '/v1/search');
  assert.equal(search.searchParams.get('orientation'), 'landscape');
  assert.equal(search.searchParams.get('size'), 'large');
  const streetQueries = PHOTO_CATEGORIES.find((c) => c.key === 'street').queries;
  assert.ok(streetQueries.includes(search.searchParams.get('query')));
});

test('photos: shown ones come back only when nothing new is left', async (t) => {
  fakePexels(t, [photo(1, 6000, 4000), photo(2, 6000, 4000)]);
  const bg = new Backgrounds(tmpDir(), quiet);
  await bg.setPexelsKey('KEY');
  const first = await bg.next('photos', 'mix');
  const second = await bg.next('photos', 'mix');
  assert.notEqual(first.id, second.id);
  const third = await bg.next('photos', 'mix'); // both seen: repeats are allowed
  assert.ok(['pexels:1', 'pexels:2'].includes(third.id));
});

test('rejected items are never picked again', async (t) => {
  fakePexels(t, [photo(1, 6000, 4000), photo(2, 6000, 4000)]);
  const bg = new Backgrounds(tmpDir(), quiet);
  await bg.setPexelsKey('KEY');
  bg.reject('pexels:1');
  for (let i = 0; i < 4; i += 1) assert.equal((await bg.next('photos', 'street')).id, 'pexels:2');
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

test('catalog: unique keys, every category has search terms, "Mix" last', () => {
  for (const [mode, cats] of [['photos', PHOTO_CATEGORIES], ['videos', VIDEO_CATEGORIES]]) {
    assert.equal(new Set(cats.map((c) => c.key)).size, cats.length);
    for (const c of cats) assert.ok(c.queries.length >= 2, c.key);
    assert.equal(categoryOptions(mode).at(-1).value, 'mix');
  }
});
