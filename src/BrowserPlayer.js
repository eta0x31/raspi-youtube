// BrowserPlayer — implements yt-cast-receiver's abstract `Player` by driving a
// YouTube IFrame player in a browser (instead of mpv + yt-dlp).
//
// This is the whole point of the POC: the DIAL discovery, Lounge pairing, queue
// and RPC are reused unchanged from yt-cast-receiver (the parts that already
// work); we only swap the *playback engine*. The library calls the doXxx()
// methods when the phone sends commands; we forward them to the browser over the
// Bridge, and we feed the browser's reported state back to the library so the
// phone's timeline, duration and volume stay in sync.
//
// Mirrors MpvPlayer.js: optimistic start (return true before the frame is really
// up, so the phone's cast timeout never fires) and a deferred go-idle on stop
// (the YouTube app drops & re-opens the session every time you cast a different
// video — going idle instantly would make the cast fall back to the phone).

import { Player, Constants } from 'yt-cast-receiver';
import { resolveAutoplayId } from './AutoplayResolver.js';

const { PLAYER_STATUSES } = Constants;

// YT.PlayerState values reported by the IFrame API.
const YT = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

export default class BrowserPlayer extends Player {
  #bridge;
  #logger;
  #resume; // ResumeStore (optional): remembers where each video was left
  #state = { position: 0, duration: 0, volume: 100, muted: false, yt: YT.UNSTARTED };
  #volume = { level: 100, muted: false };
  #currentVideoId = null;
  #currentClient = null; // client of the current video, reused for autoplay chaining
  #playedIds = []; // rolling window of recent video ids, so autoplay doesn't loop back
  #streaming = false;
  #loading = false;
  #heartbeat = null;
  #idleTimer = null;
  #lastLoadTs = 0; // when the current video was (re)loaded — guards spurious ENDED
  #lastVolumeTs = 0; // when volume last changed — pauses the heartbeat during drags
  #volAckTimer = null; // debounces the single onVolumeChanged ack back to senders
  #stopGraceMs = 8000;
  #heartbeatMs = 1000;
  #volumeQuietMs = 1500; // suppress heartbeat state pushes for this long after a volume change
  #volAckMs = 400; // ONE ack this long after the LAST setVolume. Measured: during a
  #disconnectTimer = null;
  // hold the phone sends setVolume every ~80-220ms, so 400ms reliably suppresses
  // every mid-hold echo (those drive the oscillation loop) while confirming to the
  // phone quickly after release (1000ms felt laggy; this keeps it snappy).
  #durationWaitMs = 4000; // how long doPlay waits for a real duration before reporting playing

