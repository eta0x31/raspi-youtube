// The YouTube TV app inside RaspiCast and playback without a phone.
//
// Sign-in: the suite cannot sign the TV in or out (that needs your Google account
// on the TV, and no credentials belong in this repository). It reports the state
// it ran in; with E2E_TV_ACCOUNT=signed-in|signed-out it also insists on it. Run
// the suite once signed in and once signed out (TV › YouTube › account) to cover
// both. Phones in the cast tests are always signed out (see README).
import { test, expect } from '../lib/fixtures.mjs';
import { leanbackEval, embedEval, kioskEval, press, waitFor } from '../lib/cdp.mjs';
import { local, getSettings, patchSettings, restoreSettings } from '../lib/pi.mjs';
import { VIDEOS } from '../lib/videos.mjs';
import { cfg } from '../lib/config.mjs';

// Presence only — the account id itself is never read out or logged.
const SIGNED_IN = `(() => { try { return !!JSON.parse(localStorage.getItem('yt.leanback.default::last-identity-used'))?.data?.effectiveObfuscatedGaiaId; } catch { return false; } })()`;

test.describe('YouTube TV app', () => {
  test('sign-in state of the TV (reported; enforced with E2E_TV_ACCOUNT)', async () => {
    const signedIn = await leanbackEval(SIGNED_IN);
    const state = signedIn ? 'signed-in' : 'signed-out';
    test.info().annotations.push({ type: 'TV account', description: state });
    console.log(`[e2e] YouTube TV app is ${state}`);
    if (cfg.tvAccount !== 'any') expect(state, 'E2E_TV_ACCOUNT').toBe(cfg.tvAccount);
  });

  test('its cast screen (with screen id secret) is known to the receiver', async () => {
    // tv-browse.js reports it on start and every minute; YouTube needs the secret
    // since December 2026 or phones can't pair with the YouTube TV app.
    const hasScreen = await leanbackEval(`(() => { try { const d = JSON.parse(localStorage.getItem('yt.leanback.default::yt_mdx_screen')).data; return !!d.screenId && !!d.screenIdSecret; } catch { return false; } })()`);
    expect(hasScreen, 'YouTube TV app has a Lounge screen with secret').toBe(true);
    await waitFor(async () => /YouTube TV screen known: .* \(with screen id secret\)/.test((await local.get('/logs?n=5000')).text),
      { what: 'receiver log: "YouTube TV screen known … (with screen id secret)"', timeoutMs: 75000, intervalMs: 5000 });
  });
});

test.describe('playback without a phone', () => {
  let snapshot;
  test.beforeAll(async () => { snapshot = await getSettings(); await patchSettings({ playerMode: 'embed' }); });
  test.afterAll(async () => { await restoreSettings(snapshot); });

  const V = `(() => { const v = document.querySelector('video'); return v ? { paused: v.paused, t: v.currentTime } : null; })()`;
  const playing = async () => { const a = await embedEval(V); await new Promise((r) => setTimeout(r, 700)); const b = await embedEval(V); return b && !b.paused && b.t > a.t; };

  test('a video picked on the TV plays in the RaspiCast player; remote keys control it', async () => {
    const r = await local.post('/command', { action: 'playLocal', videoId: VIDEOS.second });
    expect(r.status).toBe(204);
    await expect.poll(() => kioskEval('window.__apps.current()'), { timeout: 15000 }).toBe('youtube');
    await waitFor(playing, { what: 'RaspiCast player playing', timeoutMs: 30000 });
    expect((await local.get('/debug')).json.player.currentVideoId).toBe(VIDEOS.second);

    await press('playpause');
    await waitFor(async () => (await embedEval(V))?.paused, { what: 'paused by the remote' });
    await press('playpause');
    await waitFor(playing, { what: 'playing again' });

    // BACK opens the exit confirmation / overlay; Home always leaves.
    await local.post('/api/remote', { button: 'home' });
    await expect.poll(() => kioskEval('window.__apps.current()')).toBe('home');
    await local.post('/command', { action: 'stop' });
  });
});
