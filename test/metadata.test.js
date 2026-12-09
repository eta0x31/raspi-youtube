// Regression: a video whose oEmbed lookup fails (embedding disabled → HTTP 401)
// stays title-less. apps/youtube.js applyQueue() used to re-prefetch every
// title-less id and re-render on resolve; prefetch resolved instantly from the
// negative cache → an endless microtask loop that froze the kiosk page (2026-12-06,
// e.g. embed-disabled videos). hasMeta() lets callers skip ids that were already looked up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prefetch, cachedMeta, hasMeta } from '../public/player/metadata.js';

test('a failed lookup is remembered and not retried', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: false, json: async () => null }; };
  const id = 'fzwL-E5tZj8';
  assert.equal(hasMeta(id), false);
  await prefetch([id]);
  assert.equal(calls, 1);
  assert.equal(cachedMeta(id).title, ''); // still title-less…
  assert.equal(hasMeta(id), true); // …but known, so applyQueue won't loop on it

  // Simulate applyQueue's re-render loop: it must settle.
  let renders = 0;
  await new Promise((resolve) => {
    const apply = () => {
      renders++;
      const missing = [id].filter((v) => !cachedMeta(v).title && !hasMeta(v));
      if (missing.length && renders < 1000) prefetch(missing).then(apply);
      else resolve();
    };
    apply();
  });
  assert.equal(renders, 1);
  assert.equal(calls, 1);
});
