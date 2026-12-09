// Tiny JSON-file store for the UI's own settings (accent palette, clock format,
// background mode/duration). Separate from the receiver's FileDataStore, which
// holds cast/pairing state. Same philosophy: one small synchronous JSON file is
// plenty for a handful of keys on a kiosk.

import fs from 'node:fs';
import path from 'node:path';

export default class SettingsStore {
  #file;
  #defaults;
  #data = null;

  constructor(file, defaults = {}) {
    this.#file = file;
    this.#defaults = defaults;
  }

  #load() {
    if (this.#data !== null) return;
    try {
      this.#data = { ...this.#defaults, ...JSON.parse(fs.readFileSync(this.#file, 'utf8')) };
    } catch {
      this.#data = { ...this.#defaults };
    }
  }

  get() {
    this.#load();
    return this.#data;
  }

  // Replace the whole settings object (the UI always sends its full state).
  replace(obj) {
    this.#data = { ...this.#defaults, ...(obj || {}) };
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(this.#file, JSON.stringify(this.#data));
    } catch {
      /* best effort; the in-memory value still applies */
    }
    return this.#data;
  }
}
