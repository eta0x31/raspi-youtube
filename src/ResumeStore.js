// Remembers where each video was left, so re-opening it resumes there (like the
// YouTube apps do). One small JSON file: { [videoId]: { pos, dur, ts } }.
//
// Rules (mirroring YouTube's own resume behaviour):
//  - only positions past MIN_POS are worth resuming (a few seconds in = start over);
//  - a video watched to within END_MARGIN of its end counts as finished → forgotten;
//  - the newest MAX_ENTRIES videos are kept, older ones dropped.
// Writes are debounced; flush() forces one (e.g. when a video stops).

import fs from 'node:fs';
import path from 'node:path';

const MIN_POS = 15; // s
const END_MARGIN = 30; // s — or the last 5 %, whichever is larger
const MAX_ENTRIES = 500;
const WRITE_DELAY_MS = 10000;

export default class ResumeStore {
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

  static #finished(pos, dur) {
    return dur > 0 && pos >= dur - Math.max(END_MARGIN, dur * 0.05);
  }

  /** Position (s) to resume `videoId` at, or 0 to start from the beginning. */
  get(videoId) {
    this.#load();
    const e = this.#data[videoId];
    if (!e || !(e.pos >= MIN_POS)) return 0;
    if (ResumeStore.#finished(e.pos, e.dur)) return 0;
    return e.pos;
  }

  /** Record the current position. Live streams (no duration) are never stored. */
  update(videoId, pos, dur) {
    if (!videoId || !(dur > 0) || !(pos >= 0)) return;
    this.#load();
    const had = videoId in this.#data;
    if (pos < MIN_POS || ResumeStore.#finished(pos, dur)) {
      // Restarted from the top, or watched to the end → nothing to resume.
      if (had) { delete this.#data[videoId]; this.#scheduleWrite(); }
      return;
    }
    this.#data[videoId] = { pos: Math.floor(pos), dur: Math.round(dur), ts: Date.now() };
    this.#scheduleWrite();
  }

  /** The video played to its end. */
  finished(videoId) {
    this.#load();
    if (videoId in this.#data) { delete this.#data[videoId]; this.#scheduleWrite(); }
  }

  #scheduleWrite() {
    if (this.#timer) return;
    this.#timer = setTimeout(() => this.flush(), WRITE_DELAY_MS);
    this.#timer.unref?.();
  }

  flush() {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    if (this.#data === null) return;
    const ids = Object.keys(this.#data);
    if (ids.length > MAX_ENTRIES) {
      ids.sort((a, b) => (this.#data[b].ts || 0) - (this.#data[a].ts || 0));
      for (const id of ids.slice(MAX_ENTRIES)) delete this.#data[id];
    }
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.#data));
      fs.renameSync(tmp, this.#file);
    } catch (err) {
      this.#logger.warn?.(`[resume] write failed: ${err.message}`);
    }
  }
}
