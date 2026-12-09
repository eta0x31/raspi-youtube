// Ambient background controller.
//
// The UI talks only to this controller; it in turn talks only to the server's
// background API (GET /api/backgrounds), which is backed by a swappable source
// (local folder in v1 — see src/BackgroundSource.js). To add a new source later,
// change the server; nothing here needs to know where the media came from.
//
// Three home-screen modes:
//   images      random crossfading photo slideshow; one new photo every `duration`
//   animation   random video clips; each clip LOOPS (so a short clip fills the
//               time) and is swapped for a new random one every `duration`
//   fireplaces  one picked clip, looped forever (no switching) — the user chose it
//               from a live preview in Settings
//
// Memory stays low: at most the current + next photo (two DOM layers) and a single
// <video> element with one source — only one hardware decoder is ever active.

export class BackgroundController {
  constructor(bgEl, homeEl) {
    this.homeEl = homeEl;
    this.mode = 'images';
    this.durationMs = 60000;
    this.images = [];
    this.videos = []; // animation clips
    this.fireplaces = [];
    this.fireplaceUrl = ''; // the picked fireplace (fireplaces mode)
    this.curImage = null;
    this.curVideo = null;
    this.active = false;
    this.timer = null;

    // two stacked layers for crossfading photos, plus one looping video element
    this.a = document.createElement('div');
    this.b = document.createElement('div');
    this.a.className = this.b.className = 'bg-layer';
    this.vid = document.createElement('video');
    this.vid.muted = true;
    this.vid.loop = true;
    this.vid.playsInline = true;
    this.vid.preload = 'auto';
    bgEl.append(this.a, this.b, this.vid);
    this.front = this.a; // the currently shown photo layer
  }

  /**
   * Apply settings and (re)load the source lists.
   * @param {{mode?: string, duration?: number, fireplace?: string}} s
   */
  async apply({ mode = 'images', duration = 60, fireplace = '' } = {}) {
    this.mode = mode;
    this.durationMs = Math.max(5, duration) * 1000;
    this.fireplaceUrl = fireplace || '';
    this._stopTimer();
    try {
      const res = await fetch('/api/backgrounds');
      const data = res.ok ? await res.json() : {};
      this.images = Array.isArray(data.images) ? data.images : [];
      this.videos = Array.isArray(data.videos) ? data.videos : [];
      this.fireplaces = Array.isArray(data.fireplaces) ? data.fireplaces : [];
    } catch {
      this.images = this.videos = this.fireplaces = [];
    }
    this._render();
  }

  setActive(active) {
    this.active = active;
    if (active) this._resume();
    else this._pause();
  }

  // ---- internals ----------------------------------------------------------
  // pick a random item from `list`, avoiding `exclude` when there's a choice
  _pickRandom(list, exclude) {
    if (!list.length) return null;
    if (list.length === 1) return list[0];
    let url;
    do {
      url = list[Math.floor(Math.random() * list.length)];
    } while (url === exclude);
    return url;
  }

  _render() {
    // every mode falls back to the neutral colour when its source is unusable
    if (this.mode === 'animation' && this.videos.length) {
      this._showAnimation();
    } else if (this.mode === 'fireplaces' && this.fireplaces.length) {
      this._showFireplace();
    } else if (this.mode === 'images' && this.images.length) {
      this._showImages();
    } else {
      this._showColor();
    }
  }

  _clearPhotos() {
    this.a.classList.remove('show');
    this.b.classList.remove('show');
    this.a.style.backgroundImage = this.b.style.backgroundImage = '';
  }

  _clearVideo() {
    this.vid.classList.remove('show');
    this.vid.pause();
    this.vid.removeAttribute('src');
    this.vid.load();
    this.curVideo = null;
  }

  _showColor() {
    this._stopTimer();
    this._clearPhotos();
    this._clearVideo();
    this.homeEl.classList.remove('over-media');
  }

