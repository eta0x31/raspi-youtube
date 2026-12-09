// AccessStore — the 6-digit numeric code that protects the web-facing pages
// (mobile Settings + Screen share) from anyone else on the LAN.
//
// It's a convenience lock, not real security: whoever can see the TV can read the
// code (it's shown on the home screen / encoded in the QR cards), and that's the
// point — physical access to the living room = allowed. The code is generated once
// and persisted in the data directory so it stays stable across reboots and
// updates; delete .access.json there to re-roll it.
//
// The kiosk itself (localhost) is always trusted and never challenged.

import fs from 'node:fs';
import path from 'node:path';

export default class AccessStore {
  #file;
  #code = null;

  constructor(file) {
    this.#file = file;
    this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
      if (typeof raw?.code === 'string' && /^\d{6}$/.test(raw.code)) {
        this.#code = raw.code;
        return;
      }
    } catch { /* no file yet / invalid — generate below */ }
    this.#code = this.#generate();
    this.#persist();
  }

  #generate() {
    // 6 digits, zero-padded. crypto for an unguessable value; a tiny modulo bias is
    // irrelevant for a LAN convenience lock.
    const a = new Uint32Array(1);
    globalThis.crypto.getRandomValues(a);
    return String(a[0] % 1_000_000).padStart(6, '0');
  }

  #persist() {
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(this.#file, JSON.stringify({ code: this.#code }));
    } catch { /* best effort; the in-memory code still works this session */ }
  }

  get code() { return this.#code; }

  /** Constant-ish check that a supplied value matches the current code. */
  validate(value) {
    return typeof value === 'string' && /^\d{6}$/.test(value) && value === this.#code;
  }

  /** Re-roll the code (used by deploy-force / an explicit reset). */
  reset() {
    this.#code = this.#generate();
    this.#persist();
    return this.#code;
  }
}
