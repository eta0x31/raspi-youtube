// Pure player state machine (spec §2, §4). `reduce(state, action)` returns
// `{ state, effects }` — the next state plus a list of imperative side effects
// for the controller to run (send a command, toggle captions, (re)arm a timer).
// No timers, DOM or I/O here, so the whole navigation model (spec tables 4.3–4.5)
// is unit-testable without a TV. See reducer.test.js.

import {
  PLAYBACK,
  REASON,
  FOCUS,
  CONTROLS_ROW,
  KEY,
  TIMERS,
  SEEK_STEP,
  VOLUME_STEP,
  RESTART_THRESHOLD,
  SEEK_ACCEL,
  SEEK_STEP_MAX,
  SEEK_ACCEL_THRESHOLD,
  SEEK_ACCEL_WINDOW_MS,
} from './constants.js';

export function initialState() {
  return {
    playback: PLAYBACK.LOADING,
    // VideoMeta — null until metadata arrives (spec 2.3).
    meta: null,
    // PlayerStatus (spec 2.3). Kept flat for cheap updates on every tick.
    status: {
      positionSeconds: 0,
      bufferedUntilSeconds: 0,
      volumePercent: 100,
      muted: false,
      captionsEnabled: false,
      captionsAvailable: false,
      senderDeviceLabel: 'Casting from your phone',
      hasPrevious: false,
      hasNext: false,
    },
    // QueueState (spec 2.3).
    queue: { items: [], currentIndex: 0 },
    // "Recommended for you" row under the queue — the signed-in account's related
    // videos for the CURRENT video (src/Recommendations.js). Empty until they arrive.
    recs: { videoId: null, personalized: false, items: [] },
    overlay: {
      visible: false,
      reason: null,
      focus: FOCUS.PLAY_PAUSE,
      prevFocus: FOCUS.PLAY_PAUSE, // focus to restore when leaving SCRUBBER/QUEUE
      queueOpen: false,
      queueFocusIndex: 0,
      // DOWN from the queue row moves into the recommendations row (queue stays open).
      recsOpen: false,
      recsFocusIndex: 0,
      seekBaseSeconds: 0, // position when the current seek burst started
      seekDeltaSeconds: 0, // accumulated delta shown in the pill
      seekDirection: 0, // -1 | 0 | +1
      lastSeekAt: 0,
      seekStreak: 0, // consecutive rapid taps in one direction (drives acceleration)
      // Scrubber preview: while true the user is dragging the scrubber knob but the
      // video has NOT seeked yet (playback keeps running / stays paused). The seek
      // is committed only after SEEK_COMMIT_DELAY_MS with no movement (spec: scrub
      // preview, commit on idle). seekBaseSeconds+seekDeltaSeconds = preview target.
      scrubbing: false,
      // After committing a seek, hold the displayed playhead at the target until the
      // IFrame actually reaches it — otherwise stale STATUS ticks (reporting the old
      // position) snap the knob back before it jumps forward. null = not holding.
      seekHoldTarget: null,
      volumeHudVisible: false,
      // End-stream confirmation (BACK button). Modal: while open it captures all
      // remote keys. confirmYes = is the "Yes, end" button focused.
      confirmExit: false,
      confirmYes: false,
    },
    // Independent of the overlay (spec 2.2 ToastState).
    toast: null, // { item, position, addedBy, count, playsNext }
  };
}

// ---- small immutable helpers ----------------------------------------------
const clone = (s) => ({
  ...s,
  status: { ...s.status },
  queue: { ...s.queue },
  recs: { ...s.recs },
  overlay: { ...s.overlay },
});
const ok = (state, effects = []) => ({ state, effects });

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// Is PREVIOUS reachable? Disabled only when there's no previous AND we're within
// the first few seconds (otherwise it restarts the current video, spec 4.2).
function prevEnabled(s) {
  return s.status.hasPrevious || s.status.positionSeconds >= RESTART_THRESHOLD;
}
function nextEnabled(s) {
  return s.status.hasNext;
}
function focusEnabled(s, target) {
  if (target === FOCUS.PREVIOUS) return prevEnabled(s);
  if (target === FOCUS.NEXT) return nextEnabled(s);
  // CC is not focusable when the video has no caption tracks (spec: strike-through,
  // skipped by D-pad navigation).
  if (target === FOCUS.CC) return s.status.captionsAvailable;
  return true;
}

