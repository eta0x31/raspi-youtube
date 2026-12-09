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

  // (2) No playback in the browse UI — except a native-fallback video (8).
  // `native` = { videoId, allowPlay, want:{vol,muted}, seenWatch, ended, stopping }
  let native = null;
  const realPlay = HTMLMediaElement.prototype.play;
  const applyVolume = (v) => {
    if (!native) return;
    try {
      v.volume = Math.max(0, Math.min(1, (native.want.vol ?? 100) / 100));
      v.muted = !!native.want.muted;
    } catch {}
  };
  HTMLMediaElement.prototype.play = function play(...args) {
    if (native && native.allowPlay) {
      applyVolume(this); // the blocked previews left the shared <video> muted
      return realPlay.apply(this, args);
    }
    try { this.muted = true; this.pause(); } catch {}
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
  function leaveWatchPage() {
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
    if (native) nativeStop(true);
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
    if (!n) return;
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
  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent || ev.data?.source !== 'raspicast') return;
    const { type } = ev.data;
    if (type === 'nativePlay' && /^[\w-]{11}$/.test(ev.data.videoId || '')) {
      nativePlay(ev.data);
    } else if (type === 'nativeCtl') {
      nativeCtl(ev.data);
    } else if (type === 'nativeStop') {
      nativeStop();
    } else if (type === 'shown') {
      if (native) return; // the watch page is a native-fallback video — keep it
      if (document.querySelector('ytlr-watch-page.zylon-focus')) leaveWatchPage();
      dismissAccountSelector().then(() => { if (ev.data.home) goHome(); });
    } else if (type === 'text' && typeof ev.data.text === 'string') {
      enqueueTyping(() => typeText(ev.data.text));
    } else if (type === 'backspace') {
      enqueueTyping(backspace);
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
      if (native) return; // leanback's player uses UP itself (8)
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
