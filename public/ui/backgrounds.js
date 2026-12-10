// Home-screen background controller.
//
// Two modes, both fed one item at a time by the receiver (GET /api/background/next,
// see src/Backgrounds.js), so nothing is stored on the device:
//
//   photos  a crossfading slideshow; a new photo every `photoDuration`
//   videos  a muted YouTube video without controls, full screen behind the home
//           UI, started at a random point; a new one every `videoDuration` (or
//           when one ends)
//
// The Pi has one hardware video decoder. The video player is therefore DESTROYED
// (not paused) whenever the home screen is not active — a cast, Browse, screen
// share, or a cast being prepared behind the home screen (see app.js).
//
// next() skips what is on screen (the home screen's "Next" tile); a skipped item
// never comes back. When there is nothing to show (offline, nothing found) the
// home screen keeps its plain colour and tries again a little later.

const FADE_MS = 800; // matches the opacity transitions in home.css
const RETRY_MS = 30000;
const VIDEO_START_TIMEOUT_MS = 25000;
const YT_PLAYING = 1;
const YT_ENDED = 0;

export class BackgroundController {
  constructor(bgEl, homeEl) {
    this.bgEl = bgEl;
    this.homeEl = homeEl;
    this.bg = null;
    this.active = false;
    this.timer = null;
    this.gen = 0; // bumped on every apply/stop: drops answers that arrive too late

    // two stacked layers for crossfading photos
    this.a = document.createElement('div');
    this.b = document.createElement('div');
    this.a.className = this.b.className = 'bg-layer';
    this.front = this.a;
    this.photoItem = null; // the photo on screen

    // the video player lives in this box (created on demand, see _ensurePlayer)
    this.videoBox = document.createElement('div');
    this.videoBox.className = 'bg-video';
    this.player = null;
    this.playerReady = null;
    this.videoItem = null;
    this.videoStart = 0;
    this.seekWorks = true; // until a mid-video start fails once
    this.startTimer = null;

    bgEl.append(this.a, this.b, this.videoBox);
  }

  /**
   * Apply the background settings ({ mode, photoCategory, videoCategory,
   * photoDuration, videoDuration }) and start over with a fresh item. Unchanged
   * settings (e.g. only the accent colour changed) keep what is on screen.
   */
  apply(bg) {
    const showing = !!(this.photoItem || this.videoItem);
    if (showing && JSON.stringify(bg) === JSON.stringify(this.bg)) return;
    this.bg = { ...bg };
    this._stop();
    this._clearPhotos();
    this._destroyPlayer();
    if (this.active) this._start();
  }

  /** Skip what is on screen — it never comes back — and show the next item now. */
  next() {
    if (!this.active || !this.bg) return;
    // a video counts as shown once it plays (its start timer is cleared then)
    const shown = this._photos ? this.photoItem : !this.startTimer && this.videoItem;
    if (shown) this._reject(shown);
    this._stop();
    this._advance();
  }

  setActive(active) {
    if (active === this.active) return;
    this.active = active;
    if (!this.bg) return;
    if (active) {
      this._start();
    } else {
      this._stop();
      this._destroyPlayer(); // free the decoder; the last photo may stay up
    }
  }

  // ---- loop --------------------------------------------------------------
  get _photos() {
    return this.bg.mode === 'photos';
  }

  _start() {
    this._stop();
    if (!this._photos) this._clearPhotos();
    this._advance();
  }

  _stop() {
    this.gen += 1;
    clearTimeout(this.timer);
    clearTimeout(this.startTimer);
    this.timer = this.startTimer = null;
  }