// Move focus along the controls row, skipping disabled buttons; no wrap-around.
function stepControls(s, from, dir) {
  const i = CONTROLS_ROW.indexOf(from);
  if (i < 0) return from;
  let j = i;
  for (;;) {
    j += dir;
    if (j < 0 || j >= CONTROLS_ROW.length) return from; // hit the end — stay put
    if (focusEnabled(s, CONTROLS_ROW[j])) return CONTROLS_ROW[j];
  }
}

// Index of the "Up next" card, or the now-playing card if nothing is queued.
function upNextIndex(s) {
  const { items, currentIndex } = s.queue;
  return currentIndex + 1 < items.length ? currentIndex + 1 : currentIndex;
}

// ---- overlay open / close --------------------------------------------------
function openOverlay(s, reason, focus) {
  const o = s.overlay;
  o.visible = true;
  o.reason = reason;
  if (focus) {
    o.focus = focus;
    if (focus !== FOCUS.SCRUBBER && focus !== FOCUS.QUEUE) o.prevFocus = focus;
  }
}
function hideOverlay(s) {
  const o = s.overlay;
  o.visible = false;
  o.reason = null;
  o.queueOpen = false;
  o.recsOpen = false;
  o.volumeHudVisible = false;
  o.seekDeltaSeconds = 0;
  o.seekDirection = 0;
  o.scrubbing = false; // closing the overlay discards any uncommitted scrub preview
  o.seekHoldTarget = null;
}
function openQueue(s, focusIndex) {
  const o = s.overlay;
  o.visible = true;
  o.reason = REASON.queue;
  o.queueOpen = true;
  o.focus = FOCUS.QUEUE;
  o.queueFocusIndex = focusIndex ?? upNextIndex(s);
}
function closeQueue(s) {
  const o = s.overlay;
  o.queueOpen = false;
  o.recsOpen = false;
  o.focus = o.prevFocus || FOCUS.PLAY_PAUSE;
  o.reason = REASON.userInput;
}

// End-stream confirmation (BACK). Rendered on top of whatever screen is showing;
// leaves the underlying overlay state untouched so cancel resumes it unchanged.
function openConfirmExit(s) {
  s.overlay.confirmExit = true;
  s.overlay.confirmYes = false; // default to the safe option ("cancel")
}
function closeConfirmExit(s) {
  s.overlay.confirmExit = false;
  s.overlay.confirmYes = false;
}

// Seek preview (spec 3.5). Every seek — the scrubber drag AND the discrete ±10
// buttons / media keys — accumulates WITHOUT touching the video: presses stack into
// one delta and the playback state is left untouched (playing keeps playing, paused
// stays paused). The controller arms a SEEK_COMMIT_DELAY_MS timer that fires
// COMMIT_SEEK; every further press re-arms it, so the actual seek happens only once,
// after the user settles. From the scrubber the focus stays on the scrubber (white
// knob bubble); otherwise it lands on the matching seek button (seek pill).
function applySeek(s, dir, at, keepFocus) {
  const o = s.overlay;
  const dur = s.meta?.durationSeconds || 0;
  // Rapid consecutive taps in the SAME direction grow a streak; a change of
  // direction or a pause longer than the window resets to fine stepping.
  const rapid = o.scrubbing && dir === o.seekDirection && at - o.lastSeekAt <= SEEK_ACCEL_WINDOW_MS;
  if (!o.scrubbing) {
    // Start a fresh burst from wherever the playhead is right now.
    o.seekBaseSeconds = s.status.positionSeconds;
    o.seekDeltaSeconds = 0;
    o.scrubbing = true;
    o.seekHoldTarget = null; // dragging again cancels any post-commit hold
    o.seekStreak = 0;
  } else {
    o.seekStreak = rapid ? (o.seekStreak || 0) + 1 : 0;
  }
  // First SEEK_ACCEL_THRESHOLD taps step by SEEK_STEP; each further rapid tap
  // multiplies the step by SEEK_ACCEL, capped at SEEK_STEP_MAX.
  const over = Math.max(0, (o.seekStreak || 0) - (SEEK_ACCEL_THRESHOLD - 1));
  const step = over > 0 ? Math.min(SEEK_STEP_MAX, SEEK_STEP * Math.pow(SEEK_ACCEL, over)) : SEEK_STEP;
  const base = o.seekBaseSeconds;
  const want = base + o.seekDeltaSeconds + dir * step;
  const target = clamp(want, 0, dur || want);
  o.seekDeltaSeconds = target - base;
  o.seekDirection = dir;
  o.lastSeekAt = at;
  openOverlay(s, REASON.seek, keepFocus || (dir > 0 ? FOCUS.FORWARD_10 : FOCUS.REWIND_10));
  return { type: 'armSeekCommit', after: TIMERS.SEEK_COMMIT_DELAY_MS };
}