  // ---- images: random crossfading slideshow --------------------------------
  _showImages() {
    this._clearVideo();
    const first = this._pickRandom(this.images, null);
    this.curImage = first;
    this.front = this.a;
    this.a.style.backgroundImage = `url("${first}")`;
    this.a.classList.add('show');
    this.b.classList.remove('show');
    this.homeEl.classList.add('over-media');
    if (this.active && this.images.length > 1) this._startTimer(() => this._advanceImage());
  }

  _advanceImage() {
    if (this.images.length < 2) return;
    const url = this._pickRandom(this.images, this.curImage);
    // preload before swapping so the change is seamless (no flash)
    const pre = new Image();
    pre.onload = () => this._swapPhoto(url);
    pre.onerror = () => {}; // leave the current frame up on a bad file
    pre.src = url;
    this.curImage = url;
  }

  _swapPhoto(url) {
    const back = this.front === this.a ? this.b : this.a;
    back.style.backgroundImage = `url("${url}")`;
    back.classList.add('show');
    this.front.classList.remove('show');
    const old = this.front;
    this.front = back;
    // free the outgoing image after the crossfade completes
    setTimeout(() => {
      old.style.backgroundImage = '';
    }, 900);
  }

  // ---- animation: random looping clips, swapped every `duration` -----------
  _showAnimation() {
    this._clearPhotos();
    this.vid.loop = true;
    this.homeEl.classList.add('over-media');
    this._playVideo(this._pickRandom(this.videos, null), true);
    if (this.active && this.videos.length > 1) this._startTimer(() => this._switchAnimation());
  }

  _switchAnimation() {
    const url = this._pickRandom(this.videos, this.curVideo);
    this._playVideo(url, false);
  }

  // ---- fireplaces: one picked clip, looped forever -------------------------
  _showFireplace() {
    this._stopTimer();
    this._clearPhotos();
    this.vid.loop = true;
    this.homeEl.classList.add('over-media');
    // fall back to the first fireplace if the picked one is gone / unset
    const url = this.fireplaces.includes(this.fireplaceUrl) ? this.fireplaceUrl : this.fireplaces[0];
    this._playVideo(url, true);
  }

  // Play `url` in the single <video>. `immediate` shows it at once (initial clip);
  // otherwise it crossfades: fade the old frame out, swap, fade the new one in once
  // it has data — so a clip switch never flashes the bare background colour.
  _playVideo(url, immediate) {
    if (!url) return this._showColor();
    const start = () => {
      this.vid.src = url;
      this.curVideo = url;
      this.vid.load();
      this.vid.classList.add('show');
      if (this.active) this.vid.play().catch(() => {});
    };
    if (immediate || !this.vid.classList.contains('show')) {
      start();
      return;
    }
    // crossfade: let the current frame fade out (800ms, matches home.css), then
    // swap the source and reveal it only once the first frame is decoded
    this.vid.classList.remove('show');
    setTimeout(() => {
      this.vid.src = url;
      this.curVideo = url;
      this.vid.load();
      const reveal = () => {
        this.vid.classList.add('show');
        if (this.active) this.vid.play().catch(() => {});
      };
      this.vid.addEventListener('loadeddata', reveal, { once: true });
    }, 800);
  }

  // ---- timer shared by images (advance) and animation (switch) ------------
  _startTimer(tick) {
    this._stopTimer();
    this._tick = tick;
    this.timer = setInterval(tick, this.durationMs);
  }
  _stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _resume() {
    if (this.mode === 'images' && this.images.length > 1) {
      this._startTimer(() => this._advanceImage());
    } else if (this.mode === 'animation') {
      if (this.curVideo) this.vid.play().catch(() => {});
      if (this.videos.length > 1) this._startTimer(() => this._switchAnimation());
    } else if (this.mode === 'fireplaces') {
      if (this.curVideo) this.vid.play().catch(() => {});
    }
  }
  _pause() {
    this._stopTimer();
    this.vid.pause();
  }
}
