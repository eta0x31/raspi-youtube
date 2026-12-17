// YouTube Lounge sender — behaves like the YouTube phone app (signed out) that
// casts to a TV: DIAL launch with a pairing code, pairing-code → screen, Lounge
// session as REMOTE_CONTROL, commands + the screen's state events.
// Only Node built-ins (Node ≥ 18); used by the E2E suite and scripts/cast-sim.mjs.
import { randomUUID } from 'node:crypto';

const LOUNGE = 'https://www.youtube.com/api/lounge';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseChunks(text) {
  // Lounge stream format: "<len>\n[[aid,[name,payload]],…]" repeated.
  const out = [];
  let rest = text;
  while (rest.length) {
    const nl = rest.indexOf('\n');
    if (nl < 0) break;
    const len = Number(rest.slice(0, nl));
    if (!Number.isFinite(len)) break;
    const chunk = rest.slice(nl + 1, nl + 1 + len);
    if (chunk.length < len) break;
    rest = rest.slice(nl + 1 + len);
    try { out.push(...JSON.parse(chunk)); } catch { /* ignore */ }
  }
  return { out, rest };
}

export const isState = (want) => (n, p) => (n === 'onStateChange' || n === 'nowPlaying') && want.includes(String(p?.state));
export const timeOf = (p) => Number(p?.currentTime ?? 0);

export class LoungeSender {
  screen = null;
  events = [];
  #sid = ''; #gsid = ''; #aid = 0; #rid = 1; #ofs = 0;
  #waiters = [];
  #polling = false;
  #abort = null;

  constructor({ name = 'RaspiCast E2E', log = () => {} } = {}) {
    this.name = name;
    this.deviceId = randomUUID();
    this.log = log;
  }

  /** DIAL launch on the receiver with a fresh pairing code. Returns the HTTP status. */
  async dialLaunch(dialUrl, { videoId = '' } = {}) {
    this.pairingCode = randomUUID().toUpperCase();
    const r = await fetch(dialUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: `pairingCode=${this.pairingCode}&theme=cl${videoId ? `&v=${videoId}&t=0` : ''}`,
    });
    return r.status;
  }

  /** Resolve the pairing code to the screen the receiver registered it for. */
  async resolveScreen({ timeoutMs = 10000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = await fetch(`${LOUNGE}/pairing/get_screen`, { method: 'POST', body: new URLSearchParams({ pairing_code: this.pairingCode }) });
      if (r.ok) { this.screen = (await r.json()).screen; return this.screen; }
      await sleep(500);
    }
    return null;
  }

  #common() {
    return {
      name: this.name, loungeIdToken: this.screen.loungeToken, SID: this.#sid, gsessionid: this.#gsid,
      AID: String(this.#aid), VER: '8', CVER: '1', device: 'REMOTE_CONTROL', id: this.deviceId,
    };
  }

  #handle(entries) {
    for (const [aid, [name, payload]] of entries) {
      this.#aid = Math.max(this.#aid, aid);
      if (name === 'c') this.#sid = payload;
      else if (name === 'S') this.#gsid = payload;
      else this.#emit(name, payload);
    }
  }

  #emit(name, payload) {
    this.events.push({ name, payload, at: Date.now() });
    if (name !== 'noop') this.log(`← ${name} ${JSON.stringify(payload ?? {}).slice(0, 140)}`);
    for (const w of [...this.#waiters]) {
      if (w.test(name, payload)) { this.#waiters.splice(this.#waiters.indexOf(w), 1); w.resolve({ name, payload }); }
    }
  }

  /** Open the Lounge session and start the long poll. Returns true on success. */
  async connect() {
    const r = await fetch(`${LOUNGE}/bc/bind?RID=${this.#rid++}&VER=8&CVER=1&auth_failure_option=send_error`, {
      method: 'POST',
      body: new URLSearchParams({
        app: 'android-phone-e2e', 'mdx-version': '3', name: this.name, id: this.deviceId, device: 'REMOTE_CONTROL',
        capabilities: 'que,dsdtr,atp', magnaKey: 'cloudPairedDevice', ui: 'false', theme: 'cl',
        loungeIdToken: this.screen.loungeToken, count: '0',
      }),
    });
    this.#handle(parseChunks(await r.text()).out);
    if (!r.ok || !this.#sid) return false;
    this.#polling = true;
    void this.#poll();
    return true;
  }

  async #poll() {
    while (this.#polling) {
      try {
        this.#abort = new AbortController();
        const q = new URLSearchParams({ ...this.#common(), RID: 'rpc', CI: '0', TYPE: 'xmlhttp' });
        const r = await fetch(`${LOUNGE}/bc/bind?${q}`, { signal: this.#abort.signal });
        if (!r.ok) { this.log(`long poll HTTP ${r.status}`); await sleep(1000); continue; }
        const dec = new TextDecoder();
        let buf = '';
        for await (const part of r.body) {
          buf += dec.decode(part, { stream: true });
          const { out, rest } = parseChunks(buf);
          buf = rest;
          this.#handle(out);
        }
      } catch (err) {
        if (this.#polling) { this.log(`long poll error ${err.message}`); await sleep(1000); }
      }
    }
  }

  /** Send a Lounge command (setPlaylist, pause, play, seekTo, setVolume, next, previous, stopVideo…). */
  async send(cmd, params = {}) {
    const body = new URLSearchParams({ count: '1', ofs: String(this.#ofs++), req0__sc: cmd });
    for (const [k, v] of Object.entries(params)) body.set(`req0_${k}`, String(v));
    const q = new URLSearchParams({ ...this.#common(), RID: String(this.#rid++) });
    const r = await fetch(`${LOUNGE}/bc/bind?${q}`, { method: 'POST', body });
    this.log(`→ ${cmd} ${JSON.stringify(params)} (HTTP ${r.status})`);
    return r.ok;
  }

  /** Wait for the next event matching test(name, payload). Resolves null on timeout. */
  waitFor(test, timeoutMs = 15000) {
    return new Promise((resolve) => {
      const w = { test, resolve };
      this.#waiters.push(w);
      setTimeout(() => {
        const i = this.#waiters.indexOf(w);
        if (i >= 0) { this.#waiters.splice(i, 1); resolve(null); }
      }, timeoutMs);
    });
  }

  async close() {
    this.#polling = false;
    this.#abort?.abort();
    if (this.#sid) {
      // Leave the session like a phone that disconnects.
      try {
        const q = new URLSearchParams({ ...this.#common(), RID: String(this.#rid++), TYPE: 'terminate' });
        await fetch(`${LOUNGE}/bc/bind?${q}`, { method: 'POST', body: new URLSearchParams({ count: '0' }) });
      } catch { /* ignore */ }
    }
  }

  /** Convenience: DIAL launch → screen → session. Throws with a clear message on failure. */
  static async pair(dialUrl, opts = {}) {
    const s = new LoungeSender(opts);
    const st = await s.dialLaunch(dialUrl);
    if (st !== 200 && st !== 201) throw new Error(`DIAL launch rejected: HTTP ${st}`);
    if (!(await s.resolveScreen())) throw new Error('pairing code did not resolve to a screen within 10 s (receiver could not register it)');
    if (!(await s.connect())) throw new Error('Lounge session could not be opened');
    return s;
  }
}