// Commit a pending scrub: emit the real seek and stop previewing. The playback
// state is left untouched (playing stays playing, paused stays paused). We snap
// positionSeconds to the target so the knob doesn't flicker back before the IFrame
// echo lands. Returns the seek command effect, or null if nothing was pending.
function commitScrub(s) {
  const o = s.overlay;
  if (!o.scrubbing) return null;
  const dur = s.meta?.durationSeconds || 0;
  const target = clamp(o.seekBaseSeconds + o.seekDeltaSeconds, 0, dur || o.seekBaseSeconds + o.seekDeltaSeconds);
  o.scrubbing = false;
  s.status.positionSeconds = target;
  o.seekHoldTarget = target; // keep the knob here until the IFrame catches up
  // Seeking while paused falls back to the Paused screen (spec 3.5).
  if (s.playback === PLAYBACK.PAUSED) o.reason = REASON.paused;
  return { type: 'command', action: 'seek', position: target };
}

// ---- the reducer -----------------------------------------------------------
export function reduce(prev, action) {
  const s = clone(prev);
  const a = action || {};
  const at = typeof a.at === 'number' ? a.at : 0;

  switch (a.type) {
    // --- lifecycle / sender & player events (spec 2.1, 4.5) ----------------
    case 'LOAD_VIDEO': {
      s.playback = PLAYBACK.LOADING;
      s.meta = null;
      s.status.positionSeconds = 0;
      s.status.bufferedUntilSeconds = 0;
      s.status.captionsEnabled = false;
      s.status.captionsAvailable = false;
      hideOverlay(s);
      s.overlay.focus = FOCUS.PLAY_PAUSE;
      s.overlay.prevFocus = FOCUS.PLAY_PAUSE;
      if (a.videoId) s.meta = null;
      // Recommendations belong to one video — drop the previous video's.
      if (a.videoId && s.recs.videoId !== a.videoId) s.recs = { videoId: a.videoId, personalized: false, items: [] };
      return ok(s);
    }
    case 'META_RECEIVED': {
      s.meta = a.meta || s.meta;
      // LOADING -> BUFFERING once we know the title/duration (spec 2.1).
      if (s.playback === PLAYBACK.LOADING) s.playback = PLAYBACK.BUFFERING;
      return ok(s);
    }
    case 'CAN_PLAY': {
      // Enough data to play. Honour a pause requested while buffering.
      if (s.playback === PLAYBACK.BUFFERING || s.playback === PLAYBACK.LOADING) {
        s.playback = a.pauseRequested ? PLAYBACK.PAUSED : PLAYBACK.PLAYING;
      }
      return ok(s);
    }
    case 'STALL': {
      if (s.playback === PLAYBACK.PLAYING) s.playback = PLAYBACK.BUFFERING;
      return ok(s);
    }
    case 'PLAYBACK_PLAYING': {
      const wasPausedOverlay = s.overlay.visible && s.overlay.reason === REASON.paused;
      s.playback = PLAYBACK.PLAYING;
      // Resuming from the paused screen: fade the overlay out shortly after.
      if (wasPausedOverlay) return ok(s, [{ type: 'scheduleHide', after: TIMERS.RESUME_HIDE_DELAY_MS }]);
      return ok(s);
    }
    case 'PLAYBACK_PAUSED': {
      s.playback = PLAYBACK.PAUSED;
      openOverlay(s, REASON.paused, FOCUS.PLAY_PAUSE);
      return ok(s);
    }
    case 'STATUS': {
      // Cheap live sync from the IFrame (position/duration/volume/buffer/nav).
      if (typeof a.positionSeconds === 'number') {
        const hold = s.overlay.seekHoldTarget;
        if (hold != null && Math.abs(a.positionSeconds - hold) > 2) {
          // Still catching up after a commit: keep the knob pinned at the target so
          // it doesn't snap back to the old position and then jump forward.
          s.status.positionSeconds = hold;
        } else {
          if (hold != null) s.overlay.seekHoldTarget = null; // reached the target
          s.status.positionSeconds = a.positionSeconds;
        }
      }
      if (typeof a.bufferedUntilSeconds === 'number') s.status.bufferedUntilSeconds = a.bufferedUntilSeconds;
      // While muted, keep the remembered level so unmute restores it (don't let a
      // muted tick that reports 0 clobber volumePercent).
      if (typeof a.volumePercent === 'number' && !a.muted && a.volumePercent > 0) s.status.volumePercent = a.volumePercent;
      if (typeof a.muted === 'boolean') s.status.muted = a.muted;
      if (typeof a.captionsEnabled === 'boolean') s.status.captionsEnabled = a.captionsEnabled;
      if (typeof a.captionsAvailable === 'boolean') s.status.captionsAvailable = a.captionsAvailable;
      if (a.meta && s.meta) s.meta = { ...s.meta, ...a.meta };
      return ok(s);
    }
    case 'NAV': {
      if (typeof a.hasNext === 'boolean') s.status.hasNext = a.hasNext;
      if (typeof a.hasPrevious === 'boolean') s.status.hasPrevious = a.hasPrevious;
      return ok(s);
    }
    case 'QUEUE_UPDATED': {
      if (Array.isArray(a.items)) s.queue.items = a.items;
      if (typeof a.currentIndex === 'number') s.queue.currentIndex = a.currentIndex;
      // Keep the queue focus in range if the list shrank.
      s.overlay.queueFocusIndex = clamp(s.overlay.queueFocusIndex, 0, Math.max(0, s.queue.items.length - 1));
      return ok(s);
    }
    case 'RECS_UPDATED': {
      if (!a.videoId || !Array.isArray(a.items)) return ok(s);
      if (s.recs.videoId && a.videoId !== s.recs.videoId) return ok(s); // stale (older video)
      s.recs = { videoId: a.videoId, personalized: !!a.personalized, items: a.items };
      s.overlay.recsFocusIndex = clamp(s.overlay.recsFocusIndex, 0, Math.max(0, a.items.length - 1));
      if (!a.items.length) s.overlay.recsOpen = false;
      return ok(s);
    }
    case 'SENDER_SEEK': {
      // Phone-driven seek: show Seeking with the absolute delta (spec 4.5).
      if (typeof a.position === 'number') {
        const from = s.status.positionSeconds;
        s.overlay.seekBaseSeconds = from;
        s.overlay.seekDeltaSeconds = a.position - from;
        s.overlay.seekDirection = a.position >= from ? 1 : -1;
        s.overlay.lastSeekAt = at;
        s.status.positionSeconds = a.position;
        s.overlay.seekHoldTarget = a.position; // hold until the IFrame reaches it
        openOverlay(s, REASON.seek, s.overlay.prevFocus || FOCUS.PLAY_PAUSE);
      }
      return ok(s);
    }
    case 'SENDER_VOLUME': {
      if (typeof a.level === 'number') s.status.volumePercent = a.level;
      if (typeof a.muted === 'boolean') s.status.muted = a.muted;
      openOverlay(s, REASON.volume, s.overlay.focus || FOCUS.PLAY_PAUSE);
      s.overlay.volumeHudVisible = true;
      return ok(s);
    }
    case 'QUEUE_ADDED': {
      // Only suppress the toast when the QUEUE LIST is open — there the new item
      // appears live, so a toast would be redundant (spec 3.7). With just the
      // controls bar showing, still toast: otherwise an add during normal playback
      // interaction goes unannounced (bug: "banner sometimes not shown").
      if (s.overlay.queueOpen) return ok(s);
      const count = a.batch && s.toast ? (s.toast.count || 1) + (a.batch || 1) : a.batch || 1;
      s.toast = {
        item: a.item || null,
        position: a.position || 0,
        addedBy: a.addedBy || null,
        playsNext: !!a.playsNext,
        count,
      };
      return ok(s);
    }
    case 'HIDE_TOAST': {
      s.toast = null;
      return ok(s);
    }
    case 'IDLE': {
      return ok(initialState());
    }

    // --- timers -------------------------------------------------------------
    case 'HIDE_OVERLAY': {
      // The end-stream dialog is modal — never auto-hide it.
      if (s.overlay.confirmExit) return ok(s);
      // Never auto-hide while paused (spec 3.4) or the queue is open and in use.
      if (s.playback === PLAYBACK.PAUSED && s.overlay.reason === REASON.paused) return ok(s);
      hideOverlay(s);
      return ok(s);
    }
    case 'RESET_SEEK_DELTA': {
      s.overlay.seekDeltaSeconds = 0;
      s.overlay.seekDirection = 0;
      return ok(s);
    }
    case 'COMMIT_SEEK': {
      const cmd = commitScrub(s);
      return ok(s, cmd ? [cmd] : []);
    }
    case 'HIDE_VOLUME_HUD': {
      s.overlay.volumeHudVisible = false;
      return ok(s);
    }
    case 'CLOSE_QUEUE': {
      if (s.overlay.queueOpen) {
        closeQueue(s);
        if (s.playback === PLAYBACK.PLAYING) hideOverlay(s);
      }
      return ok(s);
    }

    // --- remote / keyboard (spec 4.3, 4.4) ---------------------------------
    case 'KEY':
      return reduceKey(s, a.key, at);

    default:
      return ok(s);
  }
}

