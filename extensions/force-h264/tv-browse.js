// RaspiCast "Browse" app — runs inside the youtube.com/tv (leanback) iframe that
// public/apps/tvbrowse.js embeds. The TV UI is used ONLY to find a video; playback
// is handed back to RaspiCast's own player (ad-skip, SponsorBlock, custom UI).
//
//  1. Pretend to be a TV (navigator.userAgent), so YouTube serves the leanback app.
//  2. Never play media here: the Pi has one H.264 decoder and the RaspiCast player
//     needs it. Leanback's previews/player are silenced.
//  3. When the user picks a video (leanback routes to `#/watch?v=<id>`), post the id
//     to the RaspiCast page and step back to the screen they picked it from.
//  4. Forward the coloured remote buttons (app switching) to the RaspiCast page —
//     key events go to the focused iframe, not to the manager's window listener.
//  5. Leanback's "Exit YouTube" calls window.close(); report it so we go home.
//  7. Personalised recommendations for the RaspiCast player: on request, return the
//     signed-in account's HOME feed (/youtubei/v1/browse FEwhat_to_watch) plus the
//     /next autoplay pick + related shelf for the current video (src/Recommendations.js).
//  8. NATIVE FALLBACK: videos whose uploader disabled embedding (IFrame error
//     101/150) can't play in the RaspiCast player, but leanback is a first-party
//     YouTube client and plays them. On request ('nativePlay') leanback plays the
//     video itself; we report its <video> state back and take pause/seek/volume/stop
//     commands, so to the receiver (and the phone) it looks like a normal session.
//  9. NATIVE-ONLY MODE (Settings › Player, sent as 'config'): leanback is the
//     player for everything. Besides (8), a video leanback opens ITSELF — a tile
//     picked in Browse, or a cast from a phone linked with "Link with TV code"
//     (leanback's own Lounge session) — plays right here instead of being handed
//     to RaspiCast. We only report 'ownPlay' / 'ownEnd' so the page can bring this
//     frame to the front and take it away again; leanback (and its Lounge session
//     with the phone) does everything else.
//
// MAIN world + document_start (see manifest), and only when embedded: opening
// youtube.com/tv as a top-level page is left untouched.
(() => {
  if (window.top === window) return;
  if (!/^\/tv\/?$/.test(location.pathname)) return;

  // A CURRENT Samsung TV. With an old one (Tizen 6.5 / Chromium 85) leanback shows
  // a "This device no longer fully supports YouTube" banner. Keep in sync with
  // tv-rules.json (the request header).
  const TV_UA =
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 8.0) AppleWebKit/537.36 (KHTML, like Gecko) 108.0.5359.1/8.0 TV Safari/537.36';
  try {
    Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => TV_UA, configurable: true });
  } catch {}

  const post = (msg) => {
    try { window.parent.postMessage({ source: 'raspicast-tv', ...msg }, '*'); } catch {}
  };

  // (2) No playback in the browse UI — except a native-fallback video (8) and,
  // in native-only mode, leanback's own watch page (9).
  // `native` = { videoId, allowPlay, want:{vol,muted}, seenWatch, ended, stopping }
  let native = null;
  let mode = 'embed'; // Settings › Player ('embed' | 'native'), from the page (9)
  let ownId = null; // (9) the video leanback is playing on its own
  let ownIgnore = null; // (9) a watch page left over from a stopped (8) session
  let lastBlocked = 0; // when play() was last refused
  const mutedByUs = new WeakSet(); // media elements we muted while refusing play()
  const ownWatchOpen = () => {
    if (mode !== 'native' || native) return false;
    const id = watchId();
    return !!id && id !== ownIgnore;
  };
  // (12) Startup / buffering probe for videos leanback plays itself (8, 9).
  // "The first video takes ~40 s to start" can't be seen from the receiver: it
  // only knows the watch page opened. While a probe runs we log, relative to the
  // remote's OK press (or the watch page opening): every play() call and whether
  // we refused it, the <video> media events, the network timing of the player /
  // googlevideo requests, and a summary once playback really runs. After that,
  // every stall is logged with its duration (like the RaspiCast player does).
  const PROBE_MAX_MS = 90 * 1000; // give up on the startup phase after this
  const SLOW_REQ_MS = 1500; // requests slower than this are logged individually
  let probe = null; // { videoId, kind, t0, okAgo, started, waitingSince, plays, blocked, reqs, ... }
  let lastOkTs = 0; // the remote's last OK/Enter (the user's actual "open" press)
  window.addEventListener('keydown', (e) => {
    if (e.isTrusted && (e.key === 'Enter' || e.key === 'NumpadEnter' || e.keyCode === 13)) lastOkTs = Date.now();
  }, true);
  const probeLog = (msg) => post({ type: 'log', msg: `[startup] ${msg}` });
  const probeT = () => (probe ? `+${Date.now() - probe.t0}ms` : '');
  const vState = (v) => {
    if (!v) return 'no <video>';
    let buf = 0;
    try { if (v.buffered.length) buf = v.buffered.end(v.buffered.length - 1) - v.currentTime; } catch {}
    return `t=${v.currentTime.toFixed(1)}s rs=${v.readyState} ns=${v.networkState}`
      + ` buf=${buf.toFixed(1)}s${v.paused ? ' paused' : ''}${v.muted ? ' muted' : ''}`;
  };
  const shortUrl = (u) => {
    try {
      const x = new URL(u);
      if (/googlevideo\.com$/.test(x.hostname)) {
        const p = x.searchParams;
        return `${x.hostname.split('.')[0]} itag=${p.get('itag') || '?'} ${p.get('range') || p.get('rn') || ''}`.trim();
      }
      return x.hostname + x.pathname;
    } catch { return String(u).slice(0, 80); }
  };
  const isPlaybackReq = (u) => /googlevideo\.com\/|\/youtubei\/v1\/player|\/api\/stats\/|\/get_drm_license|\/youtubei\/v1\/next/.test(u);
  let reqObserver = null;
  try {
    reqObserver = new PerformanceObserver((list) => {
      if (!probe || probe.startupDone) return;
      for (const e of list.getEntries()) {
        if (!isPlaybackReq(e.name) || e.startTime + performance.timeOrigin < probe.t0) continue;
        const r = probe.reqs;
        r.n++;
        r.bytes += e.transferSize || 0;
        if (!r.first) r.first = Math.round(e.startTime + performance.timeOrigin - probe.t0);
        if (/googlevideo/.test(e.name) && !r.firstMedia) {
          r.firstMedia = Math.round(e.responseEnd + performance.timeOrigin - probe.t0);
        }
        if (e.duration > r.maxMs) { r.maxMs = Math.round(e.duration); r.maxName = shortUrl(e.name); }
        if (e.duration >= SLOW_REQ_MS || /\/player/.test(e.name)) {
          const at = Math.round(e.startTime + performance.timeOrigin - probe.t0);
          probeLog(`${probe.videoId} req ${shortUrl(e.name)} start +${at}ms took ${Math.round(e.duration)}ms`
            + `${e.responseStatus ? ` (${e.responseStatus})` : ''}`);
        }
      }
    });
    reqObserver.observe({ type: 'resource', buffered: false });
  } catch {}

  function probeStart(videoId, kind) {
    probeEnd('superseded');
    const now = Date.now();
    const okAgo = lastOkTs && now - lastOkTs < 5000 ? now - lastOkTs : null;
    probe = {
      videoId, kind, t0: okAgo != null ? lastOkTs : now, started: false, startupDone: false,
      waitingSince: 0, stalls: 0, stallMs: 0, plays: 0, blocked: 0, firstPlay: null,
      reqs: { n: 0, bytes: 0, first: null, firstMedia: null, maxMs: 0, maxName: '' },
      timer: null, lastTick: 0,
    };
    probeLog(`${videoId} watch page open (${kind}) ${okAgo != null ? `${okAgo}ms after OK` : 'no OK press seen'}`
      + `${lastBlocked && now - lastBlocked < 5000 ? ` · play() refused ${now - lastBlocked}ms before` : ''}`
      + ` · ${vState(videoEl())} · online=${navigator.onLine}`
      + `${navigator.connection ? ` downlink≈${navigator.connection.downlink}Mbit rtt≈${navigator.connection.rtt}ms` : ''}`);
    const p = probe;
    p.timer = setInterval(() => {
      if (probe !== p) { clearInterval(p.timer); return; }
      const age = Date.now() - p.t0;
      if (!p.startupDone && age > PROBE_MAX_MS) {
        probeLog(`${p.videoId} NOT playing after ${Math.round(age / 1000)}s · ${vState(videoEl())} · ${reqSummary(p)}`);
        p.startupDone = true;
      }
      // While starting up (or stalled), a heartbeat every 5 s shows where it hangs.
      if ((!p.startupDone || p.waitingSince) && Date.now() - p.lastTick >= 5000) {
        p.lastTick = Date.now();
        probeLog(`${p.videoId} ${probeT()} still ${p.started ? 'buffering' : 'starting'} · ${vState(videoEl())}`);
      }
    }, 1000);
  }
  function reqSummary(p) {
    const r = p.reqs;
    return `${r.n} playback req, ${Math.round(r.bytes / 1024)} KB, first req +${r.first ?? '-'}ms,`
      + ` first media done +${r.firstMedia ?? '-'}ms, slowest ${r.maxMs}ms (${r.maxName || '-'})`;
  }
  function probeEnd(why) {
    const p = probe;
    if (!p) return;
    clearInterval(p.timer);
    probe = null;
    if (!p.started) probeLog(`${p.videoId} ended before playing (${why}) after ${Date.now() - p.t0}ms · ${reqSummary(p)}`);
    else if (p.stalls) probeLog(`${p.videoId} session end (${why}): ${p.stalls} stall(s), ${Math.round(p.stallMs / 1000)}s total`);
  }
  // Media events don't bubble, but a capturing listener on the document sees them.
  for (const type of ['loadstart', 'emptied', 'loadedmetadata', 'loadeddata', 'canplay', 'play',
    'playing', 'waiting', 'stalled', 'pause', 'seeking', 'error', 'abort', 'ended']) {
    document.addEventListener(type, (e) => {
      const p = probe;
      const v = e.target;
      if (!p || !(v instanceof HTMLMediaElement) || v !== videoEl()) return;
      const now = Date.now();
      if (type === 'playing' && !p.started) {
        p.started = true;
        p.startupDone = true;
        probeLog(`${p.videoId} PLAYING ${probeT()} (first play() +${p.firstPlay ?? '-'}ms,`
          + ` ${p.plays} play() call(s), ${p.blocked} refused) · ${vState(v)} · ${reqSummary(p)}`);
        return;
      }
      if (p.started) { // after startup: only stalls
        if (type === 'waiting' && !p.waitingSince) {
          p.waitingSince = now;
          probeLog(`${p.videoId} buffering start · ${vState(v)}`);
        } else if ((type === 'playing' || type === 'pause' || type === 'seeking') && p.waitingSince) {
          const ms = now - p.waitingSince;
          p.waitingSince = 0;
          if (type !== 'seeking') { p.stalls++; p.stallMs += ms; }
          probeLog(`${p.videoId} buffering end after ${ms}ms (${type}) · ${vState(v)}`);
        } else if (type === 'error') {
          probeLog(`${p.videoId} media error ${v.error?.code ?? '?'} ${v.error?.message || ''}`);
        }
        return;
      }
      if (type === 'emptied' && !v.src && !v.currentSrc) return; // leanback resetting its shared <video>
      probeLog(`${p.videoId} ${probeT()} ${type}${type === 'error' ? ` ${v.error?.code ?? '?'} ${v.error?.message || ''}` : ''} · ${vState(v)}`);
    }, true);
  }

  const realPlay = HTMLMediaElement.prototype.play;
  const applyVolume = (v) => {
    if (!native) return;
    try {
      v.volume = Math.max(0, Math.min(1, (native.want.vol ?? 100) / 100));
      v.muted = !!native.want.muted;
    } catch {}
  };
  HTMLMediaElement.prototype.play = function play(...args) {
    if (probe && !probe.started) { // (12)
      probe.plays++;
      if (probe.firstPlay == null) probe.firstPlay = Date.now() - probe.t0;
      const allowed = (native && native.allowPlay) || ownWatchOpen();
      if (!allowed) probe.blocked++;
      probeLog(`${probe.videoId} ${probeT()} play() ${allowed ? 'allowed' : 'REFUSED'} · ${vState(this)}`);
    }
    if (native && native.allowPlay) {
      applyVolume(this); // the blocked previews left the shared <video> muted
      return realPlay.apply(this, args);
    }
    if (ownWatchOpen()) { // (9) leanback's own watch page: play, with sound
      if (mutedByUs.has(this)) { mutedByUs.delete(this); try { this.muted = false; } catch {} }
      return realPlay.apply(this, args);
    }
    try {
      if (!this.muted) { this.muted = true; mutedByUs.add(this); }
      this.pause();
    } catch {}
    lastBlocked = Date.now();
    return Promise.resolve();
  };

  // (8) No ads in a native-fallback video (same approach as TizenTube): strip the
  // ad slots from the player responses before leanback's player reads them.
  const realParse = JSON.parse;
  JSON.parse = function parse(...args) {
    const r = realParse.apply(this, args);
    try {
      if (r && typeof r === 'object') {
        if (r.adPlacements) r.adPlacements = [];
        if (r.adSlots) r.adSlots = [];
        if (r.playerAds) r.playerAds = [];
      }
    } catch {}
    return r;
  };

  // (3) Hand a picked video to RaspiCast.
  let lastPick = '';
  let lastPickTs = 0;
  function checkRoute() {
    if (native) { checkNativeRoute(); return; } // leanback is playing for us (8)
    if (mode === 'native') { checkOwnRoute(); return; } // leanback plays it itself (9)
    const m = location.hash.match(/^#\/watch\?(.*)$/);
    if (!m) return;
    const p = new URLSearchParams(m[1]);
    const videoId = p.get('v');
    if (!videoId) return;
    // Leanback can touch the hash twice for one pick; debounce identical ids.
    const now = Date.now();
    if (videoId === lastPick && now - lastPickTs < 2000) return;
    lastPick = videoId;
    lastPickTs = now;
    post({ type: 'pick', videoId, list: p.get('list') || null });
    leaveWatchPage();
  }

  // Close leanback's (silenced) watch screen so the user lands back where they
  // picked the video. Leanback's router ignores history.back() here (the watch
  // screen is an overlay closed by its BACK key handler), but it does accept a
  // synthetic Escape on the focused element. Wait for the overlay to take focus
  // first — pressing back before it opens would leave the browse screen instead.
  // (9) Native-only mode: leanback opened a watch page by itself (Browse pick or
  // a "Link with TV code" cast) → it plays here; the page brings the frame up.
  function checkOwnRoute() {
    const id = watchId();
    if (!id) {
      ownIgnore = null;
      if (ownId) {
        const was = ownId;
        ownId = null;
        try { videoEl()?.pause(); } catch {}
        probeEnd('watch page closed');
        post({ type: 'ownEnd', videoId: was });
      }
      return;
    }
    if (id === ownIgnore || id === ownId) return;
    ownId = id;
    probeStart(id, 'native mode');
    post({ type: 'ownPlay', videoId: id });
    // leanback may call play() a moment before it routes to #/watch — that call
    // was refused (paused + muted). Start it once the watch page is ours.
    setTimeout(() => {
      const v = videoEl();
      if (ownId !== id || !v || !v.paused || v.ended || Date.now() - lastBlocked > 3000) {
        if (probe?.videoId === id && !probe.started) {
          probeLog(`${id} ${probeT()} no restart needed (last refused play() ${lastBlocked ? `${Date.now() - lastBlocked}ms ago` : 'never'}) · ${vState(v)}`);
        }
        return;
      }
      if (mutedByUs.has(v)) { mutedByUs.delete(v); try { v.muted = false; } catch {} }
      if (probe?.videoId === id) probeLog(`${id} ${probeT()} restarting the play() refused ${Date.now() - lastBlocked}ms ago · ${vState(v)}`);
      realPlay.call(v).catch((err) => { if (probe?.videoId === id) probeLog(`${id} restart play() failed: ${err?.message || err}`); });
    }, 500);
  }

  // A newer native video supersedes any pending "leave the watch page" (8).
  let leaveGen = 0;
  function leaveWatchPage() {
    const gen = leaveGen;
    const watchFocused = () => !!document.querySelector('ytlr-watch-page.zylon-focus');
    const pressBack = () => {
      const t = document.activeElement || document.body;
      for (const type of ['keydown', 'keyup']) {
        t.dispatchEvent(new KeyboardEvent(type, {
          key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
          bubbles: true, cancelable: true, composed: true,
        }));
      }
    };
    const start = Date.now();
    const iv = setInterval(() => {
      if (gen !== leaveGen) { clearInterval(iv); return; }
      if (watchFocused()) {
        clearInterval(iv);
        pressBack();
      } else if (Date.now() - start > 4000) {
        clearInterval(iv); // never opened (or already closed) — nothing to do
      }
    }, 100);
  }

  // (3c) Open on Home, never on the profile picker. Leanback shows its "Who's
  // watching?" account selector (ytlr-account-selector, hash stays `#/`) after its
  // own BACK from the Home side menu and after long inactivity — and since the frame
  // is kept alive, the next time Browse was opened the user landed there instead of
  // on Home. The last-used account is the focused tile, and a synthetic Enter on the
  // focused element selects it (like the synthetic Escape in leaveWatchPage()).
  const pressKey = (key, code, keyCode) => {
    const t = document.activeElement || document.body;
    for (const type of ['keydown', 'keyup']) {
      t.dispatchEvent(new KeyboardEvent(type, {
        key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true,
      }));
    }
  };
  const accountSelectorUp = () => !!document.querySelector('ytlr-account-selector');
  async function dismissAccountSelector() {
    if (!accountSelectorUp()) return;
    // Wait until a profile tile actually holds focus, then select it.
    await waitFor(() => !!document.querySelector('ytlr-account-selector .zylon-focus'), 3000);
    if (!accountSelectorUp()) return;
    pressKey('Enter', 'Enter', 13);
    await waitFor(() => !accountSelectorUp(), 3000);
  }
  // A fresh open of Browse (home tile / notch — not the return from the player,
  // which goes back to the page the video was picked from) always starts on Home.
  const onHomeRoute = () => /^#?\/?(\?.*)?$/.test(location.hash);
  async function goHome() {
    if (!onHomeRoute()) {
      location.hash = '#/';
      await waitFor(onHomeRoute, 2000);
    }
    // Side menu still open from the last BACK → move focus into the Home content.
    if (document.querySelector('ytlr-guide-response .zylon-focus')) pressKey('ArrowRight', 'ArrowRight', 39);
  }

  // (8) Native fallback playback.
  // Leanback opens videos through its command resolver (the same internal hook
  // TizenTube uses): resolveCommand({watchEndpoint}) = what a tile press does.
  // A plain hash change does NOT open the watch page.
  function commandResolver() {
    const y = window._yttv;
    for (const k in y || {}) {
      try {
        const v = y[k];
        if (v && v.instance && typeof v.instance.resolveCommand === 'function') return v.instance;
      } catch {}
    }
    return null;
  }
  const videoEl = () => document.querySelector('video');
  // Leanback's player element exposes the IFrame-like API (seekTo, pauseVideo…);
  // prefer it over poking the <video> so leanback's own UI stays in sync.
  const ytPlayer = () => {
    const p = document.querySelector('.html5-video-player') || document.getElementById('movie_player');
    return p && typeof p.seekTo === 'function' ? p : null;
  };
  const watchId = () => {
    const m = location.hash.match(/^#\/watch\?(.*)$/);
    return m ? new URLSearchParams(m[1]).get('v') : null;
  };
  const YTS = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3 };

  async function nativePlay({ videoId, position, volume, muted }) {
    leaveGen++;
    if (native) nativeStop(true);
    if (ownId) { probeEnd('RaspiCast takes over'); post({ type: 'ownEnd', videoId: ownId }); ownId = null; } // (9) RaspiCast takes over
    probeStart(videoId, 'native fallback');
    native = {
      videoId, allowPlay: true, want: { vol: volume ?? 100, muted: !!muted },
      seenWatch: false, ended: false, stopping: false, started: false,
    };
    const n = native;
    lastPick = videoId; lastPickTs = Date.now(); // never hand this one back as a pick
    try {
      await dismissAccountSelector(); // "Who's watching?" would swallow the command
      const r = await (async () => {
        for (let i = 0; i < 40 && native === n; i++) { const x = commandResolver(); if (x) return x; await wait(250); }
        return null;
      })();
      if (native !== n) return; // superseded meanwhile
      if (!r) throw new Error('leanback not ready (no command resolver)');
      const ep = { videoId };
      if (position > 1) ep.startTimeSeconds = Math.floor(position);
      r.resolveCommand({ watchEndpoint: ep });
    } catch (err) {
      if (native === n) native = null;
      post({ type: 'nativeError', videoId, error: String(err?.message || err) });
    }
  }

  function nativeCtl({ action, position, level, muted }) {
    if (!native) return;
    const v = videoEl();
    const p = ytPlayer();
    try {
      if (action === 'pause') { p ? p.pauseVideo() : v?.pause(); }
      else if (action === 'resume') {
        if (native.ended) return;
        native.allowPlay = true;
        p ? p.playVideo() : v && realPlay.call(v).catch(() => {});
      } else if (action === 'seek' && typeof position === 'number') {
        p ? p.seekTo(position, true) : v && (v.currentTime = position);
      } else if (action === 'volume') {
        native.want = { vol: level, muted: !!muted };
        if (v) applyVolume(v);
      }
    } catch {}
  }

  // RaspiCast takes over again (next video, cast ended, error): silence leanback
  // and close its watch page. `quiet`: replaced by a new native video.
  function nativeStop(quiet = false) {
    const n = native;
    if (!n) return;
    n.stopping = true;
    native = null;
    if (probe?.videoId === n.videoId) probeEnd(quiet ? 'replaced' : 'stopped');
    // The watch page still shows this session's video until BACK closes it —
    // in native-only mode (9) that must not count as leanback playing on its own.
    ownIgnore = watchId() || n.videoId;
    try { const p = ytPlayer(); p ? p.pauseVideo() : videoEl()?.pause(); } catch {}
    try { videoEl()?.pause(); } catch {}
    if (quiet) return;
    // The watch page may need two BACKs (first one only hides leanback's controls).
    let tries = 0;
    const iv = setInterval(() => {
      if (native || !watchId() || ++tries > 4) { clearInterval(iv); return; }
      leaveWatchPage();
    }, 700);
    leaveWatchPage();
  }

  // Route changes while native: leaving the watch page = the user pressed BACK in
  // leanback (→ end the session); a different video = leanback's own autoplay
  // (→ count it as the end of ours; RaspiCast picks what plays next).
  function checkNativeRoute() {
    const n = native;
    if (!n || n.stopping) return;
    const id = watchId();
    if (id === n.videoId) { n.seenWatch = true; return; }
    if (!n.seenWatch) return; // still opening
    if (id) {
      if (!n.ended) { n.ended = true; n.allowPlay = false; reportNative(YTS.ENDED); }
      try { videoEl()?.pause(); } catch {}
      return;
    }
    native = null;
    try { videoEl()?.pause(); } catch {}
    post({ type: 'nativeClosed', videoId: n.videoId });
  }

  function reportNative(forceYts) {
    const n = native;
    if (!n) return;
    const v = videoEl();
    const onOurs = watchId() === n.videoId;
    let yts = YTS.UNSTARTED;
    let t = 0; let d = 0;
    if (v && onOurs) {
      t = v.currentTime || 0;
      d = Number.isFinite(v.duration) ? v.duration : 0;
      if (!n.started && !v.paused && v.readyState >= 3 && t > 0) n.started = true;
      if (v.ended) yts = YTS.ENDED;
      else if (!n.started) yts = YTS.BUFFERING;
      else if (v.paused) yts = YTS.PAUSED;
      else if (v.readyState < 3) yts = YTS.BUFFERING;
      else yts = YTS.PLAYING;
    }
    if (n.ended) yts = YTS.ENDED;
    if (forceYts != null) yts = forceYts;
    post({
      type: 'nativeState', videoId: n.videoId, yts, t, d,
      vol: v ? Math.round(v.volume * 100) : n.want.vol, muted: v ? v.muted : n.want.muted,
    });
  }

  // Report ~2x/s; end of video → stop leanback from playing its own up-next.
  setInterval(() => {
    const n = native;
    if (!n) {
      if (mode === 'native') checkOwnRoute(); // (9) also catches a missed route change
      return;
    }
    checkNativeRoute();
    if (native !== n) return;
    const v = videoEl();
    if (v && v.ended && !n.ended && watchId() === n.videoId) {
      n.ended = true;
      n.allowPlay = false;
    }
    reportNative();
  }, 500);

  // Messages from the RaspiCast page:
  //  - 'shown': the Browse app is visible again. If the watch overlay only opened
  //    while we were hidden (the player took over), close it now.
  //  - 'text' / 'backspace': typing from the phone remote (see (6)).
  //  - 'search': voice input, replaces the query (see (6)).
  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent || ev.data?.source !== 'raspicast') return;
    const { type } = ev.data;
    if (type === 'nativePlay' && /^[\w-]{11}$/.test(ev.data.videoId || '')) {
      nativePlay(ev.data);
    } else if (type === 'nativeCtl') {
      nativeCtl(ev.data);
    } else if (type === 'nativeStop') {
      nativeStop();
    } else if (type === 'config') {
      mode = ev.data.playerMode === 'native' ? 'native' : 'embed';
      if (mode !== 'native') ownId = null;
      const a = String(ev.data.accent || '').trim();
      if (/^#[0-9a-f]{3,8}$/i.test(a)) accent = a;
      reportScreen();
    } else if (type === 'ownPause') {
      // (9) Browse went to the background while leanback plays its own video.
      if (ownId) { try { const p = ytPlayer(); p ? p.pauseVideo() : videoEl()?.pause(); } catch {} }
    } else if (type === 'shown') {
      if (native || ownId) return; // the watch page is a video we play — keep it
      if (document.querySelector('ytlr-watch-page.zylon-focus')) leaveWatchPage();
      dismissAccountSelector().then(() => { if (ev.data.home) goHome(); });
    } else if (type === 'text' && typeof ev.data.text === 'string') {
      enqueueTyping(() => typeText(ev.data.text));
    } else if (type === 'backspace') {
      enqueueTyping(backspace);
    } else if (type === 'search' && typeof ev.data.text === 'string') {
      enqueueTyping(() => search(ev.data.text));
    } else if (type === 'recs' && /^[\w-]{11}$/.test(ev.data.videoId || '')) {
      const { reqId, videoId } = ev.data;
      fetchRecs(videoId)
        .then((r) => post({ type: 'recs', reqId, videoId, ok: true, ...r }))
        .catch((err) => post({ type: 'recs', reqId, videoId, ok: false, error: String(err?.message || err) }));
    }
  });

  // (7) Personalised recommendations. Leanback keeps its OAuth access token in
  // localStorage (`cached-access-tokens`, refreshed by leanback itself); with it the
  // innertube /next response is the signed-in account's (responseContext logged_in=1).
  // Not signed in / token expired → the same request anonymously (generic).
  const LS = 'yt.leanback.default::';
  const lsJson = (k) => { try { return JSON.parse(localStorage.getItem(LS + k))?.data; } catch { return null; } };
  function accessToken() {
    const toks = lsJson('cached-access-tokens');
    if (!toks || typeof toks !== 'object') return null;
    const me = lsJson('last-identity-used')?.effectiveObfuscatedGaiaId;
    const entries = Object.entries(toks);
    const pick = entries.find(([k]) => me && k.includes(me)) || entries[0];
    const t = pick?.[1];
    if (!t?.accessToken) return null;
    const exp = Number(t.accessTokenServerExpiration || t.accessTokenDiscountedExpiration || 0);
    // expirations are epoch ms or s depending on the field — accept either
    const expMs = exp > 1e12 ? exp : exp * 1000;
    if (expMs && expMs < Date.now() + 30000) return null;
    return t.accessToken;
  }
  // (10) Leanback's Lounge screen, for DIAL pairing in native mode: the receiver
  // registers a phone's DIAL pairing code for this screen (src/receiver.js), so
  // "RaspiCast" in the phone's Cast menu connects to leanback directly. Leanback
  // creates the screen a few seconds after start → report on 'config' and every
  // minute (the receiver ignores repeats). Never the lounge token; the screen id
  // secret is needed since 2026-12-17 (register_pairing_code answers 403 without it)
  // and only goes to the local receiver.
  function reportScreen() {
    const scr = lsJson('yt_mdx_screen');
    if (!scr?.screenId) return;
    post({ type: 'screen', screenId: scr.screenId, screenIdSecret: scr.screenIdSecret || '', deviceId: lsJson('mdx-device-id') || '' });
  }
  setInterval(reportScreen, 60 * 1000);
  const text = (t) => t?.simpleText ?? (t?.runs || []).map((r) => r.text).join('') ?? '';
  const parseDur = (s) => {
    const p = String(s || '').split(':').map(Number);
    return p.some(Number.isNaN) ? 0 : p.reduce((a, n) => a * 60 + n, 0);
  };
  function tileToItem(tile) {
    const videoId = tile?.onSelectCommand?.watchEndpoint?.videoId;
    if (!videoId || tile.contentType !== 'TILE_CONTENT_TYPE_VIDEO') return null;
    const head = tile.header?.tileHeaderRenderer || {};
    const md = tile.metadata?.tileMetadataRenderer || {};
    const lines = (md.lines || []).map((l) => (l.lineRenderer?.items || []).map((i) => i.lineItemRenderer || {}));
    const channelName = (lines[0] || []).map((i) => text(i.text)).filter(Boolean).join(' ');
    const meta = (lines[1] || []).map((i) => text(i.text)).filter((s) => s && s !== '•').join(' · ');
    const live = (lines[1] || []).some((i) => /LIVE/i.test(i.badge?.metadataBadgeRenderer?.label || ''));
    let durationText = ''; let watchedPct = 0;
    for (const o of head.thumbnailOverlays || []) {
      if (o.thumbnailOverlayTimeStatusRenderer) durationText = text(o.thumbnailOverlayTimeStatusRenderer.text);
      if (o.thumbnailOverlayResumePlaybackRenderer) watchedPct = o.thumbnailOverlayResumePlaybackRenderer.percentDurationWatched || 0;
    }
    const thumbs = head.thumbnail?.thumbnails || [];
    return {
      videoId, title: text(md.title), channelName, meta, live,
      durationText, durationSeconds: parseDur(durationText), watchedPct,
      thumbnailUrl: thumbs[thumbs.length - 1]?.url || '',
    };
  }
  async function innertube(endpoint, body, token) {
    const cfg = window.ytcfg;
    if (!cfg?.get) throw new Error('leanback not ready');
    const r = await fetch(`/youtubei/v1/${endpoint}?key=${encodeURIComponent(cfg.get('INNERTUBE_API_KEY') || '')}&prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ context: cfg.get('INNERTUBE_CONTEXT'), ...body }),
    });
    if (!r.ok) throw new Error(`${endpoint} HTTP ${r.status}`);
    return r.json();
  }
  // Signed-in call; a stale token falls back to the same request anonymously.
  async function signedIn(endpoint, body) {
    const token = accessToken();
    let j;
    try { j = await innertube(endpoint, body, token); } catch (err) {
      if (!token) throw err;
      j = await innertube(endpoint, body, null);
    }
    const loggedIn = (j.responseContext?.serviceTrackingParams || [])
      .flatMap((s) => s.params || []).some((p) => p.key === 'logged_in' && p.value === '1');
    return { j, loggedIn };
  }
  const shelfItems = (contents) => {
    const items = [];
    for (const sec of contents || []) {
      for (const it of sec.shelfRenderer?.content?.horizontalListRenderer?.items || []) {
        const item = tileToItem(it.tileRenderer);
        if (item) items.push(item);
      }
    }
    return items;
  };

  // Related videos for one video: YouTube's autoplay pick + the related shelf.
  async function fetchRelated(videoId) {
    const { j, loggedIn } = await signedIn('next', { videoId });
    const sw = j.contents?.singleColumnWatchNextResults || {};
    const sets = sw.autoplay?.autoplay?.sets || [];
    const normal = sets.find((s) => s.mode === 'NORMAL') || sets[0] || {};
    const autoplayId = normal.autoplayVideoRenderer?.autonavEndpointRenderer?.endpoint?.watchEndpoint?.videoId
      || normal.autoplayVideoRenderer?.autoplayEndpointRenderer?.endpoint?.watchEndpoint?.videoId
      || normal.nextVideoRenderer?.maybeHistoryEndpointRenderer?.endpoint?.watchEndpoint?.videoId
      || null;
    return { personalized: loggedIn, autoplayId, items: shelfItems(sw.pivot?.sectionListRenderer?.contents) };
  }

  // The account's HOME feed (FEwhat_to_watch = leanback's start page): the first
  // page + one continuation, ~30-40 videos. Not tied to the current video, so it's
  // cached; a stale cache is returned at once and refreshed in the background
  // (the autoplay path has only ~2 s).
  const HOME_TTL_MS = 10 * 60 * 1000;
  let home = null; // { at, personalized, items }
  let homeInflight = null;
  async function loadHome() {
    const { j, loggedIn } = await signedIn('browse', { browseId: 'FEwhat_to_watch' });
    const sl = j.contents?.tvBrowseRenderer?.content?.tvSurfaceContentRenderer?.content?.sectionListRenderer || {};
    const items = shelfItems(sl.contents);
    const cont = sl.continuations?.[0]?.nextContinuationData?.continuation;
    if (cont) {
      try {
        const c = await signedIn('browse', { continuation: cont });
        items.push(...shelfItems(c.j.continuationContents?.sectionListContinuation?.contents));
      } catch {}
    }
    const seen = new Set();
    home = { at: Date.now(), personalized: loggedIn, items: items.filter((i) => !seen.has(i.videoId) && seen.add(i.videoId)) };
    return home;
  }
  function fetchHome() {
    if (!homeInflight && (!home || Date.now() - home.at > HOME_TTL_MS)) {
      homeInflight = loadHome().finally(() => { homeInflight = null; });
    }
    return home ? Promise.resolve(home) : homeInflight;
  }

  async function fetchRecs(videoId) {
    const [h, rel] = await Promise.allSettled([fetchHome(), fetchRelated(videoId)]);
    if (h.status === 'rejected' && rel.status === 'rejected') throw rel.reason;
    const r = rel.status === 'fulfilled' ? rel.value : { personalized: false, autoplayId: null, items: [] };
    const hv = h.status === 'fulfilled' ? h.value : null;
    return {
      personalized: r.personalized || !!hv?.personalized,
      autoplayId: r.autoplayId,
      items: r.items,
      home: hv?.personalized ? hv.items : [], // an anonymous home feed is no better than related
    };
  }

  // (6) Typing from the phone remote. Simulated key presses are unreliable here:
  // leanback maps several letters to remote shortcuts (e → rewind, x → back …),
  // Backspace to BACK, and rapid on-screen key presses can land mid-text on a slow
  // Pi. So we compute the WHOLE new query (current text + typed / minus the last
  // char) and set it atomically through leanback's router (#/search?q=…, applied
  // instantly, keeps focus). Only an empty query needs the keyboard's CLEAR key,
  // which we press through its component (`__instance.onSelect`).
  const kbKeys = () => [...document.querySelectorAll('yt-keyboard-key')];
  const keyText = (k) => k.textContent.trim();
  const pressKbKey = (k) => {
    const ev = { stopPropagation() {}, preventDefault() {}, target: k, currentTarget: k };
    k.__instance?.onSelect?.(ev);
  };
  const searchBox = () => document.querySelector('ytlr-search-text-box');
  const currentQuery = () => searchBox()?.__instance?.props?.searchQuery?.userInput ?? '';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (fn()) return true;
    return !!fn();
  }
  let typing = Promise.resolve();
  const enqueueTyping = (fn) => { typing = typing.then(fn, fn).catch(() => {}); };
  let seq = 0;

  // Show leanback's search page with its keyboard open (so the user sees what
  // they type). The keyboard only renders once the search box is "selected".
  async function ensureKeyboard() {
    if (!location.hash.startsWith('#/search')) location.hash = '#/search';
    if (!(await waitFor(() => kbKeys().length > 0 || searchBox()?.__instance, 4000))) return false;
    if (!kbKeys().length) {
      const b = searchBox();
      try { b.__instance.props.onSelect?.({ stopPropagation() {}, preventDefault() {}, target: b, currentTarget: b }); } catch {}
      if (!(await waitFor(() => kbKeys().length > 0, 3000))) return false;
      await wait(100); // freshly opened keyboard re-renders once
    }
    return true;
  }

  async function setQuery(q) {
    if (q === currentQuery()) return;
    if (q === '') {
      const clear = kbKeys().find((k) => keyText(k) === 'CLEAR');
      if (clear) pressKbKey(clear);
    } else {
      // `rc` makes every update a new hash, so it applies even if the text was
      // changed on the TV keyboard in between.
      location.hash = `#/search?q=${encodeURIComponent(q)}&rc=${++seq}`;
    }
    await waitFor(() => currentQuery() === q, 2000);
  }

  async function typeText(text) {
    // Typing anywhere in Browse starts a search, like a TV keyboard does.
    if (!(await ensureKeyboard())) return;
    await setQuery(currentQuery() + text);
  }

  // Voice input: the recognised text REPLACES the query (a new search).
  async function search(text) {
    const q = text.trim().slice(0, 200);
    if (!q || !(await ensureKeyboard())) return;
    await setQuery(q);
  }

  async function backspace() {
    // Only edits the search text; outside the search page it does nothing
    // (never BACK — that's what the Back button is for).
    if (!location.hash.startsWith('#/search')) return;
    const cur = currentQuery();
    if (!cur) return;
    if (!(await ensureKeyboard())) return;
    await setQuery(cur.slice(0, -1));
  }
  window.addEventListener('hashchange', checkRoute);
  for (const fn of ['pushState', 'replaceState']) {
    const orig = history[fn];
    history[fn] = function patched(...args) {
      const r = orig.apply(this, args);
      checkRoute();
      return r;
    };
  }

  // (11) SponsorBlock for videos leanback plays (8, 9) — the same behaviour as the
  // RaspiCast player (public/player/sponsorblock.js): inside a sponsor / self-promo
  // / reminder segment a "Skip …" prompt appears, the remote's OK skips it, never
  // automatic. Registered BEFORE (3b), so the OK that skips never reaches leanback
  // (no pause) and its orphaned keyup is swallowed by (3b) as well.
  const SB_CATS = ['sponsor', 'selfpromo', 'interaction'];
  const SB_LABELS = { sponsor: 'Sponsor', selfpromo: 'Self-promotion', interaction: 'Reminder' };
  const SB_OK = new Set(['Enter', 'NumpadEnter', 'Select', 'Accept']);
  let accent = '#fb5a3a'; // the RaspiCast accent colour, sent with 'config'
  const sb = { videoId: null, segments: [], active: null, cooldownUntil: 0, el: null };
  const sbLog = (msg) => post({ type: 'log', msg: `[sponsorblock] ${msg} (YouTube TV)` });
  function sbPrompt() {
    if (sb.el?.isConnected) return sb.el;
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;right:96px;bottom:192px;z-index:2147483647;display:none;'
      + 'align-items:center;gap:14px;padding:16px 24px;border-radius:14px;pointer-events:none;'
      + 'background:rgba(11,11,12,.92);color:#f5f5f4;font:700 22px/1.2 Roboto,Arial,sans-serif';
    const label = document.createElement('span');
    const arrow = document.createElement('span');
    arrow.textContent = '▶▶';
    arrow.style.cssText = 'font-size:20px;letter-spacing:-3px';
    const hint = document.createElement('span');
    hint.textContent = 'OK';
    hint.style.cssText = 'margin-left:4px;padding:4px 10px;border-radius:8px;color:#0b0b0c;font-size:16px';
    el.append(label, arrow, hint);
    Object.assign(el, { _label: label, _arrow: arrow, _hint: hint });
    (document.body || document.documentElement).appendChild(el);
    sb.el = el;
    return el;
  }
  function sbShow(seg) {
    const el = sbPrompt();
    el.style.boxShadow = `0 0 0 4px ${accent}, 0 8px 30px rgba(0,0,0,.55)`;
    el._arrow.style.color = accent;
    el._hint.style.background = accent;
    el._label.textContent = `Skip ${SB_LABELS[seg.category] || 'segment'}`;
    el.style.display = 'flex';
  }
  function sbHide() { if (sb.el) sb.el.style.display = 'none'; }
  async function sbLoad(videoId) {
    sb.videoId = videoId; sb.segments = []; sb.active = null;
    sbHide();
    if (!videoId) return;
    try {
      const cats = encodeURIComponent(JSON.stringify(SB_CATS));
      const r = await fetch(`https://sponsor.ajay.app/api/skipSegments?videoID=${encodeURIComponent(videoId)}&categories=${cats}`);
      if (sb.videoId !== videoId) return;
      if (!r.ok) { sbLog(`none for ${videoId} (${r.status})`); return; }
      const data = await r.json();
      if (sb.videoId !== videoId) return;
      sb.segments = data
        .map((s) => ({ start: s.segment[0], end: s.segment[1], category: s.category }))
        .filter((s) => s.end > s.start)
        .sort((a, b) => a.start - b.start);
      sbLog(`${sb.segments.length} segment(s) for ${videoId}`);
    } catch (err) {
      sbLog(`fetch failed for ${videoId}: ${err?.message || err}`);
    }
  }
  setInterval(() => {
    // The video leanback plays for us: a RaspiCast session (8) or its own (9).
    const ours = native && !native.ended ? native.videoId : ownId;
    const id = ours && watchId() === ours ? ours : null;
    if (id !== sb.videoId) sbLoad(id);
    const v = videoEl();
    if (!id || !v || !sb.segments.length) { if (sb.active) { sb.active = null; sbHide(); } return; }
    if (Date.now() < sb.cooldownUntil) return;
    const pos = v.currentTime;
    const seg = sb.segments.find((s) => pos >= s.start && pos < s.end - 0.4);
    if (seg && seg !== sb.active) { sb.active = seg; sbShow(seg); }
    else if (!seg && sb.active) { sb.active = null; sbHide(); }
  }, 250);
  window.addEventListener(
    'keydown',
    (e) => {
      if (!sb.active || !SB_OK.has(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const seg = sb.active;
      const to = seg.end + 0.3;
      try { const p = ytPlayer(); p ? p.seekTo(to, true) : (videoEl().currentTime = to); } catch {}
      sb.cooldownUntil = Date.now() + 2500;
      sb.active = null;
      sbHide();
      sbLog(`skipped ${seg.category} ${Math.round(seg.start)}–${Math.round(seg.end)} s in ${sb.videoId}`);
    },
    true
  );

  // (3d) Play/pause key safety net. Right after a video starts, leanback's player
  // sporadically ignores the remote's play/pause key once (it receives the trusted
  // keydown but calls neither play() nor pause() — seen in 2 of 3 tries when
  // pausing within the first seconds; the next press works). If the key had no
  // effect after a moment, toggle the player ourselves. Leanback's own handling
  // stays untouched whenever it works.
  const PLAYPAUSE_KEYS = new Set(['MediaPlayPause', 'MediaPlay', 'MediaPause']);
  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.repeat || !PLAYPAUSE_KEYS.has(e.key) || !watchId()) return;
    const v = videoEl();
    if (!v || v.ended) return;
    const wasPaused = v.paused;
    const want = e.key === 'MediaPlay' ? 'play' : e.key === 'MediaPause' ? 'pause' : (wasPaused ? 'play' : 'pause');
    setTimeout(() => {
      const now = videoEl();
      if (!now || now !== v || now.ended || now.paused !== wasPaused) return; // leanback handled it
      if ((want === 'play') !== now.paused) return; // already in the wanted state
      try {
        const p = ytPlayer();
        if (want === 'play') { p ? p.playVideo() : realPlay.call(now).catch(() => {}); }
        else { p ? p.pauseVideo() : now.pause(); }
      } catch {}
      post({ type: 'log', msg: `[browse] play/pause key ignored by YouTube TV — ${want} done by RaspiCast` });
    }, 500);
  }, true);

  // (3b) Swallow "orphan" key-ups. The OK/BACK press that leaves the RaspiCast
  // player switches to this frame between keydown and keyup, so the keyup lands
  // here — and leanback activates on keyup, which re-opened the still-focused tile
  // (the video just watched) in an endless loop. Only pass a keyup through if this
  // frame also saw its keydown.
  const downKeys = new Set();
  window.addEventListener('keydown', (e) => { downKeys.add(e.code || e.key); }, true);
  window.addEventListener(
    'keyup',
    (e) => {
      const k = e.code || e.key;
      if (downKeys.delete(k)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );
  window.addEventListener('blur', () => downKeys.clear());

  // (4) Coloured buttons → the RaspiCast app manager.
  const COLOR_KEYS = new Set([
    'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
    'Red', 'Green', 'Yellow', 'Blue', 'r', 'R', 'g', 'G', 'b', 'B', 'y', 'Y',
  ]);
  window.addEventListener(
    'keydown',
    (e) => {
      if (!COLOR_KEYS.has(e.key)) return;
      // Text typed from the phone remote (RaspiCast KeyInjector) has an empty
      // code — those letters are search input, not colour buttons.
      if (e.key.length === 1 && !e.code) return;
      // Typing in leanback's own search box must still work.
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      downKeys.delete(e.code || e.key); // its keyup must not reach leanback either
      post({ type: 'key', key: e.key });
    },
    true
  );

  // (4b) BACK. The Pi's CEC remote sends KEY_BACK, which Chromium reports as
  // "BrowserBack" — leanback only knows Escape/Backspace, so BACK did nothing and
  // the user was stuck in Browse. Translate it into the synthetic Escape leanback
  // accepts (on the focused element), so BACK steps back through YouTube's pages.
  // Many TV remotes send their Back/Return button as CEC "Exit" (→ "Exit"/"Close"
  // in the DOM); that used to leave Browse at once, from any page. Exit is now a
  // BACK too. Only on the LAST YouTube page — the side menu on Home, where
  // leanback would next drop to its "Who's watching?" profile picker — or on that
  // picker itself does BACK leave Browse (→ RaspiCast home). Home keys always leave.
  const BACK_KEYS = new Set(['Escape', 'BrowserBack', 'GoBack', 'Back', 'Cancel', 'Exit', 'Close']);
  const EXIT_KEYS = new Set(['BrowserHome', 'GoHome']);
  const atLastPage = () => {
    if (document.querySelector('ytlr-account-selector .zylon-focus')) return true;
    const onHome = /^#?\/?(\?.*)?$/.test(location.hash);
    return onHome && !!document.querySelector('ytlr-guide-response .zylon-focus');
  };
  const fakeEscape = (type) => {
    const t = document.activeElement || document.body;
    t.dispatchEvent(new KeyboardEvent(type, {
      key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
      bubbles: true, cancelable: true, composed: true,
    }));
  };
  for (const type of ['keydown', 'keyup']) {
    window.addEventListener(
      type,
      (e) => {
        if (!e.isTrusted) return; // our own synthetic events
        if (EXIT_KEYS.has(e.key)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (type === 'keydown') post({ type: 'exit' });
          return;
        }
        if (!BACK_KEYS.has(e.key)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (type === 'keydown' && atLastPage()) { post({ type: 'exit' }); return; }
        // Only translate a keyup whose keydown we saw (see (3b)).
        if (type === 'keydown') { downKeys.add('__back'); fakeEscape('keydown'); }
        else if (downKeys.delete('__back')) fakeEscape('keyup');
      },
      true
    );
  }

  // (4c) UP at the top → RaspiCast's app notch. Key events never reach the
  // manager while this frame has focus, so the "navigate all the way up to open
  // the notch" gesture needs help: if leanback didn't move its focus on UP, we're
  // at the top — hand UP to the page, which opens the notch.
  const focusedEl = () => {
    const all = document.querySelectorAll('.zylon-focus');
    return all.length ? all[all.length - 1] : null;
  };
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'ArrowUp' || !e.isTrusted) return;
      if (native || ownId) return; // leanback's player uses UP itself (8, 9)
      const before = focusedEl();
      const hash = location.hash;
      setTimeout(() => {
        if (focusedEl() === before && location.hash === hash) post({ type: 'key', key: 'ArrowUp' });
      }, 200);
    },
    true
  );

  // (5) Exit from leanback's own menu.
  window.close = () => post({ type: 'exit' });
})();
