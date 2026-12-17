// Browse app — the real YouTube TV interface (youtube.com/tv) as a video PICKER.
//
// The leanback UI gives the familiar TV experience: sign-in (yt.be/activate),
// personal recommendations, subscriptions, search. It never plays anything
// itself: the extension's tv-browse.js (inside the iframe) silences its media and
// posts every picked video id here, and we start it in RaspiCast's own player
// (POST /command playLocal → BrowserPlayer → the usual `load` → apps/youtube.js),
// so ad-skip, SponsorBlock and the custom player UI all apply. When playback ends
// (or BACK → "End stream"), the manager returns here, to the screen the video
// was picked from.
//
// Settings › Player = "YouTube TV only" changes this: leanback then plays what it
// opens itself (Browse picks, "Link with TV code" casts) and reports ownPlay /
// ownEnd, so the manager brings this frame to the front and takes it away again.
//
// The iframe is preloaded (parked, see park()) at boot by the manager and then kept, so coming
// back is instant and the leanback session/navigation survives. Preloading also
// keeps leanback's Lounge session online from boot, so a phone linked via
// "Link with TV code" sees this TV ("YouTube on TV") without Browse being opened. Sign-in is
// stored by leanback in the frame's (localhost-partitioned) storage and persists
// in the kiosk profile.

const TV_ORIGIN = 'https://www.youtube.com';
const TV_URL = `${TV_ORIGIN}/tv`;

/**
 * @param {object} ctx
 * @param {() => void} ctx.requestHome     Return to the home shell.
 * @param {(key: string) => void} ctx.onRemoteKey  A coloured key pressed inside the frame.
 */
