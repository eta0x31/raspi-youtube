#!/usr/bin/env node
// RaspiCast receiver.
//
// DIAL discovery, Lounge pairing, queue and RPC come from yt-cast-receiver;
// playback is handled by a YouTube IFrame player in a real browser
// (BrowserPlayer), driven over a small local bridge.
//
//   phone YouTube app --DIAL/Lounge--> yt-cast-receiver (Node)
//        --doPlay/seek/...--> BrowserPlayer --SSE--> Chrome (YouTube IFrame player)
//
// Run:  npm start        (or: node src/receiver.js)
// Env:  NO_BROWSER=1   don't spawn Chrome (headless smoke test)
//       BRIDGE_PORT / DIAL_PORT   override ports
//       DEVICE_NAME  cast target name shown in the YouTube app
//       RASPICAST_DATA_DIR  where settings and logs live (see paths.js)

import { hideKioskCursor } from './KioskCursor.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import YouTubeCastReceiver, { Constants } from 'yt-cast-receiver';
import Bridge from './Bridge.js';
import BrowserPlayer from './BrowserPlayer.js';
import ScreenShare from './ScreenShare.js';
import KeyInjector from './KeyInjector.js';
import Remote from './Remote.js';
import Voice from './Voice.js';
import RokuEcp from './RokuEcp.js';
import AutoplayPlaylistHandler from './AutoplayPlaylistHandler.js';
import { warmUpAutoplayResolver, setPersonalSource } from './AutoplayResolver.js';
import Recommendations from './Recommendations.js';
import FileDataStore from './FileDataStore.js';
import ResumeStore from './ResumeStore.js';
import WatchHistory from './WatchHistory.js';
import SettingsStore from './SettingsStore.js';
import AccessStore from './AccessStore.js';
import Backgrounds from './Backgrounds.js';
import { normalizeBg } from '../public/ui/background-catalog.js';
import { normalizePlayerMode, normalizeDimAfter, DIM_AFTER_DEFAULT } from '../public/ui/settings-schema.js';
import { createLogger } from './logger.js';
import SessionLog from './SessionLog.js';
import SystemMonitor from './SystemMonitor.js';
import { registerSystemRoutes, LOG_SIZE_OPTIONS_MB } from './SystemApi.js';
import AudioMonitor from './AudioMonitor.js';
import YtcrLogger from './YtcrLogger.js';
import { getLanIp, getNetworkInfo, getMdnsName } from './net.js';
import * as wifi from './wifi.js';
import { APP_DIR, DATA_DIR, dataPath, currentVersion } from './paths.js';
import Updater from './Updater.js';

// Persistent session log — everything the receiver and browser report lands in a
// per-boot file under <data dir>/logs/ (survives a reboot, unlike RAM-only journald), plus
// an in-memory ring buffer served at GET /logs. This is how rare/intermittent
// bugs get diagnosed after they happen. Best-effort: never throws.
const LOG_DIR = process.env.RASPICAST_LOG_DIR || dataPath('logs');
//
// System prefs (cast name, log persistence + size cap) are owned by the server and
// kept apart from the UI's .settings.json (which the UI rewrites wholesale).
const systemPrefs = new SettingsStore(dataPath('.system.json'), {
  deviceName: '',
  logPersist: true,
  logMaxMB: 5,
});
const sessionLog = new SessionLog(LOG_DIR, {
  enabled: systemPrefs.get().logPersist !== false,
  maxBytes: (LOG_SIZE_OPTIONS_MB.includes(systemPrefs.get().logMaxMB) ? systemPrefs.get().logMaxMB : 5) * 1024 * 1024,
});
const log = createLogger(process.env.LOG_LEVEL || 'info', sessionLog);
const VERSION = currentVersion();

const BRIDGE_PORT = Number(process.env.BRIDGE_PORT) || 8099;
const DIAL_PORT = Number(process.env.DIAL_PORT) || 8098;
// Cast target name: the one set in Settings (persisted in .system.json) wins over
// the DEVICE_NAME env (/etc/raspicast/raspicast.env), which wins over the default.
const DEFAULT_NAME = process.env.DEVICE_NAME || 'RaspiCast';
let deviceName = systemPrefs.get().deviceName || DEFAULT_NAME;
const BRIDGE_URL = `http://localhost:${BRIDGE_PORT}/`;

