// Unit tests for the player state machine (spec §4.3–4.5). Run: npm test.
// Uses Node's built-in test runner — no dependencies.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState, reduce } from '../public/player/reducer.js';
import { PLAYBACK, REASON, FOCUS, KEY } from '../public/player/constants.js';

// --- fixtures ---------------------------------------------------------------
function playing(over = {}) {
  const s = initialState();
  s.playback = PLAYBACK.PLAYING;
  s.meta = { videoId: 'v', title: 'T', channelName: 'C', durationSeconds: 600, chapters: [] };
  s.status = { ...s.status, positionSeconds: 100, hasNext: true, hasPrevious: true, captionsAvailable: true };
  s.queue = { items: [{ videoId: 'a' }, { videoId: 'b' }, { videoId: 'c' }], currentIndex: 0 };
  return applyOver(s, over);
}
function applyOver(s, over) {
  if (over.overlay) s.overlay = { ...s.overlay, ...over.overlay };
  if (over.status) s.status = { ...s.status, ...over.status };
  if (over.playback) s.playback = over.playback;
  if (over.queue) s.queue = { ...s.queue, ...over.queue };
  return s;
}
const key = (k, at = 0) => ({ type: 'KEY', key: k, at });

// --- 4.3 overlay hidden -----------------------------------------------------
test('4.3 OK reveals the overlay, focus PLAY_PAUSE, no command', () => {
  const { state, effects } = reduce(playing(), key(KEY.OK));
  assert.equal(state.overlay.visible, true);
  assert.equal(state.overlay.reason, REASON.userInput);
  assert.equal(state.overlay.focus, FOCUS.PLAY_PAUSE);
  assert.deepEqual(effects, []);
});

test('4.3 UP reveals the overlay (no action)', () => {
  const { state } = reduce(playing(), key(KEY.UP));
  assert.equal(state.overlay.visible, true);
  assert.equal(state.overlay.focus, FOCUS.PLAY_PAUSE);
});

test('4.3 DOWN reveals the controls on PLAY_PAUSE (no queue, no action)', () => {
  const { state, effects } = reduce(playing(), key(KEY.DOWN));
  assert.equal(state.overlay.visible, true);
  assert.equal(state.overlay.queueOpen, false);
  assert.equal(state.overlay.focus, FOCUS.PLAY_PAUSE);
  assert.deepEqual(effects, []);
});

test('4.3 LEFT/RIGHT reveal the controls on the scrubber, without seeking', () => {
  const r = reduce(playing(), key(KEY.RIGHT));
  assert.equal(r.state.overlay.visible, true);
  assert.equal(r.state.overlay.focus, FOCUS.SCRUBBER);
  assert.equal(r.state.overlay.scrubbing, false); // only reveals; next press scrubs
  assert.deepEqual(r.effects, []);

  const l = reduce(playing(), key(KEY.LEFT));
  assert.equal(l.state.overlay.focus, FOCUS.SCRUBBER);
  assert.deepEqual(l.effects, []);
});

test('4.3 PLAY_PAUSE pauses -> Paused screen', () => {
  const { state, effects } = reduce(playing(), key(KEY.PLAY_PAUSE));
  assert.equal(state.playback, PLAYBACK.PAUSED);
  assert.equal(state.overlay.reason, REASON.paused);
  assert.equal(state.overlay.focus, FOCUS.PLAY_PAUSE);
  assert.deepEqual(effects, [{ type: 'command', action: 'playpause' }]);
});

test('4.3 NEXT/PREVIOUS act immediately then LOADING', () => {
  const n = reduce(playing(), key(KEY.NEXT));
  assert.equal(n.state.playback, PLAYBACK.LOADING);
  assert.deepEqual(n.effects, [{ type: 'command', action: 'next' }]);
  const p = reduce(playing(), key(KEY.PREVIOUS));
  assert.deepEqual(p.effects, [{ type: 'command', action: 'previous' }]);
});

test('4.3 BACK while hidden opens the end-stream dialog', () => {
  const { state } = reduce(playing(), key(KEY.BACK));
  assert.equal(state.overlay.confirmExit, true);
  assert.equal(state.overlay.confirmYes, false);
});

