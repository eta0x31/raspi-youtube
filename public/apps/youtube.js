// YouTube app — the YouTube cast receiver, as a RaspiCast "app".
//
// This is the former public/player/page.js, wrapped in a factory so the App
// Manager (apps/manager.js) can foreground/suspend it alongside other apps
// (e.g. screen share). The proven plumbing is unchanged — YouTube IFrame player,
// state reporting to the receiver, captions, SponsorBlock, the reducer-driven
// on-TV player UI — but two things moved OUT to the manager:
//   - the global keydown listener  -> exposed here as handleKey(e)
//   - the SSE command channel       -> exposed here as dispatch(cmd)
// and the home/idle overlay (#idle) is now owned by the manager; this app only
// shows/hides its OWN layers (#player, #stage, #pico, #err) via `.app-hidden`.
//
// suspend() = PAUSE (keep the cast session + position so the phone stays in sync
// and resume() is instant); the manager uses that for blue/red app switching.

import { createPlayer } from '../player/controller.js';
import { buildView } from '../player/view.js';
import { prefetch, cachedMeta, seedMeta, hasMeta } from '../player/metadata.js';
import { createSponsorBlock } from '../player/sponsorblock.js';
import { KEY, FOCUS } from '../player/constants.js';
import { toLogicalKey } from '../player/input.js';
import { PLAYBACK } from '../player/constants.js';

const $ = (id) => document.getElementById(id);

/**
 * @param {object} ctx
 * @param {() => void} ctx.requestHome  Ask the manager to return to the home shell
 *   (cast ended / fatal error). Replaces the old direct `#idle` toggling.
 */
