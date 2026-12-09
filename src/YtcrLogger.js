// YtcrLogger — the logger we hand to yt-cast-receiver so its Lounge/DIAL traffic
// (sender connect/disconnect, setPlaylist payloads, player resets, pairing, RPC
// errors) is captured in the persistent session log, not just journald.
//
// Why: yt-cast-receiver's DefaultLogger writes only to the console, so after a
// reboot (or on a Pi where journald is RAM-only) the exact handshake that caused
// a cast failure is gone. Teeing it into SessionLog makes it survivable — that's
// how the "first cast always fails" bug was pinned to a blocking autoplay call.
//
// It implements the same interface the library uses (error/warn/info/debug +
// setLevel); we can't subclass the library's DefaultLogger because the package's
// `exports` field is a single string, which blocks deep imports of internal files.

import util from 'node:util';

const ORDER = ['none', 'error', 'warn', 'info', 'debug'];

// The per-second playback-state dumps are huge and relentless during playback.
// Keep them out of the ON-DISK log (SD-card friendly + readable) — the console /
// journald still gets everything at the configured level.
const DISK_NOISE = /Player state changed|^To: |Sending messages 'onStateChange'|Response received for sent messages 'onStateChange'/;

export default class YtcrLogger {
  #level = 'info';
  #sink;

  constructor(sessionLog) {
    this.#sink = sessionLog;
  }

  setLevel(value) {
    this.#level = value || 'info';
  }

  #enabled(target) {
    return ORDER.indexOf(target) <= ORDER.indexOf(this.#level);
  }

  #format(msg) {
    return msg
      .map((m) =>
        typeof m === 'string'
          ? m
          : m instanceof Error
            ? m.stack || `${m.name}: ${m.message}`
            : util.inspect(m, { depth: null, colors: false })
      )
      .join(' ');
  }

  #emit(level, msg, consoleFn) {
    if (!this.#enabled(level)) return;
    const text = this.#format(msg);
    consoleFn(text);
    if (level === 'debug' && DISK_NOISE.test(text)) return; // keep the disk log lean
    try { this.#sink?.write?.(level, `[ytcr] ${text}`); } catch { /* never throw */ }
  }

  error(...msg) { this.#emit('error', msg, (t) => console.error(t)); }
  warn(...msg) { this.#emit('warn', msg, (t) => console.warn(t)); }
  info(...msg) { this.#emit('info', msg, (t) => console.log(t)); }
  debug(...msg) { this.#emit('debug', msg, (t) => console.log(t)); }
}