// --- 4.4 overlay visible, controls row --------------------------------------
const visible = (over = {}) =>
  playing({ overlay: { visible: true, reason: REASON.userInput, focus: FOCUS.PLAY_PAUSE }, ...over });

test('4.4 controls LEFT/RIGHT move focus along the row', () => {
  const r = reduce(visible(), key(KEY.RIGHT));
  assert.equal(r.state.overlay.focus, FOCUS.FORWARD_10);
  const l = reduce(visible(), key(KEY.LEFT));
  assert.equal(l.state.overlay.focus, FOCUS.REWIND_10);
});

test('4.4 focus does not wrap at the ends of the row', () => {
  let s = visible({ overlay: { visible: true, focus: FOCUS.VOLUME } });
  const r = reduce(s, key(KEY.RIGHT));
  assert.equal(r.state.overlay.focus, FOCUS.VOLUME); // no wrap past the right end
});

test('4.4 RIGHT from CC reaches the VOLUME control', () => {
  const s = visible({ overlay: { visible: true, focus: FOCUS.CC } });
  const r = reduce(s, key(KEY.RIGHT));
  assert.equal(r.state.overlay.focus, FOCUS.VOLUME);
});

test('4.4 PREVIOUS is skipped by focus when disabled', () => {
  // no previous and near the start -> PREVIOUS disabled, REWIND stays put on LEFT
  const s = visible({ status: { hasPrevious: false, positionSeconds: 1 }, overlay: { visible: true, focus: FOCUS.REWIND_10 } });
  const l = reduce(s, key(KEY.LEFT));
  assert.equal(l.state.overlay.focus, FOCUS.REWIND_10);
});

test('4.4 NEXT is skipped when hasNext is false', () => {
  const s = visible({ status: { hasNext: false }, overlay: { visible: true, focus: FOCUS.NEXT } });
  // Focus can rest on NEXT only if reachable; stepping right from FORWARD_10 skips it to CC
  const s2 = visible({ status: { hasNext: false }, overlay: { visible: true, focus: FOCUS.FORWARD_10 } });
  const r = reduce(s2, key(KEY.RIGHT));
  assert.equal(r.state.overlay.focus, FOCUS.CC);
});

test('4.4 controls UP focuses the scrubber, DOWN opens the queue', () => {
  const up = reduce(visible(), key(KEY.UP));
  assert.equal(up.state.overlay.focus, FOCUS.SCRUBBER);
  const down = reduce(visible(), key(KEY.DOWN));
  assert.equal(down.state.overlay.queueOpen, true);
  assert.equal(down.state.overlay.focus, FOCUS.QUEUE);
});

test('4.4 OK on seek buttons previews ±10 (deferred, stacks), no immediate seek', () => {
  const fwd = reduce(visible({ overlay: { visible: true, focus: FOCUS.FORWARD_10 } }), key(KEY.OK));
  assert.equal(fwd.state.overlay.seekDeltaSeconds, 10);
  assert.equal(fwd.state.overlay.scrubbing, true);
  assert.equal(fwd.state.status.positionSeconds, 100); // playhead untouched until commit
  assert.deepEqual(fwd.effects, [{ type: 'armSeekCommit', after: 2000 }]);
});

test('4.4 OK on CC toggles captions', () => {
  const r = reduce(visible({ overlay: { visible: true, focus: FOCUS.CC } }), key(KEY.OK));
  assert.equal(r.state.status.captionsEnabled, true);
  assert.deepEqual(r.effects, [{ type: 'captions', on: true }]);
});

test('4.4 CC is skipped by focus and inert when no captions are available', () => {
  // Stepping right from FORWARD_10 with no captions skips NEXT-less... here NEXT is
  // reachable, but CC must be skipped straight to VOLUME.
  const s = visible({ status: { captionsAvailable: false }, overlay: { visible: true, focus: FOCUS.NEXT } });
  const r = reduce(s, key(KEY.RIGHT));
  assert.equal(r.state.overlay.focus, FOCUS.VOLUME); // CC skipped

  // Even if focus is forced onto CC, OK does nothing.
  const forced = visible({ status: { captionsAvailable: false }, overlay: { visible: true, focus: FOCUS.CC } });
  const ok2 = reduce(forced, key(KEY.OK));
  assert.equal(ok2.state.status.captionsEnabled, false);
  assert.deepEqual(ok2.effects, []);
});

