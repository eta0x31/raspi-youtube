import { test } from 'node:test';
import assert from 'node:assert/strict';
import Recommendations from '../src/Recommendations.js';

const quiet = { info() {}, debug() {}, warn() {} };
function setup() {
  const sent = [];
  let post = null;
  const bridge = { send: (m) => sent.push(m) };
  const recs = new Recommendations({ bridge, logger: quiet });
  recs.routes({ post: (path, fn) => { post = (body) => fn({ body }, { sendStatus() {} }); } });
  return { recs, sent, post: (b) => post(b) };
}
const ID = 'GKsHbJcm_80';

test('recs: request goes out over SSE, the POSTed answer resolves + is cleaned + cached', async () => {
  const { recs, sent, post } = setup();
  const p = recs.get(ID, 1000);
  assert.equal(sent[0].type, 'recsRequest');
  post({
    reqId: sent[0].reqId, videoId: ID, ok: true, personalized: true, autoplayId: 'WbM7GP7QoEM',
    items: [
      { videoId: 'WbM7GP7QoEM', title: 'A', thumbnailUrl: 'https://i.ytimg.com/vi/x.jpg' },
      { videoId: ID, title: 'self' },                       // the current video → dropped
      { videoId: 'bad', title: 'x' },                       // invalid id → dropped
      { videoId: 'WbM7GP7QoEM', title: 'dup' },             // duplicate → dropped
      { videoId: 'e9zkkST7nug', title: 'B', thumbnailUrl: 'javascript:alert(1)' }, // bad thumb → ''
    ],
  });
  const r = await p;
  assert.equal(r.personalized, true);
  assert.equal(r.autoplayId, 'WbM7GP7QoEM');
  assert.deepEqual(r.items.map((i) => i.videoId), ['WbM7GP7QoEM', 'e9zkkST7nug']);
  assert.equal(r.items[1].thumbnailUrl, '');
  // cached: no second request
  assert.equal((await recs.get(ID, 1000)).autoplayId, 'WbM7GP7QoEM');
  assert.equal(sent.filter((m) => m.type === 'recsRequest').length, 1);
});

test('recs: no answer within the budget → null (caller falls back)', async () => {
  const { recs } = setup();
  assert.equal(await recs.get(ID, 50), null);
});

test('recs: results for the current video are pushed to the page', async () => {
  const { recs, sent, post } = setup();
  recs.setCurrent(ID);
  const req = sent.find((m) => m.type === 'recsRequest');
  post({ reqId: req.reqId, videoId: ID, ok: true, personalized: false, items: [{ videoId: 'e9zkkST7nug', title: 'B' }] });
  await new Promise((r) => setImmediate(r));
  const push = sent.find((m) => m.type === 'recs');
  assert.equal(push.videoId, ID);
  assert.equal(push.items.length, 1);
});
