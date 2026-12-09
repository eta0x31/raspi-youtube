// System API — the data behind Settings → About (system load, peaks, uptime,
// live logs, log persistence) plus the cast-name rename and the log-tag marker.
// All routes live under /api/system, which the Bridge's access gate protects for
// non-local clients (the kiosk on localhost always passes).
//
//   GET  /api/system/stats          load/memory/temp now + session peaks, uptime,
//                                   log-file stats, cast name
//   GET  /api/system/logs?after=N   ring-buffer lines with seq > N (live log view)
//   POST /api/system/logging        { enabled?, maxMB? }  persist on/off, file size cap
//   POST /api/system/logging/clear  delete all stored log files
//   POST /api/system/tag            { tag }  write a "LOG TAG #NN" marker line
//   POST /api/system/name           { name } rename the cast target (restarts DIAL/Lounge)

export const LOG_SIZE_OPTIONS_MB = [1, 2, 5, 10, 20];

/** Clean a user-supplied cast name; '' means "use the default". */
export function sanitizeName(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f<>&"']/g, '') // control chars + XML-significant (DIAL/ECP XML)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
}

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {import('./SystemMonitor.js').default} deps.monitor
 * @param {import('./AudioMonitor.js').default} [deps.audio]  sound-card + player volume state
 * @param {import('./SessionLog.js').default} deps.sessionLog
 * @param {import('./SettingsStore.js').default} deps.store   persisted system prefs
 * @param {() => string} deps.getName
 * @param {(name: string) => Promise<string>} deps.rename      returns the applied name
 * @param {string} deps.version
 * @param {object} deps.log
 */
export function registerSystemRoutes(app, { monitor, audio, sessionLog, store, getName, rename, version, log }) {
  const stats = () => ({
    name: getName(),
    version,
    ...monitor.snapshot(),
    log: sessionLog.stats(),
    logSizeOptionsMB: LOG_SIZE_OPTIONS_MB,
  });

  app.get('/api/system/stats', (_req, res) => res.json(stats()));

  app.get('/api/system/logs', (req, res) => {
    const limit = Math.min(2000, Number(req.query.limit) || 400);
    res.json(sessionLog.since(Number(req.query.after) || 0, limit));
  });

  app.post('/api/system/logging', (req, res) => {
    const { enabled, maxMB } = req.body || {};
    const prefs = { ...store.get() };
    if (typeof enabled === 'boolean') {
      sessionLog.setEnabled(enabled);
      prefs.logPersist = enabled;
      log.info(`[system] persistent logging ${enabled ? 'enabled' : 'disabled'}`);
    }
    if (LOG_SIZE_OPTIONS_MB.includes(Number(maxMB))) {
      sessionLog.setMaxBytes(Number(maxMB) * 1024 * 1024);
      prefs.logMaxMB = Number(maxMB);
      log.info(`[system] log file size limit ${maxMB} MB`);
    }
    store.replace(prefs);
    res.json(stats());
  });

  app.post('/api/system/logging/clear', (_req, res) => {
    sessionLog.clear();
    log.info('[system] stored logs cleared');
    res.json(stats());
  });

  app.post('/api/system/tag', (req, res) => {
    const tag = String(req.body?.tag ?? '').replace(/\D/g, '').slice(0, 4);
    if (!tag) return res.status(400).json({ ok: false, error: 'tag required' });
    const at = new Date().toISOString();
    // Distinctive and grep-able: `grep -n "LOG TAG #42" logs/raspicast*.log`.
    let audioState = '';
    try { audioState = audio ? ` · ${audio.summary()}` : ''; } catch { /* diagnostics only */ }
    log.warn(`########## LOG TAG #${tag} ########## (${monitor.summary()}${audioState})`);
    res.json({ ok: true, tag, at, persisted: sessionLog.stats().writing });
  });

  app.post('/api/system/name', async (req, res) => {
    try {
      const name = await rename(sanitizeName(req.body?.name));
      res.json({ ok: true, name });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
}
