// App Manager — the RaspiCast multi-app orchestrator and single entry point.
//
// RaspiCast used to be one app (YouTube). The manager turns it into a small app
// platform: a registry of apps, one of which is "foreground" at a time, plus the
// home shell underneath. It owns the three things that must be singletons:
//   - the global keydown route (colored remote buttons + launcher are global;
//     everything else goes to the foreground app, or the home shell)
//   - the single SSE channel (/events), dispatched by type / channel
//   - foreground switching (suspend the old app, show/resume the new one)
//
// App switching keeps casts ALIVE: suspend() = PAUSE (not stop), so pressing BLUE
// to show the desktop pauses YouTube in place and RED resumes it instantly, with
// the phone staying in sync the whole time.
//
// Adding an app is one import + one registerApp() line.

import '../ui/app.js'; // boots the home shell + sets window.RaspiHome (side effect)
import { createYoutubeApp } from './youtube.js';
import { createScreenshareApp } from './screenshare.js';
import { createTvBrowseApp } from './tvbrowse.js';
import { buildNotch } from './notch.js';
import { createLogTag } from '../ui/logtag.js';
import { createVoice } from '../ui/voice.js';

const idleEl = document.getElementById('idle');

// Global "added to queue" banner. The in-player toast (#pico) only renders while
// the YouTube app is foregrounded, so a phone-side queue add while on the home
// screen or during screen share would otherwise be invisible on the TV. This
// manager-level banner covers exactly that case (YouTube not foreground).
const globalToast = document.createElement('div');
globalToast.id = 'global-toast';
document.body.appendChild(globalToast);
let globalToastTimer = null;
function showGlobalToast(count = 1) {
  const label = count > 1 ? `${count} videos` : 'Video';
  globalToast.innerHTML = `<span class="global-toast-icon">＋</span><span>${label} added to the queue</span>`;
  globalToast.classList.add('is-visible');
  clearTimeout(globalToastTimer);
  globalToastTimer = setTimeout(() => globalToast.classList.remove('is-visible'), 5000);
}

// --- app registry -----------------------------------------------------------
// `current` is the foreground app id, or 'home' for the shell.
let current = 'home';
const apps = new Map(); // id -> app instance (NOT including the home shell)

function registerApp(app) { apps.set(app.id, app); }

// Home shell adapter around window.RaspiHome (the manager owns #idle visibility,
// so the shell is treated like any other foreground target).
const home = {
  id: 'home',
  name: 'Home',
  icon: 'home',
  handleKey: (e) => window.RaspiHome?.handleKey(e) || false,
};

// Did the current playback session start from the Browse app? Such a video plays
// in the YouTube player; when it ends (or the user ends it), return to Browse — the
// screen it was picked from — instead of the home shell. Set on the `load` that a
// Browse pick produces, kept through autoplay and app switching, cleared when the
// session ends or a phone cast starts from elsewhere.
let browseSession = false;
function leavePlayer() {
  const target = current === 'youtube' && browseSession ? 'tvbrowse' : 'home';
  browseSession = false;
  foreground(target, 'resume', { fromPlayer: true });
}