// Media keys act immediately regardless of overlay visibility (spec 4.3/4.4).
function reduceMediaKey(s, key, at) {
  switch (key) {
    case KEY.PLAY_PAUSE:
    case KEY.PLAY:
    case KEY.PAUSE: {
      const effects = [{ type: 'command', action: 'playpause' }];
      if (s.playback === PLAYBACK.PLAYING) {
        s.playback = PLAYBACK.PAUSED;
        openOverlay(s, REASON.paused, FOCUS.PLAY_PAUSE);
      } else if (s.playback === PLAYBACK.PAUSED) {
        s.playback = PLAYBACK.PLAYING;
        openOverlay(s, REASON.userInput, FOCUS.PLAY_PAUSE);
        effects.push({ type: 'scheduleHide', after: TIMERS.RESUME_HIDE_DELAY_MS });
      }
      return ok(s, effects);
    }
    case KEY.FAST_FORWARD:
      return ok(s, [applySeek(s, +1, at)]);
    case KEY.REWIND:
      return ok(s, [applySeek(s, -1, at)]);
    case KEY.NEXT:
      if (!nextEnabled(s)) return ok(s);
      s.playback = PLAYBACK.LOADING;
      return ok(s, [{ type: 'command', action: 'next' }]);
    case KEY.PREVIOUS:
      s.playback = PLAYBACK.LOADING;
      return ok(s, [{ type: 'command', action: 'previous' }]);
    case KEY.VOLUME_UP: {
      const v = clamp((s.status.muted ? 0 : s.status.volumePercent) + VOLUME_STEP, 0, 100);
      s.status.volumePercent = v;
      s.status.muted = false;
      s.overlay.volumeHudVisible = true;
      openOverlay(s, REASON.volume, s.overlay.focus || FOCUS.PLAY_PAUSE);
      return ok(s, [{ type: 'volume', level: v, muted: false }]);
    }
    case KEY.VOLUME_DOWN: {
      const v = clamp((s.status.muted ? 0 : s.status.volumePercent) - VOLUME_STEP, 0, 100);
      s.status.volumePercent = v;
      s.status.muted = v === 0;
      s.overlay.volumeHudVisible = true;
      openOverlay(s, REASON.volume, s.overlay.focus || FOCUS.PLAY_PAUSE);
      return ok(s, [{ type: 'volume', level: v, muted: v === 0 }]);
    }
    case KEY.MUTE: {
      s.status.muted = !s.status.muted;
      s.overlay.volumeHudVisible = true;
      openOverlay(s, REASON.volume, s.overlay.focus || FOCUS.PLAY_PAUSE);
      return ok(s, [{ type: 'volume', level: s.status.volumePercent, muted: s.status.muted }]);
    }
    default:
      return null; // not a media key
  }
}

