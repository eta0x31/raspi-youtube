// Minimal Chrome DevTools Protocol client for the kiosk browser (through the SSH
// tunnel). Deliberately not Playwright's connectOverCDP: the kiosk Chromium is the
// device's own browser, and we only ever evaluate expressions and dispatch keys —
// nothing here can close or navigate it by accident.
import { cfg } from './config.mjs';

const KIOSK_URL = 'http://localhost:8099/';

// Same DOM keys the Pi's HDMI-CEC remote / web remote produce (src/Remote.js).
export const KEYS = {
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  ok: { key: 'Enter', code: 'Enter', keyCode: 13 },
  back: { key: 'BrowserBack', code: 'BrowserBack', keyCode: 166 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  playpause: { key: 'MediaPlayPause', code: 'MediaPlayPause', keyCode: 179 },
  red: { key: 'ColorF0Red', code: 'ColorF0Red', keyCode: 403 },
  green: { key: 'ColorF1Green', code: 'ColorF1Green', keyCode: 404 },
  yellow: { key: 'ColorF2Yellow', code: 'ColorF2Yellow', keyCode: 405 },
  blue: { key: 'ColorF3Blue', code: 'ColorF3Blue', keyCode: 406 },
};

async function targets() {
  const r = await fetch(`http://127.0.0.1:${cfg.localCdpPort}/json`);
  return r.json();
}

class Session {
  #ws; #id = 0; #pending = new Map();
  constructor(ws) {
    this.#ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.#pending.has(m.id)) {
        const { resolve, reject } = this.#pending.get(m.id);
        this.#pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.#pending.delete(id)) reject(new Error(`CDP ${method} timed out`)); }, 15000);
    });
  }
  close() { try { this.#ws.close(); } catch { /* ignore */ } }
}

async function open(match) {
  const t = (await targets()).find(match);
  if (!t) return null;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('CDP connect failed')); });
  return new Session(ws);
}

async function evalIn(match, expression, what) {
  const s = await open(match);
  if (!s) throw new Error(`${what} not found among the kiosk's DevTools targets`);
  try {
    const r = await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`${what} eval failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result?.value;
  } finally { s.close(); }
}

const isKiosk = (t) => t.type === 'page' && t.url.startsWith(KIOSK_URL);
const isLeanback = (t) => t.url.startsWith('https://www.youtube.com/tv');
const isEmbed = (t) => t.url.startsWith('https://www.youtube.com/embed/');

/** Evaluate in the kiosk page (http://localhost:8099/). */
export const kioskEval = (expr) => evalIn(isKiosk, expr, 'kiosk page');
/** Evaluate in the YouTube TV (leanback) frame. */
export const leanbackEval = (expr) => evalIn(isLeanback, expr, 'YouTube TV frame');
/** Evaluate in the RaspiCast IFrame player (youtube.com/embed). */
export const embedEval = (expr) => evalIn(isEmbed, expr, 'embed player frame');
export const hasLeanbackFrame = async () => !!(await targets()).find(isLeanback);

/** Press a key in the kiosk (trusted CDP key event, like the TV remote). */
export async function press(name, { holdMs = 40 } = {}) {
  const k = KEYS[name];
  if (!k) throw new Error(`unknown key ${name}`);
  const s = await open(isKiosk);
  if (!s) throw new Error('kiosk page not found');
  const evt = (type) => ({ type, key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode });
  try {
    await s.send('Input.dispatchKeyEvent', evt('rawKeyDown'));
    await new Promise((r) => setTimeout(r, holdMs));
    await s.send('Input.dispatchKeyEvent', evt('keyUp'));
  } finally { s.close(); }
}

/** Poll an expression in the kiosk until it returns a truthy value. */
export async function waitKiosk(expr, { timeoutMs = 10000, intervalMs = 250, what = expr } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await kioskEval(expr); if (last) return last; } catch (e) { last = e.message; }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for: ${what} (last: ${JSON.stringify(last)})`);
}

/** Generic poll helper for any async getter. */
export async function waitFor(fn, { timeoutMs = 10000, intervalMs = 300, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what} (last: ${JSON.stringify(last)})`);
}

/** PNG screenshot of the TV screen (the kiosk page), as a Buffer. */
export async function kioskScreenshot() {
  const s = await open(isKiosk);
  if (!s) return null;
  try {
    const r = await s.send('Page.captureScreenshot', { format: 'png' });
    return Buffer.from(r.data, 'base64');
  } finally { s.close(); }
}