const ctx = {
  requestHome: () => leavePlayer(),
  // The playing video came from Browse → BACK returns there without a dialog.
  directBack: () => browseSession,
  // Coloured remote buttons pressed while the Browse iframe has keyboard focus
  // (the iframe swallows key events, so tv-browse.js forwards them here).
  // UP arrives here when leanback is already at its top → open the app notch.
  onRemoteKey: (key) => {
    if (UP_KEYS.has(key)) { openNotch(); return; }
    handleColor(colorOf(key));
  },
  // The YouTube app signals here when a cast prepared in the background (while the
  // home screen showed a "starting…" hint) has actually begun playing.
  onReady: () => revealPreparedCast(),
  // Native fallback: a video with embedding disabled plays inside the Browse
  // frame's leanback instead (apps/youtube.js startNative). The YouTube app keeps
  // owning the session; these just drive the Browse frame for it.
  nativePlay: (opts) => {
    if (preparing) clearPreparing();
    if (current !== 'youtube') foreground('youtube', 'show');
    tvbrowse.playNative(opts);
  },
  nativeControl: (msg) => tvbrowse.nativeControl(msg),
  nativeShow: () => tvbrowse.showNative(),
  nativeHide: () => tvbrowse.hideNative(),
  nativeStop: () => tvbrowse.stopNative(),
  onNative: (msg) => youtube.onNative(msg),
  // Settings › Player = native: leanback plays a video it opened itself — a tile
  // picked in Browse, or a cast from a phone linked with "Link with TV code"
  // (leanback's own Lounge session, NOT yt-cast-receiver). Bring Browse to the
  // front; if it was brought up for this, go home again when the video closes.
  onLeanbackPlay: (videoId) => {
    uiLog(`[browse] YouTube TV plays ${videoId} itself (native mode${current === 'tvbrowse' ? '' : ', started from a phone'})`);
    if (current === 'tvbrowse') return;
    foreground('tvbrowse', 'resume', { keepPage: true });
    leanbackBroughtUp = true;
  },
  onLeanbackEnd: (videoId) => {
    uiLog(`[browse] YouTube TV closed ${videoId || 'its video'}`);
    if (!leanbackBroughtUp) return;
    leanbackBroughtUp = false;
    if (current === 'tvbrowse') foreground('home');
  },
};
// Browse was brought to the front by leanback's own playback (see onLeanbackPlay).
let leanbackBroughtUp = false;
function uiLog(msg) {
  fetch('/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg }) }).catch(() => {});
}
const youtube = createYoutubeApp(ctx);
const screenshare = createScreenshareApp(ctx);
const tvbrowse = createTvBrowseApp(ctx);
registerApp(youtube);
registerApp(screenshare);
registerApp(tvbrowse);

// Boot with every app hidden — the home shell is foreground. App layers are
// visible by default in the DOM; without this, YouTube's #player/#pico sit behind
// the home overlay and would re-appear the moment the overlay hides.
for (const app of apps.values()) app.suspend();

// Settings › Player ('embed' = RaspiCast player + native fallback, 'native' = the
// YouTube TV player only). Read once at boot, then live via the `settings` event.
function applyPlayerMode(set) {
  if (!set || typeof set !== 'object' || !('playerMode' in set)) return;
  const mode = set.playerMode === 'native' ? 'native' : 'embed';
  youtube.setPlayerMode(mode);
  tvbrowse.setPlayerMode(mode);
}
fetch('/settings').then((r) => (r.ok ? r.json() : null)).then(applyPlayerMode).catch(() => {});

// Start leanback in the background right away so its Lounge session is online
// for phones linked via TV code (after a short delay, so the home screen and the
// cast receiver page come up first).
setTimeout(() => tvbrowse.preload(), 3000);

// --- foreground switching ---------------------------------------------------
function showHomeShell(visible) {
  // The ONLY place that writes #idle's class (and only the `hidden` token), so the
  // Chromium-156-sensitive visObserver in ui/app.js never sees spurious churn.
  idleEl.classList.toggle('hidden', !visible);
}

/**
 * Bring an app (or 'home') to the foreground.
 * @param {string} id
 * @param {'resume'|'show'} mode  'resume' continues a paused cast (blue/red/launcher);
 *   'show' only reveals (used by the `load` path, which then drives playback).
 */
// --- background-prepared cast (home -> player without a Loading screen) ------
// When a cast starts while the home screen is up, we DON'T jump straight into the
// player (which would flash "Loading video…"). Instead the YouTube app loads+plays
// the video hidden, the home screen shows a "<device> is starting a video…" hint,
// and we swap to the player the instant it's actually playing (or after a fallback
// timeout, so a failed load never strands the viewer on the home screen).
let preparing = false;
let prepareTimer = null;
const PREPARE_FALLBACK_MS = 12000;
// Latest connected senders (for the "<device> is starting…" preparing hint).
let lastSenders = [];
function senderLabel(loadMsg) {
  if (loadMsg && loadMsg.senderName) return loadMsg.senderName;
  if (lastSenders.length === 1) return lastSenders[0];
  if (lastSenders.length > 1) return `${lastSenders.length} devices`;
  return 'A device';
}
function clearPreparing() {
  preparing = false;
  clearTimeout(prepareTimer);
  prepareTimer = null;
  window.RaspiHome?.hidePreparing?.();
}
function revealPreparedCast() {
  if (!preparing) return;
  clearPreparing();
  foreground('youtube', 'show'); // the video is already playing; just reveal it
}

// opts.fromPlayer: returning to Browse after a video it picked — keep Browse on the
// page the video came from. opts.keepPage: the same for a voice search, which
// navigates Browse itself. Any other switch INTO Browse opens it on Home.
function foreground(id, mode = 'resume', opts = {}) {
  if (preparing) clearPreparing(); // any real switch ends the preparing hand-off
  if (id !== 'tvbrowse') leanbackBroughtUp = false; // the user went elsewhere
  notch.close();

  // Hide EVERY app that isn't the target. Not just the one that was foreground:
  // an app's layers are visible by default, so switching home -> X must still
  // hide the others, or e.g. YouTube's #pico (z-30) leaks over the target. Each
  // app's suspend() is cheap when it isn't casting (just hides its layers).
  for (const [aid, app] of apps) if (aid !== id) app.suspend();

  if (id === current) return; // already foreground; just made sure others are hidden

  if (id === 'home') {
    showHomeShell(true);
    current = 'home';
    return;
  }

  const app = apps.get(id);
  if (!app) return;
  showHomeShell(false);
  const launch = { home: id === 'tvbrowse' && !opts.fromPlayer && !opts.keepPage };
  if (mode === 'show') app.show(launch);
  else app.resume(launch);
  current = id;
}

// --- app notch (top-edge switcher) ------------------------------------------
// Home-screen app tiles (YouTube, Screen Cast) launch through the manager.
if (window.RaspiHome) window.RaspiHome.openApp = (id) => foreground(id);

const notch = buildNotch({
  // Items shown in the bar, in order. Home first so there's always a way back.
  items: [home, tvbrowse, youtube, screenshare],
  onPick: (id) => foreground(id),
});

// --- remote / keyboard route ------------------------------------------------
// Colored buttons may arrive as the UI-Events key names (ColorF0Red…), as letters
// remapped by ir-keytable on the Pi (r/g/b/y), or spelled out. We accept all.
// 🟡 yellow = log tag (mark "the bug happened now" in the logs, see ui/logtag.js).
// 🟢 green = voice input (ui/voice.js). App switching is universal via the top notch (UP).
const COLORS = {
  red: new Set(['ColorF0Red', 'Red', 'r', 'R']),
  green: new Set(['ColorF1Green', 'Green', 'g', 'G']),
  blue: new Set(['ColorF3Blue', 'Blue', 'b', 'B']),
  yellow: new Set(['ColorF2Yellow', 'Yellow', 'y', 'Y']),
};
const UP_KEYS = new Set(['ArrowUp']);
const BACK_KEYS = new Set(['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'Cancel', 'Close', 'Exit', 'Back']);

// Open the notch. If an iframe app (Browse) holds keyboard focus, take it back to
// this page first — otherwise the notch never sees the remote's keys.
// (Also while a native-fallback video plays in the Browse frame.)
function openNotch() {
  if (current === 'tvbrowse' || tvbrowse.isNative()) tvbrowse.releaseFocus();
  notch.open();
}

function closeNotch() {
  notch.close();
  if (current === 'tvbrowse') tvbrowse.resume(); // hand keyboard focus back to Browse
  else if (tvbrowse.isNative()) tvbrowse.showNative();
}

function colorOf(key) {
  for (const name of Object.keys(COLORS)) if (COLORS[name].has(key)) return name;
  return null;
}

// --- log tag (🟡) -------------------------------------------------------------
// A modal overlay over whatever is on screen. If Browse (an iframe) holds keyboard
// focus, pull it back so the overlay sees OK/BACK; hand it back on close.
const logTag = createLogTag({
  onClose: () => {
    if (notch.isOpen()) return;
    if (current === 'tvbrowse') tvbrowse.resume();
    else if (tvbrowse.isNative()) tvbrowse.showNative();
  },
});
function openLogTag() {
  if (current === 'tvbrowse' || tvbrowse.isNative()) tvbrowse.releaseFocus();
  notch.close();
  logTag.open();
}
if (window.RaspiHome) window.RaspiHome.openLogTag = openLogTag;

// --- voice input (🟢) ----------------------------------------------------------
// The receiver records and recognises (src/Voice.js); the overlay shows it. The
// text goes where the user is: into the TV keyboard if one is open, into YouTube
// TV's search if Browse is in front — and from anywhere else it opens Browse and
// searches YouTube for it.
let pausedForVoice = false; // the YouTube player was paused for the recording
const voice = createVoice({
  onOpen: () => {
    if (current === 'tvbrowse' || tvbrowse.isNative()) tvbrowse.releaseFocus();
    notch.close();
    if (current === 'youtube') pausedForVoice = youtube.pauseForVoice();
  },
  onClose: ({ hadResult } = {}) => {
    // Cancelled / nothing recognised: carry on with the video. A result switches
    // to YouTube search (which keeps the player paused) instead.
    if (pausedForVoice && !hadResult && current === 'youtube') youtube.resumeAfterVoice();
    pausedForVoice = false;
    if (logTag.isOpen() || notch.isOpen()) return;
    if (current === 'tvbrowse') tvbrowse.resume();
    else if (tvbrowse.isNative()) tvbrowse.showNative();
  },
  onResult: (text) => deliverVoiceText(text),
});
// Voice key presses go to the session log (diagnosing "green does nothing").
function voiceLog(msg) {
  fetch('/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg: `[voice-ui] ${msg}` }) }).catch(() => {});
}
function deliverVoiceText(text) {
  if (!text) return;
  if (current === 'home' && window.RaspiHome?.isTyping?.()) { window.RaspiHome.typeText(text); return; }
  if (current !== 'tvbrowse') foreground('tvbrowse', 'resume', { keepPage: true });
  tvbrowse.search(text);
}

// 🔵 blue = Screen share · 🔴 red = YouTube · 🟡 yellow = log tag · 🟢 green = voice.
// Returns true if handled.
function handleColor(color) {
  if (color === 'green') { voiceLog(`green pressed (overlay ${voice.state()}, app ${current})`); voice.start(); return true; }
  if (color === 'yellow') { openLogTag(); return true; }
  if (color === 'blue') { foreground('screenshare'); return true; }
  if (color === 'red') { foreground('youtube'); return true; }
  return false;
}

window.addEventListener(
  'keydown',
  (e) => {
    const consume = () => { e.preventDefault(); e.stopImmediatePropagation(); };

    // 0) The log-tag and voice overlays are modal while open.
    if (logTag.isOpen()) { logTag.handleKey(e); consume(); return; }
    if (voice.isOpen()) { voiceLog(`key ${e.key} → overlay ${voice.state()}`); voice.handleKey(e); consume(); return; }

    // 1) The notch, while open, owns the remote.
    if (notch.isOpen()) {
      if (notch.handleKey(e)) consume();
      // Closed without picking an app: give the foreground app its focus back
      // (Browse needs keyboard focus inside its iframe).
      if (!notch.isOpen() && current === 'tvbrowse') tvbrowse.resume();
      else if (!notch.isOpen() && tvbrowse.isNative()) tvbrowse.showNative();
      return;
    }

    // 2) Quick shortcuts: 🔵 blue = Screen share · 🔴 red = YouTube · 🟡 yellow = log tag
    //    · 🟢 green = voice.
    // Letters r/b are colour keys only from a real remote/keyboard (code "KeyR");
    // text typed from the phone remote arrives with an empty code — see KeyInjector.
    const typedText = e.key.length === 1 && !e.code;
    if (!typedText && handleColor(colorOf(e.key))) { consume(); return; }
    // Typed text only means something in a text field (the TV keyboard). Elsewhere
    // drop it, so e.g. a typed space doesn't act as OK and open whatever is focused.
    if (typedText && !(current === 'home' && window.RaspiHome?.isTyping?.())) { consume(); return; }

    // 3) The foreground app (or the home shell) gets first go at the key.
    const target = current === 'home' ? home : apps.get(current);
    if (target?.handleKey(e)) { consume(); return; }

    // 4) The app didn't consume it. If that key was UP, the user is at the top of
    //    the current screen → open the app notch (the universal switcher). This is
    //    how the notch is reached from ANY screen, per the "navigate all the way up"
    //    behaviour. Apps release UP (return false) once they can't move further up.
    if (UP_KEYS.has(e.key)) { openNotch(); consume(); return; }

    // 5) BACK that no app wanted always leads home — the user must never be
    //    stuck in an app (e.g. the YouTube app with nothing playing).
    if (BACK_KEYS.has(e.key) && current !== 'home') { foreground('home'); consume(); }
  },
  true
);

// --- SSE command channel (single EventSource for all apps) ------------------
function connect() {
  const es = new EventSource('/events');
  es.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    route(msg);
  };
  // EventSource auto-reconnects; nothing else to do on error.
}

function route(msg) {
  // Screenshare signaling (WebRTC offer/stop) — enveloped with a channel.
  // An incoming offer means the user just started sharing from their PC: bring
  // screen share to the front (which pauses YouTube), so the Pi only ever decodes
  // one stream at a time.
  if (msg.channel === 'screenshare') {
    if (msg.kind === 'offer') foreground('screenshare');
    screenshare.dispatch(msg);
    return;
  }

  switch (msg.type) {
    case 'device':
      window.RaspiHome?.setDevice(msg);
      screenshare.setDevice(msg);
      return;
    case 'senders':
      // Which phones/apps are currently paired to the receiver — shown on the home
      // screen under the RaspiCast name.
      lastSenders = msg.list || [];
      window.RaspiHome?.setSenders?.(lastSenders);
      return;
    case 'remote':
      // Phone / universal-remote buttons that aren't plain keys (src/Remote.js):
      // HOME → home screen, APPS → toggle the app notch, launch → open an app.
      if (msg.action === 'home') { foreground('home'); window.RaspiHome?.reset?.(); }
      else if (msg.action === 'apps') { if (notch.isOpen()) closeNotch(); else openNotch(); }
      else if (msg.action === 'launch' && apps.has(msg.app)) foreground(msg.app);
      else if (msg.action === 'text' && current === 'tvbrowse') tvbrowse.typeText(String(msg.text || ''));
      else if (msg.action === 'backspace' && current === 'tvbrowse') tvbrowse.backspace();
      else if (msg.action === 'voice') { if (voice.isOpen()) fetch('/api/voice/stop', { method: 'POST' }).catch(() => {}); else voice.start(); }
      return;
    case 'voice':
      // Voice input states from the receiver (src/Voice.js) → the overlay.
      voice.dispatch(msg);
      return;
    case 'recsRequest':
      // The receiver wants personalised recommendations for a video (autoplay +
      // the player's "Recommended for you" row): ask the signed-in Browse frame,
      // answer via POST /recs. See src/Recommendations.js.
      tvbrowse.requestRecs(msg.reqId, msg.videoId).then((r) => fetch('/recs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...r, reqId: msg.reqId, videoId: msg.videoId }),
      })).catch(() => {});
      return;
    case 'settings':
      // Settings changed (e.g. from the mobile page) — apply on the TV live.
      window.RaspiHome?.applySettings?.(msg.settings || {});
      applyPlayerMode(msg.settings);
      return;
    case 'load':
      // A new cast from the phone. Always hand the video to the YouTube app so it
      // starts loading. If we're on the HOME screen, prepare it in the background
      // and show a "starting…" hint there instead of flashing the player's Loading
      // screen — then swap in when it plays (ctx.onReady -> revealPreparedCast).
      // If we're already in the player (or another app), switch in the usual way;
      // the player's Loading screen is fine for video-to-video jumps.
      if (current === 'tvbrowse') browseSession = true;
      else if (current !== 'youtube') browseSession = false; // a phone cast from elsewhere
      if (current === 'home') {
        preparing = true;
        youtube.prepare();
        youtube.dispatch(msg);
        window.RaspiHome?.showPreparing?.(senderLabel(msg));
        clearTimeout(prepareTimer);
        prepareTimer = setTimeout(revealPreparedCast, PREPARE_FALLBACK_MS);
      } else {
        foreground('youtube', 'show');
        youtube.dispatch(msg);
      }
      return;
    case 'idle':
      // Cast ended: let YouTube clean up, then return to the home shell — or to
      // Browse if that's where the video came from. If we're already back in
      // Browse (the TV-side "End stream" switched there before this arrived), stay.
      clearPreparing();
      youtube.dispatch(msg);
      if (current === 'youtube') leavePlayer();
      else if (current !== 'tvbrowse') foreground('home');
      browseSession = false;
      return;
    case 'queued':
      // A video was added to the queue from the phone. Let the YouTube app update
      // its in-player toast/queue. When YouTube isn't foreground, raise the
      // manager-level banner too — EXCEPT during the first-video preparing hand-off
      // on the home screen, where the "starting…" hint already covers it.
      youtube.dispatch(msg);
      // Only raise the bottom banner when the in-player toast (top-right) genuinely
      // can't be seen AND won't be revealed soon — i.e. while another app (screen
      // share) is foreground. On home we're either idle or preparing a cast that's
      // about to reveal the player's own toast, so a second banner there is just a
      // duplicate (the player's top-right toast is the one that matters).
      if (current !== 'youtube' && current !== 'home' && !preparing) showGlobalToast(msg.batch || 1);
      return;
    default:
      // nav / queue / pause / resume / seek / volume / subtitles
      youtube.dispatch(msg);
  }
}

connect();

// expose for debugging / self-verification via CDP
window.__apps = { foreground, current: () => current, notch, youtube, screenshare, tvbrowse, voice };
