// Bridge — the thin link between the Node Lounge receiver and the browser player.
//
// Serves the player page and carries two streams of messages, no WebSocket lib:
//   - commands  Node -> browser   via Server-Sent Events  (GET /events)
//   - state     browser -> Node   via HTTP POST            (POST /state)
//
// One browser page is expected at a time (the fullscreen player). If it
// reconnects (reload), the newest SSE connection wins.

import express from 'express';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { dataPath } from './paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default class Bridge extends EventEmitter {
  #port;
  #logger;
  #app;
  #server = null;
  #httpsServer = null; // optional TLS listener for the Mac screen-share sender
  #httpsPort = null; // set once the TLS listener is up (null = no Screen Cast over the LAN)
  #sse = null; // the current SSE response (the browser)
  #keepAlive = null;
  #debugProvider = null;
  #deviceProvider = null;
  #settingsStore = null;
  #backgrounds = null;
  #wifi = null;
  #logStore = null;
  #access = null;

  constructor(port, logger = console) {
    super();
    this.#port = port;
    this.#logger = logger;
    this.#app = express();
    this.#app.use(express.json({ limit: '256kb' }));
    this.#routes();
  }

  get connected() {
    return this.#sse !== null;
  }

  #routes() {
    const app = this.#app;

    // --- access gate (6-digit code) -----------------------------------------
    // Protects the web-facing pages (mobile Settings + Screen share) and their
    // data APIs from the rest of the LAN. The kiosk (localhost) is always trusted.
    // A valid `?code=` sets a cookie and redirects to the clean URL (so the code
    // isn't left in history); after that the cookie carries the session. Runs
    // BEFORE the static middleware so /share/* assets are gated too.
    app.use((req, res, next) => this.#gate(req, res, next));

    // Web hub (choose Settings or Screen share) + the mobile Settings page. Both
    // served via routes (not static files) so the access gate matches the exact path.
    app.get('/go', (_req, res) => res.type('html').send(this.#page('go.html')));
    app.get('/config', (_req, res) => res.type('html').send(this.#page('config.html')));
    // Phone remote (D-pad, OK, Back, media, colours, text) — see src/Remote.js.
    app.get('/remote', (_req, res) => res.type('html').send(this.#page('remote.html')));

    // Screen Cast hand-off: the hub, Remote and Settings run over plain HTTP, but
    // the sender page needs HTTPS (getDisplayMedia). /share over HTTP shows a notice
    // about the self-signed certificate; its "Open Screen Cast" button lands here
    // (already past the gate), and we switch to the HTTPS listener. The code rides
    // along because the HTTPS origin may not have the cookie yet. Only hosts we know
    // are ours are echoed back; anything else falls back to the device's IP.
    const httpsUrl = (req, page) => {
      const device = this.#deviceProvider?.() ?? {};
      const known = [device.ip, device.mdns, 'localhost', '127.0.0.1'].filter(Boolean);
      const host = known.includes(req.hostname) ? req.hostname : device.ip || req.hostname;
      const code = this.#access?.code;
      const query = code ? `?code=${encodeURIComponent(code)}` : '';
      return `https://${host}:${this.#httpsPort}${page}${query}`;
    };
    app.get('/share/open', (req, res) =>
      res.redirect(this.#httpsPort ? httpsUrl(req, '/share') : '/share'));
    // Same hand-off for Settings: sharing the log file to WhatsApp & co. (Web Share
    // API) also needs a secure context. Returned as JSON instead of a redirect so the
    // page navigates to the HTTPS address DIRECTLY: browsers (iOS Safari in
    // particular) don't reliably resume a cross-origin redirect after the user
    // accepts the certificate warning. Gated like the rest of /config.
    app.get('/config/secure-url', (req, res) =>
      res.json({ url: this.#httpsPort ? `${httpsUrl(req, '/config')}#about` : null }));

    // The player UI (fullscreen YouTube IFrame player).
    app.use('/', express.static(path.join(__dirname, '..', 'public')));

    // Server -> browser command channel.
    app.get('/events', (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write('retry: 1000\n\n');
      this.#sse = res;
      this.#logger.info?.('[bridge] player page connected (SSE)');
      this.emit('connected');
      req.on('close', () => {
        if (this.#sse === res) {
          this.#sse = null;
          this.#logger.warn?.('[bridge] player page disconnected');
          this.emit('disconnected');
        }
      });
    });

    // Browser -> server player state (position/duration/volume/playerState).
    app.post('/state', (req, res) => {
      this.emit('state', req.body || {});
      res.sendStatus(204);
    });

    // Browser -> server transport commands from the custom player UI
    // (play/pause, seek, next/previous, volume). Routed through the receiver's
    // Player so the phone's timeline/queue stay in sync. Listeners handle it.
    app.post('/command', (req, res) => {
      this.emit('command', req.body || {});
      res.sendStatus(204);
    });

    // Browser -> server WebRTC signaling (the kiosk's screenshare receiver POSTs
    // its answer / ICE back here). Mirrors the /command pattern: listeners (the
    // ScreenShare relay) handle it. Kept generic so other apps can reuse it.
    app.post('/signal', (req, res) => {
      this.emit('signal', req.body || {});
      res.sendStatus(204);
    });

    // Browser -> server console relay. Always visible (not debug) so errors from
    // the YouTube IFrame (embedding disabled, DRM, region-block) are never lost.
    app.post('/log', (req, res) => {
      const msg = req.body?.msg ?? req.body;
      const isError = typeof msg === 'string' && msg.startsWith('player error');
      this.#logger[isError ? 'warn' : 'info']?.(`[browser] ${msg}`);
      // A *fatal* player error (video can't be embedded/played) — tell the
      // receiver so it can end the session cleanly and the phone gets feedback,
      // instead of the browser stalling silently. Non-fatal 'player error' lines
      // (diagnostics) only log.
      if (typeof msg === 'string' && msg.startsWith('player error (fatal)')) {
        this.emit('playerError', msg);
      }
      res.sendStatus(204);
    });

    // Home-screen device/network info (name, IP, Wi-Fi vs LAN, mDNS name). The
    // access `code` is included ONLY for the local kiosk — the home screen needs it
    // to render the QR cards — and never leaked to other LAN clients.
    app.get('/device', (req, res) => {
      // httpPort/httpsPort let the web pages switch between the plain-HTTP pages
      // and the HTTPS Screen Cast page (httpsPort is null when there is no cert).
      const info = { ...(this.#deviceProvider?.() ?? {}), httpPort: this.#port, httpsPort: this.#httpsPort };
      if (!this.#isLocal(req)) delete info.code;
      res.json(info);
    });

    // UI settings (accent palette, clock format, background). The page reads on
    // load and writes the full object on any change.
    app.get('/settings', (_req, res) => {
      res.json(this.#settingsStore?.get() ?? {});
    });
    app.post('/settings', (req, res) => {
      if (!this.#settingsStore) return res.sendStatus(503);
      const saved = this.#settingsStore.replace(req.body || {});
      // Push the new settings to the kiosk so the TV applies them LIVE (accent,
      // clock format, background) — e.g. when changed from the mobile page.
      this.send({ type: 'settings', settings: saved });
      res.json(saved);
    });

    // ---- home-screen background (see src/Backgrounds.js) -------------------
    // The next photo/video for the kiosk; null when there is none (offline,
    // nothing found) — the home screen then stays plain.
    app.get('/api/background/next', async (req, res) => {
      try {
        res.json((await this.#backgrounds?.next(String(req.query.mode), String(req.query.category))) ?? null);
      } catch (err) {
        this.#logger.warn?.(`[bridge] background failed: ${err.message}`);
        res.json(null);
      }
    });
    // The viewer skipped an item, or the kiosk could not show it: never again.
    app.post('/api/background/reject', (req, res) => {
      this.#backgrounds?.reject(req.body?.id);
      res.sendStatus(204);
    });

    // ---- Wi-Fi management (Settings → Wi-Fi) --------------------------------
    // Reading the link is unprivileged; the scan/connect go through a root helper
    // (see src/wifi.js). All tolerate wifi being unavailable (dev box) gracefully.

    // Visible networks (strongest first). Triggers a rescan server-side.
    app.get('/api/wifi/scan', async (_req, res) => {
      if (!this.#wifi) return res.json({ ok: false, networks: [] });
      try {
        res.json({ ok: true, networks: await this.#wifi.scanNetworks() });
      } catch (err) {
        this.#logger.warn?.(`[bridge] wifi scan failed: ${err.message}`);
        res.json({ ok: false, networks: [], error: err.message });
      }
    });

    // Current link + the outcome of the most recent connect attempt (polled by
    // the UI while a connection is coming up).
    app.get('/api/wifi/status', async (_req, res) => {
      if (!this.#wifi) return res.json({ connected: false });
      try {
        const [status, lastConnect] = await Promise.all([
          this.#wifi.currentStatus(),
          this.#wifi.connectStatus(),
        ]);
        res.json({ ...status, lastConnect });
      } catch (err) {
        res.json({ connected: false, error: err.message });
      }
    });

    // Start associating with { ssid, password }. Returns immediately; the UI then
    // polls /api/wifi/status for connecting → connected | failed.
    app.post('/api/wifi/connect', async (req, res) => {
      if (!this.#wifi) return res.status(503).json({ ok: false, error: 'unavailable' });
      const { ssid, password } = req.body || {};
      try {
        res.json(await this.#wifi.connect(ssid, password || ''));
      } catch (err) {
        res.json({ ok: false, error: err.message });
      }
    });

    // Forget a saved network.
    app.post('/api/wifi/forget', async (req, res) => {
      if (!this.#wifi) return res.status(503).json({ ok: false, error: 'unavailable' });
      try {
        res.json(await this.#wifi.forget((req.body || {}).ssid));
      } catch (err) {
        res.json({ ok: false, error: err.message });
      }
    });

    // Forget ALL saved networks (reset). Disconnects the device.
    app.post('/api/wifi/forget-all', async (_req, res) => {
      if (!this.#wifi) return res.status(503).json({ ok: false, error: 'unavailable' });
      try {
        res.json(await this.#wifi.forgetAll());
      } catch (err) {
        res.json({ ok: false, error: err.message });
      }
    });

    // Debug snapshot: player internals + bridge connection, for the sender loop.
    app.get('/debug', (_req, res) => {
      res.json({ connected: this.connected, player: this.#debugProvider?.() ?? null });
    });

    // ---- session logs (diagnose rare/intermittent bugs after the fact) -------
    // GET /logs            -> the current session's in-memory ring buffer (plain
    //                         text, newest last). `?n=500` limits the line count.
    // GET /logs/sessions   -> JSON list of past+current session file names.
    // GET /logs/file?name= -> the full contents of one named session file (the
    //                         previous boot's file is the one to read after a crash).
    app.get('/logs', (req, res) => {
      if (!this.#logStore) return res.type('text').send('(no session log available)\n');
      const n = Number(req.query.n) || 0;
      res.type('text').send(this.#logStore.recent(n).join('\n') + '\n');
    });
    app.get('/logs/sessions', (_req, res) => {
      res.json({ current: this.#logStore?.file || null, sessions: this.#logStore?.listSessions() ?? [] });
    });
    app.get('/logs/file', (req, res) => {
      const body = this.#logStore?.readSession(req.query.name);
      if (body == null) return res.status(404).type('text').send('not found\n');
      res.type('text').send(body);
    });
  }

  /** Function returning { name, ip, iface } for the home screen. */
  setDeviceProvider(fn) {
    this.#deviceProvider = fn;
  }

  /** Register the UI settings store (get()/replace()). */
  setSettingsStore(store) {
    this.#settingsStore = store;
  }

  /** Register the Wi-Fi controller (scanNetworks/currentStatus/connect/…). */
  setWifi(wifi) {
    this.#wifi = wifi;
  }

  /** Register the home-screen background service (src/Backgrounds.js). */
  setBackgrounds(backgrounds) {
    this.#backgrounds = backgrounds;
  }

  /** Push the current device/network info to the page (if connected). */
  pushDevice() {
    const info = this.#deviceProvider?.();
    if (info) this.send({ type: 'device', ...info });
  }

  /** Register a function returning the player's current debug snapshot. */
  setDebugProvider(fn) {
    this.#debugProvider = fn;
  }

  /** Register the persistent session log (served at /logs). */
  setLogStore(store) {
    this.#logStore = store;
  }

  /** Register the access-code store (gates the web-facing pages). */
  setAccessStore(store) {
    this.#access = store;
  }

  // --- access gate helpers ---------------------------------------------------

  // Path prefixes that require the 6-digit code from non-local clients. The kiosk
  // (localhost) bypasses all of this. `/share` covers the sender page + its WebRTC
  // signaling APIs; `/config`+`/settings`+`/api/wifi`+`/api/system` the mobile
  // settings (About/logs/rename); `/api/background` is for the kiosk only; `/logs`
  // is diagnostic and not for the whole LAN.
  #protectedPath(p) {
    return ['/go', '/config', '/share', '/settings', '/remote', '/api/wifi', '/api/remote', '/api/voice', '/api/system', '/api/update', '/api/background', '/logs'].some(
      (base) => p === base || p.startsWith(`${base}/`)
    );
  }

  #isLocal(req) {
    const ip = req.socket?.remoteAddress || req.ip || '';
    return ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1';
  }

  #cookieCode(req) {
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
      const [k, v] = part.split('=');
      if (k && k.trim() === 'rc_access') return decodeURIComponent((v || '').trim());
    }
    return null;
  }

  #gate(req, res, next) {
    if (!this.#access || !this.#protectedPath(req.path) || this.#isLocal(req)) return next();
    // Auto-login via URL: ?code=NNNNNN → set the cookie, redirect to the clean URL.
    if (this.#access.validate(req.query.code)) {
      res.setHeader('Set-Cookie', `rc_access=${req.query.code}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`);
      return res.redirect(req.path);
    }
    if (this.#access.validate(this.#cookieCode(req))) return next();
    // Not authorized: an HTML page gets the code-entry screen; anything else 401s.
    if ((req.headers.accept || '').includes('text/html')) {
      return res.status(401).type('html').send(this.#page('gate.html'));
    }
    return res.status(401).json({ ok: false, error: 'code required' });
  }

  // Read a server-rendered page template from src/pages (kept out of public/ so it
  // can't be fetched ungated as a static file).
  #page(name) {
    try {
      return fs.readFileSync(path.join(__dirname, 'pages', name), 'utf8');
    } catch {
      return '<!doctype html><title>RaspiCast</title><p>Page unavailable.</p>';
    }
  }

  /**
   * Let a feature attach its own Express routes (e.g. the screenshare sender
   * endpoints). Called with the Express app. These register AFTER the static
   * '/' middleware, which only handles GET/HEAD of existing files and otherwise
   * calls next(), so POST routes and unknown GET paths fall through to here.
   */
  extend(fn) {
    fn(this.#app);
  }

  /** Push a command to the browser. Returns false if no page is connected. */
  send(command) {
    if (!this.#sse) {
      this.#logger.warn?.(`[bridge] no player page for command: ${command.type}`);
      return false;
    }
    this.#sse.write(`data: ${JSON.stringify(command)}\n\n`);
    return true;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.#server = http.createServer(this.#app);
      this.#server.on('error', reject);
      this.#server.listen(this.#port, () => {
        // Keep SSE connections alive through proxies/idle.
        this.#keepAlive = setInterval(() => {
          if (this.#sse) this.#sse.write(': ping\n\n');
        }, 15000);
        this.#logger.info?.(`[bridge] serving player on http://localhost:${this.#port}`);
        this.#maybeStartHttps();
        resolve();
      });
    });
  }

  // The screen-share SENDER page calls getDisplayMedia, which the browser only
  // allows in a secure context. The kiosk reaches us over http://localhost (already
  // secure), but a computer reaches us over the LAN IP — so serve the SAME app over
  // HTTPS too, using a self-signed cert if one is present. Everything else on the
  // web (hub, Remote, Settings) stays on plain HTTP, so only Screen Cast meets the
  // certificate warning. A publicly trusted cert is not an option: CAs don't issue
  // them for private IPs or .local names. Without a cert we skip HTTPS: YouTube
  // casting and the web pages are unaffected; only Screen Cast over the LAN needs
  // it. Cert paths are overridable; defaults sit in <data dir>/.certs/.
  #maybeStartHttps() {
    const certPath = process.env.SHARE_CERT || dataPath('.certs', 'cert.pem');
    const keyPath = process.env.SHARE_KEY || dataPath('.certs', 'key.pem');
    const httpsPort = Number(process.env.SHARE_HTTPS_PORT) || 8443;
    let cert, key;
    try {
      cert = fs.readFileSync(certPath);
      key = fs.readFileSync(keyPath);
    } catch {
      this.#logger.info?.(
        `[bridge] no TLS cert at ${certPath} — screen share over the LAN is disabled ` +
        `(run deploy/make-cert.sh). YouTube casting is unaffected.`
      );
      return;
    }
    try {
      this.#httpsServer = https.createServer({ cert, key }, this.#app);
      this.#httpsServer.on('error', (err) => this.#logger.warn?.(`[bridge] https: ${err.message}`));
      this.#httpsServer.listen(httpsPort, () => {
        this.#httpsPort = httpsPort;
        this.#logger.info?.(`[bridge] screen-share sender on https://<lan-ip>:${httpsPort}/share`);
      });
    } catch (err) {
      this.#logger.warn?.(`[bridge] could not start https: ${err.message}`);
    }
  }

  async stop() {
    if (this.#keepAlive) clearInterval(this.#keepAlive);
    if (this.#sse) {
      try {
        this.#sse.end();
      } catch {
        /* ignore */
      }
      this.#sse = null;
    }
    if (this.#server) {
      await new Promise((r) => this.#server.close(r));
      this.#server = null;
    }
    if (this.#httpsServer) {
      await new Promise((r) => this.#httpsServer.close(r));
      this.#httpsServer = null;
      this.#httpsPort = null;
    }
  }
}