  constructor(bridge, logger = console, resumeStore = null) {
    super();
    this.#bridge = bridge;
    this.#logger = logger;
    this.#resume = resumeStore;
    bridge.on('state', (s) => this.#onState(s));
    // The browser reported a fatal, unrecoverable playback error (embedding
    // disabled, region-block, autoplay never started, buffering timeout). End
    // the session so the phone gets a clear result instead of a silent stall.
    bridge.on('playerError', (msg) => this.handlePlayerError(msg));
    // The browser disconnected (crash, tab close, page reload). If the video
    // never started (no duration) it probably caused the crash — end the session
    // immediately so the phone gets a clean result. If the video was playing,
    // give the browser time to reconnect (systemd restart, manual reload).
    bridge.on('disconnected', () => this.#onBrowserDisconnected());
  }

  // Fatal browser-side error: stop the current video and go idle. Unlike doStop()
  // (which defers idle to make cast *switches* seamless), this video isn't coming
  // back, so we drop the session immediately and notify senders.
  async handlePlayerError(msg) {
    if (!this.#streaming && !this.#loading && !this.#currentVideoId) return;
    clearTimeout(this.#disconnectTimer); this.#disconnectTimer = null;
    this.#logger.warn?.(`[player] fatal browser error — ending session: ${msg}`);
    this.#loading = false;
    this.#goIdle();
    this.notifyExternalStateChange().catch(() => {});
  }

  // Called when the browser SSE connection drops (crash, tab close, page reload).
  #onBrowserDisconnected() {
    if (!this.#streaming && !this.#loading) return;
    if (this.#state.duration <= 0) {
      // The video never produced a duration — it was still loading (or caused
      // the crash). End the session immediately so the phone gets a clear result
      // and so a systemd-restarted browser doesn't re-load the crashing video.
      this.#logger.warn?.('[player] browser disconnected before video started — ending session');
      this.handlePlayerError('browser disconnected before video loaded');
    } else {
      // The video was playing — the disconnect is probably a page reload or a
      // kiosk restart. Give the browser time to reconnect; resendLoad() will
      // restore the session when it does.
      this.#logger.warn?.('[player] browser disconnected while playing — waiting 15 s for reconnect');
      clearTimeout(this.#disconnectTimer);
      this.#disconnectTimer = setTimeout(() => {
        this.#disconnectTimer = null;
        if (this.#streaming || this.#loading) {
          this.handlePlayerError('browser did not reconnect');
        }
      }, 15000);
    }
  }

  async init() {
    return this;
  }

  // Snapshot of what the player believes right now — used by the /debug endpoint
  // so the sender loop can compare "what the browser really is" against "what the
  // receiver reports to the phone".
  debugState() {
    return {
      currentVideoId: this.#currentVideoId,
      streaming: this.#streaming,
      loading: this.#loading,
      // Exactly the values the receiver hands back to senders:
      reportedPosition: this.#state.position || 0,
      reportedDuration: this.#state.duration || 0,
      ytPlayerState: this.#state.yt,
      volume: this.#state.volume,
      muted: this.#state.muted,
    };
  }

  async shutdown() {
    this.#cancelDeferredIdle();
    this.#stopHeartbeat();
    this.#resume?.flush();
    clearTimeout(this.#disconnectTimer); this.#disconnectTimer = null;
    if (this.#volAckTimer) { clearTimeout(this.#volAckTimer); this.#volAckTimer = null; }
    this.#streaming = false;
  }

  // Called when the browser SSE connection reconnects (Chromium crash, page
  // reload, kiosk restart). Re-sends the current video so the TV never shows
  // the home screen while the phone thinks something is playing.
  resendLoad() {
    // Cancel any pending disconnect-timeout: the browser reconnected.
    clearTimeout(this.#disconnectTimer); this.#disconnectTimer = null;
    if (!this.#streaming || !this.#currentVideoId) return;
    this.#logger.info?.(`[player] browser reconnected — resending load for ${this.#currentVideoId}`);
    this.#loading = true;
    this.#state.duration = 0;
    this.#lastLoadTs = Date.now();
    this.#bridge.send({ type: 'load', videoId: this.#currentVideoId, position: this.#state.position || 0 });
    this.#waitForDuration(this.#durationWaitMs).then(() => { this.#loading = false; });
  }

  // --- browser state feedback -----------------------------------------------

  #onState(s) {
    const prevDuration = this.#state.duration;
    if (typeof s.position === 'number') this.#state.position = s.position;
    if (typeof s.duration === 'number') this.#state.duration = s.duration;
    if (typeof s.volume === 'number') this.#state.volume = s.volume;
    if (typeof s.muted === 'boolean') this.#state.muted = s.muted;
    // The moment the real duration becomes known (0 -> >0), push a correction to
    // the phone immediately so its timeline is calibrated right away (Bug 2).
    if (prevDuration <= 0 && this.#state.duration > 0) {
      // Log it: a wrong (stale) duration here is what makes the phone timeline
      // overshoot the end after a few cast retries — the session log captures the
      // value + which video it belongs to so that bug is diagnosable.
      this.#logger.info?.(`[player] duration known: ${this.#state.duration}s for ${this.#currentVideoId}`);
      if (this.#streaming && !this.#loading) this.notifyExternalStateChange().catch(() => {});
    }
    // Remember the position for resume-on-replay. Only once the video is really
    // running (the first reports after a load can still be the pre-seek 0).
    if (
      this.#resume && this.#currentVideoId && this.#streaming && !this.#loading &&
      Date.now() - this.#lastLoadTs > 5000 &&
      (this.#state.yt === YT.PLAYING || this.#state.yt === YT.PAUSED)
    ) {
      this.#resume.update(this.#currentVideoId, this.#state.position, this.#state.duration);
    }
    if (typeof s.yt === 'number') {
      const prev = this.#state.yt;
      this.#state.yt = s.yt;
      // Autoplay the next queue item when the current video ENDS — but ONLY when
      // it's a genuine end. During a video switch the IFrame briefly fires
      // ENDED while swapping sources; without this guard that was misread as
      // "finished" → next() → stop(), killing the new cast (Bug 1).
      const sinceLoad = Date.now() - this.#lastLoadTs;
      if (
        s.yt === YT.ENDED &&
        prev !== YT.ENDED &&
        this.#streaming &&
        !this.#loading &&
        sinceLoad > 3000
      ) {
        this.#streaming = false;
        this.#stopHeartbeat();
        this.#resume?.finished(this.#currentVideoId);
        this.#handleEnded().catch((err) => this.#logger.warn?.(`[player] handleEnded failed: ${err.message}`));
      }
    }
  }

  // Resolve once the browser reports a real (>0) duration, or after a timeout.
  #waitForDuration(timeoutMs) {
    if (this.#state.duration > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const start = Date.now();
      const iv = setInterval(() => {
        if (this.#state.duration > 0 || Date.now() - start >= timeoutMs) {
          clearInterval(iv);
          resolve(this.#state.duration > 0);
        }
      }, 100);
    });
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    this.#heartbeat = setInterval(() => {
      // While the user is actively changing volume (phone rocker held down), the
      // library debounces onVolumeChanged by 200ms. If the heartbeat fires an
      // onStateChange (position tick) in between, the two interleave and the
      // phone's volume slider jumps up then back down. Pause the heartbeat during
      // the volume-activity window so only (latest-wins) volume updates flow.
      const volumeActive = Date.now() - this.#lastVolumeTs < this.#volumeQuietMs;
      if (this.#streaming && !this.#loading && !volumeActive) {
        this.notifyExternalStateChange().catch(() => {});
      }
    }, this.#heartbeatMs);
  }

  #stopHeartbeat() {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
  }

  #cancelDeferredIdle() {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #goIdle() {
    this.#cancelDeferredIdle();
    this.#stopHeartbeat();
    this.#resume?.flush();
    this.#streaming = false;
    this.#currentVideoId = null;
    this.#state.position = 0;
    this.#state.duration = 0;
    this.#bridge.send({ type: 'idle' });
  }

  // Keep a rolling window of recently-played video ids so autoplay doesn't loop
  // straight back to something we just watched.
  #recordPlayed(id) {
    if (!id) return;
    this.#playedIds = this.#playedIds.filter((v) => v !== id);
    this.#playedIds.push(id);
    if (this.#playedIds.length > 30) this.#playedIds.shift();
  }

  // A video genuinely ENDed. First let the library advance: the next in-queue video,
  // or — at the end of the queue — the first autoplay video (queue.autoplay, resolved
  // by AutoplayPlaylistHandler, which also tells the phone the "up next"). If nothing
  // played, the queue is exhausted and the library can't chain further autoplay on its
  // own (setAsCurrent clears the resolved next without re-resolving), so we resolve the
  // next related video ourselves and keep playing — continuous autoplay, like a real
  // Chromecast.
  async #handleEnded() {
    const endedId = this.#currentVideoId;
    const played = await this.next();
    if (played) return;
    const nextId = await resolveAutoplayId(endedId, this.#playedIds, this.#logger);
    if (!nextId) {
      this.#logger.info?.('[player] autoplay exhausted — nothing more to play');
      return;
    }
    this.#logger.info?.(`[player] autoplay → ${nextId}`);
    // Append it to the live queue so the Queue row shows what's playing (the library
    // couldn't extend the queue itself here, e.g. the resolve budget ran out).
    const q = this.queue;
    const ids = q?.videoIds;
    const video = { id: nextId, client: this.#currentClient };
    if (Array.isArray(ids) && q.id) {
      if (!ids.includes(nextId)) ids.push(nextId);
      video.context = { playlistId: q.id, index: ids.indexOf(nextId) };
    }
    await this.play(video, 0);
  }

  // --- Player interface ------------------------------------------------------

  async doPlay(video, position) {
    // Re-opening a video we left part-way → continue where it was left. A start
    // position from the sender (phone scrubbed / its own resume) always wins.
    if (!(position > 1) && this.#resume) {
      const saved = this.#resume.get(video.id);
      if (saved > 0) {
        this.#logger.info?.(`[player] resume ${video.id} @ ${Math.round(saved)}s (last watched position)`);
        position = saved;
      }
    }
    this.#cancelDeferredIdle();
    this.#loading = true;
    this.#currentVideoId = video.id;
    this.#currentClient = video.client ?? this.#currentClient;
    this.#recordPlayed(video.id);
    this.#state.position = position || 0;
    this.#state.duration = 0; // forget the previous video's duration until B reports its own
    this.#lastLoadTs = Date.now();
    this.#logger.info?.(`[player] play ${video.id} @ ${Math.round(position || 0)}s`);
    this.#bridge.send({ type: 'load', videoId: video.id, position: position || 0 });
    this.emit('videoStart', video.id); // → Recommendations (the "Recommended for you" row)
    // Wait briefly for the real duration before telling the phone we're playing,
    // so the very first "nowPlaying" the phone sees carries the correct timeline
    // (Bug 2). The video is already rendering during this wait — only the phone's
    // UI confirmation is delayed by the metadata-load time (usually 1–3 s). We
    // stay in #loading here so a transition ENDED can't trigger autoplay-next.
    await this.#waitForDuration(this.#durationWaitMs);
    // handlePlayerError may have already ended the session while we waited.
    // If so, don't override #streaming back to true and restart the heartbeat.
    if (!this.#loading) return true;
    this.#loading = false;
    this.#streaming = true;
    this.#startHeartbeat();
    return true;
  }

  async doPause() {
    this.#bridge.send({ type: 'pause' });
    return true;
  }

  async doResume() {
    this.#bridge.send({ type: 'resume' });
    return true;
  }

  async doStop() {
    // Defer going idle so a cast *switch* (stop immediately followed by a new
    // play) is seamless and doesn't bounce playback back to the phone. Pause right
    // away though: "Stop" on the phone must not leave the video running for the
    // whole grace period (a following play replaces it anyway).
    this.#cancelDeferredIdle();
    this.#stopHeartbeat();
    this.#streaming = false;
    this.#bridge.send({ type: 'pause' });
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      this.#goIdle();
    }, this.#stopGraceMs);
    return true;
  }

  // User explicitly ended the cast from the TV (BACK → confirm). Unlike doStop()
  // (which defers going idle to make cast *switches* seamless), go home immediately:
  // notify connected senders the cast stopped, then show the idle/home screen now.
  async endStream() {
    this.#cancelDeferredIdle();
    try {
      await this.stop(); // library Player.stop(): notifies senders STOPPED (+ doStop)
    } catch (err) {
      this.#logger.debug?.(`[player] endStream stop: ${err.message}`);
    }
    this.#cancelDeferredIdle(); // cancel the deferred idle that doStop() just scheduled
    this.#goIdle();
  }

  async doSeek(position) {
    // Native IFrame seek — instant, no re-stream (this is the slow-seek fix).
    this.#state.position = position;
    this.#bridge.send({ type: 'seek', position });
    return true;
  }

  // Override the public seek(): the base Player.seek() force-RESUMES a video that
  // was paused (previousState PAUSED -> status PAUSED -> resume()), which makes a
  // paused video start playing the moment the TV scrubs it. We want it to STAY
  // paused. Reimplement without the resume: seek, then just re-emit the state so
  // senders get the new position, keeping the current status untouched.
  async seek(position, AID) {
    if (this.status !== PLAYER_STATUSES.PLAYING && this.status !== PLAYER_STATUSES.PAUSED) return false;
    const result = await this.doSeek(position);
    if (result) await this.notifyExternalStateChange(); // notify new position, no status change
    return result;
  }

  // Override the public setVolume. The base class emits a 'state' change on EVERY
  // call, which echoes `onVolumeChanged` back to the phone mid-drag; the phone's
  // slider then reacts to our (latency-delayed) echoes and oscillates — a feedback
  // loop that shows up as the INCOMING setVolume values themselves jumping around
  // (65→85→75→100→90…). Instead: apply each change to the browser immediately and
  // keep #state authoritative (so getVolume() is always correct), but send only
  // ONE ack, debounced ~250ms after the last change. During the drag the phone
  // drives its own slider and never fights our echoes.
  async setVolume(volume) {
    await this.doSetVolume(volume);
    if (this.#volAckTimer) clearTimeout(this.#volAckTimer);
    this.#volAckTimer = setTimeout(() => {
      this.#volAckTimer = null;
      this.notifyExternalStateChange().catch(() => {});
    }, this.#volAckMs);
    return true;
  }

  async doSetVolume(volume) {
    const level = Math.max(0, Math.min(100, volume.level));
    this.#volume = { level, muted: Boolean(volume.muted) };
    this.#state.volume = level;
    this.#state.muted = Boolean(volume.muted);
    this.#lastVolumeTs = Date.now(); // open the volume-activity window (see heartbeat)
    this.#bridge.send({ type: 'volume', level, muted: Boolean(volume.muted) });
    return true;
  }

  // Not part of yt-cast-receiver's Player interface — the library has no caption
  // support, so our patch (scripts/patch-ytcr.js) routes the YouTube app's
  // `setSubtitlesTrack` command here. We forward the whole payload to the browser,
  // which maps it onto the IFrame player's captions (empty languageCode = off).
  async doSetSubtitles(payload) {
    const languageCode = typeof payload?.languageCode === 'string' ? payload.languageCode : '';
    this.#logger.info?.(`[player] subtitles -> ${languageCode ? `on (${languageCode})` : 'off'}`);
    this.#bridge.send({ type: 'subtitles', languageCode, raw: payload || {} });
    return true;
  }

  // Reverse of doSetSubtitles: the on-TV CC button toggled captions locally (in the
  // browser IFrame). Tell connected senders (phones) so their CC button reflects it.
  // yt-cast-receiver has no caption API, so scripts/patch-ytcr.js installs the
  // `__rcSendToSenders` hook on us (access to the active Lounge session). No-op when
  // the hook is absent (unpatched) or no phone is connected.
  echoSubtitlesToSenders(payload) {
    const languageCode = payload?.on ? (payload.languageCode || '') : '';
    this.#logger.info?.(`[player] CC toggled on TV -> notify senders: ${payload?.on ? 'on' : 'off'}${languageCode ? ` (${languageCode})` : ''}`);
    try {
      this.__rcSendToSenders?.('onSubtitlesTrackChanged', { languageCode });
    } catch (err) {
      this.#logger.debug?.(`echoSubtitlesToSenders failed: ${err.message}`);
    }
  }

  async doGetVolume() {
    return { level: Math.round(this.#state.volume), muted: this.#state.muted };
  }

  async doGetPosition() {
    return this.#state.position || 0;
  }

  async doGetDuration() {
    return this.#state.duration || 0;
  }
}