// --- 4.4 volume control (D-pad adjustable) ----------------------------------
const onVolume = (over = {}) =>
  visible({ overlay: { visible: true, focus: FOCUS.VOLUME }, status: { volumePercent: 80, muted: false }, ...over });

test('4.4 volume UP/DOWN change the level and show the HUD', () => {
  const up = reduce(onVolume(), key(KEY.UP));
  assert.equal(up.state.status.volumePercent, 90);
  assert.equal(up.state.overlay.volumeHudVisible, true);
  assert.equal(up.state.overlay.reason, REASON.volume);
  assert.equal(up.state.overlay.focus, FOCUS.VOLUME); // focus stays on the control
  assert.deepEqual(up.effects, [{ type: 'volume', level: 90, muted: false }]);

  const down = reduce(onVolume(), key(KEY.DOWN));
  assert.equal(down.state.status.volumePercent, 70);
  assert.deepEqual(down.effects, [{ type: 'volume', level: 70, muted: false }]);
});

test('4.4 volume OK toggles mute', () => {
  const r = reduce(onVolume(), key(KEY.OK));
  assert.equal(r.state.status.muted, true);
  assert.equal(r.state.overlay.focus, FOCUS.VOLUME);
  assert.deepEqual(r.effects, [{ type: 'volume', level: 80, muted: true }]);
});

test('unmute restores the previous level (muted status ticks do not clobber it)', () => {
  // mute at 80%
  let r = reduce(onVolume(), key(KEY.OK));
  assert.equal(r.state.status.muted, true);
  assert.equal(r.state.status.volumePercent, 80);
  // the live 250ms tick reports volumePercent:0 while muted — must NOT overwrite 80
  r = reduce(r.state, { type: 'STATUS', volumePercent: 0, muted: true });
  assert.equal(r.state.status.volumePercent, 80);
  // unmute -> restores 80, not 0
  r = reduce(r.state, key(KEY.OK));
  assert.equal(r.state.status.muted, false);
  assert.deepEqual(r.effects, [{ type: 'volume', level: 80, muted: false }]);
});

test('4.4 volume LEFT walks back to CC, RIGHT stays (end of row)', () => {
  assert.equal(reduce(onVolume(), key(KEY.LEFT)).state.overlay.focus, FOCUS.CC);
  assert.equal(reduce(onVolume(), key(KEY.RIGHT)).state.overlay.focus, FOCUS.VOLUME);
});

test('4.4 volume DOWN at 0% mutes (does not open the queue)', () => {
  const r = reduce(onVolume({ status: { volumePercent: 10, muted: false } }), key(KEY.DOWN));
  assert.equal(r.state.status.volumePercent, 0);
  assert.equal(r.state.status.muted, true);
  assert.equal(r.state.overlay.queueOpen, false);
});

test('4.4 BACK closes the controls when PLAYING (no dialog)', () => {
  const r = reduce(visible(), key(KEY.BACK));
  assert.equal(r.state.overlay.visible, false);
  assert.equal(r.state.overlay.confirmExit, false);
});

test('4.4 BACK closes the controls when PAUSED (no dialog)', () => {
  const s = visible({ playback: PLAYBACK.PAUSED, overlay: { visible: true, reason: REASON.paused, focus: FOCUS.PLAY_PAUSE } });
  const r = reduce(s, key(KEY.BACK));
  assert.equal(r.state.overlay.visible, false);
  assert.equal(r.state.overlay.confirmExit, false);
});