  _schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._advance(), ms);
  }

  async _advance() {
    const gen = this.gen;
    const { mode } = this.bg;
    const category = this._photos ? this.bg.photoCategory : this.bg.videoCategory;
    let item = null;
    try {
      const params = new URLSearchParams({ mode, category });
      const res = await fetch(`/api/background/next?${params}`);
      item = res.ok ? await res.json() : null;
    } catch {
      /* offline */
    }
    if (gen !== this.gen || !this.active) return;
    if (!item) {
      if (!this.photoItem && !this.videoItem) this._setOverMedia(false);
      this._schedule(RETRY_MS);
      return;
    }
    if (item.kind === 'photo') this._showPhoto(item, gen);
    else this._showVideo(item, gen);
  }

  _setOverMedia(on) {
    this.homeEl?.classList.toggle('over-media', on);
  }

  // ---- photos --------------------------------------------------------------
  _showPhoto(item, gen) {
    // preload before swapping so the change is seamless (no flash)
    const pre = new Image();
    pre.onload = () => {
      if (gen !== this.gen) return;
      this._swapPhoto(item);
      this._schedule(this.bg.photoDuration * 1000);
    };
    pre.onerror = () => {
      if (gen !== this.gen) return;
      this._reject(item);
      this._schedule(1000);
    };
    pre.src = item.url;
  }

  _swapPhoto(item) {
    const back = this.front === this.a ? this.b : this.a;
    back.style.backgroundImage = `url("${item.url}")`;
    back.classList.add('show');
    this.front.classList.remove('show');
    const old = this.front;
    this.front = back;
    this.photoItem = item;
    this._setOverMedia(true);
    // free the outgoing image after the crossfade
    setTimeout(() => {
      if (old !== this.front) old.style.backgroundImage = '';
    }, FADE_MS + 100);
  }

  _clearPhotos() {
    for (const layer of [this.a, this.b]) {
      layer.classList.remove('show');
      layer.style.backgroundImage = '';
    }
    this.photoItem = null;
    if (!this.videoItem) this._setOverMedia(false);
  }

  // ---- videos --------------------------------------------------------------
  async _showVideo(item, gen) {
    const wasShowing = this.videoBox.classList.contains('show');
    this.videoBox.classList.remove('show');
    if (wasShowing) await new Promise((r) => setTimeout(r, FADE_MS)); // fade the old one out
    const player = await this._ensurePlayer();
    if (gen !== this.gen || !player) return;
    this._loadVideo(player, item, this.seekWorks ? item.start || 0 : 0);
  }

  // A video that never starts (blocked, region, network) is skipped.
  _loadVideo(player, item, start) {
    this.videoItem = item;
    this.videoStart = start;
    player.mute();
    player.loadVideoById({ videoId: item.videoId, startSeconds: start });
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => this._videoFailed(item), VIDEO_START_TIMEOUT_MS);
  }

  _ensurePlayer() {
    if (!this.playerReady) {
      this.playerReady = waitForYouTubeApi().then(
        () =>
          new Promise((resolve) => {
            const mount = document.createElement('div');
            this.videoBox.replaceChildren(mount);
            const player = new window.YT.Player(mount, {
              host: 'https://www.youtube-nocookie.com',
              width: '100%',
              height: '100%',
              playerVars: {
                autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, rel: 0,
                playsinline: 1, iv_load_policy: 3, cc_load_policy: 0,
              },
              events: {
                onReady: () => resolve(player),
                onStateChange: (e) => this._onVideoState(player, e.data),
                onError: () => this.videoItem && this._videoFailed(this.videoItem),
              },
            });
            this.player = player;
          })
      );
    }
    return this.playerReady;
  }

  _onVideoState(player, state) {
    if (player !== this.player || !this.videoItem) return;
    if (state === YT_PLAYING) {
      player.mute(); // never let anything (e.g. the ad skipper) bring the sound back
      if (this.startTimer) {
        clearTimeout(this.startTimer);
        this.startTimer = null;
        this.videoBox.classList.add('show');
        this._clearPhotos();
        this._setOverMedia(true);
        this._schedule(this.bg.videoDuration * 1000);
      }
    } else if (state === YT_ENDED) {
      this._schedule(0);
    }
  }

  _videoFailed(item) {
    if (item !== this.videoItem) return;
    clearTimeout(this.startTimer);
    this.startTimer = null;
    // Starting mid-video fails in some embeds (player error 5): play this one from
    // the beginning, and start every further video there too.
    if (this.videoStart > 0 && this.player) {
      this.seekWorks = false;
      this._loadVideo(this.player, item, 0);
      return;
    }
    this.videoItem = null;
    this._reject(item);
    this._schedule(1000);
  }

  _destroyPlayer() {
    clearTimeout(this.startTimer);
    this.startTimer = null;
    try {
      this.player?.destroy();
    } catch {
      /* already gone */
    }
    this.player = this.playerReady = this.videoItem = null;
    this.videoBox.classList.remove('show');
    this.videoBox.replaceChildren();
    if (!this.photoItem) this._setOverMedia(false);
  }

  _reject(item) {
    fetch('/api/background/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: item.id }),
    }).catch(() => {});
  }
}

// The YouTube IFrame API is loaded once for the whole page by apps/youtube.js.
function waitForYouTubeApi() {
  return new Promise((resolve) => {
    const check = () => (window.YT?.Player ? resolve() : setTimeout(check, 250));
    check();
  });
}
