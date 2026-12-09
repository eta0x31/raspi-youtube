// Controller — owns the reducer, the view and the timers, and exposes a small
// imperative API the page script calls from the YouTube IFrame + SSE handlers.
// Input (remote/keyboard) and sender/player events both funnel into one dispatch,
// so the TV shows the same feedback regardless of where a command came from.

import { initialState, reduce } from './reducer.js';
import { render } from './view.js';
import { toLogicalKey } from './input.js';
import { TIMERS, PLAYBACK, REASON } from './constants.js';

export function createPlayer({ view, onCommand, onCaptions, onVolume, onStop, getOptions }) {
  let state = initialState();

  // --- timers -------------------------------------------------------------
  let hideTimer = null;
  let toastTimer = null;
  const clearHide = () => { clearTimeout(hideTimer); hideTimer = null; };
  const clearToast = () => { clearTimeout(toastTimer); toastTimer = null; };

  let hideScheduledByEffect = false;
  function scheduleHide(ms) {
    clearHide();
    hideTimer = setTimeout(() => dispatch({ type: 'HIDE_OVERLAY' }), ms);
  }

  // Toast lifetime. The reducer builds a fresh toast object on every add, so a
  // changed reference means new content -> restart the 5s timer (spec 3.7). An
  // unchanged reference (passive ticks) leaves the running timer alone.
  let lastToastRef = null;
  function syncToast() {
    if (state.toast) {
      if (state.toast !== lastToastRef) {
        clearToast();
        toastTimer = setTimeout(() => dispatch({ type: 'HIDE_TOAST' }), TIMERS.QUEUED_TOAST_MS);
      }
    } else {
      clearToast();
    }
    lastToastRef = state.toast;
  }

  // (Re)arm the overlay auto-hide from the current state (spec §5). Called ONLY on
  // user-activity actions — NOT on the 250ms STATUS tick, otherwise the timer
  // would reset forever and the overlay would never hide.
  function armHide() {
    if (hideScheduledByEffect) return; // a one-shot hide (e.g. resume) wins
    const o = state.overlay;
    if (o.confirmExit) return clearHide(); // the end-stream dialog must not auto-dismiss
    if (!o.visible) return clearHide();
    if (state.playback === PLAYBACK.PAUSED && o.reason === REASON.paused) return clearHide();
    if (o.queueOpen) return scheduleHide(TIMERS.QUEUE_IDLE_CLOSE_MS);
    if (state.playback !== PLAYBACK.PLAYING) return clearHide();
    const ms = o.reason === REASON.volume ? TIMERS.VOLUME_OVERLAY_HIDE_MS : TIMERS.OVERLAY_HIDE_MS;
    scheduleHide(ms);
  }

  // Passive events must not count as activity (they'd keep the overlay alive).
  const PASSIVE = new Set(['STATUS', 'NAV', 'QUEUE_UPDATED', 'RECS_UPDATED']);

  // --- scrubber commit (preview the knob, seek only after it settles) -------
  let seekCommitTimer = null;
  const clearSeekCommit = () => { clearTimeout(seekCommitTimer); seekCommitTimer = null; };
  function armSeekCommit(ms) {
    clearSeekCommit();
    seekCommitTimer = setTimeout(() => dispatch({ type: 'COMMIT_SEEK', at: Date.now() }), ms);
  }

  // --- seek coalescing (the IFrame seek is slow; rapid presses accumulate) --
  let pendingSeek = null;
  let seekTimer = null;
  function flushSeek() {
    clearTimeout(seekTimer); seekTimer = null;
    if (pendingSeek != null) { onCommand('seek', { position: pendingSeek }); pendingSeek = null; }
  }
  function queueSeek(position) {
    pendingSeek = position;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(flushSeek, 300);
  }

  // --- effects ------------------------------------------------------------
  function runEffect(e) {
    switch (e.type) {
      case 'command':
        if (e.action === 'seek') queueSeek(e.position);
        else if (e.action === 'playIndex') onCommand('playIndex', { index: e.index });
        else if (e.action === 'playLocal') onCommand('playLocal', { videoId: e.videoId });
        else onCommand(e.action);
        break;
      case 'captions':
        onCaptions?.(e.on);
        break;
      case 'volume':
        onVolume?.(e.level, e.muted);
        break;
      case 'stop':
        onStop?.();
        break;
      case 'scheduleHide':
        scheduleHide(e.after);
        hideScheduledByEffect = true;
        break;
      case 'armSeekCommit':
        armSeekCommit(e.after);
        break;
      default:
        break;
    }
  }

  // --- dispatch -----------------------------------------------------------
  let rafPending = false;
  function paint() {
    rafPending = false;
    render(view, state, { showProgressLine: !!getOptions?.().showProgressLine });
  }
  function schedulePaint() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(paint);
  }

  function dispatch(action) {
    const { state: next, effects } = reduce(state, action);
    state = next;
    hideScheduledByEffect = false;
    for (const e of effects) runEffect(e);
    syncToast();
    // Drop a stale commit timer once the preview is gone (committed/cancelled/hidden).
    if (!state.overlay.scrubbing) clearSeekCommit();
    if (!PASSIVE.has(action.type)) armHide();
    else if (!state.overlay.visible) clearHide();
    schedulePaint();
    return state;
  }

  // --- public API: player/sender events -> actions ------------------------
  const api = {
    getState: () => state,

    load(videoId) { dispatch({ type: 'LOAD_VIDEO', videoId }); },
    meta(meta) { dispatch({ type: 'META_RECEIVED', meta }); },
    canPlay(pauseRequested) { dispatch({ type: 'CAN_PLAY', pauseRequested }); },
    stall() { dispatch({ type: 'STALL' }); },
    playing() { dispatch({ type: 'PLAYBACK_PLAYING' }); },
    paused() { dispatch({ type: 'PLAYBACK_PAUSED' }); },
    idle() { dispatch({ type: 'IDLE' }); },

    // cheap live tick from the IFrame; no overlay change
    status(partial) { dispatch({ type: 'STATUS', ...partial }); },
    nav(info) { dispatch({ type: 'NAV', ...info }); },
    queue(q) { dispatch({ type: 'QUEUE_UPDATED', ...q }); },
    recs(r) { dispatch({ type: 'RECS_UPDATED', ...r }); },
    queued(info) { dispatch({ type: 'QUEUE_ADDED', ...info }); },
    senderSeek(position) { dispatch({ type: 'SENDER_SEEK', position, at: Date.now() }); },
    senderVolume(level, muted) { dispatch({ type: 'SENDER_VOLUME', level, muted }); },
    captionsState({ available, enabled }) {
      const p = {};
      if (typeof available === 'boolean') p.captionsAvailable = available;
      if (typeof enabled === 'boolean') p.captionsEnabled = enabled;
      dispatch({ type: 'STATUS', ...p });
    },

    // --- remote / keyboard ---
    handleKey(e) {
      const key = toLogicalKey(e);
      if (!key) return false;
      dispatch({ type: 'KEY', key, at: Date.now() });
      return true;
    },

    // Is the player overlay currently showing something (so the page should not
    // reveal the home screen / let keys fall through)?
    overlayVisible: () => state.overlay.visible,
    repaint: schedulePaint,
  };

  // keep the progress bar / clock live even without events
  setInterval(() => {
    if (state.playback !== PLAYBACK.LOADING) schedulePaint();
  }, 500);

  return api;
}