test('BACK after the controls are closed opens the end-stream dialog', () => {
  // Paused + controls open: first BACK closes the controls, second opens the dialog.
  const s = visible({ playback: PLAYBACK.PAUSED, overlay: { visible: true, reason: REASON.paused, focus: FOCUS.PLAY_PAUSE } });
  const closed = reduce(s, key(KEY.BACK)).state;
  const r = reduce(closed, key(KEY.BACK));
  assert.equal(r.state.overlay.confirmExit, true);
});

// --- 4.4 scrubber -----------------------------------------------------------
test('4.4 scrubber LEFT/RIGHT preview the knob, do NOT seek yet', () => {
  const s = visible({ overlay: { visible: true, focus: FOCUS.SCRUBBER, prevFocus: FOCUS.PLAY_PAUSE } });
  const r = reduce(s, key(KEY.RIGHT));
  assert.equal(r.state.overlay.focus, FOCUS.SCRUBBER);
  assert.equal(r.state.overlay.scrubbing, true);
  assert.equal(r.state.overlay.seekDeltaSeconds, 10);
  assert.equal(r.state.status.positionSeconds, 100); // playhead untouched
  // Only arms the commit timer — no seek command leaks out.
  assert.deepEqual(r.effects, [{ type: 'armSeekCommit', after: 2000 }]);
});

test('4.4 scrubber preview keeps the playback state (paused stays paused)', () => {
  const s = visible({ playback: PLAYBACK.PAUSED, overlay: { visible: true, reason: REASON.paused, focus: FOCUS.SCRUBBER } });
  const r = reduce(s, key(KEY.RIGHT));
  assert.equal(r.state.playback, PLAYBACK.PAUSED);
  assert.ok(!r.effects.some((e) => e.type === 'command')); // nothing that could resume
});

test('4.4 COMMIT_SEEK emits the deferred seek to the previewed target', () => {
  let s = visible({ overlay: { visible: true, focus: FOCUS.SCRUBBER, prevFocus: FOCUS.PLAY_PAUSE } });
  s = reduce(s, key(KEY.RIGHT, 1000)).state; // +10
  s = reduce(s, key(KEY.RIGHT, 1200)).state; // +20 -> target 120
  const r = reduce(s, { type: 'COMMIT_SEEK', at: 5000 });
  assert.equal(r.state.overlay.scrubbing, false);
  assert.equal(r.state.status.positionSeconds, 120); // snapped to target
  assert.deepEqual(r.effects, [{ type: 'command', action: 'seek', position: 120 }]);
});

test('after a commit, stale STATUS ticks are held at the target (no knob snap-back)', () => {
  let s = visible({ overlay: { visible: true, focus: FOCUS.SCRUBBER, prevFocus: FOCUS.PLAY_PAUSE } });
  s = reduce(s, key(KEY.RIGHT, 1000)).state; // preview +10 -> target 110
  s = reduce(s, { type: 'COMMIT_SEEK', at: 5000 }).state;
  assert.equal(s.status.positionSeconds, 110);
  assert.equal(s.overlay.seekHoldTarget, 110);
  // A stale tick still reporting the old position is ignored (knob stays at 110).
  s = reduce(s, { type: 'STATUS', positionSeconds: 100 }).state;
  assert.equal(s.status.positionSeconds, 110);
  assert.equal(s.overlay.seekHoldTarget, 110);
  // Once the IFrame reaches the target, the hold releases and ticks flow again.
  s = reduce(s, { type: 'STATUS', positionSeconds: 110 }).state;
  assert.equal(s.overlay.seekHoldTarget, null);
  s = reduce(s, { type: 'STATUS', positionSeconds: 111 }).state;
  assert.equal(s.status.positionSeconds, 111);
});

test('4.4 scrubber DOWN commits the preview and returns to the previous control', () => {
  let s = visible({ overlay: { visible: true, focus: FOCUS.SCRUBBER, prevFocus: FOCUS.NEXT } });
  s = reduce(s, key(KEY.RIGHT)).state; // start a preview
  const r = reduce(s, key(KEY.DOWN));
  assert.equal(r.state.overlay.focus, FOCUS.NEXT);
  assert.equal(r.state.overlay.scrubbing, false);
  assert.deepEqual(r.effects, [{ type: 'command', action: 'seek', position: 110 }]);
});