function reduceKey(s, key, at) {
  // The end-stream dialog is modal: it captures ALL keys (including media keys)
  // until the user picks an option. Checked first so it can't be bypassed.
  if (s.overlay.confirmExit) return reduceKeyConfirm(s, key);

  // Media keys next — same behaviour everywhere.
  const media = reduceMediaKey(s, key, at);
  if (media) return media;

  // BACK is contextual (one level up):
  //  - controls/queue open  -> handled by the sub-handlers below (close them),
  //  - controls hidden or LOADING -> open the "end stream?" dialog so the user can
  //    always get home and never gets stuck.
  if (key === KEY.BACK && !s.overlay.visible) {
    openConfirmExit(s);
    return ok(s);
  }

  // During LOADING nothing else is actionable (spec 4.4).
  if (s.playback === PLAYBACK.LOADING) return ok(s);

  return s.overlay.visible ? reduceKeyVisible(s, key, at) : reduceKeyHidden(s, key, at);
}

// The end-stream confirmation dialog (spec: BACK from any player screen).
// LEFT focuses "Yes, end", RIGHT focuses "Cancel"; OK activates; BACK cancels.
function reduceKeyConfirm(s, key) {
  const o = s.overlay;
  switch (key) {
    case KEY.LEFT:
      o.confirmYes = true;
      return ok(s);
    case KEY.RIGHT:
      o.confirmYes = false;
      return ok(s);
    case KEY.OK:
      if (o.confirmYes) {
        closeConfirmExit(s);
        s.playback = PLAYBACK.LOADING; // show a clean transition while we go home
        return ok(s, [{ type: 'stop' }]);
      }
      closeConfirmExit(s);
      return ok(s);
    case KEY.BACK:
      closeConfirmExit(s);
      return ok(s);
    default:
      return ok(s); // modal — swallow everything else
  }
}