// Local dev kiosk launcher — the SAME Chromium + extension + flags the Pi uses,
// so `npm start` on the Mac behaves like the TV. Single source of truth for the
// browser launch; see dev/local-kiosk.sh for the why (Chromium vs Chrome, the
// Metal→GL crash workaround, the shared flags). On the Pi the receiver runs with
// NO_BROWSER=1 (the kiosk is a separate systemd service), so this never fires there.
const KIOSK_SCRIPT = path.join(APP_DIR, 'dev', 'local-kiosk.sh');

function launchBrowser() {
  if (process.env.NO_BROWSER) {
    log.info(`browser disabled — open ${BRIDGE_URL} yourself to act as the screen`);
    return null;
  }
  const child = spawn(KIOSK_SCRIPT, [], {
    stdio: 'inherit',
    detached: false,
    env: { ...process.env, KIOSK_URL: BRIDGE_URL },
  });
  child.on('error', (err) =>
    log.error(`failed to launch kiosk browser: ${err.message} — run dev/install.sh`)
  );
  log.info('launched local kiosk (Chromium, remote debugging on :9222)');
  return child;
}

// Execute a transport command from the custom player UI via the public Player
// API (which drives the browser over SSE *and* notifies connected phones).
async function handleCommand(player, cmd) {
  const { PLAYER_STATUSES } = Constants;
  switch (cmd?.action) {
    case 'stop':
      // User ended the cast from the TV (BACK → "End stream?"). Stop playback,
      // notify the phone, and return the TV to the home screen immediately.
      if (typeof player.endStream === 'function') await player.endStream();
      else await player.stop();
      break;
    case 'playLocal': {
      // A video picked on the TV itself (Browse app = youtube.com/tv). Play it in
      // the same player a cast uses — no phone needed. Start a fresh queue so
      // next/previous don't step into an older cast's playlist; when it ends,
      // BrowserPlayer's autoplay chain carries on with related videos.
      const id = String(cmd.videoId || '');
      if (!/^[\w-]{11}$/.test(id)) break;
      const q = player.queue;
      q?.reset?.();
      // Give the pick a real one-item local queue (like a phone's setPlaylist) so
      // AutoplayPlaylistHandler can APPEND the recommended next video to it — that
      // makes "up next" visible in the Queue row and skippable. updateByMessage sets
      // id/videoIds/current synchronously, then resolves the neighbours async; we
      // don't await it so playback isn't delayed by the recommendation lookup.
      const listId = `RCLOCAL${Date.now()}`;
      if (typeof q?.updateByMessage === 'function') {
        q.updateByMessage({
          name: 'setPlaylist',
          payload: { listId, videoIds: id, currentIndex: '0', videoId: id },
        }).catch((err) => log.warn?.(`[queue] local playlist failed: ${err.message}`));
      }
      await player.play({ id, context: { playlistId: listId, index: 0 } }, 0);
      break;
    }
    case 'playpause':
      if (player.status === PLAYER_STATUSES.PLAYING) await player.pause();
      else await player.resume();
      break;
    case 'seek':
      if (typeof cmd.position === 'number') await player.seek(Math.max(0, cmd.position));
      break;
    case 'next':
      await player.next();
      break;
    case 'previous':
      await player.previous();
      break;
    case 'volume':
      await player.setVolume({
        level: Math.max(0, Math.min(100, Number(cmd.level) || 0)),
        muted: Boolean(cmd.muted),
      });
      break;
    case 'subtitles':
      // Reverse-sync from the on-TV CC toggle: the browser already applied captions
      // locally; here we only echo the state to connected phones so their CC button
      // matches. (The app->TV direction goes through BrowserPlayer.doSetSubtitles.)
      if (typeof player.echoSubtitlesToSenders === 'function') {
        player.echoSubtitlesToSenders({
          on: !!cmd.on,
          languageCode: cmd.languageCode || '',
        });
      }
      break;
    case 'playIndex': {
      // Jump to a queue position from the on-TV Queue row. yt-cast-receiver has
      // no "play index" API, so step next()/previous() to reach it (best-effort;
      // each step loads that video in the browser).
      const q = player.queue;
      const ids = q?.videoIds || [];
      const current = q?.current;
      const curIdx = current ? (current.context?.index ?? ids.indexOf(current.id)) : 0;
      const target = Number(cmd.index);
      if (!Number.isInteger(target) || target < 0 || target === curIdx) break;
      const times = Math.abs(target - curIdx);
      for (let i = 0; i < times; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const okStep = target > curIdx ? await player.next() : await player.previous();
        if (!okStep) break;
      }
      break;
    }
  }
}