test('4.4 scrubber BACK closes the controls and discards the preview', () => {
  let s = visible({ overlay: { visible: true, focus: FOCUS.SCRUBBER } });
  s = reduce(s, key(KEY.RIGHT)).state;
  const r = reduce(s, key(KEY.BACK));
  assert.equal(r.state.overlay.visible, false);
  assert.equal(r.state.overlay.scrubbing, false);
  assert.ok(!r.effects.some((e) => e.type === 'command')); // no seek committed
});

test('4.4 scrubber OK toggles play/pause, keeps scrubber focus', () => {
  const s = visible({ overlay: { visible: true, focus: FOCUS.SCRUBBER } });
  const r = reduce(s, key(KEY.OK));
  assert.equal(r.state.playback, PLAYBACK.PAUSED);
  assert.deepEqual(r.effects, [{ type: 'command', action: 'playpause' }]);
});

// --- 4.4 queue row ----------------------------------------------------------
const queueOpen = (idx = 1) =>
  playing({ overlay: { visible: true, reason: REASON.queue, queueOpen: true, focus: FOCUS.QUEUE, queueFocusIndex: idx, prevFocus: FOCUS.PLAY_PAUSE } });

test('4.4 queue LEFT/RIGHT move between cards, no wrap', () => {
  assert.equal(reduce(queueOpen(1), key(KEY.RIGHT)).state.overlay.queueFocusIndex, 2);
  assert.equal(reduce(queueOpen(0), key(KEY.LEFT)).state.overlay.queueFocusIndex, 0);
  assert.equal(reduce(queueOpen(2), key(KEY.RIGHT)).state.overlay.queueFocusIndex, 2); // no wrap
});

test('4.4 queue UP closes the queue, restores control focus', () => {
  const r = reduce(queueOpen(1), key(KEY.UP));
  assert.equal(r.state.overlay.queueOpen, false);
  assert.equal(r.state.overlay.focus, FOCUS.PLAY_PAUSE);
});

test('4.4 queue OK on an upcoming card plays it now -> LOADING', () => {
  const r = reduce(queueOpen(2), key(KEY.OK));
  assert.equal(r.state.playback, PLAYBACK.LOADING);
  assert.equal(r.state.overlay.visible, false);
  assert.deepEqual(r.effects, [{ type: 'command', action: 'playIndex', index: 2 }]);
});

test('4.4 queue OK on now-playing closes the queue, keeps playing', () => {
  const r = reduce(queueOpen(0), key(KEY.OK));
  assert.equal(r.state.overlay.queueOpen, false);
  assert.equal(r.state.playback, PLAYBACK.PLAYING);
  assert.deepEqual(r.effects, []);
});

test('4.4 queue BACK closes the queue (back to the controls)', () => {
  const r = reduce(queueOpen(1), key(KEY.BACK));
  assert.equal(r.state.overlay.queueOpen, false);
  assert.equal(r.state.overlay.confirmExit, false);
  assert.equal(r.state.overlay.focus, FOCUS.PLAY_PAUSE);
});

// --- end-stream confirmation (BACK, "never get stuck") ----------------------
test('end-stream: BACK while LOADING opens the dialog', () => {
  const s = { ...initialState(), playback: PLAYBACK.LOADING };
  const r = reduce(s, key(KEY.BACK));
  assert.equal(r.state.overlay.confirmExit, true);
});

test('end-stream: LEFT focuses Yes, RIGHT focuses Cancel', () => {
  let s = reduce(playing(), key(KEY.BACK)).state;
  s = reduce(s, key(KEY.LEFT)).state;
  assert.equal(s.overlay.confirmYes, true);
  s = reduce(s, key(KEY.RIGHT)).state;
  assert.equal(s.overlay.confirmYes, false);
});

test('end-stream: OK on Yes emits stop and closes the dialog', () => {
  let s = reduce(playing(), key(KEY.BACK)).state;
  s = reduce(s, key(KEY.LEFT)).state; // focus Yes
  const r = reduce(s, key(KEY.OK));
  assert.deepEqual(r.effects, [{ type: 'stop' }]);
  assert.equal(r.state.overlay.confirmExit, false);
});