// Overlay hidden — the first nav press only REVEALS the controls, it never acts.
// UP/DOWN/OK land on Play/Pause; LEFT/RIGHT land on the scrubber (so the next press
// starts scrubbing) without seeking. Revealing while paused keeps the Paused screen.
function reduceKeyHidden(s, key, at) {
  const reason = s.playback === PLAYBACK.PAUSED ? REASON.paused : REASON.userInput;
  switch (key) {
    case KEY.OK:
    case KEY.UP:
    case KEY.DOWN:
      openOverlay(s, reason, FOCUS.PLAY_PAUSE);
      return ok(s);
    case KEY.LEFT:
    case KEY.RIGHT:
      openOverlay(s, reason, FOCUS.SCRUBBER);
      return ok(s);
    default:
      return ok(s);
  }
}

// Overlay visible (spec 4.4). Branches on the current focus target.
function reduceKeyVisible(s, key, at) {
  const o = s.overlay;

  if (o.queueOpen && o.recsOpen) return reduceKeyRecs(s, key);
  if (o.queueOpen) return reduceKeyQueue(s, key);
  if (o.focus === FOCUS.SCRUBBER) return reduceKeyScrubber(s, key, at);
  if (o.focus === FOCUS.UPNEXT) return reduceKeyUpNext(s, key);
  return reduceKeyControls(s, key, at);
}

