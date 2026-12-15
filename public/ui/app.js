// RaspiCast home UI — the orchestrator.
//
// Wires the home screen, the settings screen stack, the focus/key pipeline, the
// ambient background, burn-in dimming, and the device/settings data. It mounts
// into #idle (the overlay the player already shows when nothing is casting) and
// exposes a tiny API on window.RaspiHome so the player page can hand it keys when
// idle and tell it to reset when playback starts.

import { BackgroundController } from './backgrounds.js';
import { buildHome } from './home.js';
import { buildSettingsRoot } from './settings.js';
import { PALETTES, DEFAULTS, normalizeDimAfter } from './settings-schema.js';
import { getUpdateInfo, buildUpdatePrompt, buildProgress } from './update.js';

const state = {
  device: { name: 'RaspiCast', ip: '', iface: 'none' },
  settings: structuredClone(DEFAULTS),
  senders: [], // connected phone/app labels (shown under the RaspiCast name)
  preparingLabel: null, // set while a cast spins up from the home screen
};

// ---- key sets (match the player page / CEC remap) --------------------------
const ARROW_DIR = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const OK_KEYS = new Set(['Enter', 'NumpadEnter', 'Select', 'Accept', ' ', 'Spacebar']);
const BACK_KEYS = new Set(['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'Cancel', 'Close', 'Exit', 'Back']);

// ---- mount DOM into #idle --------------------------------------------------
const idleEl = document.getElementById('idle');
idleEl.replaceChildren();

const bgEl = document.createElement('div');
bgEl.id = 'bg';
const scrim = document.createElement('div');
scrim.className = 'scrim';
const screenStack = document.createElement('div');
screenStack.className = 'screen-stack';

const background = new BackgroundController(bgEl, null); // homeEl set after build

const home = buildHome({
  state,
  openSettings: () => push(buildSettingsRoot(ctx)),
  // The app manager installs window.RaspiHome.openApp (it owns foreground switching).
  openApp: (id) => window.RaspiHome?.openApp?.(id),
  nextBackground: () => background.next(),
});
background.homeEl = home.el;

idleEl.append(bgEl, scrim, home.el, screenStack);

// ---- screen stack / router -------------------------------------------------
const stack = [{ el: home.el, fm: home.fm }]; // home is the root, always mounted
let adjustEl = null;

const activeScreen = () => stack[stack.length - 1];
const activeFm = () => activeScreen().fm;

function push(screen) {
  clearAdjust();
  screenStack.appendChild(screen.el);
  // reflow then transition in
  void screen.el.offsetWidth;
  screen.el.classList.add('show');
  stack.push(screen);
  screen.fm.focusFirst();
}

function pop() {
  if (stack.length <= 1) return false; // at home root — nothing above
  clearAdjust();
  const leaving = stack.pop();
  leaving.el.classList.remove('show');
  setTimeout(() => leaving.el.remove(), 350);
  activeScreen().el._refresh?.(); // e.g. the settings overview re-reads its values
  activeFm().focusFirst(activeFm().current);
  return true;
}

function resetToHome() {
  clearAdjust();
  while (stack.length > 1) {
    const s = stack.pop();
    s.el.remove();
  }
  home.fm.focusFirst(home.firstFocus);
}

// ---- adjust mode (steppers) ------------------------------------------------
function toggleAdjust(el) {
  if (adjustEl === el) return clearAdjust();
  clearAdjust();
  adjustEl = el;
  el.classList.add('is-adjust');
}
function clearAdjust() {
  if (adjustEl) adjustEl.classList.remove('is-adjust');
  adjustEl = null;
}

// ---- key pipeline (called by the player page when idle) --------------------
function handleKey(e) {
  const k = e.key;
  // A text-entry screen (on-screen keyboard) takes typed characters directly.
  const typing = activeScreen()?.el;
  if (typing?._typeChar && k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    typing._typeChar(k);
    bumpActivity();
    return true;
  }
  if (typing?._backspace && k === 'Backspace') {
    typing._backspace();
    bumpActivity();
    return true;
  }
  if (k in ARROW_DIR) {
    const dir = ARROW_DIR[k];
    const cur = activeFm().current;
    const horizontal = dir === 'left' || dir === 'right';
    if (adjustEl && cur === adjustEl && horizontal) {
      adjustEl._step(dir === 'right' ? 1 : -1);
    } else if (cur && cur._scroll && !horizontal && cur._scroll(dir === 'down' ? 1 : -1)) {
      // a scrollable area (the live log view) consumes Up/Down until its top edge
    } else {
      clearAdjust();
      const before = activeFm().current;
      activeFm().move(dir);
      // UP with nothing above → release the key so the manager opens the app notch
      // ("navigate all the way up" to reveal the switcher).
      if (dir === 'up' && activeFm().current === before) { bumpActivity(); return false; }
    }
    bumpActivity();
    return true;
  }
  if (OK_KEYS.has(k)) {
    const cur = activeFm().current;
    if (!cur) activeFm().focusFirst();
    else if (cur._adjustable) toggleAdjust(cur);
    else { clearAdjust(); cur._activate?.(); }
    bumpActivity();
    return true;
  }
  if (BACK_KEYS.has(k)) {
    if (adjustEl) clearAdjust();
    else pop(); // at home this is a deliberate no-op
    bumpActivity();
    return true;
  }
  return false;
}

// ---- burn-in dimming after inactivity --------------------------------------
// Settings › Dimming: seconds without a key press (0 = never dim).
let dimTimer = null;
function bumpActivity() {
  // Guard the removal: in Chromium 156 a DOMTokenList.remove() of an absent
  // token still rewrites the class attribute (emitting a mutation record), so
  // an unconditional remove here would needlessly wake visObserver below.
  if (idleEl.classList.contains('dimmed')) idleEl.classList.remove('dimmed');
  clearTimeout(dimTimer);
  const secs = normalizeDimAfter(state.settings.dimAfter);
  dimTimer = secs > 0 ? setTimeout(() => idleEl.classList.add('dimmed'), secs * 1000) : null;
}

// ---- settings persistence --------------------------------------------------
function mergeSettings(patch) {
  for (const [key, val] of Object.entries(patch)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      state.settings[key] = { ...(state.settings[key] || {}), ...val };
    } else {
      state.settings[key] = val;
    }
  }
}

async function saveSettings(patch, applyBg = false) {
  mergeSettings(patch);
  try {
    await fetch('/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.settings),
      keepalive: true,
    });
  } catch {
    /* kiosk is offline-tolerant; the in-memory value still applies */
  }
  if (applyBg) applyBackground();
}