export function createTvBrowseApp(ctx) {
  const root = document.getElementById('tvbrowse');
  let frame = null;
  let foreground = false;
  // Native fallback (tv-browse.js (8)): leanback is playing a video the RaspiCast
  // player can't (embedding disabled). The frame is shown full screen ABOVE the
  // YouTube app, which still owns the session (manager `current` stays 'youtube').
  let native = false;
  // Settings › Player. 'native': leanback also plays the videos it opens itself
  // (Browse picks, "Link with TV code" casts) — tv-browse.js (9).
  let playerMode = 'embed';
  let ownVideo = null; // the video leanback is playing on its own (native mode)

  function ensureFrame() {
    if (frame) return;
    frame = document.createElement('iframe');
    frame.className = 'tvbrowse-frame';
    frame.src = TV_URL;
    frame.allow = 'autoplay; encrypted-media';
    frame.setAttribute('tabindex', '0');
    // tv-browse.js starts in 'embed' mode; tell it the real one once it runs.
    frame.addEventListener('load', sendConfig);
    root.appendChild(frame);
  }

  // Player mode + the accent colour (for tv-browse.js's SponsorBlock prompt).
  function sendConfig() {
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    post({ type: 'config', playerMode, accent });
  }
  function setPlayerMode(mode) {
    playerMode = mode === 'native' ? 'native' : 'embed';
    if (playerMode !== 'native') ownVideo = null;
    sendConfig();
  }

  // Move keyboard focus OUT of the frame, back to the RaspiCast page. frame.blur()
  // alone doesn't: Chromium keeps routing keys into a focused (even inert) iframe
  // until something in this document takes focus — so focus a sink element.
  const focusSink = document.createElement('div');
  focusSink.tabIndex = -1;
  focusSink.setAttribute('aria-hidden', 'true');
  focusSink.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;outline:none';
  document.body.appendChild(focusSink);
  function releaseFocus() {
    if (document.activeElement !== frame) return;
    try { frame.blur(); focusSink.focus({ preventScroll: true }); } catch {}
  }

  // Leanback focuses itself (window/element focus calls inside the frame) even
  // while parked, which steals the remote from whatever app is in front. When the
  // page loses focus to the frame and Browse isn't foreground, take it right back.
  window.addEventListener('blur', () => {
    if (foreground || native) return;
    setTimeout(() => { if (!foreground && !native) releaseFocus(); }, 0);
  });

  function post(msg) {
    try { frame?.contentWindow?.postMessage({ source: 'raspicast', ...msg }, TV_ORIGIN); } catch {}
  }

  // Keys only reach leanback while its frame has focus.
  function focusFrame() {
    if (!frame || !(foreground || native)) return;
    try { frame.focus(); frame.contentWindow?.focus(); } catch {}
  }

  window.addEventListener('message', (ev) => {
    if (!frame || ev.source !== frame.contentWindow || ev.origin !== TV_ORIGIN) return;
    const msg = ev.data;
    if (!msg || msg.source !== 'raspicast-tv') return;
    switch (msg.type) {
      case 'pick':
        if (typeof msg.videoId !== 'string') return;
        fetch('/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'playLocal', videoId: msg.videoId }),
        }).catch(() => {});
        // The receiver answers with `load`; the manager then switches to the player.
        return;
      case 'key':
        ctx.onRemoteKey?.(msg.key);
        return;
      case 'exit':
        if (native) return; // leanback is a player right now; BACK/Exit end it via nativeClosed
        ctx.requestHome();
        return;
      case 'nativeState':
      case 'nativeClosed':
      case 'nativeError':
        ctx.onNative?.(msg);
        return;
      case 'ownPlay':
        // Native mode: leanback plays a video by itself (Browse pick, or a cast
        // from a phone linked with "Link with TV code") → bring Browse to the front.
        ownVideo = msg.videoId || null;
        ctx.onLeanbackPlay?.(ownVideo);
        return;
      case 'ownEnd':
        ownVideo = null;
        ctx.onLeanbackEnd?.(msg.videoId);
        return;
      case 'log':
        // Diagnostics from tv-browse.js (e.g. SponsorBlock) → the session log.
        if (typeof msg.msg !== 'string') return;
        fetch('/log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msg: msg.msg.slice(0, 600) }),
        }).catch(() => {});
        return;
      case 'screen':
        // Leanback's Lounge screen → the receiver (DIAL pairing in native mode).
        if (typeof msg.screenId !== 'string') return;
        fetch('/leanback/screen', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ screenId: msg.screenId, screenIdSecret: msg.screenIdSecret || '', deviceId: msg.deviceId || '' }),
        }).catch(() => {});
        return;
      case 'recs': {
        const pend = recsPending.get(msg.reqId);
        if (!pend) return;
        recsPending.delete(msg.reqId);
        clearTimeout(pend.timer);
        pend.resolve(msg);
        return;
      }
    }
  });

  // Personalised recommendations for the RaspiCast player (src/Recommendations.js):
  // the signed-in leanback in this frame makes the /next request (tv-browse.js (7)).
  const recsPending = new Map(); // reqId -> { resolve, timer }
  function requestRecs(reqId, videoId, timeoutMs = 7000) {
    return new Promise((resolve) => {
      ensureFrame(); // normally preloaded (parked) at boot
      const timer = setTimeout(() => {
        recsPending.delete(reqId);
        resolve({ ok: false, error: 'browse frame did not answer' });
      }, timeoutMs);
      recsPending.set(reqId, { resolve, timer });
      post({ type: 'recs', reqId, videoId });
    });
  }

  // "Parked" = the background state: a 2x2px, near-transparent corner instead of
  // display:none. Chromium stops rendering hidden cross-origin frames, and leanback
  // only opens its Lounge session (phone control via TV code) once it renders —
  // fully hidden, the TV never appeared on the phone.
  // `inert` matters: a parked frame is still rendered, so (unlike display:none) it
  // would keep — or grab back — keyboard focus and swallow the remote's keys while
  // another app is in front.
  function park() {
    ensureFrame();
    root.inert = true;
    releaseFocus();
    root.classList.remove('app-hidden');
    root.classList.add('is-parked');
  }

  // opts.home: a fresh open (home tile / notch) → tv-browse.js jumps to leanback's
  // Home. Without it (return from the player, notch/overlay closed) the current
  // page stays. The profile picker is dismissed either way.
  function show(opts = {}) {
    foreground = true;
    ensureFrame();
    root.inert = false;
    root.classList.remove('app-hidden', 'is-parked');
    // Focus after layout so the iframe is focusable (it was display:none).
    requestAnimationFrame(focusFrame);
    setTimeout(focusFrame, 300);
    // Let tv-browse.js close a leftover (silenced) watch screen.
    post({ type: 'shown', home: !!opts.home });
  }

  function suspend() {
    foreground = false;
    // Leanback's own video must not keep playing in the parked 2x2 px frame.
    if (ownVideo) post({ type: 'ownPause' });
    if (native) return; // the YouTube app shows/hides the native layer itself
    if (frame) park(); // also hands keyboard focus back to the RaspiCast page
    else root.classList.add('app-hidden');
  }

  // --- native fallback (driven by the YouTube app via the manager) ---
  function showNative() {
    ensureFrame();
    native = true;
    root.inert = false;
    root.classList.remove('app-hidden', 'is-parked');
    root.classList.add('is-native');
    requestAnimationFrame(focusFrame);
    setTimeout(focusFrame, 300);
  }
  function hideNative() {
    if (!native) return;
    native = false;
    root.classList.remove('is-native');
    if (!foreground) park();
  }
  function playNative(opts) {
    showNative();
    post({ type: 'nativePlay', ...opts });
  }
  function nativeControl(msg) { post({ type: 'nativeCtl', ...msg }); }
  function stopNative() {
    post({ type: 'nativeStop' });
    hideNative();
  }

  return {
    id: 'tvbrowse',
    name: 'Browse YouTube',
    icon: 'tv',
    el: root,
    show,
    suspend,
    resume: show,
    stop() { suspend(); ctx.requestHome(); },
    // While the frame has focus the manager never sees keys; if it does get one
    // (focus was lost, e.g. after a click), pull focus back into leanback.
    handleKey() { focusFrame(); return false; },
    dispatch() {},
    isCasting: () => false,
    // Mount the (hidden) iframe without showing the app — see header comment.
    preload: park,
    releaseFocus,
    // Text / delete from the phone remote → leanback's own search keyboard
    // (tv-browse.js presses its on-screen keys; see there for why not key events).
    typeText(text) { post({ type: 'text', text }); },
    // Voice input: replace the search query with the recognised text.
    search(text) { post({ type: 'search', text }); },
    requestRecs,
    backspace() { post({ type: 'backspace' }); },
    playNative,
    nativeControl,
    showNative,
    hideNative,
    stopNative,
    isNative: () => native,
    setPlayerMode,
    isPlayingOwn: () => !!ownVideo,
  };
}
