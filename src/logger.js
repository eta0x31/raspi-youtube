// Minimal leveled logger used by RaspiCast's own modules.
// (yt-cast-receiver has its own logger, configured separately via logLevel.)

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, none: 100 };

/**
 * @param {string} level  minimum level printed to the console
 * @param {{ write?: (level: string, text: string) => void }} [sink]  optional
 *   persistent sink (SessionLog). Receives EVERY line at/above `debug`,
 *   independent of the console threshold, so the on-disk log is complete even
 *   when the console is quiet (helps post-mortem diagnosis of rare bugs).
 */
export function createLogger(level = 'info', sink = null) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const ts = () => new Date().toISOString().slice(11, 19);
  const stringify = (args) =>
    args.map((a) => (typeof a === 'string' ? a : (a?.stack || a?.message || safeJson(a)))).join(' ');
  const make =
    (name, fn, tag) =>
    (...args) => {
      if (LEVELS[name] >= threshold) fn(`${ts()} ${tag}`, ...args);
      // Always persist (debug and up) so the session log is the complete record.
      try { sink?.write?.(name, stringify(args)); } catch { /* logging must never throw */ }
    };
  return {
    debug: make('debug', console.log, '·'),
    info: make('info', console.log, 'i'),
    warn: make('warn', console.warn, '!'),
    error: make('error', console.error, '✗'),
  };
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}

export default createLogger;
