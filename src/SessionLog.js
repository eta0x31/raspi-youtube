// SessionLog — a persistent, size-capped, self-rotating log of everything the
// receiver and the browser report, so rare/intermittent bugs can be diagnosed
// after the fact (journald on the Pi is RAM-only).
//
// Layout (under logs/):
//   raspicast.log      the live file (appended across restarts/boots)
//   raspicast.1.log    previous chunk … raspicast.<keepFiles>.log (oldest)
// When the live file reaches `maxBytes` it is rotated: .1→.2 … and the live file
// becomes .1. So disk usage is bounded by (keepFiles + 1) × maxBytes. Every process
// start writes a "===== RaspiCast session started" marker, so the boot before a
// crash-reboot is easy to find.
//
// Persisting can be switched off at runtime (Settings → About → Logs); the
// in-memory ring buffer (live log view, GET /logs) keeps running either way.
// Each ring line carries a sequence number so the live view can poll "after N".
//
// Everything is best-effort: an unwritable dir silently falls back to ring-only,
// and nothing here ever throws — logging must never take the app down.

import fs from 'node:fs';
import path from 'node:path';

const BASE = 'raspicast';
const LIVE = `${BASE}.log`;

export default class SessionLog {
  #dir;
  #fd = null; // fd of the live file (null = not writing)
  #enabled;
  #maxBytes;
  #keepFiles;
  #ring = [];
  #ringMax;
  #firstSeq = 1; // seq of #ring[0]
  #fileBytes = 0; // bytes in the live file
  #fileLines = 0; // lines in the live file
  #oldBytes = 0; // bytes in the rotated files
  #oldLines = 0; // lines in the rotated files
  #startedAt = new Date().toISOString();