test('end-stream: OK on Cancel closes the dialog without stopping', () => {
  const s = reduce(playing(), key(KEY.BACK)).state; // defaults to Cancel focused
  const r = reduce(s, key(KEY.OK));
  assert.equal(r.state.overlay.confirmExit, false);
  assert.deepEqual(r.effects, []);
});

test('end-stream: BACK again cancels the dialog', () => {
  const s = reduce(playing(), key(KEY.BACK)).state;
  const r = reduce(s, key(KEY.BACK));
  assert.equal(r.state.overlay.confirmExit, false);
});

test('end-stream: media keys are swallowed while the dialog is open', () => {
  const s = reduce(playing(), key(KEY.BACK)).state;
  const r = reduce(s, key(KEY.PLAY_PAUSE));
  assert.equal(r.state.overlay.confirmExit, true); // still open
  assert.deepEqual(r.effects, []); // no playpause command leaked through
});

// --- 4.5 sender commands ----------------------------------------------------
test('4.5 sender pause -> Paused, focus PLAY_PAUSE', () => {
  const r = reduce(playing(), { type: 'PLAYBACK_PAUSED' });
  assert.equal(r.state.playback, PLAYBACK.PAUSED);
  assert.equal(r.state.overlay.reason, REASON.paused);
});

test('4.5 sender play after paused schedules a hide', () => {
  const paused = playing({ playback: PLAYBACK.PAUSED, overlay: { visible: true, reason: REASON.paused } });
  const r = reduce(paused, { type: 'PLAYBACK_PLAYING' });
  assert.equal(r.state.playback, PLAYBACK.PLAYING);
  assert.ok(r.effects.some((e) => e.type === 'scheduleHide'));
});

test('4.5 sender seek shows Seeking with the absolute delta', () => {
  const r = reduce(playing(), { type: 'SENDER_SEEK', position: 150, at: 0 });
  assert.equal(r.state.overlay.reason, REASON.seek);
  assert.equal(r.state.overlay.seekDeltaSeconds, 50);
  assert.equal(r.state.status.positionSeconds, 150);
});

test('4.5 sender volume shows the Volume HUD', () => {
  const r = reduce(playing(), { type: 'SENDER_VOLUME', level: 65, muted: false });
  assert.equal(r.state.overlay.reason, REASON.volume);
  assert.equal(r.state.overlay.volumeHudVisible, true);
  assert.equal(r.state.status.volumePercent, 65);
});

test('4.5 add to queue shows a toast (overlay hidden)', () => {
  const r = reduce(playing(), { type: 'QUEUE_ADDED', item: { videoId: 'x', title: 'X' }, position: 4, addedBy: 'Pete' });
  assert.ok(r.state.toast);
  assert.equal(r.state.toast.position, 4);
});

test('4.5 add to queue still toasts when only the controls bar is visible', () => {
  const r = reduce(visible(), { type: 'QUEUE_ADDED', item: { videoId: 'x' }, position: 4 });
  assert.ok(r.state.toast);
  assert.equal(r.state.toast.position, 4);
});

test('4.5 add to queue updates live (no toast) only when the queue list is open', () => {
  const s = playing({ overlay: { visible: true, reason: REASON.queue, queueOpen: true, focus: FOCUS.QUEUE } });
  const r = reduce(s, { type: 'QUEUE_ADDED', item: { videoId: 'x' }, position: 4 });
  assert.equal(r.state.toast, null);
});

// --- lifecycle --------------------------------------------------------------
test('LOADING ignores all keys except via media (BACK no-op)', () => {
  const s = playing({ playback: PLAYBACK.LOADING });
  const r = reduce(s, key(KEY.OK));
  assert.equal(r.state.overlay.visible, false);
});

test('META_RECEIVED moves LOADING -> BUFFERING', () => {
  const s = initialState();
  const r = reduce(s, { type: 'META_RECEIVED', meta: { videoId: 'v', title: 'T', durationSeconds: 10, chapters: [] } });
  assert.equal(r.state.playback, PLAYBACK.BUFFERING);
});