// Is there a video queued after the current one (so the Up-next card exists)?
function hasUpNext(s) {
  return s.queue.currentIndex + 1 < s.queue.items.length;
}

// Focus on the "Up next" card (spec extension). OK plays that video now; DOWN/BACK
// drops back to the scrubber. LEFT/RIGHT/UP are no-ops (it's a single card).
function reduceKeyUpNext(s, key) {
  const o = s.overlay;
  switch (key) {
    case KEY.DOWN:
    case KEY.BACK:
      o.focus = FOCUS.SCRUBBER;
      return ok(s);
    case KEY.OK: {
      const idx = s.queue.currentIndex + 1;
      if (idx >= s.queue.items.length) { o.focus = FOCUS.SCRUBBER; return ok(s); }
      s.playback = PLAYBACK.LOADING;
      hideOverlay(s);
      return ok(s, [{ type: 'command', action: 'playIndex', index: idx }]);
    }
    default:
      return ok(s);
  }
}

function reduceKeyControls(s, key, at) {
  const o = s.overlay;
  // The volume control is a focusable button but behaves like a mini-slider:
  // UP/DOWN change the level, OK mutes, LEFT/RIGHT still walk the row (spec 4.4,
  // extended so volume is reachable without dedicated volume keys).
  if (o.focus === FOCUS.VOLUME) return reduceKeyVolume(s, key, at);
  switch (key) {
    case KEY.LEFT:
      o.focus = stepControls(s, o.focus, -1);
      o.prevFocus = o.focus;
      return ok(s);
    case KEY.RIGHT:
      o.focus = stepControls(s, o.focus, +1);
      o.prevFocus = o.focus;
      return ok(s);
    case KEY.UP:
      o.focus = FOCUS.SCRUBBER;
      return ok(s);
    case KEY.DOWN:
      openQueue(s);
      return ok(s);
    case KEY.OK:
      return activateFocus(s, o.focus, at);
    case KEY.BACK:
      hideOverlay(s); // BACK closes the controls whether playing or paused
      return ok(s);
    default:
      return ok(s);
  }
}

// Focus on the volume control (spec 4.4, extended). UP/DOWN nudge the level,
// OK toggles mute; LEFT/RIGHT keep walking the controls row.
function reduceKeyVolume(s, key, at) {
  const o = s.overlay;
  switch (key) {
    case KEY.LEFT:
      o.focus = stepControls(s, o.focus, -1);
      o.prevFocus = o.focus;
      return ok(s);
    case KEY.RIGHT:
      o.focus = stepControls(s, o.focus, +1); // end of row -> stays put
      o.prevFocus = o.focus;
      return ok(s);
    case KEY.UP:
      return reduceMediaKey(s, KEY.VOLUME_UP, at);
    case KEY.DOWN:
      return reduceMediaKey(s, KEY.VOLUME_DOWN, at);
    case KEY.OK:
      return reduceMediaKey(s, KEY.MUTE, at);
    case KEY.BACK:
      hideOverlay(s); // BACK closes the controls whether playing or paused
      return ok(s);
    default:
      return ok(s);
  }
}

function reduceKeyScrubber(s, key, at) {
  const o = s.overlay;
  switch (key) {
    case KEY.LEFT:
      return ok(s, [applySeek(s, -1, at, FOCUS.SCRUBBER)]);
    case KEY.RIGHT:
      return ok(s, [applySeek(s, +1, at, FOCUS.SCRUBBER)]);
    case KEY.DOWN: {
      // Leaving the scrubber commits whatever was previewed.
      const cmd = commitScrub(s);
      o.focus = o.prevFocus || FOCUS.PLAY_PAUSE;
      return ok(s, cmd ? [cmd] : []);
    }
    case KEY.UP:
      // Reach the "Up next" card sitting above the scrubber, if one exists.
      if (hasUpNext(s)) o.focus = FOCUS.UPNEXT;
      return ok(s);
    case KEY.OK: {
      // Toggle play/pause; keep scrubber focus and any in-progress preview.
      const r = reduceMediaKey(s, KEY.PLAY_PAUSE, at);
      r.state.overlay.focus = FOCUS.SCRUBBER;
      return r;
    }
    case KEY.BACK:
      hideOverlay(s); // discard the uncommitted preview, close the controls
      return ok(s);
    default:
      return ok(s);
  }
}

