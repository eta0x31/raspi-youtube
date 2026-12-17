// Web host for the settings UI — runs the EXACT SAME settings screens as the TV
// (buildSettingsRoot → Appearance / Background / General /
// About / Wi-Fi with the on-screen keyboard), just on a responsive web page
// instead of inside the kiosk. No settings code is duplicated: this only provides
// the router + a ctx + input handling, like ui/app.js does for the TV.
//
// Input: works with touch (a click maps onto the component contract — _activate /
// _step) AND with a keyboard (same D-pad pipeline as the TV), so the page
// is usable on a phone and testable headlessly.

import { buildSettingsRoot } from './settings.js';
import { PALETTES, DEFAULTS } from './settings-schema.js';
import { createLogTag } from './logtag.js';
import { buildAbout } from './about.js';

const ARROW_DIR = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const OK_KEYS = new Set(['Enter', 'NumpadEnter', ' ', 'Spacebar']);
const BACK_KEYS = new Set(['Escape', 'Backspace', 'GoBack', 'Back']);

const state = {
  device: { name: 'RaspiCast', ip: '', iface: 'none', mdns: '' },
  settings: structuredClone(DEFAULTS),
};

const stack = document.getElementById('screen-stack');
const screens = [];
let adjustEl = null;

const activeScreen = () => screens[screens.length - 1];
const activeFm = () => activeScreen()?.fm;

// Browser history mirrors the screen stack: every sub-screen (page, dialog,
// keyboard) pushes one history entry, so the browser/phone BACK gesture closes
// the top screen instead of leaving /config. The in-page back button goes
// through history.back() too, so both stay in sync.
function push(screen) {
  clearAdjust();
  stack.appendChild(screen.el);
  void screen.el.offsetWidth; // reflow, then transition in
  screen.el.classList.add('show');
  screens.push(screen);
  if (screens.length > 1) history.pushState({ rcDepth: screens.length }, '');
}

function goHub() {
  const code = new URLSearchParams(location.search).get('code');
  location.href = '/go' + (code ? `?code=${code}` : '');
}

// Remove the top screen (no history change — callers handle that).
function dropTop() {
  clearAdjust();
  const leaving = screens.pop();
  leaving.el.classList.remove('show');
  setTimeout(() => leaving.el.remove(), 350);
  activeScreen().el._refresh?.();
}

function pop() {
  clearAdjust();
  if (screens.length <= 1) { goHub(); return false; } // at the root — leave to the hub
  history.back(); // → popstate → dropTop()
  return true;
}

window.addEventListener('popstate', () => {
  if (screens.length > 1) dropTop();
});

// ---- adjust mode (steppers via keyboard; touch steps directly) --------------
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

// ---- settings persistence (same contract as app.js) -------------------------
function mergeSettings(patch) {
  for (const [key, val] of Object.entries(patch)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      state.settings[key] = { ...(state.settings[key] || {}), ...val };
    } else {
      state.settings[key] = val;
    }
  }
}
async function saveSettings(patch) {
  mergeSettings(patch);
  try {
    await fetch('/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.settings), keepalive: true,
    });
  } catch { /* offline-tolerant */ }
}
function applyAccent(key) {
  document.documentElement.setAttribute('data-accent', key);
}

const logTag = createLogTag();
const ctx = {
  state, PALETTES, push, pop, saveSettings, applyAccent, onClockFormatChange: () => {},
  openLogTag: () => logTag.open(),
};

// ---- keyboard pipeline (mirrors ui/app.js) ----------------------------------
window.addEventListener('keydown', (e) => {
  if (logTag.isOpen()) { logTag.handleKey(e); e.preventDefault(); return; }
  const fm = activeFm();
  if (!fm) return;
  const k = e.key;
  // A text-entry screen (on-screen keyboard) takes typed characters directly.
  const typing = activeScreen()?.el;
  if (typing?._typeChar && k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    typing._typeChar(k);
    e.preventDefault();
    return;
  }
  if (typing?._backspace && k === 'Backspace') {
    typing._backspace();
    e.preventDefault();
    return;
  }
  if (k in ARROW_DIR) {
    const dir = ARROW_DIR[k];
    const cur = fm.current;
    const horizontal = dir === 'left' || dir === 'right';
    if (adjustEl && cur === adjustEl && horizontal) adjustEl._step(dir === 'right' ? 1 : -1);
    else if (cur && cur._scroll && !horizontal && cur._scroll(dir === 'down' ? 1 : -1)) { /* scrolled */ }
    else { clearAdjust(); if (!fm.current) fm.focusFirst(); else fm.move(dir); }
    e.preventDefault();
  } else if (OK_KEYS.has(k)) {
    const cur = fm.current;
    if (!cur) fm.focusFirst();
    else if (cur._adjustable) toggleAdjust(cur);
    else { clearAdjust(); cur._activate?.(); }
    e.preventDefault();
  } else if (BACK_KEYS.has(k)) {
    if (adjustEl) clearAdjust();
    else pop();
    e.preventDefault();
  }
});

// ---- touch / click (maps onto the component contract) -----------------------
stack.addEventListener('click', (e) => {
  // The text field of an on-screen keyboard: type or paste with the phone's own
  // keyboard (a long Wi-Fi password is no fun key by key).
  const screen = activeScreen()?.el;
  if (screen?._typeChar && e.target.closest('.kb-field')) {
    const text = window.prompt(screen.querySelector('.phead h1')?.textContent || 'Text');
    if (text) for (const ch of text) screen._typeChar(ch);
    return;
  }
  const el = e.target.closest('[data-focusable]');
  if (!el || !stack.contains(el)) return;
  if (el.getAttribute('aria-disabled') === 'true') return;
  activeFm()?.setFocus(el);
  if (el._adjustable && el._step) {
    const arrows = [...el.querySelectorAll('.arrow')];
    const a = e.target.closest('.arrow');
    el._step(a ? (arrows.indexOf(a) === 0 ? -1 : 1) : 1);
  } else {
    el._activate?.();
  }
});

// ---- boot -------------------------------------------------------------------
async function boot() {
  try {
    const [dev, set] = await Promise.all([
      fetch('/device').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/settings').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (dev) state.device = { ...state.device, ...dev };
    if (set) mergeSettings(set);
  } catch { /* defaults */ }
  applyAccent(state.settings.accent);
  push(buildSettingsRoot(ctx));
  // `#about` deep link: the hand-off to the HTTPS page (Share log file) lands
  // straight back on About. Drop the fragment so a reload starts at the root.
  if (location.hash === '#about') {
    history.replaceState(history.state, '', location.pathname + location.search);
    push(buildAbout(ctx));
  }
}

boot();
