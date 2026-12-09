// RemoteInputAdapter — maps raw keyboard / HDMI-CEC KeyboardEvents to the logical
// keys the reducer understands (spec §4.1). One place turns device codes into
// intent, so the rest of the app never sees `ArrowUp` or `MediaFastForward`.

import { KEY } from './constants.js';

const ARROW = {
  ArrowUp: KEY.UP,
  ArrowDown: KEY.DOWN,
  ArrowLeft: KEY.LEFT,
  ArrowRight: KEY.RIGHT,
};
const OK = new Set(['Enter', 'NumpadEnter', 'Select', 'Accept', ' ', 'Spacebar']);
const BACK = new Set(['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'Cancel', 'Close', 'Exit', 'Back']);
const MEDIA = {
  MediaPlayPause: KEY.PLAY_PAUSE,
  MediaPlay: KEY.PLAY,
  MediaPause: KEY.PAUSE,
  MediaStop: KEY.STOP,
  MediaFastForward: KEY.FAST_FORWARD,
  MediaRewind: KEY.REWIND,
  MediaTrackNext: KEY.NEXT,
  MediaTrackPrevious: KEY.PREVIOUS,
  AudioVolumeUp: KEY.VOLUME_UP,
  AudioVolumeDown: KEY.VOLUME_DOWN,
  AudioVolumeMute: KEY.MUTE,
  VolumeUp: KEY.VOLUME_UP,
  VolumeDown: KEY.VOLUME_DOWN,
  VolumeMute: KEY.MUTE,
};

/** Map a KeyboardEvent to a logical KEY, or null if it isn't one we handle. */
export function toLogicalKey(e) {
  const k = e.key;
  if (k in ARROW) return ARROW[k];
  if (k in MEDIA) return MEDIA[k];
  if (OK.has(k)) return KEY.OK;
  if (BACK.has(k)) return KEY.BACK;
  return null;
}