// Current queue snapshot for the on-TV Queue row: the ordered video IDs plus the
// index of the one playing. Titles/thumbnails are resolved in the browser.
function queueSnapshot(player) {
  const q = player.queue;
  const videoIds = q?.videoIds || [];
  const current = q?.current;
  let currentIndex = 0;
  if (current) {
    const idx = current.context?.index ?? videoIds.indexOf(current.id);
    currentIndex = idx >= 0 ? idx : 0;
  }
  return { videoIds, currentIndex };
}

function banner() {
  const ip = getLanIp();
  console.log(
    [
      '',
      '  ┌──────────────────────────────────────────────┐',
      '  │  📺  RaspiCast browser-POC is ready          │',
      '  └──────────────────────────────────────────────┘',
      `   Cast target : ${deviceName}`,
      `   LAN address : ${ip}  (DIAL port ${DIAL_PORT})`,
      `   Player page : ${BRIDGE_URL}`,
      `   DevTools    : http://localhost:9222  (CDP for screenshots/debug)`,
      '',
      '   On your phone (same Wi-Fi): YouTube app →',
      `   tap Cast → choose "${deviceName}". Then try: queue a few`,
      '   videos, scrub the timeline, skip next/prev, cast a different video.',
      '',
    ].join('\n')
  );
}

