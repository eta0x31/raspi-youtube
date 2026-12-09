// Simple, reliable DataStore for yt-cast-receiver backed by a single JSON file.
//
// Replaces the bundled DefaultDataStore, whose node-persist init() races with
// the first write and throws on startup. The receiver only stores small bits of
// session/pairing state, so a synchronous JSON file is more than enough.

import { DataStore } from 'yt-cast-receiver';
import fs from 'node:fs';
import path from 'node:path';

export default class FileDataStore extends DataStore {
  #file;
  #data = null;

  constructor(file) {
    super();
    this.#file = file;
  }

  #ensureLoaded() {
    if (this.#data !== null) return;
    try {
      this.#data = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
    } catch {
      this.#data = {};
    }
  }

  async set(key, value) {
    this.#ensureLoaded();
    this.#data[key] = value;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(this.#file, JSON.stringify(this.#data));
    } catch (err) {
      this.logger?.error?.(`[FileDataStore] write failed: ${err.message}`);
    }
  }

  async get(key) {
    this.#ensureLoaded();
    return this.#data[key] ?? null;
  }

  async clear() {
    this.#data = {};
    try {
      fs.rmSync(this.#file, { force: true });
    } catch {
      /* ignore */
    }
  }
}
