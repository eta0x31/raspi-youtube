// Runs in the YouTube page's MAIN world at document_start. YouTube picks its
// streaming codec from what the browser claims it can play. The Pi 4 only has a
// HARDWARE decoder for H.264 (VP9/AV1 fall back to software → 1080p pegs the CPU
// and stutters). So we report VP9/AV1 as unsupported, which makes YouTube serve
// H.264 → the V4L2 decoder (/dev/video10) engages → smooth, low CPU.
//
// Also pre-sets the GDPR consent cookie (SOCS=CAI) so the YouTube embed player
// can initialise without showing a "Before you continue" overlay. Without this
// cookie the embed never fires onReady and all casts hang on "Loading Video".
(function () {
  'use strict';

  // Set GDPR consent cookie before YouTube's JS runs. Runs at document_start in
  // every YouTube frame (main site + embed iframe), so the cookie is available
  // when YouTube checks it during player initialisation.
  if (!document.cookie.includes('SOCS=')) {
    const maxAge = 2 * 365 * 24 * 3600;
    document.cookie = 'SOCS=CAI; domain=.youtube.com; path=/; secure; SameSite=None; max-age=' + maxAge;
  }
  const BLOCK = /vp0?9|vp9|av01|av1/i;

  const origMSE = window.MediaSource && MediaSource.isTypeSupported;
  if (origMSE) {
    MediaSource.isTypeSupported = function (mime) {
      if (typeof mime === 'string' && (BLOCK.test(mime) || mimeOverCap(mime))) return false;
      return origMSE.call(MediaSource, mime);
    };
  }

  const origCanPlay = HTMLMediaElement.prototype.canPlayType;
  if (origCanPlay) {
    HTMLMediaElement.prototype.canPlayType = function (mime) {
      if (typeof mime === 'string' && BLOCK.test(mime)) return '';
      return origCanPlay.call(this, mime);
    };
  }

  // Resolution / frame-rate cap. YouTube asks decodingInfo() once per format
  // (width, height, framerate) and only streams the ones reported supported.
  // Measured on the Pi 4 (2026-12-01): 1080p25/30 H.264 plays clean (~1 % dropped
  // frames), but 60 fps does not — 1080p60 drops ~47 % of frames, 720p60 ~33 %.
  // YouTube's ABR notices after ~20-30 s and steps down, and that mid-stream
  // resolution switch wedges the V4L2 decoder → a "buffering" freeze with 20-40 s
  // of data in the buffer. So never offer high-frame-rate formats: 60 fps uploads
  // play as 480p30 (YouTube has no 720p30 for them), everything else up to 1080p.
  // Override for testing (in the youtube.com frame):
  //   localStorage['raspicast-video-cap'] = '{"maxHeight":1080,"hfrMaxHeight":720}'
  let CAP = { maxHeight: 1080, hfrMaxHeight: 0 }; // hfr = frame rate above 30
  // The home-screen background video (public/ui/backgrounds.js) is the only
  // player on youtube-nocookie.com. It plays for hours behind a scrim and the
  // home UI, so 720p looks the same there but costs well under half the decode
  // and upload work of 1080p — at 1080p it held the Pi at ~45 % CPU while idle.
  if (/(^|\.)youtube-nocookie\.com$/.test(location.hostname)) CAP.maxHeight = 720;
  try {
    const o = JSON.parse(localStorage.getItem('raspicast-video-cap') || 'null');
    if (o && typeof o === 'object') CAP = Object.assign(CAP, o);
  } catch (_e) { /* storage blocked */ }
  // Hard ceiling: never more than Full HD, whatever the override says. Above
  // 1080p there are only VP9/AV1 streams anyway (software decode on the Pi).
  CAP.maxHeight = Math.min(Number(CAP.maxHeight) || 1080, 1080);
  CAP.hfrMaxHeight = Math.min(Number(CAP.hfrMaxHeight) || 0, CAP.maxHeight);
  // YouTube also probes MediaSource.isTypeSupported('video/mp4; codecs="…";
  // width=3840; height=2160; framerate=30') — refuse those over the cap too.
  function mimeOverCap(mime) {
    const h = /(?:^|;)\s*height=(\d+)/i.exec(mime);
    const f = /(?:^|;)\s*framerate=([\d.]+)/i.exec(mime);
    return overCap({ height: h ? +h[1] : 0, framerate: f ? +f[1] : 0 });
  }
  function overCap(v) { return !!v && (
    (v.height > CAP.maxHeight) || (v.framerate > 31 && v.height > CAP.hfrMaxHeight)
  ); }

  // Newer path used by some players.
  if (window.navigator && navigator.mediaCapabilities && navigator.mediaCapabilities.decodingInfo) {
    const orig = navigator.mediaCapabilities.decodingInfo.bind(navigator.mediaCapabilities);
    navigator.mediaCapabilities.decodingInfo = function (cfg) {
      try {
        const ct = cfg && cfg.video && cfg.video.contentType;
        if ((ct && BLOCK.test(ct)) || overCap(cfg && cfg.video)) {
          return Promise.resolve({ supported: false, smooth: false, powerEfficient: false });
        }
      } catch (_e) {
        /* fall through */
      }
      return orig(cfg);
    };
  }
})();
