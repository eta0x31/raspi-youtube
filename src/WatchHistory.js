// Every video that started playing on RaspiCast, so recommendations never offer
// something we've already watched here. YouTube's own "watched" marker (the red
// progress bar on a tile) only covers what the account's history reports; this
// catches the rest (incl. videos started and skipped).
//
// One small JSON file: { [videoId]: ts }. The newest MAX_ENTRIES are kept.

import fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRIES = 2000;
const WRITE_DELAY_MS = 10000;

export default class WatchHistory {
  #file;
  #data = null;
  #timer = null;
  #logger;

  constructor(file, logger = console) {
    this.#file = file;
    this.#logger = logger;
  }

  #load() {
    if (this.#data !== null) return;
    try {
      this.#data = JSON.parse(fs.readFileSync(this.#file, 'utf8')) || {};
    } catch {
      this.#data = {};
    }
  }

  has(videoId) {
    this.#load();
    return videoId in this.#data;
  }

  add(videoId) {
    if (!videoId) return;
    this.#load();
    delete this.#data[videoId]; // re-insert → newest last
    this.#data[videoId] = Date.now();
    if (!this.#timer) {
      this.#timer = setTimeout(() => this.flush(), WRITE_DELAY_MS);
      this.#timer.unref?.();
    }
  }

  flush() {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    if (this.#data === null) return;
    const ids = Object.keys(this.#data);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_ENTRIES))) delete this.#data[id];
    try {
      const tmp = `${this.#file}.tmp`;
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.#data));
      fs.renameSync(tmp, this.#file);
    } catch (err) {
      this.#logger.warn?.(`[history] could not save: ${err.message}`);
    }
  }
}