function reduceKeyQueue(s, key) {
  const o = s.queue;
  const ov = s.overlay;
  switch (key) {
    case KEY.LEFT:
      ov.queueFocusIndex = Math.max(0, ov.queueFocusIndex - 1);
      return ok(s);
    case KEY.RIGHT:
      ov.queueFocusIndex = Math.min(o.items.length - 1, ov.queueFocusIndex + 1);
      return ok(s);
    case KEY.UP:
    case KEY.BACK:
      closeQueue(s);
      return ok(s);
    case KEY.DOWN:
      // Into the "Recommended for you" row below, if there is one.
      if (s.recs.items.length) {
        ov.recsOpen = true;
        ov.recsFocusIndex = clamp(ov.recsFocusIndex, 0, s.recs.items.length - 1);
      }
      return ok(s);
    case KEY.OK: {
      const idx = ov.queueFocusIndex;
      if (idx === o.currentIndex) {
        // "Now playing" — just close the queue, keep playing.
        closeQueue(s);
        if (s.playback === PLAYBACK.PLAYING) hideOverlay(s);
        return ok(s);
      }
      // Play that video now (spec 4.4).
      s.playback = PLAYBACK.LOADING;
      hideOverlay(s);
      return ok(s, [{ type: 'command', action: 'playIndex', index: idx }]);
    }
    default:
      return ok(s);
  }
}

// The "Recommended for you" row (below the queue). LEFT/RIGHT walk it, UP goes
// back to the queue row, BACK closes both, OK plays the video now — as a fresh
// local session (like a pick in Browse), whose own recommendations then follow.
function reduceKeyRecs(s, key) {
  const ov = s.overlay;
  const items = s.recs.items;
  switch (key) {
    case KEY.LEFT:
      ov.recsFocusIndex = Math.max(0, ov.recsFocusIndex - 1);
      return ok(s);
    case KEY.RIGHT:
      ov.recsFocusIndex = Math.min(items.length - 1, ov.recsFocusIndex + 1);
      return ok(s);
    case KEY.UP:
      ov.recsOpen = false;
      return ok(s);
    case KEY.BACK:
      closeQueue(s);
      return ok(s);
    case KEY.DOWN:
      return ok(s);
    case KEY.OK: {
      const item = items[ov.recsFocusIndex];
      if (!item) return ok(s);
      s.playback = PLAYBACK.LOADING;
      hideOverlay(s);
      return ok(s, [{ type: 'command', action: 'playLocal', videoId: item.videoId }]);
    }
    default:
      return ok(s);
  }
}

// OK on a focused control (spec 4.4).
function activateFocus(s, focus, at) {
  switch (focus) {
    case FOCUS.PLAY_PAUSE:
      return reduceMediaKey(s, KEY.PLAY_PAUSE, at);
    case FOCUS.REWIND_10:
      return ok(s, [applySeek(s, -1, at)]);
    case FOCUS.FORWARD_10:
      return ok(s, [applySeek(s, +1, at)]);
    case FOCUS.PREVIOUS:
      return reduceMediaKey(s, KEY.PREVIOUS, at);
    case FOCUS.NEXT:
      return reduceMediaKey(s, KEY.NEXT, at);
    case FOCUS.CC: {
      if (!s.status.captionsAvailable) return ok(s); // no tracks -> not actionable
      s.status.captionsEnabled = !s.status.captionsEnabled;
      return ok(s, [{ type: 'captions', on: s.status.captionsEnabled }]);
    }
    case FOCUS.VOLUME:
      return reduceMediaKey(s, KEY.MUTE, at);
    default:
      return ok(s);
  }
}
