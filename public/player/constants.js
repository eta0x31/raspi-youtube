// Shared constants for the player UI state machine. Single source of truth for
// timings, focus order and the logical key names.

// --- playback states (spec 2.1) --------------------------------------------
export const PLAYBACK = {
  LOADING: 'LOADING', // video requested, NO metadata yet
  BUFFERING: 'BUFFERING', // metadata known, waiting for media data
  PLAYING: 'PLAYING',
  PAUSED: 'PAUSED',
};

// --- overlay reasons (spec 2.2) --------------------------------------------
export const REASON = {
  paused: 'paused',
  seek: 'seek',
  volume: 'volume',
  userInput: 'userInput',
  queue: 'queue',
};

// --- focus targets (spec 4.2) ----------------------------------------------
// Controls row, left -> right. SCRUBBER sits above, QUEUE below.
export const FOCUS = {
  SCRUBBER: 'SCRUBBER',
  PREVIOUS: 'PREVIOUS',
  REWIND_10: 'REWIND_10',
  PLAY_PAUSE: 'PLAY_PAUSE',
  FORWARD_10: 'FORWARD_10',
  NEXT: 'NEXT',
  CC: 'CC',
  VOLUME: 'VOLUME',
  QUEUE: 'QUEUE',
  // The "Up next" card in the info block. Sits visually above the scrubber, so the
  // D-pad reaches it with UP from the scrubber; OK plays that next video.
  UPNEXT: 'UPNEXT',
};

// Order the D-pad walks along the controls row. VOLUME is the rightmost control:
// remotes/keyboards without dedicated volume keys can focus it and use UP/DOWN to
// change the level (reducer.reduceKeyVolume), so volume is reachable via the D-pad.
export const CONTROLS_ROW = [
  FOCUS.PREVIOUS,
  FOCUS.REWIND_10,
  FOCUS.PLAY_PAUSE,
  FOCUS.FORWARD_10,
  FOCUS.NEXT,
  FOCUS.CC,
  FOCUS.VOLUME,
];

// --- logical keys (spec 4.1) -----------------------------------------------
export const KEY = {
  UP: 'UP',
  DOWN: 'DOWN',
  LEFT: 'LEFT',
  RIGHT: 'RIGHT',
  OK: 'OK',
  BACK: 'BACK',
  PLAY_PAUSE: 'PLAY_PAUSE',
  PLAY: 'PLAY',
  PAUSE: 'PAUSE',
  STOP: 'STOP',
  FAST_FORWARD: 'FAST_FORWARD',
  REWIND: 'REWIND',
  NEXT: 'NEXT',
  PREVIOUS: 'PREVIOUS',
  VOLUME_UP: 'VOLUME_UP',
  VOLUME_DOWN: 'VOLUME_DOWN',
  MUTE: 'MUTE',
};

// --- timers (spec 5) --------------------------------------------------------
export const TIMERS = {
  OVERLAY_HIDE_MS: 4000, // userInput / seek, while PLAYING
  VOLUME_OVERLAY_HIDE_MS: 2500,
  SEEK_ACCUMULATE_WINDOW_MS: 1500,
  SEEK_COMMIT_DELAY_MS: 2000, // scrubber / ±10: commit the seek after this long with no movement
  BUFFERING_SHOW_DELAY_MS: 500,
  RESUME_HIDE_DELAY_MS: 1000, // after play from paused
  QUEUED_TOAST_MS: 5000,
  QUEUE_IDLE_CLOSE_MS: 10000,
};

export const SEEK_STEP = 10; // seconds per ±10 press (and the base rapid-tap step)
export const VOLUME_STEP = 10; // percent per volume key press
export const RESTART_THRESHOLD = 5; // position (s) above which PREVIOUS restarts the video

// --- rapid-tap seek acceleration -------------------------------------------
// The HDMI-CEC remote can't signal a held key (each press is one discrete
// keydown, no auto-repeat), so "hold to fast-forward" is impossible on it.
// Instead, pressing ◀/▶ repeatedly accelerates: the first few taps step by
// SEEK_STEP for fine control, then each further rapid tap multiplies the step
// (up to a ceiling) so you cross a long video in a handful of presses. A pause
// longer than the window resets back to fine steps.
export const SEEK_ACCEL = 1.7;          // step growth factor per rapid tap past the threshold
export const SEEK_STEP_MAX = 150;       // max seconds per tap (the ceiling)
export const SEEK_ACCEL_THRESHOLD = 3;  // this many fine taps before acceleration begins
export const SEEK_ACCEL_WINDOW_MS = 900; // consecutive taps within this window accelerate
