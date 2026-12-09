// AudioMonitor — diagnostics for "the video plays but there is no sound".
//
// Two independent signals, so a log line tells WHERE the sound got lost:
//   1. the OS level: is any ALSA playback stream actually RUNNING on the Pi's
//      sound cards (/proc/asound/cardN/pcm0p/sub0/status)? Chromium opens the
//      HDMI PCM while it outputs audio and closes it a while after pausing.
//   2. the app level: the YouTube player's own volume / mute, reported by the
//      browser with every POST /state (vol, muted, fading).
//
// It logs PCM state transitions, and warns (once per episode) when a video has
// been PLAYING and advancing for a while but
//   - no PCM stream is running         → sound lost below the browser (ALSA/HDMI/driver)
//   - the player is muted / at volume 0 → sound lost inside the app
// `summary()` goes into every LOG TAG line.
//
// Everything is best-effort: on a machine without /proc/asound (the Mac dev box)
// the OS signal is simply "n/a".

import fs from 'node:fs';

const ASOUND = '/proc/asound';
const YT_PLAYING = 1;
const GRACE_MS = 6000; // playing this long without audio before we warn

export default class AudioMonitor {
  #timer = null;
  #logger;
  #intervalMs;
  #lastPcm = null; // last summary string of the PCM states (for transition logs)
  #browser = null; // last /state body + receive time
  #playingSince = 0; // when the current uninterrupted PLAYING stretch started
  #startPos = 0;
  #warnedNoPcm = false;
  #noPcmTicks = 0; // consecutive ticks without a RUNNING stream
  #warnedSilent = false;

  constructor({ logger = null, intervalMs = 2000 } = {}) {
    this.#logger = logger;
    this.#intervalMs = intervalMs;
  }

  start() {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#tick(), this.#intervalMs);
    this.#timer.unref?.();
  }

  stop() { clearInterval(this.#timer); this.#timer = null; }

  /** Feed every POST /state body from the browser. */
  onBrowserState(s) {
    if (!s || typeof s !== 'object') return;
    const now = Date.now();
    const playing = s.yt === YT_PLAYING;
    if (playing && !this.#playingSince) { this.#playingSince = now; this.#startPos = Number(s.position) || 0; }
    if (!playing) {
      this.#playingSince = 0;
      this.#noPcmTicks = 0;
      this.#warnedNoPcm = false;
      this.#warnedSilent = false;
    }
    this.#browser = { ...s, at: now };
  }

  /** ALSA playback stream states, e.g. [{ card: 'vc4hdmi0', state: 'RUNNING' }]; null if unknown. */
  pcmStates() {
    let entries;
    try { entries = fs.readdirSync(ASOUND).filter((d) => /^card\d+$/.test(d)); } catch { return null; }
    const out = [];
    for (const dir of entries.sort()) {
      let id = dir;
      try { id = fs.readFileSync(`${ASOUND}/${dir}/id`, 'utf8').trim() || dir; } catch { /* keep dir */ }
      let state = 'none';
      try {
        const txt = fs.readFileSync(`${ASOUND}/${dir}/pcm0p/sub0/status`, 'utf8');
        state = /state:\s*(\w+)/.exec(txt)?.[1] || txt.trim().split(/\s/)[0] || 'closed';
      } catch { /* no playback pcm */ }
      if (state !== 'none') out.push({ card: id, state });
    }
    return out;
  }

  #pcmSummary(states = this.pcmStates()) {
    if (!states) return 'n/a';
    return states.map((s) => `${s.card} ${s.state}`).join(', ') || 'no cards';
  }

  /** One line for LOG TAG markers: OS audio + player volume. */
  summary() {
    const b = this.#browser;
    let player = 'player: no state';
    if (b) {
      const age = Math.round((Date.now() - b.at) / 1000);
      const st = { [-1]: 'unstarted', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued' }[b.yt] ?? String(b.yt);
      const vol = b.vol == null ? '?' : Math.round(b.vol);
      player = `player ${st} @ ${Math.round(b.position || 0)}s · vol ${vol}${b.muted ? ' MUTED' : ''}${b.fading ? ' (fading)' : ''}${age > 5 ? ` · state ${age}s old` : ''}`;
    }
    return `audio: ${this.#pcmSummary()} · ${player}`;
  }

  #tick() {
    const states = this.pcmStates();
    const pcm = this.#pcmSummary(states);
    if (states && pcm !== this.#lastPcm) {
      if (this.#lastPcm != null) this.#logger?.info?.(`[audio] pcm ${pcm}`);
      this.#lastPcm = pcm;
    }

    const b = this.#browser;
    const now = Date.now();
    if (!b || !this.#playingSince || now - b.at > 5000) return; // not (known to be) playing
    const advanced = (Number(b.position) || 0) - this.#startPos;
    if (now - this.#playingSince < GRACE_MS || advanced < 3) return; // not long enough to judge

    // Must persist ≥ 3 ticks (6 s): longer than the 5 s state-staleness window, so
    // a stop/pause whose "paused" report hasn't arrived yet can't trigger it.
    if (states && !states.some((s) => s.state === 'RUNNING')) {
      this.#noPcmTicks += 1;
      if (!this.#warnedNoPcm && this.#noPcmTicks >= 3) {
        this.#warnedNoPcm = true;
        const xrun = states.some((s) => s.state === 'XRUN');
        this.#logger?.warn?.(xrun
          ? `[audio] video playing for ${Math.round(advanced)}s but the sound card is stuck in XRUN (underrun — the browser stopped feeding audio) (${pcm})`
          : `[audio] video playing for ${Math.round(advanced)}s but NO sound card stream is running (${pcm}) — audio lost below the browser`);
      }
      return;
    }
    this.#noPcmTicks = 0;
    if (this.#warnedNoPcm) {
      this.#warnedNoPcm = false;
      this.#logger?.info?.(`[audio] sound card stream running again (${pcm})`);
    }

    const silent = b.muted || (b.vol != null && Number(b.vol) <= 0);
    if (silent && !b.fading) {
      if (!this.#warnedSilent) {
        this.#warnedSilent = true;
        this.#logger?.warn?.(`[audio] video playing but the player is ${b.muted ? 'MUTED' : 'at volume 0'} (vol ${b.vol})`);
      }
    } else if (!silent) {
      this.#warnedSilent = false;
    }
  }
}
