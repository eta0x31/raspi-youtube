// Casting from a phone, in both player modes. The sender behaves like the YouTube
// phone app (signed out): DIAL launch → pairing code → Lounge session. Every step
// is checked twice — on the phone side (the screen's Lounge events) and on the TV
// (the real <video> element in the RaspiCast player or the YouTube TV app).
//
// Matrix:
//   player mode  embed  ("RaspiCast + fallback")  — RaspiCast's own Lounge + player,
//                        embedding-disabled videos fall back to the YouTube TV app
//                native ("YouTube TV only")       — phones are paired with the
//                        YouTube TV app directly; DIAL must report "running"
//   per mode     control (play/pause/seek/volume/stop), re-cast of the same video,
//                embedding-disabled video, queue next/previous, TV remote keys
//   native only  cast right after a receiver restart (YouTube TV not ready yet)
import { test, expect } from '../lib/fixtures.mjs';
import { LoungeSender, isState, timeOf } from '../lib/lounge.mjs';
import { VIDEOS, pickNoEmbedVideo } from '../lib/videos.mjs';
import { kioskEval, leanbackEval, embedEval, press, waitFor } from '../lib/cdp.mjs';
import { getSettings, patchSettings, restoreSettings, dialState, local, logMarker } from '../lib/pi.mjs';
import { cfg, urls } from '../lib/config.mjs';
import { sshSudo, sshRun } from '../lib/ssh.mjs';

const MODES = [
  { mode: 'embed', label: 'RaspiCast + fallback' },
  { mode: 'native', label: 'YouTube TV only' },
];

// The <video> on the TV: RaspiCast's IFrame player or the YouTube TV app. In
// "YouTube TV only" mode the phone drives the YouTube TV app directly (RaspiCast's
// player is not involved), so the frame is picked by where the video really plays
// when playback starts, and kept for the rest of the test.
const VIDEO_STATE = `(() => { const v = document.querySelector('video.html5-main-video') || document.querySelector('video');
  return v ? { paused: v.paused, t: v.currentTime, vol: v.muted ? 0 : v.volume, ready: v.readyState } : null; })()`;
const FRAMES = { 'youtube-tv': leanbackEval, raspicast: embedEval };
let where = null;
async function frameState(name) {
  try { return await FRAMES[name](VIDEO_STATE); } catch { return null; }
}
async function tvVideo() {
  if (where) return { where, ...(await frameState(where)) };
  for (const name of Object.keys(FRAMES)) {
    const v = await frameState(name);
    if (v && !v.paused && v.ready >= 2) return { where: name, ...v };
  }
  return { where: null, paused: true, t: 0 };
}
const tvPlaying = async () => {
  const a = await tvVideo();
  if (a.paused) return null;
  await new Promise((r) => setTimeout(r, 700));
  const b = await tvVideo();
  if (b.paused || !(b.t > a.t)) return null;
  where = b.where;
  return b;
};
const tvPaused = async () => { const v = await tvVideo(); return v.paused ? v : null; };

async function cast(sender, videoIds, { currentIndex = 0 } = {}) {
  const ids = [].concat(videoIds);
  await sender.send('setPlaylist', { videoId: ids[currentIndex], currentTime: 0, currentIndex, videoIds: ids.join(','), listId: '' });
}

/** Wait until the screen reports `videoId` playing from near the start. */
async function expectPlaying(sender, videoId) {
  const np = await sender.waitFor((n, p) => n === 'nowPlaying' && p?.videoId === videoId, 25000);
  expect(np, `screen reports nowPlaying ${videoId}`).toBeTruthy();
  // (RaspiCast resumes a video where it was left, so the position can be > 0.)
  const st = await sender.waitFor(isState(['1']), 40000);
  expect(st, `screen reports state "playing" for ${videoId}`).toBeTruthy();
  await waitFor(tvPlaying, { what: 'video playing on the TV', timeoutMs: 15000 });
}

let sender;
test.beforeEach(() => { where = null; });
test.afterEach(async () => {
  if (sender) {
    await sender.send('stopVideo').catch(() => {});
    await sender.close();
    sender = null;
  }
});

