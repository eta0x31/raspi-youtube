// ScreenShare — the Node-side WebRTC signaling relay for the "cast my Mac screen"
// app. It owns NO media; it only shuttles SDP/ICE between two browsers:
//
//   Mac sender page  --HTTP-->  Node (this)  --SSE-->  Pi kiosk (screenshare app)
//   Pi kiosk         --POST /signal-->  Node (this)  --HTTP(poll)-->  Mac sender
//
// The Mac opens the sender page the Bridge serves at /share, shares its screen
// (getDisplayMedia), and POSTs an SDP offer. We push it to the kiosk over the
// existing SSE channel (envelope `{channel:'screenshare', ...}`), the kiosk
// answers via POST /signal, and the Mac polls GET /share/answer to pick it up.
//
// Non-trickle: each side gathers ICE fully and sends ONE complete SDP, so there's
// no separate candidate channel — on a LAN host candidates are enough.

export default class ScreenShare {
  #bridge;
  #logger;
  // The current negotiation. `id` lets a new share supersede a stale one (the Mac
  // polls with the id it was given and gets told to restart if it changed).
  #session = null; // { id, offer, answer, createdAt }
  #seq = 0;

  constructor(bridge, logger = console) {
    this.#bridge = bridge;
    this.#logger = logger;

    // Kiosk -> Node: the screenshare receiver's answer (and any late signals).
    bridge.on('signal', (msg) => {
      if (!msg || msg.channel !== 'screenshare') return;
      this.#onKioskSignal(msg);
    });

    // If the kiosk page (re)connects, re-push a pending offer so a share that was
    // started while the kiosk was briefly away still gets picked up.
    bridge.on('connected', () => {
      if (this.#session && !this.#session.answer) this.#pushOfferToKiosk();
    });

    bridge.extend((app) => this.#routes(app));
  }

  #routes(app) {
    // Mac sender: submit an SDP offer, start a fresh negotiation.
    app.post('/share/offer', (req, res) => {
      const sdp = req.body?.sdp;
      if (!sdp || !sdp.type) return res.status(400).json({ ok: false, error: 'no sdp' });
      this.#seq += 1;
      const id = `s${this.#seq}`;
      // `mode` = 'movie' (max quality) | 'pc' (low latency); relayed to the kiosk so
      // it can tune the receiver's jitter buffer (playoutDelayHint). `flow` = does
      // the kiosk currently want the media flowing? The sender polls /share/control
      // and pauses its tracks when false, so the Pi only ever decodes ONE stream at
      // a time. Starts true; the kiosk sets it false when it backgrounds the app.
      const mode = req.body?.mode === 'pc' ? 'pc' : 'movie';
      this.#session = { id, offer: sdp, answer: null, flow: true, mode, createdAt: Date.now() };
      this.#logger.info?.(`[share] offer received (${id}); forwarding to kiosk`);
      this.#pushOfferToKiosk();
      res.json({ ok: true, id });
    });

    // Mac sender: poll for the kiosk's answer. Returns {answer} once ready. If the
    // session was replaced (a newer offer exists), tell the Mac to restart.
    app.get('/share/answer', (req, res) => {
      const id = req.query.id;
      const s = this.#session;
      if (!s || s.id !== id) return res.json({ ok: true, stale: true });
      if (!s.answer) return res.json({ ok: true, pending: true });
      res.json({ ok: true, answer: s.answer });
    });

    // Mac sender: explicit stop (user ended sharing). Clear the session and tell
    // the kiosk to drop the stream / leave the screenshare app.
    app.post('/share/stop', (_req, res) => {
      if (this.#session) this.#logger.info?.(`[share] stopped by sender (${this.#session.id})`);
      this.#session = null;
      this.#bridge.send({ channel: 'screenshare', kind: 'stop' });
      res.json({ ok: true });
    });

    // Mac sender: poll whether the kiosk wants media flowing right now. The sender
    // sets its track.enabled to this, so backgrounding screen share on the TV
    // stops the Pi decoding it (freeing the HW decoder for YouTube).
    app.get('/share/control', (req, res) => {
      const s = this.#session;
      if (!s || s.id !== req.query.id) return res.json({ ok: true, stale: true });
      res.json({ ok: true, flow: s.flow !== false });
    });

    // Lightweight status for the sender UI (is a receiver page connected at all?).
    app.get('/share/status', (_req, res) => {
      res.json({ ok: true, receiverConnected: this.#bridge.connected, active: !!this.#session?.answer });
    });
  }

  #pushOfferToKiosk() {
    const s = this.#session;
    if (!s) return;
    const ok = this.#bridge.send({ channel: 'screenshare', kind: 'offer', id: s.id, sdp: s.offer, mode: s.mode });
    if (!ok) this.#logger.warn?.('[share] no kiosk page connected to receive the offer');
  }

  #onKioskSignal(msg) {
    if (msg.kind === 'answer') {
      const s = this.#session;
      if (!s || s.id !== msg.id) {
        this.#logger.warn?.(`[share] answer for unknown/stale session ${msg.id}`);
        return;
      }
      s.answer = msg.sdp;
      this.#logger.info?.(`[share] answer received from kiosk (${s.id})`);
    } else if (msg.kind === 'flow') {
      // The kiosk foregrounded (on=true) or backgrounded (on=false) the app.
      if (this.#session && this.#session.id === msg.id) this.#session.flow = !!msg.on;
    } else if (msg.kind === 'bye') {
      // Kiosk tore down the connection (left the app, error). Drop the session so
      // the Mac stops polling and can re-offer.
      this.#session = null;
    }
  }
}