async function main() {
  // Warm the Innertube session now (fire-and-forget) so the first cast's autoplay
  // resolution isn't a cold multi-second network call that stalls playback and
  // makes the phone give up. See AutoplayResolver.warmUpAutoplayResolver.
  warmUpAutoplayResolver(log);

  const bridge = new Bridge(BRIDGE_PORT, log);
  await bridge.start();
  // Re-hide the mouse pointer whenever the TV page (re)loads — see KioskCursor.js.
  bridge.on('connected', () => hideKioskCursor(log));

  // Account-personalised up-next + "Recommended for you", fetched through the
  // signed-in youtube.com/tv in the kiosk's Browse frame (see Recommendations.js).
  // Everything played here (kept on the Pi across deploys) — never recommended again.
  const history = new WatchHistory(dataPath('.history.json'), log);
  const recs = new Recommendations({ bridge, logger: log, seen: (id) => history.has(id) });
  bridge.extend((app) => recs.routes(app));
  setPersonalSource((id, timeoutMs) => recs.get(id, timeoutMs));
  bridge.on('connected', () => recs.resend());

  // Last-watched position per video (resume on replay); kept on the Pi across deploys.
  const resumeStore = new ResumeStore(dataPath('.resume.json'), log);
  const player = new BrowserPlayer(bridge, log, resumeStore);
  await player.init();
  player.on('videoStart', (id) => { history.add(id); recs.setCurrent(id); });
  bridge.setDebugProvider(() => player.debugState());
  bridge.setLogStore(sessionLog);
  if (sessionLog.file) log.info(`session log: ${sessionLog.file}`);

  // 6-digit access code for the web-facing pages (mobile Settings + Screen share).
  // Persisted in the data directory so it survives reboots and updates; delete
  // .access.json there to re-roll it.
  const access = new AccessStore(dataPath('.access.json'));
  bridge.setAccessStore(access);
  log.info(`web access code: ${access.code}  (Settings/Screen-share pages)`);

  // Screen-share app (cast the Mac desktop over WebRTC). Owns no media — it only
  // relays SDP/ICE between the Mac sender page (/share) and the kiosk's
  // screenshare receiver, using the Bridge's SSE + /signal channels. Pure add-on;
  // the YouTube cast path is untouched.
  const screenShare = new ScreenShare(bridge, log);
  void screenShare; // wired via Bridge events; no further references needed

  // Remote control from a phone: the web remote (/remote) and universal TV-remote
  // apps via Roku ECP (port 8060). Both press real keys in the kiosk browser through
  // its DevTools port (localhost only), so they behave exactly like the TV remote.
  const remote = new Remote({
    injector: new KeyInjector({
      port: Number(process.env.RASPICAST_CDP_PORT) || 9222,
      pageUrl: `http://localhost:${BRIDGE_PORT}/`,
      logger: log,
    }),
    bridge,
    logger: log,
  });
  bridge.extend((app) => {
    app.post('/api/remote', async (req, res) => {
      const { button, text, launch } = req.body || {};
      if (typeof launch === 'string') return res.json(remote.launch(launch));
      if (typeof text === 'string') return res.json(await remote.text(text));
      res.json(await remote.button(String(button || '')));
    });
  });
  let ecp = null;
  if (process.env.RASPICAST_ECP !== '0') {
    ecp = new RokuEcp({
      remote,
      name: deviceName,
      port: Number(process.env.RASPICAST_ECP_PORT) || 8060,
      iconPath: path.join(APP_DIR, 'deploy', 'assets', 'boot-logo.png'),
      logger: log,
    });
    await ecp.start();
  }

  // --- home-screen data: device/network, UI settings, backgrounds ------------
  const settings = new SettingsStore(
    dataPath('.settings.json'),
    { accent: 'coral', clock24: true, voiceLang: 'en', playerMode: 'embed', dimAfter: DIM_AFTER_DEFAULT },
    // bg: mode, category per mode, time per photo/video (public/ui/background-catalog.js)
    // playerMode: Settings › Player, dimAfter: Settings › Dimming (public/ui/settings-schema.js)
    (s) => ({
      ...s,
      bg: normalizeBg(s.bg),
      playerMode: normalizePlayerMode(s.playerMode),
      dimAfter: normalizeDimAfter(s.dimAfter),
    })
  );
  // Cached Wi-Fi link detail (ssid + signal). Refreshed by the network poll
  // below, not on every request, so the home screen stays cheap. net.js owns the
  // ip/iface classification; wifi.js adds the Wi-Fi specifics when on wlan0.
  let wifiStatus = { ssid: null, signal: 0 };
  bridge.setDeviceProvider(() => ({
    name: deviceName,
    ...getNetworkInfo(),
    mdns: getMdnsName(),
    ssid: wifiStatus.ssid,
    signal: wifiStatus.signal,
    // Only ever sent to the local kiosk (the /device route strips it for the LAN).
    code: access.code,
  }));
  bridge.setSettingsStore(settings);
  bridge.setWifi(wifi);

  // DIAL → YouTube TV (Settings › Player = "YouTube TV only"). The kiosk's Browse
  // frame (leanback, the real YouTube TV app) reports its Lounge screen here. When
  // a phone taps "RaspiCast" in its Cast menu, the DIAL launch hook
  // (scripts/patch-ytcr.js) asks us first: we register the phone's pairing code
  // for LEANBACK's screen, so the phone connects to the YouTube TV player directly
  // — the way a real smart TV pairs — instead of to yt-cast-receiver's Lounge.
  // Any failure returns false and the library pairs the phone as before.
  let leanbackScreen = null; // { screenId, screenIdSecret, deviceId, at }
  bridge.extend((app) => app.post('/leanback/screen', (req, res) => {
    const { screenId, screenIdSecret, deviceId } = req.body || {};
    if (typeof screenId !== 'string' || !/^[\w-]{16,200}$/.test(screenId)) return res.sendStatus(400);
    const secret = typeof screenIdSecret === 'string' && /^[\w+/=.-]{1,300}$/.test(screenIdSecret) ? screenIdSecret : '';
    const changed = leanbackScreen?.screenId !== screenId || leanbackScreen?.screenIdSecret !== secret;
    leanbackScreen = { screenId, screenIdSecret: secret, deviceId: typeof deviceId === 'string' ? deviceId.slice(0, 100) : '', at: Date.now() };
    if (changed) log.info(`[dial→tv] YouTube TV screen known: ${screenId.slice(0, 10)}… (${secret ? 'with' : 'WITHOUT'} screen id secret)`);
    res.sendStatus(204);
  }));
  player.__rcDialLaunch = async (pairingCode, theme) => {
    if (settings.get().playerMode !== 'native') return false;
    if (!leanbackScreen) {
      log.warn('[dial→tv] phone pairing, but the YouTube TV screen is not known yet — pairing with RaspiCast\'s receiver');
      // The library pairs the phone itself → its Lounge must be running (right
      // after boot it is being switched off at this very moment).
      await setLounge(true, 'fallback pairing with RaspiCast\'s receiver (YouTube TV screen not known yet)');
      return false;
    }
    const body = new URLSearchParams({
      access_type: 'permanent',
      app: 'lb-v4',
      pairing_code: pairingCode,
      screen_id: leanbackScreen.screenId,
      screen_name: deviceName,
      device_id: leanbackScreen.deviceId,
    });
    // Required since 2026-12-17: without it YouTube answers 403 "Invalid or missing screen id secret".
    if (leanbackScreen.screenIdSecret) {
      body.set('screenIdSecret', leanbackScreen.screenIdSecret);
      body.set('enforce_screen_id_secret_validation', 'true');
    }
    try {
      const r = await fetch('https://www.youtube.com/api/lounge/pairing/register_pairing_code', { method: 'POST', body });
      const text = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
      if (r.ok) {
        log.info(`[dial→tv] phone pairing (theme ${theme}) registered with the YouTube TV app — the phone now talks to it directly`);
        if (!systemPrefs.get().leanbackPaired) systemPrefs.replace({ ...systemPrefs.get(), leanbackPaired: true });
        // Give the phone a moment to bind to the YouTube TV app, then take the
        // library's own Lounge screens offline (they'd be a second "RaspiCast").
        setTimeout(() => applyLoungeMode('a phone paired with the YouTube TV app'), 5000);
        return true;
      }
      log.warn(`[dial→tv] YouTube refused the pairing for the YouTube TV app (HTTP ${r.status} ${text}) — pairing with RaspiCast's receiver`);
    } catch (err) {
      log.warn(`[dial→tv] pairing request failed (${err.message}) — pairing with RaspiCast's receiver`);
    }
    // The library pairs the phone itself → its Lounge must be running for that.
    await setLounge(true, 'fallback pairing with RaspiCast\'s receiver');
    return false;
  };

  // yt-cast-receiver's Lounge (its own cast screens) vs the YouTube TV app. Once a
  // phone has paired with the YouTube TV app (leanbackPaired, remembered across
  // restarts) and the player mode is "YouTube TV only", the library's Lounge
  // sessions are stopped: phones that were paired with them see them OFFLINE, so
  // the Cast menu lists RaspiCast once (the YouTube TV app's screen) instead of
  // twice. DIAL discovery keeps running — new phones still find "RaspiCast" and
  // the launch hook above pairs them with the YouTube TV app. Switching back to
  // the RaspiCast player, or a failed YouTube TV pairing, starts the Lounge again.
  let loungeSwitching = Promise.resolve();
  function setLounge(on, reason) {
    const run = async () => {
      let rxStatus;
      try { rxStatus = receiver?.status; } catch { return; } // not created yet (boot)
      const app = player.__rcYoutubeApp;
      if (!app || rxStatus !== 'running') return;
      // DIAL app state (scripts/patch-ytcr.js): "running" while the YouTube TV app
      // serves phones, otherwise the phone never shows its remote controls.
      app.__rcDialRunning = !on;
      if (on && app.state === 'stopped') {
        log.info(`[dial→tv] RaspiCast receiver Lounge ON (${reason})`);
        try { await app.start(); } catch (err) { log.warn(`[dial→tv] Lounge start failed: ${err?.message || err}`); }
      } else if (!on && app.state === 'running') {
        log.info(`[dial→tv] RaspiCast receiver Lounge OFF — phones use the YouTube TV app; DIAL discovery stays on (${reason})`);
        try { await app.stop(); } catch (err) { log.warn(`[dial→tv] Lounge stop failed: ${err?.message || err}`); }
        connectedSenders.clear();
        pushSenders();
      }
    };
    loungeSwitching = loungeSwitching.then(run, run);
    return loungeSwitching;
  }
  function applyLoungeMode(reason) {
    const off = settings.get().playerMode === 'native' && !!systemPrefs.get().leanbackPaired;
    return setLounge(!off, reason);
  }
  settings.onChange(() => { applyLoungeMode('player setting changed'); });

  // Voice input (🟢 green): USB microphone + on-device speech recognition
  // (whisper.cpp). The language comes from Settings › Voice.
  const voice = new Voice({
    send: (msg) => bridge.send(msg),
    getLang: () => settings.get().voiceLang || 'en',
    logger: log,
  });
  bridge.extend((app) => voice.routes(app));
  bridge.setBackgrounds(new Backgrounds(DATA_DIR, log));

  // Push device/network info to the page on connect and whenever the link changes
  // (so the home screen's network row updates by itself — no reload).
  let lastNetSig = '';
  const pollNetwork = async () => {
    const info = getNetworkInfo();
    // Pull the Wi-Fi ssid/signal only when actually on Wi-Fi (reading it is a
    // couple of nmcli calls; skip the cost on a wired/offline link).
    if (info.iface === 'wifi') {
      try {
        const w = await wifi.currentStatus();
        wifiStatus = { ssid: w.ssid, signal: w.signal };
      } catch { /* keep the last snapshot */ }
    } else {
      wifiStatus = { ssid: null, signal: 0 };
    }
    const sig = `${info.ip}|${info.iface}|${wifiStatus.ssid}|${wifiStatus.signal}`;
    if (sig !== lastNetSig) {
      lastNetSig = sig;
      bridge.pushDevice();
    }
  };
  pollNetwork();
  const netTimer = setInterval(pollNetwork, 5000);
  bridge.on('connected', () => { bridge.pushDevice(); player.resendLoad(); });

  // --- custom player UI <-> receiver -----------------------------------------
  // Transport buttons in public/index.html POST to /command; route them through
  // the public Player methods so the receiver's status/queue update and the
  // phone's timeline stays in sync (the browser only *reads* the IFrame locally).
  bridge.on('command', (cmd) => handleCommand(player, cmd).catch(
    (err) => log.warn?.(`command ${cmd?.action} failed: ${err.message}`)
  ));

  // Tell the page whether previous/next are available so it can enable/disable
  // those buttons (pressing next at the end of the queue would otherwise stop
  // playback). Push on every player state change and when the page connects.
  const pushNav = () => bridge.send({ type: 'nav', ...player.getNavInfo() });
  player.on('state', pushNav);
  bridge.on('connected', pushNav);

  // Push the queue (ordered IDs + current index) so the on-TV Queue row and the
  // up-next card can render, and raise the "added to queue" toast (spec 3.7).
  //
  // The toast fires PRIMARILY from the library's `videoAdded` event, which carries
  // the exact added `videoId`. That's race-proof — diffing the id list across calls
  // is NOT: the async autoplay self-extend (appends a related id mid-update) and the
  // 1 Hz player 'state' resync both mutate `prevIds` and can swallow the diff before
  // the add is handled (observed: a real add logged `[queue] update …` with no toast).
  // The diff is kept only as a fallback for adds that arrive WITHOUT a videoAdded
  // event (some `updatePlaylist` frames); overlap-guarded so a fresh cast won't toast.
  let prevIds = [];
  let lastAddedBy = null;
  const pushQueue = (reason = 'sync', addedId = null) => {
    const snap = queueSnapshot(player);
    bridge.send({ type: 'queue', ...snap });

    let toastId = null;
    if (addedId && snap.videoIds.includes(addedId)) {
      toastId = addedId; // the phone told us exactly what was added — no diff needed
    } else if (reason === 'update' && prevIds.length) {
      const added = snap.videoIds.filter((id) => !prevIds.includes(id));
      const overlap = prevIds.some((id) => snap.videoIds.includes(id));
      if (added.length && overlap) toastId = added[added.length - 1];
    }

    if (toastId) {
      const position = snap.videoIds.indexOf(toastId) + 1;
      log.info(`[queue] added ${toastId} @ ${position}/${snap.videoIds.length} by ${lastAddedBy || '?'}`);
      bridge.send({
        type: 'queued',
        item: { videoId: toastId },
        position,
        addedBy: lastAddedBy,
        playsNext: position === snap.currentIndex + 2,
        batch: 1,
      });
    } else if (snap.videoIds.length !== prevIds.length || snap.videoIds.some((id, i) => prevIds[i] !== id)) {
      // Log every queue change (even non-toasting ones) so the "can't re-add a video
      // that's already in the queue" bug is traceable from the session log.
      log.info(`[queue] ${reason}: ${snap.videoIds.length} videos [${snap.videoIds.join(',')}] current=${snap.currentIndex}`);
    }
    lastAddedBy = null;
    prevIds = snap.videoIds;
  };
  player.on('state', () => pushQueue('sync'));
  bridge.on('connected', () => pushQueue('sync'));
  const queue = player.queue;
  if (queue && typeof queue.on === 'function') {
    // Incremental changes that may announce a new item.
    for (const ev of ['playlistUpdated', 'playlistAdded']) queue.on(ev, () => pushQueue('update'));
    // Full-list / passive changes — resync the row, never toast.
    for (const ev of ['playlistSet', 'playlistCleared', 'videoSelected', 'videoRemoved']) {
      queue.on(ev, () => pushQueue('sync'));
    }
    // `videoAdded` carries BOTH who added it and the exact videoId — pass the id so
    // the toast fires directly off the event (race-proof), not via the diff.
    queue.on('videoAdded', (event) => {
      lastAddedBy = event?.user?.name || null;
      pushQueue('update', event?.videoId || null);
    });
  }

  // The cast receiver (DIAL discovery + YouTube Lounge). yt-cast-receiver fixes the
  // advertised name at construction, so renaming (Settings → Cast name) builds a
  // fresh instance around the SAME player and restarts it — see renameDevice().
  const connectedSenders = new Map(); // id -> display label
  const pushSenders = () => bridge.send({ type: 'senders', list: [...connectedSenders.values()] });
  // Re-send the current sender list whenever the player page (re)connects.
  bridge.on('connected', pushSenders);

  function createReceiver(name) {
    const rx = new YouTubeCastReceiver(player, {
      dial: { port: DIAL_PORT },
      device: { name, screenName: name, brand: 'RaspiCast', model: 'Pi' },
      // Advertise to the YouTube Lounge as a real Chromecast ("leanback" app=lb-v4),
      // together with the BindParams identity patch (scripts/patch-ytcr.js), so the
      // YouTube app treats RaspiCast as closely as possible like a genuine cast
      // device (the cloud then classifies us as clientName=tvhtml5, not "unknown").
      // Set RC_IMPERSONATE=0 (or RC_SCREEN_APP=ytcr) to fall back to the stock id.
      // playlistRequestHandler: our AutoplayPlaylistHandler replaces the library's
      // default (whose TV-client autoplay resolution broke against current YouTube),
      // so the queue's "up next" autoplay video resolves again.
      app: {
        screenApp: process.env.RC_SCREEN_APP || (process.env.RC_IMPERSONATE === '0' ? 'ytcr' : 'lb-v4'),
        playlistRequestHandler: new AutoplayPlaylistHandler(),
      },
      dataStore: new FileDataStore(dataPath('.data.json')),
      logLevel: process.env.LOG_LEVEL || 'info',
      // Tee the library's Lounge/DIAL logs into the persistent session log (not just
      // the console/journald), so the exact cast handshake survives a reboot.
      logger: new YtcrLogger(sessionLog),
    });

    // Same policy as the real app: survive the session churn the YouTube app
    // causes when you cast a different video (otherwise casts fall back to phone).
    rx.setResetPlayerOnDisconnectPolicy(
      Constants.RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_EXPLICITLY_DISCONNECTED
    );

    // Track connected senders (phones/apps) and surface them to the TV home screen so
    // it can show "<device> connected" under the RaspiCast name. Keyed by id so the
    // same sender reconnecting doesn't duplicate, and so a disconnect removes exactly
    // one entry.
    rx.on('senderConnect', (s) => {
      log.info(`sender connected: ${s.name || s.id}`);
      connectedSenders.set(s.id || s.name, s.name || 'Phone');
      pushSenders();
    });
    rx.on('senderDisconnect', (s) => {
      log.info(`sender disconnected: ${s.name || s.id}`);
      connectedSenders.delete(s.id || s.name);
      pushSenders();
    });
    rx.on('error', (err) => log.error(`receiver error: ${err?.message || err}`));
    rx.on('terminate', (err) => {
      log.error(`receiver terminated: ${err?.message || err}`);
      shutdown(1);
    });
    return rx;
  }

  // Starting the DIAL/Lounge receiver needs a network (SSDP multicast on a real
  // interface). On an OFFLINE boot there's nothing to bind to — but the local
  // UI bridge (home/settings/Wi-Fi) is already serving on localhost and MUST
  // stay up so the user can configure Wi-Fi from the TV. So a DIAL start failure
  // is non-fatal: log it and keep serving. When a link later appears the
  // NetworkManager dispatcher restarts this service and DIAL comes up for real.
  // A start can also fail while online (YouTube hands out no Lounge session at
  // boot), so it is retried with a growing delay (30 s … 5 min) until it works
  // or a rename swaps in a new receiver.
  let startRetry = null;
  async function startReceiver(rx, attempt = 0) {
    clearTimeout(startRetry);
    startRetry = null;
    try {
      await rx.start();
      if (attempt > 0) log.info(`receiver (DIAL/Lounge) started on retry ${attempt}`);
      await applyLoungeMode('receiver started');
    } catch (err) {
      const delay = Math.min(30_000 * 2 ** attempt, 300_000);
      log.warn(
        `receiver (DIAL/Lounge) could not start — serving the local UI only; ` +
        `retrying in ${Math.round(delay / 1000)} s: ${err?.message || err}`
      );
      startRetry = setTimeout(() => {
        if (rx === receiver && rx.status === 'stopped') void startReceiver(rx, attempt + 1);
      }, delay);
      startRetry.unref?.();
    }
  }

  let receiver = createReceiver(deviceName);
  await startReceiver(receiver);

  // Rename the cast target at runtime: persist, update the home screen + Roku ECP,
  // then swap in a receiver advertising the new name. Connected phones drop and
  // re-discover the device under the new name (a playing cast stops).
  let renaming = Promise.resolve();
  async function renameDevice(requested) {
    const name = requested || DEFAULT_NAME;
    const run = async () => {
      if (name === deviceName) return name;
      log.info(`[system] renaming cast target "${deviceName}" → "${name}"`);
      deviceName = name;
      systemPrefs.replace({ ...systemPrefs.get(), deviceName: requested });
      ecp?.setName(name);
      bridge.pushDevice();
      const old = receiver;
      old.removeAllListeners('terminate');
      try { await old.stop(); } catch (err) { log.debug(`receiver.stop: ${err.message}`); }
      connectedSenders.clear();
      pushSenders();
      receiver = createReceiver(name);
      await startReceiver(receiver);
      log.info(`[system] cast target is now "${name}"`);
      return name;
    };
    renaming = renaming.then(run, run);
    return renaming;
  }

  // Settings → About: system load/peaks/uptime, live logs, log persistence, log
  // tags, and the rename above. Routes under /api/system (gated for the LAN).
  const monitor = new SystemMonitor({ logger: log });
  monitor.start();
  // "Plays but no sound" diagnostics: sound-card stream state + player volume.
  const audio = new AudioMonitor({ logger: log });
  audio.start();
  bridge.on('state', (s) => audio.onBrowserState(s));
  bridge.extend((app) => registerSystemRoutes(app, {
    monitor,
    audio,
    sessionLog,
    store: systemPrefs,
    getName: () => deviceName,
    rename: renameDevice,
    version: VERSION,
    log,
  }));

  // Software updates from GitHub releases (Settings → Software update and the
  // "update available" prompt on the home screen). Routes under /api/update.
  const updater = new Updater({ logger: log });
  bridge.extend((app) => updater.routes(app));

  banner();
  const browser = launchBrowser();

  let shuttingDown = false;
  async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutting down…');
    clearInterval(netTimer);
    monitor.stop();
    audio.stop();
    try { ecp?.stop(); } catch { /* ignore */ }
    try { await receiver.stop(); } catch (err) { log.debug(`receiver.stop: ${err.message}`); }
    try { await player.shutdown(); } catch (err) { log.debug(`player.shutdown: ${err.message}`); }
    history.flush();
    try { await bridge.stop(); } catch (err) { log.debug(`bridge.stop: ${err.message}`); }
    if (browser) { try { browser.kill(); } catch { /* ignore */ } }
    process.exit(code);
  }

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
}

main().catch((err) => {
  log.error(err?.stack || String(err));
  process.exit(1);
});