export function createYoutubeApp(ctx = {}) {
  const requestHome = ctx.requestHome || (() => {});
  // Called the instant a background-prepared cast actually starts playing, so the
  // manager can swap from the home screen straight into the running video (no
  // player "Loading…" screen when coming from home).
  const onReady = ctx.onReady || (() => {});

  // The on-screen debug badge was removed; keep a harmless stub so the existing
  // status writes (badge.textContent = …) stay no-ops.
  const badge = $('badge') || { textContent: '' };
  const errBox = $('err');
  // This app's own visual layers. The manager reveals/hides the whole app by
  // toggling `.app-hidden` on these (CSS: display:none !important), independent of
  // the home overlay (#idle), which the manager owns.
  //
  // Look the elements up LIVE on every call — never cache the array: the YouTube
  // IFrame API REPLACES the #player div with an <iframe id="player">, so a captured
  // reference goes stale. (And since the div may be hidden when it's replaced, the
  // iframe can inherit `app-hidden` — a live re-query is what lets show() clear it,
  // otherwise the video is a permanent black screen.)
  const LAYER_IDS = ['player', 'stage', 'pico', 'err'];
  const setLayersVisible = (v) => LAYER_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('app-hidden', !v);
  });

  // "Cast from your YouTube app" idle screen — shown when YouTube is foreground but
  // nothing is casting (the counterpart to the screen-share waiting card).
  const ytIdle = document.createElement('div');
  ytIdle.id = 'ytidle';
  ytIdle.className = 'app-hidden';
  ytIdle.innerHTML = `
    <div class="ytidle-card">
      <div class="ytidle-title">Cast a video from your YouTube app</div>
      <div class="ytidle-sub">Open YouTube on your phone, tap the Cast icon and pick this device.</div>
    </div>`;
  document.body.appendChild(ytIdle);
  const updateIdleHint = () => ytIdle.classList.toggle('app-hidden', !(foreground && !streaming));

  // YT.PlayerState values (the IFrame API fills window.YT later).
  const YTS = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

  let yt = null; // the YT.Player instance
  let ready = false;
  let pendingLoad = null;
  let durPoll = null;
  let metaSent = false; // META_RECEIVED dispatched for the current video?
  let options = { showProgressLine: false };

  // Lifecycle flags (replace the old `idle.classList.contains('hidden')` proxy).
  let foreground = false; // is this app the one the manager is showing?
  let suspended = false; // paused + hidden by the manager (blue/red switch)
  let streaming = false; // a video is loaded/active (drives isCasting())
  let preparing = false; // loading+playing HIDDEN on the home screen, until it plays

  // Native fallback: the uploader disabled embedding (IFrame error 101/150), so the
  // video plays in the Browse frame's leanback (a first-party YouTube client)
  // instead. This app still owns the session: commands are forwarded there and the
  // reported state comes from there. See startNative().
  let native = null; // { videoId, state:{yts,t,d,vol,muted}, playing, failTimer }
  let currentLoad = null; // the last `load` (videoId + start position)
  const NATIVE_FAIL_MS = 25000;

  // Settings › Player: 'embed' = this player, leanback only as the fallback for
  // embedding-disabled videos; 'native' = EVERY video plays in leanback (the
  // embed is never used for a cast, so there is no embed <-> leanback hand-off).
  let playerMode = 'embed';
  const nativeOnly = () => playerMode === 'native' && !!ctx.nativePlay;
  function setPlayerMode(mode) {
    const m = mode === 'native' ? 'native' : 'embed';
    if (m === playerMode) return;
    playerMode = m;
    log(`[player] mode ${m === 'native' ? 'native only (YouTube TV player)' : 'RaspiCast player + native fallback'} — applies from the next video`);
  }

  // captions (browser-local toggle; the app can also push a track via setSubtitlesTrack)
  let ccOn = false;
  let ccAvailable = false;
  let ccTracks = []; // cached tracklist from last successful probe or applyAppSubtitles
  let ccCurrentLang = ''; // languageCode of the active track (reported to the phone)
  const CC_MODULES = ['captions', 'cc'];

  // --- click-free stop/pause ---------------------------------------------------
  // The Pi's HDMI audio has no mixer: cutting the video off mid-waveform (stopVideo
  // / pauseVideo at full volume) is heard as a loud crack in the TV speakers. Ramp
  // the volume down first, THEN stop/pause, then put the volume back (the embed
  // persists volume, so leaving it at 0 would mute the next video).
  let loadSeq = 0; // bumped by every load — a fade never stops a NEWER video
  let fade = null; // { timer, start, kind, seq }
  const FADE_MS = 280;
  const FADE_STEPS = 10;

  function haltMedia(kind) { // kind: 'stop' | 'pause'
    try { kind === 'stop' ? yt.stopVideo() : yt.pauseVideo(); } catch {}
  }
  function fadeOut(kind) {
    if (!yt) return;
    if (fade) { if (kind === 'stop') fade.kind = 'stop'; return; } // already fading
    let start = 0;
    try { start = yt.isMuted?.() ? 0 : yt.getVolume?.() ?? 0; } catch {}
    const st = ytState();
    if (!start || (st !== YTS.PLAYING && st !== YTS.BUFFERING)) { haltMedia(kind); return; }
    const f = { start, kind, seq: loadSeq, step: 0 };
    fade = f;
    f.timer = setInterval(() => {
      f.step++;
      if (f.seq !== loadSeq) { // a new video started meanwhile — abort, keep it audible
        clearInterval(f.timer); fade = null;
        try { yt.setVolume(f.start); } catch {}
        log(`[audio] fade-${f.kind} aborted by a new video — volume back to ${f.start}`);
        return;
      }
      try { yt.setVolume(Math.round(f.start * (1 - f.step / FADE_STEPS))); } catch {}
      if (f.step < FADE_STEPS) return;
      clearInterval(f.timer); fade = null;
      haltMedia(f.kind);
      setTimeout(() => {
        try { yt.setVolume(f.start); } catch {}
        // verify the restore took — a stuck 0 here would silence the NEXT play
        setTimeout(() => {
          let v = null;
          try { v = yt.getVolume(); } catch {}
          if (v != null && Math.abs(v - f.start) > 1) log(`[audio] fade-${f.kind} restore did not stick: volume ${v}, wanted ${f.start}`);
        }, 300);
      }, 120);
    }, FADE_MS / FADE_STEPS);
  }
  function cancelFade() {
    if (!fade) return;
    clearInterval(fade.timer);
    try { yt.setVolume(fade.start); } catch {}
    fade = null;
  }

  // --- volume guard (diagnostics + self-heal for "sound gone mid-video") ---------
  // `want` is the volume the USER chose (phone or TV remote). Every change is
  // logged; while a video is PLAYING and no fade is running, the player's real
  // volume/mute must match it — if it drifts (stuck fade, embed quirk), log it
  // with the numbers and put it back.
  const want = { vol: null, muted: false };
  function setWantedVolume(level, muted, source) {
    const v = Math.max(0, Math.min(100, Math.round(level)));
    if (v !== want.vol || !!muted !== want.muted) log(`[audio] volume ${want.vol ?? '?'}→${v}${muted ? ' (muted)' : ''} by ${source}`);
    want.vol = v; want.muted = !!muted;
  }
  let driftCount = 0;
  setInterval(() => {
    if (!yt || !ready || fade || ytState() !== YTS.PLAYING) { driftCount = 0; return; }
    let vol, muted;
    try { vol = Math.round(yt.getVolume()); muted = !!yt.isMuted(); } catch { return; }
    if (want.vol == null) { want.vol = vol; want.muted = muted; log(`[audio] initial player volume ${vol}${muted ? ' (muted)' : ''}`); return; }
    if (Math.abs(vol - want.vol) <= 1 && muted === want.muted) { driftCount = 0; return; }
    if (++driftCount < 2) return; // must persist 2 s (not a half-applied command)
    driftCount = 0;
    log(`player error (non-fatal): [audio] volume drift — player at ${vol}${muted ? ' MUTED' : ''}, expected ${want.vol}${want.muted ? ' muted' : ''} — restoring`);
    try { yt.setVolume(want.vol); want.muted ? yt.mute() : yt.unMute(); } catch {}
  }, 1000);

  function log(msg) {
    const body = JSON.stringify({ msg });
    try {
      if (!navigator.sendBeacon('/log', new Blob([body], { type: 'application/json' }))) {
        throw new Error('rejected');
      }
    } catch {
      fetch('/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    }
  }

  // Error timers: auto-idle so the kiosk never hangs on the error screen, and a
  // receiver notice so the phone gets a clear "can't play" rather than a silent stall.
  let errorIdleId = null;
  const ERROR_AUTO_IDLE_MS = 15000;

  function reportError(detail) {
    log('player error (fatal): ' + detail);
  }

  function showError(msg, detail) {
    errBox.textContent = msg;
    errBox.style.display = 'block';
    if (detail) reportError(detail);
    try { if (yt && yt.stopVideo) yt.stopVideo(); } catch {}
    clearTimeout(errorIdleId);
    errorIdleId = setTimeout(() => { goHome(); }, ERROR_AUTO_IDLE_MS);
  }
  function clearError() {
    clearTimeout(errorIdleId);
    errorIdleId = null;
    errBox.style.display = 'none';
  }

  // Return the TV to the home shell (cast ended / error). The manager owns #idle,
  // so ask it to foreground home instead of toggling the overlay here.
  function goHome() {
    stopNative();
    clearError();
    clearAllLoadTimers();
    fadeOut('stop');
    player.idle();
    streaming = false;
    badge.textContent = 'idle';
    requestHome();
  }

  // --- the player UI controller ----------------------------------------------
  const view = buildView($('pico'));
  const sponsor = createSponsorBlock({ log, seek: (pos) => command('seek', { position: pos }) });

  const player = createPlayer({
    view,
    getOptions: () => options,
    onCommand: (action, extra) => command(action, extra),
    onStop: () => { command('stop'); goHome(); },
    onCaptions: (on) => setCaptions(on),
    onVolume: (level, muted) => {
      if (!yt) return;
      setWantedVolume(level, muted, 'tv remote');
      yt.setVolume(Math.max(0, Math.min(100, level)));
      muted ? yt.mute() : yt.unMute();
    },
  });

  let localSeekUntil = 0;
  let keepPausedUntil = 0;

  function command(action, extra) {
    if (action === 'seek') localSeekUntil = Date.now() + 1500;
    fetch('/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ action }, extra || {})),
      keepalive: true,
    }).catch(() => {});
  }

  function curTime() { return yt && yt.getCurrentTime ? yt.getCurrentTime() || 0 : 0; }
  function curDuration() { return yt && yt.getDuration ? yt.getDuration() || 0 : 0; }
  // Seconds of media buffered ahead of the playhead (IFrame API: loaded fraction).
  function aheadSec() {
    const f = (yt && yt.getVideoLoadedFraction && yt.getVideoLoadedFraction()) || 0;
    return curDuration() * f - curTime();
  }

  // --- YouTube IFrame player --------------------------------------------------
  const tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(tag);

  window.onYouTubeIframeAPIReady = function () {
    yt = new YT.Player('player', {
      width: '100%',
      height: '100%',
      playerVars: {
        autoplay: 1, controls: 0, disablekb: 1, fs: 0,
        modestbranding: 1, rel: 0, playsinline: 1, iv_load_policy: 3, cc_load_policy: 0,
      },
      events: {
        onReady: () => {
          ready = true;
          badge.textContent = 'ready';
          if (pendingLoad) { const l = pendingLoad; pendingLoad = null; doLoad(l); }
        },
        onStateChange: (e) => {
          reportState();
          onYtState(e.data);
        },
        onError: (e) => {
          const map = { 2: 'invalid id', 5: 'HTML5 error', 100: 'video not found',
            101: 'embedding disabled by uploader', 150: 'embedding disabled by uploader' };
          const m = map[e.data] || ('error ' + e.data);
          clearAllLoadTimers();
          if ((e.data === 101 || e.data === 150) && currentLoad && !native) {
            startNative(currentLoad);
            return;
          }
          showError('Cannot play this video (' + m + ')', 'onError ' + e.data + ': ' + m);
        },
      },
    });
  };

  function sendMetaIfReady() {
    if (metaSent) return;
    const dur = curDuration();
    const data = yt && yt.getVideoData ? yt.getVideoData() : null;
    if (dur > 0 || (data && data.title)) {
      metaSent = true;
      player.meta({
        videoId: data?.video_id || '',
        title: data?.title || '',
        channelName: data?.author || '',
        durationSeconds: dur,
        thumbnailUrl: data?.video_id ? `https://i.ytimg.com/vi/${data.video_id}/maxresdefault.jpg` : '',
        chapters: [],
      });
    }
  }

  // Buffering tracker — logs how long each stall lasts (with position + videoId),
  // so the "buffers a long time at the start / near the end" bug is diagnosable
  // from the session log instead of guessed at.
  let bufferingSince = 0;
  function logBuffering(end) {
    if (end) {
      if (bufferingSince) {
        log('buffering end ' + badge.textContent + ' after ' +
          Math.round(Date.now() - bufferingSince) + 'ms @ ' + Math.round(curTime()) +
          's/' + Math.round(curDuration()) + 's');
        bufferingSince = 0;
      }
      return;
    }
    if (!bufferingSince) {
      bufferingSince = Date.now();
      log('buffering start ' + badge.textContent + ' @ ' + Math.round(curTime()) +
        's/' + Math.round(curDuration()) + 's loaded=' +
        (yt.getVideoLoadedFraction ? yt.getVideoLoadedFraction().toFixed(2) : '?'));
    }
  }

  let stallUiTimer = null;
  const STALL_UI_DELAY_MS = 2000;
  function onYtState(stateCode) {
    if (stateCode !== YTS.BUFFERING) { clearTimeout(stallUiTimer); stallUiTimer = null; }
    if (native) return; // the (failed) embed's late events mean nothing now
    switch (stateCode) {
      case YTS.PLAYING:
        // Suspended by the manager (blue/red switch): keep the video paused and do
        // not leak a "playing" to the reducer or the phone.
        if (suspended) { try { yt.pauseVideo(); } catch {} break; }
        // Suppress an auto-resume that follows a seek-while-paused.
        if (Date.now() < keepPausedUntil) { try { yt.pauseVideo(); } catch {} break; }
        logBuffering(true);
        if (!errorIdleId) clearError();
        setTimeout(() => { if (ytState() === YTS.PLAYING) clearAllLoadTimers(); }, 2000);
        sendMetaIfReady();
        player.canPlay(false);
        player.playing();
        probeCaptions();
        // A background-prepared cast (started from the home screen) has now really
        // begun playing — tell the manager so it reveals us without a Loading screen.
        if (preparing) { preparing = false; onReady(); }
        break;
      case YTS.ENDED:
        logBuffering(true);
        log('ended ' + badge.textContent + ' @ ' + Math.round(curTime()) + 's/' + Math.round(curDuration()) + 's');
        if (!metaSent && curDuration() <= 0) {
          clearAllLoadTimers();
          showError('Cannot play this video', 'ENDED without metadata — ' + badge.textContent);
        }
        break;
      case YTS.PAUSED:
        player.paused();
        break;
      case YTS.BUFFERING:
        logBuffering(false);
        // Plenty of data buffered → not a network rebuffer but a short decoder
        // hiccup (typically YouTube switching quality), which the stall watchdog
        // heals within ~1 s. Don't flash the buffering screen for that; show it
        // only if the freeze lasts. A real rebuffer (nothing ahead) shows at once.
        clearTimeout(stallUiTimer);
        if (aheadSec() > 4) {
          stallUiTimer = setTimeout(() => { if (ytState() === YTS.BUFFERING) player.stall(); }, STALL_UI_DELAY_MS);
        } else {
          player.stall();
        }
        break;
      case YTS.CUED:
        probeCaptions();
        break;
      default:
        break;
    }
  }

  // Stuck-state watchdogs (spec: Problem A/B/C).
  let unstartedTimer = null;
  let cuedKickTimer = null;
  let cuedFailTimer = null;
  let masterTimer = null;

  const UNSTARTED_TIMEOUT_MS = 10000;
  const CUED_KICK_MS = 3000;
  const CUED_FAIL_MS = 7000;
  const MASTER_TIMEOUT_MS = 20000;

  function ytState() {
    try { return yt && yt.getPlayerState ? yt.getPlayerState() : null; } catch { return null; }
  }

  function clearAllLoadTimers() {
    clearTimeout(unstartedTimer); unstartedTimer = null;
    clearTimeout(cuedKickTimer); cuedKickTimer = null;
    clearTimeout(cuedFailTimer); cuedFailTimer = null;
    clearTimeout(masterTimer); masterTimer = null;
  }

  function doLoad(l) {
    const viaNative = nativeOnly();
    log('load ' + l.videoId + ' @ ' + Math.round(l.position || 0) + 's' + (viaNative ? ' (native)' : ''));
    // A native video was playing — RaspiCast's player takes over again. In
    // native-only mode leanback simply switches to the next video instead.
    if (!viaNative) stopNative();
    currentLoad = { videoId: l.videoId, position: l.position || 0 };
    if (foreground && !viaNative) setLayersVisible(true);
    bufferingSince = 0;
    clearError();
    clearAllLoadTimers();
    keepPausedUntil = 0;
    streaming = true;
    updateIdleHint(); // a video is loading → drop the "cast from your app" screen
    metaSent = false;
    loadSeq++;
    cancelFade();
    player.load(l.videoId);
    badge.textContent = l.videoId;
    ccOn = false; ccAvailable = false; ccTracks = [];
    player.captionsState({ available: false, enabled: false });
    sponsor.load(l.videoId);
    clearInterval(durPoll);

    if (viaNative) { startNative(currentLoad, 'native'); return; }
    yt.loadVideoById({ videoId: l.videoId, startSeconds: l.position || 0 });

    unstartedTimer = setTimeout(() => {
      const st = ytState();
      if (st === YTS.UNSTARTED || st === null) {
        clearAllLoadTimers();
        showError(
          'Video not available for embedding (region-blocked or embedded playback disabled)',
          'UNSTARTED for ' + UNSTARTED_TIMEOUT_MS + 'ms — ' + l.videoId
        );
      }
    }, UNSTARTED_TIMEOUT_MS);

    cuedKickTimer = setTimeout(() => {
      if (ytState() !== YTS.CUED) return;
      try { yt.playVideo(); } catch {}
      cuedFailTimer = setTimeout(() => {
        if (ytState() !== YTS.PLAYING) {
          clearAllLoadTimers();
          showError(
            'Video does not start automatically',
            'CUED, playVideo() did not start playback — ' + l.videoId
          );
        }
      }, CUED_FAIL_MS);
    }, CUED_KICK_MS);

    masterTimer = setTimeout(() => {
      const st = ytState();
      if (st === YTS.PLAYING) return;
      clearAllLoadTimers();
      const msg = (st === null || st === YTS.UNSTARTED)
        ? 'Video not available (embedding disabled)'
        : (st === YTS.CUED)
        ? 'Video does not start automatically'
        : 'Cannot load video (timeout)';
      showError(msg, 'master-timeout state=' + st + ' id=' + l.videoId);
    }, MASTER_TIMEOUT_MS);

    let tries = 0;
    durPoll = setInterval(() => {
      tries += 1;
      sendMetaIfReady();
      if (curDuration() > 0 || tries > 40) {
        clearInterval(durPoll);
        reportState();
        probeCaptions();
      }
    }, 150);
  }

  // --- native fallback (embedding disabled → leanback plays it) ---------------
  // reason: 'fallback' (the embed refused it) | 'native' (native-only mode).
  function startNative(l, reason = 'fallback') {
    if (!ctx.nativePlay) return;
    clearAllLoadTimers();
    clearError();
    if (yt && ready) { try { yt.stopVideo(); } catch {} }
    if (native) clearTimeout(native.failTimer); // native → native: leanback switches video
    const vol = want.vol ?? 100;
    native = {
      videoId: l.videoId, playing: false, failTimer: null,
      state: { yts: YTS.BUFFERING, t: l.position || 0, d: 0, vol, muted: want.muted },
    };
    log(reason === 'native'
      ? 'native ' + l.videoId + ': native-only mode — playing it in the YouTube TV app'
      : 'native fallback ' + l.videoId + ': embedding disabled by uploader — playing it in the YouTube TV app');
    setLayersVisible(false);
    player.stall();
    const n = native;
    n.failTimer = setTimeout(() => {
      if (native === n && !n.playing) nativeFailed('did not start within ' + NATIVE_FAIL_MS / 1000 + ' s');
    }, NATIVE_FAIL_MS);
    ctx.nativePlay({ videoId: l.videoId, position: l.position || 0, volume: vol, muted: want.muted });
  }

  // Leave native mode (new load / cast ended / failure). Safe to call any time.
  function stopNative() {
    if (!native) return;
    clearTimeout(native.failTimer);
    native = null;
    ctx.nativeStop?.();
    if (foreground) setLayersVisible(true);
  }

  function nativeFailed(why) {
    const id = native?.videoId || currentLoad?.videoId || '?';
    stopNative();
    if (nativeOnly()) showError('Cannot play this video in the YouTube TV player', 'native playback failed for ' + id + ': ' + why);
    else showError('Cannot play this video (embedding disabled by uploader)',
      'onError 150: embedding disabled by uploader — native fallback failed for ' + id + ': ' + why);
  }

  // Commands while native → leanback. Returns true if handled.
  function dispatchNative(cmd) {
    switch (cmd.type) {
      case 'pause': ctx.nativeControl?.({ action: 'pause' }); return true;
      case 'resume': ctx.nativeControl?.({ action: 'resume' }); return true;
      case 'seek': ctx.nativeControl?.({ action: 'seek', position: cmd.position }); return true;
      case 'volume': {
        setWantedVolume(cmd.level, cmd.muted, 'phone');
        ctx.nativeControl?.({ action: 'volume', level: Math.max(0, Math.min(100, cmd.level)), muted: !!cmd.muted });
        return true;
      }
      case 'subtitles': return true; // leanback has its own CC menu
      case 'idle': stopNative(); return false; // + the usual idle cleanup
      default: return false;
    }
  }

  // Events from leanback (tv-browse.js via the manager).
  function onNative(msg) {
    if (!native || (msg.videoId && msg.videoId !== native.videoId)) return;
    if (msg.type === 'nativeState') {
      const prev = native.state.yts;
      native.state = { yts: msg.yts, t: msg.t || 0, d: msg.d || 0, vol: msg.vol, muted: !!msg.muted };
      if (!native.playing && msg.yts === YTS.PLAYING) {
        native.playing = true;
        clearTimeout(native.failTimer);
        log('native playing ' + native.videoId + ' @ ' + Math.round(msg.t) + 's/' + Math.round(msg.d) + 's');
        if (preparing) { preparing = false; onReady(); }
      }
      if (msg.yts === YTS.ENDED && prev !== YTS.ENDED) {
        log('ended (native) ' + native.videoId + ' @ ' + Math.round(msg.t) + 's/' + Math.round(msg.d) + 's');
      }
      reportState();
    } else if (msg.type === 'nativeClosed') {
      // BACK inside leanback's player = the user is done with this video.
      log('native closed by the user — ' + native.videoId);
      command('stop');
      if (foreground) goHome();
      else { stopNative(); player.idle(); streaming = false; updateIdleHint(); }
    } else if (msg.type === 'nativeError') {
      nativeFailed(msg.error || 'leanback error');
    }
  }

  // --- SSE command channel (routed in by the manager via dispatch) ------------
  function dispatch(cmd) {
    if (cmd.type === 'nav') { player.nav({ hasNext: !!cmd.hasNext, hasPrevious: !!cmd.hasPrevious }); return; }
    if (cmd.type === 'queue') { applyQueue(cmd); return; }
    if (cmd.type === 'recs') {
      // Personalised related videos for the current video → "Recommended for you"
      // row; their titles/durations also enrich the queue cards (up next is usually one).
      const items = Array.isArray(cmd.items) ? cmd.items : [];
      seedMeta(items);
      player.recs({ videoId: cmd.videoId, personalized: !!cmd.personalized, items });
      applyQueue();
      return;
    }
    if (cmd.type === 'queued') {
      const item = cmd.item ? { ...cmd.item, ...cachedMeta(cmd.item.videoId) } : null;
      player.queued({ item, position: cmd.position, addedBy: cmd.addedBy, playsNext: cmd.playsNext, batch: cmd.batch });
      if (cmd.item?.videoId && !hasMeta(cmd.item.videoId)) prefetch([cmd.item.videoId]).then(() => applyQueue());
      return;
    }
    if (native && cmd.type !== 'load' && dispatchNative(cmd)) return;
    // Native-only mode never needs the IFrame player for a cast.
    if (cmd.type === 'load' && nativeOnly()) { pendingLoad = null; doLoad(cmd); return; }
    if (cmd.type === 'idle') { onIdle(); return; }
    if (!yt || !ready) { if (cmd.type === 'load') pendingLoad = cmd; return; }
    switch (cmd.type) {
      case 'load': doLoad(cmd); break;
      case 'pause': fadeOut('pause'); break;
      case 'resume':
        cancelFade();
        keepPausedUntil = 0;
        yt.playVideo();
        break;
      case 'seek':
        if (player.getState().playback === PLAYBACK.PAUSED) {
          keepPausedUntil = Date.now() + 1500;
          yt.seekTo(cmd.position, true);
          try { yt.pauseVideo(); } catch {}
        } else {
          yt.seekTo(cmd.position, true);
        }
        if (Date.now() > localSeekUntil) player.senderSeek(cmd.position);
        break;
      case 'volume':
        setWantedVolume(cmd.level, cmd.muted, 'phone');
        yt.setVolume(Math.max(0, Math.min(100, cmd.level)));
        cmd.muted ? yt.mute() : yt.unMute();
        player.senderVolume(Math.max(0, Math.min(100, cmd.level)), !!cmd.muted);
        break;
      case 'subtitles':
        applyAppSubtitles(cmd.languageCode || '', cmd.raw || {});
        break;
    }
  }

  // The receiver went idle (cast ended). Clean up the player; the manager
  // foregrounds the home shell afterwards.
  function onIdle() {
    stopNative();
    clearError();
    clearAllLoadTimers();
    pendingLoad = null;
    fadeOut('stop');
    player.idle();
    streaming = false;
    updateIdleHint();
    badge.textContent = 'idle';
  }

  // --- queue -----------------------------------------------------------------
  let lastQueue = { videoIds: [], currentIndex: 0 };
  function applyQueue(cmd) {
    if (cmd && Array.isArray(cmd.videoIds)) lastQueue = { videoIds: cmd.videoIds, currentIndex: cmd.currentIndex || 0 };
    const { videoIds, currentIndex } = lastQueue;
    const items = videoIds.map((id) => {
      const m = cachedMeta(id);
      return { videoId: id, title: m.title, channelName: m.channelName, thumbnailUrl: m.thumbnailUrl, durationSeconds: m.durationSeconds || 0 };
    });
    player.queue({ items, currentIndex });
    // Only ids never looked up — a failed lookup stays title-less (see hasMeta).
    const missing = videoIds.filter((id) => !cachedMeta(id).title && !hasMeta(id));
    if (missing.length) prefetch(missing).then(() => applyQueue());
  }

  // --- captions (IFrame API, best-effort) -------------------------------------
  function readTracklist() {
    for (const m of CC_MODULES) {
      try { const t = yt.getOption(m, 'tracklist'); if (t && t.length) return t; } catch {}
    }
    return [];
  }

  function loadTracklist(tries = 12, interval = 250) {
    return new Promise((resolve) => {
      if (!yt || !yt.loadModule) return resolve([]);
      CC_MODULES.forEach((m) => { try { yt.loadModule(m); } catch {} });
      let n = 0;
      const tick = () => {
        const t = readTracklist();
        if (t.length) { ccTracks = t; return resolve(t); }
        if (++n >= tries) return resolve([]);
        setTimeout(tick, interval);
      };
      setTimeout(tick, interval);
    });
  }

  function probeCaptions() {
    if (!yt || !yt.loadModule) return;
    loadTracklist().then((tracks) => {
      ccAvailable = tracks.length > 0;
      if (!ccOn) { for (const m of CC_MODULES) { try { yt.setOption(m, 'track', {}); } catch {} } }
      player.captionsState({ available: ccAvailable, enabled: ccOn });
    });
  }

  function pickTrack(tracks) {
    const want = (navigator.language || '').slice(0, 2).toLowerCase();
    return tracks.find((t) => (t.languageCode || '').slice(0, 2).toLowerCase() === want) || tracks[0];
  }

  function applyCaptionTrack(track) {
    for (const m of CC_MODULES) {
      try { yt.setOption(m, 'track', track); } catch {}
      try { yt.setOption(m, 'fontSize', 1); } catch {}
    }
    ccOn = true;
    ccAvailable = true;
    ccCurrentLang = track?.languageCode || '';
    player.captionsState({ available: true, enabled: true });
  }

  function setCaptions(on) {
    if (!yt) return;
    if (!on) {
      for (const m of CC_MODULES) { try { yt.setOption(m, 'track', {}); } catch {} }
      ccOn = false; ccCurrentLang = '';
      player.captionsState({ available: ccAvailable, enabled: false });
      notifyReceiverSubtitles(false, '');
      return;
    }
    const enableFrom = (tracks) => {
      if (tracks.length) {
        applyCaptionTrack(pickTrack(tracks));
      } else {
        ccOn = true;
        player.captionsState({ available: ccAvailable, enabled: true });
      }
      notifyReceiverSubtitles(true, ccCurrentLang);
    };
    if (ccTracks.length) enableFrom(ccTracks);
    else loadTracklist().then(enableFrom);
  }

  function notifyReceiverSubtitles(on, languageCode) {
    command('subtitles', { on, languageCode: on ? (languageCode || '') : '' });
  }

  function applyAppSubtitles(languageCode, raw) {
    log('setSubtitlesTrack payload: ' + JSON.stringify(raw));
    if (!yt || !yt.loadModule) return;
    CC_MODULES.forEach((m) => { try { yt.loadModule(m); } catch {} });
    if (languageCode) {
      const track = { languageCode };
      if (raw && raw.trackName) track.name = raw.trackName;
      for (const m of CC_MODULES) {
        try { yt.setOption(m, 'track', track); } catch {}
        try { yt.setOption(m, 'fontSize', 1); } catch {}
      }
      ccTracks = [track];
      ccOn = true; ccAvailable = true; ccCurrentLang = languageCode;
    } else {
      for (const m of CC_MODULES) { try { yt.setOption(m, 'track', {}); } catch {} }
      ccOn = false; ccCurrentLang = '';
    }
    player.captionsState({ available: ccAvailable, enabled: ccOn });
  }

  // --- live state sync --------------------------------------------------------
  // Gate on `foreground` (not the old #idle proxy): while suspended/backgrounded
  // we neither drive the UI nor report state to the phone.
  setInterval(() => {
    if (!foreground || native) return;
    if (!yt || !ready || !yt.getDuration) return;
    const dur = curDuration();
    const pos = curTime();
    const loaded = yt.getVideoLoadedFraction ? yt.getVideoLoadedFraction() : 0;
    const muted = yt.isMuted && yt.isMuted();
    player.status({
      positionSeconds: pos,
      bufferedUntilSeconds: dur * (loaded || 0),
      volumePercent: Math.round((yt.getVolume && yt.getVolume()) || 0),
      muted: !!muted,
    });
    sponsor.check(pos, () => player.repaint());
  }, 250);

  // --- state feedback (browser -> server) ------------------------------------
  let reportingInFlight = false;
  function reportState() {
    if (!foreground) return; // don't leak state while suspended/backgrounded
    if (reportingInFlight) return;
    let body;
    if (native) {
      const n = native.state;
      body = { yt: n.yts, position: n.t || 0, duration: n.d || 0, vol: n.vol, muted: !!n.muted, fading: false, native: true };
    } else try {
      if (!yt || !ready || !yt.getPlayerState) return;
      let yts = yt.getPlayerState();
      if (yts === YTS.PLAYING && Date.now() < keepPausedUntil) yts = YTS.PAUSED;
      body = { yt: yts, position: yt.getCurrentTime() || 0, duration: yt.getDuration() || 0,
        vol: yt.getVolume?.(), muted: !!yt.isMuted?.(), fading: !!fade };
    } catch { return; }
    reportingInFlight = true;
    fetch('/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(() => {}).finally(() => { reportingInFlight = false; });
  }
  setInterval(() => { if (foreground) reportState(); }, 1000);

  // --- decoder-stall watchdog -------------------------------------------------
  // The Pi's V4L2 H.264 decoder occasionally WEDGES mid-stream: the player stays
  // PLAYING/BUFFERING with data buffered well ahead of the playhead, yet
  // currentTime stops advancing and no new frames come out (readyState falls to
  // HAVE_CURRENT_DATA). The phone then sees no progress and eventually drops the
  // cast. Flushing the decode pipeline recovers it INSTANTLY — which is exactly
  // why a manual pause/play (or a seek) "fixes" both the frozen picture and the
  // lost audio. We reproduce the wedge on the Pi and confirm a micro-seek snaps
  // readyState back to HAVE_ENOUGH and playback resumes. So: detect the wedge and
  // self-heal with an imperceptible 0.1 s seek before the viewer (or the sender)
  // ever notices; escalate to a pause/play flush if a wedge refuses to clear.
  //
  // Most wedges happen exactly when YouTube switches quality mid-stream (start-up
  // ramp, ABR step) — measured on the Pi: BUFFERING with 20-40 s buffered ahead
  // for 3-4 s until the old 2.5 s threshold healed it. BUFFERING with that much
  // data ahead is never a network stall, so heal it after ~1 s; a freeze that
  // still claims PLAYING keeps the conservative 2.5 s.
  let stallT = 0, stallSince = 0, lastHealAt = 0, healStreak = 0;
  setInterval(() => {
    if (!foreground || !streaming || !yt || !ready || native) return;
    if (Date.now() < keepPausedUntil) return;           // an intentional pause, not a wedge
    const st = ytState();
    if (st !== YTS.PLAYING && st !== YTS.BUFFERING) { stallSince = 0; healStreak = 0; return; }
    const t = curTime();
    const now = Date.now();
    if (stallSince === 0 || t > stallT + 0.25) {         // genuine forward progress
      stallT = t; stallSince = now; healStreak = 0; return;
    }
    // Frozen while it should be advancing. Treat as a decoder wedge ONLY when data
    // is buffered comfortably ahead — a real network rebuffer has nothing ahead,
    // so leave that for YouTube's ABR to handle rather than seek-fighting it.
    const ahead = aheadSec();
    const frozenFor = now - stallSince;
    const wedged = (st === YTS.BUFFERING && ahead > 4) ? frozenFor >= 1000 : frozenFor >= 2500;
    if (!wedged || ahead <= 2 || now - lastHealAt < 2500) return;
    lastHealAt = now;
    healStreak += 1;
    if (healStreak >= 3) {
      log('decoder stall persists at ' + t.toFixed(1) + 's — pause/play flush');
      try { yt.pauseVideo(); setTimeout(() => { try { yt.playVideo(); } catch {} }, 250); } catch {}
      healStreak = 0;
    } else {
      log('decoder stall at ' + t.toFixed(1) + 's, ' + ahead.toFixed(1) + 's buffered ahead — micro-seek recover');
      try { yt.seekTo(t + 0.1, true); yt.playVideo(); } catch {}
    }
    stallT = t; stallSince = now;
  }, 250);

  // --- remote / keyboard (called by the manager) ------------------------------
  // Returns true if the key was consumed.
  function handleKey(e) {
    // On the error screen, BACK returns home immediately so the user can never get
    // stuck on it (the error overlay sits above the player UI's confirm dialog).
    if (errBox.style.display === 'block' && toLogicalKey(e) === KEY.BACK) {
      command('stop');
      goHome();
      return true;
    }
    // Nothing playing (the "Cast a video…" idle card): the hidden player UI must
    // not take keys — BACK would open its invisible, modal "End stream?" dialog,
    // which then swallows every key (incl. UP for the notch) and traps the user.
    // Release everything so the manager handles UP (notch) and BACK (home).
    if (!streaming) return false;
    // Native fallback: leanback (the Browse frame) has the remote. A key landing
    // here means focus slipped back to this page — BACK ends the video, anything
    // else hands focus back to leanback (UP stays free for the notch).
    if (native) {
      const k = toLogicalKey(e);
      if (k === KEY.BACK) { command('stop'); goHome(); return true; }
      if (k === KEY.UP) return false;
      ctx.nativeShow?.();
      return true;
    }
    // A video picked in the Browse app: BACK goes straight back to Browse, like
    // the YouTube TV app — no "End stream?" dialog (there's no phone session to
    // protect) and no "close the controls first" step.
    if (ctx.directBack?.() && toLogicalKey(e) === KEY.BACK) {
      command('stop');
      goHome();
      return true;
    }
    if (sponsor.handleKey(e)) return true;
    // Release UP only at the VERY top of the player UI so the manager can open the
    // app notch ("navigate all the way up"). The top is the Up-next card if one
    // exists, otherwise the scrubber — so UP from the scrubber must still reach the
    // Up-next card (let the reducer consume it) when there's a queued next video.
    if (toLogicalKey(e) === KEY.UP) {
      const s = player.getState();
      const o = s.overlay;
      const hasUpNext = s.queue.currentIndex + 1 < s.queue.items.length;
      const atTop = o.focus === FOCUS.UPNEXT || (o.focus === FOCUS.SCRUBBER && !hasUpNext);
      if (o.visible && !o.queueOpen && atTop) return false;
    }
    if (player.handleKey(e)) return true;
    return false;
  }

  // --- idle auto-reload (clear IFrame memory after long idle) ------------------
  // Reload the kiosk page only after the player has been UNUSED for 4 h and the TV
  // sits on the home screen. Uses the MONOTONIC clock: the Pi has no RTC and boots
  // with a stale time that NTP later jumps forward by hours — with Date.now() that
  // jump looked like "4 h idle" and reloaded the page right as a cast started
  // (2026-11-25). Any cast/playback/foreground time counts as activity.
  const IDLE_RELOAD_MS = 4 * 60 * 60 * 1000;
  let lastPlayerUse = performance.now();
  setInterval(() => {
    if (foreground || streaming || preparing) { lastPlayerUse = performance.now(); return; }
    if (performance.now() - lastPlayerUse < IDLE_RELOAD_MS) return;
    if (window.__apps?.current?.() !== 'home') return; // never yank Browse/Screen Cast
    log('idle auto-reload after ' + Math.round((performance.now() - lastPlayerUse) / 60000) + ' min unused');
    location.reload();
  }, 60 * 1000);

  // --- settings (progress-line option) ---------------------------------------
  fetch('/settings').then((r) => (r.ok ? r.json() : null)).then((s) => {
    if (s && s.player) options = { ...options, ...s.player };
  }).catch(() => {});

  // --- app lifecycle (driven by the manager) ----------------------------------
  // prepare(): load + play a cast in the BACKGROUND while the home screen shows a
  // "starting a video…" hint. Layers stay hidden and no state is reported; the
  // moment playback actually begins, onReady() fires (see onYtState PLAYING) so the
  // manager swaps to us — the viewer never sees the player's "Loading video" screen
  // on the way in from home. Decoupled from suspend()/show() so the onYtState
  // PLAYING `suspended` guard doesn't force-pause this background playback.
  function prepare() {
    preparing = true;
    suspended = false;
    foreground = false;
    setLayersVisible(false);
    updateIdleHint();
  }

  // show(): reveal the player layers and take foreground. Does NOT start playback
  // — a `load` dispatch (or resume()) drives the media.
  function show() {
    preparing = false;
    suspended = false;
    foreground = true;
    setLayersVisible(!native);
    if (native) ctx.nativeShow?.();
    updateIdleHint();
  }

  // suspend(): PAUSE and hide. Keep the cast session + position (command('pause'),
  // the receiver keeps #streaming true + heartbeats the phone), so resume() is
  // instant and the phone shows "paused". Clear all load/error timers so none of
  // them fires goHome() while we're in the background.
  function suspend() {
    foreground = false;
    preparing = false;
    if (streaming) {
      suspended = true;
      command('pause');
      fadeOut('pause');
      clearAllLoadTimers();
      clearError();
    }
    if (native) { ctx.nativeControl?.({ action: 'pause' }); ctx.nativeHide?.(); }
    setLayersVisible(false);
    updateIdleHint();
  }

  // resume(): reveal + resume playback from the paused position.
  function resume() {
    suspended = false;
    foreground = true;
    setLayersVisible(!native);
    updateIdleHint();
    if (native) {
      ctx.nativeShow?.();
      if (streaming) { command('resume'); ctx.nativeControl?.({ action: 'resume' }); }
      return;
    }
    if (streaming) {
      cancelFade();
      command('resume');
      try { if (yt && yt.playVideo) yt.playVideo(); } catch {}
    }
  }

  // stop(): end the cast from the TV and return home.
  function stop() {
    command('stop');
    goHome();
  }

  // Voice input (manager): pause a PLAYING video while the microphone listens —
  // the TV's sound would end up in the recording, and decoding competes with the
  // speech recognition for the CPU (3 s → 20 s+). Returns true if it paused.
  function pauseForVoice() {
    if (!streaming || suspended || !foreground) return false;
    if (native) {
      if (native.state.yts !== YTS.PLAYING) return false;
      command('pause');
      ctx.nativeControl?.({ action: 'pause' });
      return true;
    }
    if (player.getState().playback !== PLAYBACK.PLAYING) return false;
    command('pause');
    fadeOut('pause');
    return true;
  }
  function resumeAfterVoice() {
    if (!streaming || suspended || !foreground) return;
    if (native) { command('resume'); ctx.nativeControl?.({ action: 'resume' }); return; }
    cancelFade();
    command('resume');
    try { if (yt && yt.playVideo) yt.playVideo(); } catch {}
  }

  return {
    id: 'youtube',
    name: 'Cast YouTube',
    pauseForVoice,
    resumeAfterVoice,
    icon: 'youtube',
    el: $('player'),
    show,
    prepare,
    suspend,
    resume,
    stop,
    handleKey,
    dispatch,
    isCasting: () => streaming,
    setPlayerMode,
    onNative,
    isNative: () => !!native,
    // expose for debugging / self-verification via CDP
    _player: player,
  };
}
