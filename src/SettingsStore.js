// Tiny JSON-file store for the UI's own settings (accent palette, clock format,
// home-screen background). Separate from the receiver's FileDataStore, which
// holds cast/pairing state. Same philosophy: one small synchronous JSON file is
// plenty for a handful of keys on a kiosk.

import fs from 'node:fs';
import path from 'node:path';

export default class SettingsStore {
  #file;
  #defaults;
  #normalize;
  #data = null;

  // `normalize(settings)` turns any stored value (also one written by an older
  // version) into a valid one; a file it changes is rewritten, so old keys vanish.
  constructor(file, defaults = {}, normalize = (s) => s) {
    this.#file = file;
    this.#defaults = defaults;
    this.#normalize = normalize;
  }

  #load() {
    if (this.#data !== null) return;
    let stored = null;
    try {
      stored = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
    } catch {
      /* no file yet */
    }
    this.#data = this.#normalize({ ...this.#defaults, ...(stored || {}) });
    if (stored && JSON.stringify(stored) !== JSON.stringify(this.#data)) this.#save();
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(this.#file, JSON.stringify(this.#data));
    } catch {
      /* best effort; the in-memory value still applies */
    }
  }

  get() {
    this.#load();
    return this.#data;
  }

  // Replace the whole settings object (the UI always sends its full state).
  replace(obj) {
    this.#data = this.#normalize({ ...this.#defaults, ...(obj || {}) });
    this.#save();
    for (const fn of this.#listeners) {
      try { fn(this.#data); } catch { /* a listener must not break saving */ }
    }
    return this.#data;
  }

  // Called after every replace() with the new settings.
  #listeners = [];
  onChange(fn) {
    this.#listeners.push(fn);
  }
}
