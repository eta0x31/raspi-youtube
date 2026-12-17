#!/usr/bin/env node
// Cast simulator: behaves like the YouTube phone app (signed out) casting to
// RaspiCast, for a quick check without a phone. The full suite is in e2e/.
//
//   node scripts/cast-sim.mjs [--host 127.0.0.1] [--video jNQXAC9IVRw]
//
// DIAL launch → pairing code → Lounge session → setPlaylist, pause, play, seekTo,
// setVolume, stopVideo, each checked against the screen's Lounge events; plus the
// DIAL state ("running", otherwise the phone never shows its controls).
// Exit code 0 = every step passed. Node built-ins only (Node ≥ 18).
import { LoungeSender, isState, timeOf } from '../e2e/lib/lounge.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const HOST = arg('host', '127.0.0.1');
const VIDEO = arg('video', 'jNQXAC9IVRw'); // "Me at the zoo", 19 s, embeddable
const DIAL = `http://${HOST}:8098/ytcr/apps/YouTube`;

const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(7);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ts()} ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dialState = async () => ((await (await fetch(DIAL)).text()).match(/<state>([^<]*)<\/state>/) || [])[1] || '?';

const s = new LoungeSender({ name: 'RaspiCast cast-sim', log: (m) => console.log(`${ts()}      ${m}`) });
const st = await s.dialLaunch(DIAL, { videoId: VIDEO });
check('DIAL launch accepted', st === 200 || st === 201, `HTTP ${st}`);
const screen = await s.resolveScreen();
if (!check('pairing code resolves to a screen', !!screen?.loungeToken, screen ? `"${screen.name}"` : 'no screen after 10 s')) process.exit(1);
if (!check('Lounge session as remote', await s.connect())) process.exit(1);

await sleep(1500);
await s.send('setPlaylist', { videoId: VIDEO, currentTime: 0, currentIndex: 0, videoIds: VIDEO, listId: '' });
check('screen reports the video (nowPlaying)', !!(await s.waitFor((n, p) => n === 'nowPlaying' && p?.videoId === VIDEO, 20000)));
check('video plays (state 1)', !!(await s.waitFor(isState(['1']), 30000)));
await sleep(2500);
await s.send('pause');
check('pause → state 2', !!(await s.waitFor(isState(['2']), 10000)));
await sleep(1000);
await s.send('play');
check('play → state 1', !!(await s.waitFor(isState(['1']), 10000)));
await sleep(1000);
await s.send('seekTo', { newTime: 10 });
check('seekTo 10 s', !!(await s.waitFor((n, p) => (n === 'onStateChange' || n === 'nowPlaying') && timeOf(p) >= 9, 10000)));
await s.send('setVolume', { volume: 40 });
check('setVolume 40', !!(await s.waitFor((n, p) => n === 'onVolumeChanged' && Number(p?.volume) === 40, 8000)));
await s.send('setVolume', { volume: 100 });
await s.waitFor((n) => n === 'onVolumeChanged', 5000);
const ds = await dialState();
check('DIAL state while casting is "running"', ds === 'running', ds);
await s.send('stopVideo');
check('stopVideo → not playing', !!(await s.waitFor((n, p) => (n === 'onStateChange' || n === 'nowPlaying') && !['1', '3'].includes(String(p?.state ?? '1')), 8000)));
await s.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length ? 'FAILED' : 'OK'}: ${results.length - failed.length}/${results.length} checks passed${failed.length ? ` — failed: ${failed.map((f) => f.name).join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