test('CAN_PLAY -> PLAYING (or PAUSED if a pause was requested)', () => {
  const buffering = initialState();
  buffering.playback = PLAYBACK.BUFFERING;
  assert.equal(reduce(buffering, { type: 'CAN_PLAY' }).state.playback, PLAYBACK.PLAYING);
  assert.equal(reduce(buffering, { type: 'CAN_PLAY', pauseRequested: true }).state.playback, PLAYBACK.PAUSED);
});

test('STALL while PLAYING -> BUFFERING', () => {
  const r = reduce(playing(), { type: 'STALL' });
  assert.equal(r.state.playback, PLAYBACK.BUFFERING);
});

test('media seek presses stack into one delta, then commit once on idle', () => {
  // FAST_FORWARD media keys seek regardless of focus (spec 4.3/4.4), deferred.
  let r = reduce(playing(), key(KEY.FAST_FORWARD, 1000));
  assert.equal(r.state.overlay.seekDeltaSeconds, 10);
  assert.deepEqual(r.effects, [{ type: 'armSeekCommit', after: 2000 }]);
  r = reduce(r.state, key(KEY.FAST_FORWARD, 1500)); // stacks, re-arms the timer
  assert.equal(r.state.overlay.seekDeltaSeconds, 20);
  assert.equal(r.state.status.positionSeconds, 100); // not seeked yet
  assert.deepEqual(r.effects, [{ type: 'armSeekCommit', after: 2000 }]);
  // The idle timer fires -> the single real seek lands at +20.
  const c = reduce(r.state, { type: 'COMMIT_SEEK', at: 5000 });
  assert.deepEqual(c.effects, [{ type: 'command', action: 'seek', position: 120 }]);
});

test('scrubber seek presses accumulate', () => {
  const base = playing({ overlay: { visible: true, focus: FOCUS.SCRUBBER, prevFocus: FOCUS.PLAY_PAUSE } });
  let r = reduce(base, key(KEY.RIGHT, 1000));
  assert.equal(r.state.overlay.seekDeltaSeconds, 10);
  r = reduce(r.state, key(KEY.RIGHT, 1400));
  assert.equal(r.state.overlay.seekDeltaSeconds, 20);
  assert.equal(r.state.overlay.focus, FOCUS.SCRUBBER); // stays on scrubber
});

test('rapid same-direction taps accelerate past the threshold; a pause resets', () => {
  const base = playing({ overlay: { visible: true, focus: FOCUS.SCRUBBER, prevFocus: FOCUS.PLAY_PAUSE } });
  let r = reduce(base, key(KEY.RIGHT, 1000)); // streak 0 -> +10 (delta 10)
  r = reduce(r.state, key(KEY.RIGHT, 1300));  // streak 1 -> +10 (delta 20)
  r = reduce(r.state, key(KEY.RIGHT, 1600));  // streak 2 -> +10 (delta 30)
  assert.equal(r.state.overlay.seekDeltaSeconds, 30); // first 3 taps stay fine steps
  r = reduce(r.state, key(KEY.RIGHT, 1900));  // streak 3 -> +17 (delta 47)
  assert.ok(Math.abs(r.state.overlay.seekDeltaSeconds - 47) < 0.001);
  r = reduce(r.state, key(KEY.RIGHT, 2200));  // streak 4 -> +28.9 (delta 75.9)
  assert.ok(Math.abs(r.state.overlay.seekDeltaSeconds - 75.9) < 0.001);
  // a pause longer than the accel window resets back to fine stepping (+10)
  r = reduce(r.state, key(KEY.RIGHT, 5000));
  assert.ok(Math.abs(r.state.overlay.seekDeltaSeconds - 85.9) < 0.001);
});