// The background follows the settings; the "Next" tile is labelled after its mode.
function applyBackground() {
  background.apply(state.settings.bg);
  home.renderNext();
}

function applyAccent(key) {
  document.documentElement.setAttribute('data-accent', key);
}

// ---- context handed to the settings screens --------------------------------
const ctx = {
  state,
  PALETTES,
  push,
  pop,
  saveSettings,
  applyAccent,
  onClockFormatChange: () => home.renderClock(),
  onDimAfterChange: () => bumpActivity(), // re-arm the dim timer with the new delay
  // The log-tag overlay is global (it also works during playback), so the app
  // manager owns it and installs window.RaspiHome.openLogTag.
  openLogTag: () => window.RaspiHome?.openLogTag?.(),
};

// ---- live clock ------------------------------------------------------------
setInterval(() => home.renderClock(), 10000);

// ---- device / settings data ------------------------------------------------
function setDevice(info) {
  if (!info) return;
  state.device = {
    name: info.name ?? state.device.name,
    ip: info.ip ?? state.device.ip,
    iface: info.iface ?? state.device.iface,
    // mDNS/.local name (shown next to the IP) and the 6-digit access code (only
    // ever sent to the local kiosk) — both feed the home-screen QR cards.
    mdns: info.mdns ?? state.device.mdns ?? '',
    code: info.code ?? state.device.code ?? '',
    // Wi-Fi specifics (null/0 off Wi-Fi) — always take the pushed value so the
    // home screen's SSID + bars track reality, including drops back to none.
    ssid: info.ssid ?? null,
    signal: info.signal ?? 0,
  };
  home.renderDevice();
}

