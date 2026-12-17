// System API — the data behind Settings → About (system load, peaks, uptime,
// live logs, log persistence) plus the cast-name rename and the log-tag marker.
// All routes live under /api/system, which the Bridge's access gate protects for
// non-local clients (the kiosk on localhost always passes).
//
//   GET  /api/system/stats          load/memory/temp now + session peaks, uptime,
//                                   log-file stats, cast name
//   GET  /api/system/logs?after=N   ring-buffer lines with seq > N (live log view)
//   GET  /api/system/logs/download  the current log file as a .txt attachment
//   POST /api/system/logging        { enabled?, maxMB? }  persist on/off, file size cap
//   POST /api/system/logging/clear  delete all stored log files
//   POST /api/system/tag            { tag }  write a "LOG TAG #NN" marker line
//   POST /api/system/name           { name } rename the cast target (restarts DIAL/Lounge)

import fs from 'node:fs';
import path from 'node:path';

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

  // The current log file as a plain-text download (phone: Download / Share to
  // WhatsApp & co.). `.txt`, not `.log`: share targets and phones only accept
  // well-known file types. Streamed, since a file can be up to 20 MB.
  app.get('/api/system/logs/download', async (_req, res) => {
    const d = new Date(); // Pi local time — matches what the person sending it sees
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
    const { files, ring } = sessionLog.exportSources();
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="raspicast-log-${stamp}.txt"`,
      'Cache-Control': 'no-store',
    });
    res.write(`# RaspiCast ${version} · ${getName()} · exported ${new Date().toISOString()}\n` +
      `# ${monitor.summary()}\n`);
    if (ring) {
      res.write('# (saving logs to disk is off — in-memory log only)\n');
      res.end(ring.join('\n') + '\n');
    } else {
      try {
        for (const f of files) {
          await new Promise((resolve, reject) => {
            const s = fs.createReadStream(f);
            s.on('error', reject);
            s.on('end', resolve);
            s.pipe(res, { end: false });
          });
        }
      } catch (err) {
        res.write(`\n# (log export interrupted: ${err.message})\n`);
      }
      res.end();
    }
    log.info(`[system] log file exported (${files.length ? files.map((f) => path.basename(f)).join(' + ') : 'memory'})`);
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