  /**
   * @param {string} dir
   * @param {object} [opts]
   * @param {boolean} [opts.enabled=true]   persist to disk
   * @param {number}  [opts.maxBytes=5MB]   rotate the live file at this size
   * @param {number}  [opts.keepFiles=3]    rotated files to keep
   * @param {number}  [opts.ringMax=4000]   lines kept in memory
   */
  constructor(dir, opts = {}) {
    this.#dir = dir;
    this.#enabled = opts.enabled ?? true;
    this.#maxBytes = Math.max(64 * 1024, opts.maxBytes ?? 5 * 1024 * 1024);
    this.#keepFiles = Math.max(1, opts.keepFiles ?? 3);
    this.#ringMax = opts.ringMax ?? 4000;
    this.#scanExisting();
    if (this.#enabled) this.#open();
    this.#line(`===== RaspiCast session started ${this.#startedAt} (pid ${process.pid}) =====`);
  }

  // ---- disk -----------------------------------------------------------------

  #path(i) { return path.join(this.#dir, i === 0 ? LIVE : `${BASE}.${i}.log`); }

  // Count the bytes + lines already on disk (once, at startup) so the About page
  // can show "N lines stored". Chunked sync read: at most (keep+1) × maxBytes.
  #scanExisting() {
    this.#fileBytes = this.#fileLines = this.#oldBytes = this.#oldLines = 0;
    for (let i = 0; i <= this.#keepFiles; i += 1) {
      const { bytes, lines } = countFile(this.#path(i));
      if (i === 0) { this.#fileBytes = bytes; this.#fileLines = lines; }
      else { this.#oldBytes += bytes; this.#oldLines += lines; }
    }
  }

  // Plain synchronous appends on an fd (not a WriteStream): a line is in the page
  // cache the moment write() returns — nothing buffered in Node is lost if the
  // process dies — and rotation can't race a stream that hasn't opened yet.
  // Log volume is a few lines/second, so the sync cost is negligible.
  #open() {
    try {
      fs.mkdirSync(this.#dir, { recursive: true });
      this.#fd = fs.openSync(this.#path(0), 'a');
    } catch {
      this.#fd = null;
    }
  }

  #close() {
    if (this.#fd != null) { try { fs.closeSync(this.#fd); } catch { /* ignore */ } }
    this.#fd = null;
  }

  #rotate() {
    this.#close();
    try {
      try { fs.unlinkSync(this.#path(this.#keepFiles)); } catch { /* none yet */ }
      for (let i = this.#keepFiles - 1; i >= 0; i -= 1) {
        try { fs.renameSync(this.#path(i), this.#path(i + 1)); } catch { /* gap */ }
      }
    } catch { /* ignore */ }
    this.#scanExisting(); // cheap enough (rotation is rare) and always exact
    this.#fileBytes = 0;
    this.#fileLines = 0;
    if (this.#enabled) this.#open();
  }

  // ---- write ----------------------------------------------------------------

  #line(text) {
    this.#ring.push(text);
    if (this.#ring.length > this.#ringMax) { this.#ring.shift(); this.#firstSeq += 1; }
    if (this.#fd == null) return;
    try {
      fs.writeSync(this.#fd, text + '\n');
      this.#fileBytes += Buffer.byteLength(text) + 1;
      this.#fileLines += 1;
      if (this.#fileBytes >= this.#maxBytes) this.#rotate();
    } catch {
      this.#close(); // disk full / removed → ring only
    }
  }

  /** Record one line. A ms timestamp is prefixed so timings are reconstructable. */
  write(level, text) {
    this.#line(`${new Date().toISOString()} ${String(level).toUpperCase().padEnd(5)} ${text}`);
  }

  // ---- runtime control (Settings → About → Logs) ------------------------------

  setEnabled(on) {
    on = !!on;
    if (on === this.#enabled) return;
    if (on) {
      this.#enabled = true;
      this.#scanExisting();
      this.#open();
      this.#line(`===== persistent logging enabled ${new Date().toISOString()} =====`);
    } else {
      this.#line(`===== persistent logging disabled ${new Date().toISOString()} =====`);
      this.#enabled = false;
      this.#close();
    }
  }

  setMaxBytes(n) {
    this.#maxBytes = Math.max(64 * 1024, Number(n) || this.#maxBytes);
    if (this.#fd != null && this.#fileBytes >= this.#maxBytes) this.#rotate();
  }

  /** Delete every stored log file (incl. legacy session-*.log) and start fresh. */
  clear() {
    this.#close();
    for (const f of this.listSessions()) {
      try { fs.unlinkSync(path.join(this.#dir, f)); } catch { /* ignore */ }
    }
    this.#fileBytes = this.#fileLines = this.#oldBytes = this.#oldLines = 0;
    if (this.#enabled) this.#open();
    this.#line(`===== logs cleared ${new Date().toISOString()} =====`);
  }

  /** Disk usage + settings for the About page. */
  stats() {
    return {
      enabled: this.#enabled,
      writing: this.#fd != null,
      maxBytes: this.#maxBytes,
      keepFiles: this.#keepFiles,
      fileBytes: this.#fileBytes,
      lines: this.#fileLines + this.#oldLines,
      bytes: this.#fileBytes + this.#oldBytes,
      dir: this.#dir,
    };
  }

  // ---- read -------------------------------------------------------------------

  /** Most recent `n` lines from the ring buffer (default: all kept). */
  recent(n) {
    if (!n || n >= this.#ring.length) return this.#ring.slice();
    return this.#ring.slice(this.#ring.length - n);
  }

  /**
   * Ring lines with seq > `after` (at most `limit`, newest kept). Returns the seq
   * of the last line so the caller can poll incrementally.
   */
  since(after = 0, limit = 500) {
    const last = this.#firstSeq + this.#ring.length - 1;
    const from = Math.max(Number(after) + 1 || 0, this.#firstSeq, last - limit + 1);
    return { seq: last, lines: this.#ring.slice(from - this.#firstSeq) };
  }

  /** Absolute path of the live log file (or null if disk logging is off). */
  get file() { return this.#fd != null ? this.#path(0) : null; }

  /**
   * What "the current log file" download (Settings → About → Logs) contains,
   * oldest first: the live file, plus the previous chunk when the live one was
   * rotated only moments ago (so a fresh rotation doesn't hand out a near-empty
   * file). `files` is empty when nothing is on disk — then `ring` holds the
   * in-memory lines instead (persisting off / unwritable dir).
   * @param {number} [minBytes=256 KB] include raspicast.1.log below this size
   * @returns {{ files: string[], ring: string[] | null }}
   */
  exportSources(minBytes = 256 * 1024) {
    const size = (f) => { try { return fs.statSync(f).size; } catch { return -1; } };
    const live = this.#path(0);
    const liveSize = size(live);
    const files = [];
    if (liveSize >= 0 && liveSize < minBytes && size(this.#path(1)) > 0) files.push(this.#path(1));
    if (liveSize > 0) files.push(live);
    return files.length ? { files, ring: null } : { files: [], ring: this.#ring.slice() };
  }

  /** All log files in the dir (rotating set + legacy per-session files). */
  listSessions() {
    try {
      return fs.readdirSync(this.#dir)
        .filter((f) => (f.startsWith(`${BASE}.`) || f.startsWith('session-')) && f.endsWith('.log'))
        .sort();
    } catch { return []; }
  }

  /** Read a named log file's contents (basename only — no path traversal). */
  readSession(name) {
    if (!name || name.includes('/') || name.includes('..') || !name.endsWith('.log')) return null;
    try { return fs.readFileSync(path.join(this.#dir, name), 'utf8'); } catch { return null; }
  }

  close() { this.#close(); }
}

// Bytes + newline count of a file (0/0 if missing). Chunked so memory stays flat.
function countFile(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return { bytes: 0, lines: 0 }; }
  const buf = Buffer.allocUnsafe(1 << 20);
  let bytes = 0;
  let lines = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      bytes += n;
      const chunk = n === buf.length ? buf : buf.subarray(0, n);
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) lines += 1;
    }
  } catch { /* partial count is fine */ } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return { bytes, lines };
}