async function loadInitial() {
  try {
    const [dev, set] = await Promise.all([
      fetch('/device').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/settings').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (dev) setDevice(dev);
    if (set) mergeSettings(set);
  } catch {
    /* fall back to defaults */
  }
  applyAccent(state.settings.accent);
  home.renderClock();
  home.renderDevice();
  applyBackground();
  background.setActive(!idleEl.classList.contains('hidden'));
}

// ---- follow the overlay's visibility (driven by the player) ----------------
// React only to actual visibility flips. This observer watches #idle's whole
// class attribute, but other classes churn on it independently (notably 'dimmed'
// from burn-in dimming). Reacting to every mutation was fatal: the visible branch
// calls bumpActivity(), which touches idleEl's class, re-triggering this observer
// — and in Chromium 156 even a no-op class write emits a mutation record, so it
// became an infinite observe→mutate→observe microtask loop that pegged the
// renderer and hung playback hand-off. Gating on the transition breaks that loop
// and also lets 'dimmed' persist (burn-in dimming now actually works).
let idleVisible = !idleEl.classList.contains('hidden');
const visObserver = new MutationObserver(() => {
  const visible = !idleEl.classList.contains('hidden');
  if (visible === idleVisible) return; // ignore non-visibility class churn (e.g. 'dimmed')
  idleVisible = visible;
  background.setActive(visible);
  if (visible) bumpActivity();
  else resetToHome(); // casting started — close any open settings
});
visObserver.observe(idleEl, { attributes: true, attributeFilter: ['class'] });

// ---- public API for the player page ----------------------------------------
// Apply settings pushed from the server (changed on the mobile page) LIVE: accent,
// clock format and background update on the TV without a reload.
function applySettings(set) {
  if (!set || typeof set !== 'object') return;
  const dimBefore = state.settings.dimAfter;
  mergeSettings(set);
  applyAccent(state.settings.accent);
  home.renderClock();
  applyBackground();
  // a new dim delay from the web page applies now (an echo of an unchanged one
  // must not wake a dimmed screen)
  if (state.settings.dimAfter !== dimBefore && idleVisible) bumpActivity();
}

// Connected senders + the first-video "preparing" hand-off (driven by the manager).
function setSenders(list) {
  state.senders = Array.isArray(list) ? list : [];
  home.renderConnections();
}
// While a cast is prepared behind the home screen, the YouTube app already decodes
// the video: stop the background video so the Pi's single decoder is free.
function showPreparing(label) {
  state.preparingLabel = label || 'A device';
  home.renderConnections();
  background.setActive(false);
}
function hidePreparing() {
  state.preparingLabel = null;
  home.renderConnections();
  // The cast is either revealed (the home screen hides in the same task) or it
  // failed: resume the background only if the home screen is still on top.
  setTimeout(() => background.setActive(!idleEl.classList.contains('hidden')), 0);
}

window.RaspiHome = {
  isActive: () => !idleEl.classList.contains('hidden'),
  // Is a text-entry screen (on-screen keyboard) on top? Typed text goes there.
  isTyping: () => !!activeScreen().el._typeChar,
  // Voice input into the open on-screen keyboard (appended, like typed text).
  typeText: (text) => {
    const el = activeScreen().el;
    if (!el._typeChar) return false;
    for (const ch of String(text)) el._typeChar(ch);
    bumpActivity();
    return true;
  },
  handleKey,
  reset: resetToHome,
  setDevice,
  applySettings,
  setSenders,
  showPreparing,
  hidePreparing,
};

// ---- "update available" prompt ------------------------------------------------
// The receiver checks GitHub in the background (soon after boot, then every few
// hours); the home screen asks it every minute and shows the prompt once per
// version while the home screen is on top. "Later" postpones it until the next
// boot. An install that is already running (e.g. the kiosk restarted during it)
// reopens the progress screen.
const promptedFor = new Set();
let sawRunning = false;
async function checkForUpdate() {
  if (idleEl.classList.contains('hidden') || stack.length > 1) return; // casting / in settings
  try {
    const info = await getUpdateInfo(false);
    if (info.running && !sawRunning) {
      sawRunning = true;
      push(buildProgress(ctx, 'latest')); // title follows the run's ::target
    } else if (info.prompt && !promptedFor.has(info.latest.version)) {
      promptedFor.add(info.latest.version);
      push(buildUpdatePrompt(ctx, info));
    }
  } catch {
    /* offline or receiver restarting — try again later */
  }
}

// boot
home.fm.focusFirst(home.firstFocus);
bumpActivity();
loadInitial().then(() => {
  bumpActivity(); // re-arm with the stored dim delay
  setTimeout(checkForUpdate, 3000);
});
setInterval(checkForUpdate, 60000);