for (const { mode, label } of MODES) {
  test.describe(`cast — player "${label}"`, () => {
    let snapshot;
    test.beforeAll(async () => {
      snapshot = await getSettings();
      await patchSettings({ playerMode: mode });
      await waitFor(async () => (await dialState()) === 'running', { what: 'DIAL running', timeoutMs: 20000 });
      await new Promise((r) => setTimeout(r, 3000)); // Lounge on/off switch settles
    });
    test.afterAll(async () => { await restoreSettings(snapshot); });

    test('start, pause, play, seek, volume and stop — phone and TV agree', async () => {
      sender = await LoungeSender.pair(urls.dial());
      await cast(sender, VIDEOS.second);
      await expectPlaying(sender, VIDEOS.second);
      const where = (await tvVideo()).where;
      test.info().annotations.push({ type: 'played in', description: where });
      expect(where).toBe(mode === 'native' ? 'youtube-tv' : 'raspicast');

      await sender.send('pause');
      expect(await sender.waitFor(isState(['2']), 10000), 'phone sees paused').toBeTruthy();
      await waitFor(tvPaused, { what: 'TV paused' });

      await sender.send('play');
      expect(await sender.waitFor(isState(['1']), 10000), 'phone sees playing').toBeTruthy();
      await waitFor(tvPlaying, { what: 'TV playing again' });

      const target = Math.round((await tvVideo()).t) + 120;
      await sender.send('seekTo', { newTime: target });
      expect(await sender.waitFor((n, p) => (n === 'onStateChange' || n === 'nowPlaying') && Math.abs(timeOf(p) - target) < 5, 10000), 'phone sees new position').toBeTruthy();
      await waitFor(async () => Math.abs((await tvVideo()).t - target) < 5, { what: `TV at ${target} s` });

      await sender.send('setVolume', { volume: 40 });
      expect(await sender.waitFor((n, p) => n === 'onVolumeChanged' && Number(p?.volume) === 40, 8000), 'phone sees volume 40').toBeTruthy();
      await waitFor(async () => (await tvVideo()).vol < 0.9, { what: 'TV volume lowered' });
      await sender.send('setVolume', { volume: 100 });
      await sender.waitFor((n) => n === 'onVolumeChanged', 5000);

      expect(await dialState(), 'DIAL state while casting (phone shows its controls only when "running")').toBe('running');

      await sender.send('stopVideo');
      expect(await sender.waitFor((n, p) => (n === 'onStateChange' || n === 'nowPlaying') && !['1', '3'].includes(String(p?.state ?? '1')), 8000),
        'phone sees the video stopped').toBeTruthy();
      await waitFor(tvPaused, { what: 'TV stops playing right away', timeoutMs: 4000 });
    });

    test('casting the same video again after stop starts it again', async () => {
      sender = await LoungeSender.pair(urls.dial());
      await cast(sender, VIDEOS.short);
      await expectPlaying(sender, VIDEOS.short);
      await sender.send('stopVideo');
      await waitFor(tvPaused, { what: 'TV stopped' });
      await sender.close();

      sender = await LoungeSender.pair(urls.dial());
      await cast(sender, VIDEOS.short);
      await expectPlaying(sender, VIDEOS.short);
    });

    test('video with embedding disabled plays (YouTube TV app) and is controllable', async () => {
      const id = await pickNoEmbedVideo();
      test.skip(!id, 'no embedding-disabled candidate video is available any more — add one to e2e/lib/videos.mjs');
      sender = await LoungeSender.pair(urls.dial());
      await cast(sender, id);
      await expectPlaying(sender, id);
      expect((await tvVideo()).where).toBe('youtube-tv');
      await sender.send('pause');
      expect(await sender.waitFor(isState(['2']), 10000)).toBeTruthy();
      await waitFor(tvPaused, { what: 'TV paused' });
      await sender.send('play');
      await waitFor(tvPlaying, { what: 'TV playing again' });
    });

    test('queue of two videos: next and previous', async () => {
      sender = await LoungeSender.pair(urls.dial());
      await cast(sender, [VIDEOS.second, VIDEOS.short]);
      await expectPlaying(sender, VIDEOS.second);
      await sender.send('next');
      await expectPlaying(sender, VIDEOS.short);
      await sender.send('previous');
      await expectPlaying(sender, VIDEOS.second);
    });

    test('the TV remote (play/pause key) controls the cast and the phone follows', async () => {
      sender = await LoungeSender.pair(urls.dial());
      await cast(sender, VIDEOS.second);
      await expectPlaying(sender, VIDEOS.second);
      // (phone waiters are registered BEFORE the key press — the event can arrive
      // while the TV side is still being checked)
      const phonePaused = sender.waitFor(isState(['2']), 12000);
      await press('playpause');
      await waitFor(tvPaused, { what: 'TV paused by the remote' });
      expect(await phonePaused, 'phone sees the pause done on the TV').toBeTruthy();
      await new Promise((r) => setTimeout(r, 2000)); // a person's second key press (the YouTube TV overlay animates in)
      const phonePlaying = sender.waitFor(isState(['1']), 12000);
      await press('playpause');
      await waitFor(tvPlaying, { what: 'TV playing again' });
      expect(await phonePlaying, 'phone sees playing again').toBeTruthy();
    });

    if (mode === 'native') {
      test('cast right after a receiver restart (YouTube TV app not ready yet) still works', async () => {
        test.skip(!cfg.allowRestart, 'set E2E_ALLOW_RESTART=1 (restarts the receiver service via sudo)');
        await logMarker('restarting raspicast-receiver');
        const before = (await sshRun('systemctl show -p MainPID --value raspicast-receiver')).stdout.trim();
        const r = await sshSudo('systemctl restart --no-block raspicast-receiver');
        expect(r.code, r.stderr).toBe(0);
        // new process up and DIAL answering again (as early as possible — that is the race)
        await waitFor(async () => {
          const pid = (await sshRun('systemctl show -p MainPID --value raspicast-receiver')).stdout.trim();
          return pid && pid !== '0' && pid !== before;
        }, { what: 'receiver restarted', timeoutMs: 120000, intervalMs: 500 });
        await waitFor(async () => ['running', 'stopped'].includes(await dialState().catch(() => '')), { what: 'DIAL back', timeoutMs: 60000, intervalMs: 200 });
        sender = await LoungeSender.pair(urls.dial());
        await cast(sender, VIDEOS.second);
        await expectPlaying(sender, VIDEOS.second);
        await sender.send('pause');
        expect(await sender.waitFor(isState(['2']), 10000)).toBeTruthy();
        // let the kiosk reconnect before the next test
        await waitFor(async () => (await local.get('/debug')).json?.connected, { what: 'kiosk reconnected', timeoutMs: 30000 });
      });
    }
  });
}
