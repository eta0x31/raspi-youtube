// KeyInjector — types REAL key presses into the kiosk browser.
//
// The kiosk Chromium runs with --remote-debugging-port (localhost only, on the Pi
// and in the Mac dev kiosk). Through the DevTools protocol we dispatch trusted
// keyboard events with Input.dispatchKeyEvent on the kiosk page; Chromium routes
// them to whatever has focus — including the cross-origin YouTube TV iframe — so
// a phone remote behaves exactly like the TV remote (HDMI-CEC). No root, no uinput.
//
// One WebSocket to the page target, opened lazily and re-opened when the kiosk
// restarts. Commands are serialized so down/up pairs never interleave.

const CDP_HOST = '127.0.0.1';

export default class KeyInjector {
  #port;
  #pageUrl;
  #log;
  #ws = null;
  #connecting = null;
  #id = 0;
  #pending = new Map();
  #queue = Promise.resolve();

  /**
   * @param {object} opts
   * @param {number} opts.port      Chromium remote-debugging port (default 9222).
   * @param {string} opts.pageUrl   URL prefix of the kiosk page (http://localhost:8099/).
   */
  constructor({ port = 9222, pageUrl, logger = console } = {}) {
    this.#port = port;
    this.#pageUrl = pageUrl;
    this.#log = logger;
  }

  /** Press (down+up) a key. `k` = { key, code, keyCode }. */
  press(k, holdMs = 40) {
    return this.#enqueue(async () => {
      await this.#send('Input.dispatchKeyEvent', this.#evt('rawKeyDown', k));
      await sleep(holdMs);
      await this.#send('Input.dispatchKeyEvent', this.#evt('keyUp', k));
    });
  }

  /**
   * Type text, one real key press per character. (Input.insertText only reaches
   * a focused <input>; the YouTube TV search and RaspiCast's own on-screen keyboard
   * listen for key presses instead.) Typed characters carry an EMPTY `code` — the
   * page uses that to tell text apart from the remote's colour keys, which the Pi
   * maps to the letters r/g/b/y with a real code ("KeyR").
   */
  text(str) {
    return this.#enqueue(async () => {
      for (const ch of String(str)) {
        const upper = ch.toUpperCase();
        const keyCode = /[A-Z0-9]/.test(upper) ? upper.charCodeAt(0) : ch === ' ' ? 32 : 0;
        const base = { key: ch, code: '', windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
        await this.#send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, ...base });
        await this.#send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      }
    });
  }

  /** Evaluate an expression in the kiosk page (returns its JSON value). */
  evaluate(expression) {
    return this.#enqueue(async () => {
      const r = await this.#send('Runtime.evaluate', { expression, returnByValue: true });
      return r?.result?.value;
    });
  }

  #evt(type, k) {
    return {
      type,
      key: k.key,
      code: k.code || k.key,
      windowsVirtualKeyCode: k.keyCode || 0,
      nativeVirtualKeyCode: k.keyCode || 0,
    };
  }

  #enqueue(fn) {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #send(method, params) {
    const ws = await this.#connect();
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 3000);
      this.#pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  #connect() {
    if (this.#ws && this.#ws.readyState === 1) return Promise.resolve(this.#ws);
    if (this.#connecting) return this.#connecting;
    this.#connecting = (async () => {
      if (typeof WebSocket !== 'function') throw new Error('this Node has no global WebSocket (need Node ≥ 22)');
      const res = await fetch(`http://${CDP_HOST}:${this.#port}/json`).catch(() => null);
      if (!res || !res.ok) throw new Error(`kiosk browser not reachable on :${this.#port}`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && t.url.startsWith(this.#pageUrl));
      if (!page) throw new Error('kiosk page not found');
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error('CDP connection failed'));
      });
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        const cb = this.#pending.get(msg.id);
        if (cb) { this.#pending.delete(msg.id); cb(msg); }
      };
      ws.onclose = () => {
        if (this.#ws === ws) this.#ws = null;
        for (const cb of this.#pending.values()) cb({ error: { message: 'CDP connection closed' } });
        this.#pending.clear();
      };
      this.#ws = ws;
      this.#log.info?.('[remote] connected to the kiosk browser');
      return ws;
    })().finally(() => { this.#connecting = null; });
    return this.#connecting;
  }

  close() {
    try { this.#ws?.close(); } catch { /* ignore */ }
    this.#ws = null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
