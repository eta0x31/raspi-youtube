// Best-effort in-player ad suppression for the YouTube embed. Runs inside the
// youtube.com iframe. Keeps Pi-Chromium (so V4L2 HW decode stays) instead of
// switching to Brave. Not a true network ad-blocker — it skips/fast-forwards the
// in-player video ads, which is what matters on a cast appliance.
(function () {
  'use strict';

  let mutedByUs = false;

  function handle() {
    // 1) Click any skip button the moment it appears.
    const skip = document.querySelector(
      '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, .ytp-ad-skip-button-container button'
    );
    if (skip) skip.click();

    // 2) Close overlay/banner ads.
    const overlayClose = document.querySelector('.ytp-ad-overlay-close-button, .ytp-ad-overlay-close-container');
    if (overlayClose) overlayClose.click();

    // 3) While a video ad is showing, mute it and fast-forward to its end.
    const player = document.querySelector('.html5-video-player');
    const video = document.querySelector('video.html5-main-video, video');
    const adShowing = player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'));
    if (adShowing && video) {
      if (!video.muted) {
        video.muted = true;
        mutedByUs = true;
      }
      if (Number.isFinite(video.duration) && video.duration > 0 && video.currentTime < video.duration - 0.2) {
        try {
          video.currentTime = video.duration;
        } catch (_e) {
          /* some ads block seeking; the skip button above still handles most */
        }
      }
    } else if (mutedByUs && video) {
      // Content resumed — clear ONLY the mute we set for the ad (never fight the
      // user's own mute coming from the phone via the Lounge volume control).
      video.muted = false;
      mutedByUs = false;
    }
  }

  // Poll frequently; ads appear/disappear without navigation.
  setInterval(handle, 400);
  document.addEventListener('DOMContentLoaded', handle);
})();