test('a direction change resets the seek acceleration streak', () => {
  const base = playing({ overlay: { visible: true, focus: FOCUS.SCRUBBER, prevFocus: FOCUS.PLAY_PAUSE } });
  let r = reduce(base, key(KEY.RIGHT, 1000));
  r = reduce(r.state, key(KEY.RIGHT, 1300));
  r = reduce(r.state, key(KEY.RIGHT, 1600));
  r = reduce(r.state, key(KEY.RIGHT, 1900)); // streak 3 -> accelerating
  assert.ok(r.state.overlay.seekDeltaSeconds > 40);
  const before = r.state.overlay.seekDeltaSeconds;
  r = reduce(r.state, key(KEY.LEFT, 2100)); // flip direction -> streak resets, fine -10
  assert.ok(Math.abs(r.state.overlay.seekDeltaSeconds - (before - 10)) < 0.001);
});

test('HIDE_OVERLAY never hides the paused screen', () => {
  const paused = playing({ playback: PLAYBACK.PAUSED, overlay: { visible: true, reason: REASON.paused } });
  const r = reduce(paused, { type: 'HIDE_OVERLAY' });
  assert.equal(r.state.overlay.visible, true);
});

// --- "Recommended for you" row (below the queue) ----------------------------
const REC_ITEMS = [{ videoId: 'r1aaaaaaaaa' }, { videoId: 'r2aaaaaaaaa' }, { videoId: 'r3aaaaaaaaa' }];
const withRecs = (s, items = REC_ITEMS) => { s.recs = { videoId: 'v', personalized: true, items }; return s; };
const recsOpen = (idx = 0) => {
  const s = withRecs(queueOpen(1));
  s.overlay = { ...s.overlay, recsOpen: true, recsFocusIndex: idx };
  return s;
};

test('recs: DOWN in the queue enters the recommendations row (queue stays open)', () => {
  const r = reduce(withRecs(queueOpen(1)), key(KEY.DOWN));
  assert.equal(r.state.overlay.queueOpen, true);
  assert.equal(r.state.overlay.recsOpen, true);
});

test('recs: DOWN in the queue is a no-op without recommendations', () => {
  const r = reduce(queueOpen(1), key(KEY.DOWN));
  assert.equal(r.state.overlay.recsOpen, false);
});

test('recs: LEFT/RIGHT walk the row without wrapping; UP returns to the queue', () => {
  assert.equal(reduce(recsOpen(0), key(KEY.RIGHT)).state.overlay.recsFocusIndex, 1);
  assert.equal(reduce(recsOpen(2), key(KEY.RIGHT)).state.overlay.recsFocusIndex, 2);
  assert.equal(reduce(recsOpen(0), key(KEY.LEFT)).state.overlay.recsFocusIndex, 0);
  const up = reduce(recsOpen(1), key(KEY.UP)).state.overlay;
  assert.equal(up.recsOpen, false);
  assert.equal(up.queueOpen, true);
  assert.equal(up.queueFocusIndex, 1);
});

test('recs: OK plays the focused recommendation as a local pick', () => {
  const r = reduce(recsOpen(1), key(KEY.OK));
  assert.equal(r.state.playback, PLAYBACK.LOADING);
  assert.equal(r.state.overlay.visible, false);
  assert.deepEqual(r.effects, [{ type: 'command', action: 'playLocal', videoId: 'r2aaaaaaaaa' }]);
});

test('recs: BACK closes queue + recommendations', () => {
  const o = reduce(recsOpen(1), key(KEY.BACK)).state.overlay;
  assert.equal(o.queueOpen, false);
  assert.equal(o.recsOpen, false);
});

test('recs: RECS_UPDATED ignores results for another video; LOAD_VIDEO clears them', () => {
  let s = reduce(initialState(), { type: 'LOAD_VIDEO', videoId: 'v1' }).state;
  s = reduce(s, { type: 'RECS_UPDATED', videoId: 'other', items: REC_ITEMS }).state;
  assert.equal(s.recs.items.length, 0);
  s = reduce(s, { type: 'RECS_UPDATED', videoId: 'v1', personalized: true, items: REC_ITEMS }).state;
  assert.equal(s.recs.items.length, 3);
  assert.equal(s.recs.personalized, true);
  s = reduce(s, { type: 'LOAD_VIDEO', videoId: 'v2' }).state;
  assert.equal(s.recs.items.length, 0);
});
