// Shared settings definitions — imported by the settings UI (ui/settings.js) and
// the two hosts that run it: the TV (ui/app.js) and the responsive web page
// (ui/settings-web.js). ONE source of truth for the palettes and defaults; both
// hosts edit the same settings via the same API. The background modes, categories
// and durations live in background-catalog.js (shared with the receiver).

import { BG_DEFAULTS } from './background-catalog.js';

export const PALETTES = [
  { key: 'coral', name: 'Coral', color: '#fb5a3a' },
  { key: 'ocean', name: 'Ocean', color: '#3b82f6' },
  { key: 'emerald', name: 'Emerald', color: '#10b981' },
  { key: 'violet', name: 'Violet', color: '#8b5cf6' },
  { key: 'amber', name: 'Amber', color: '#f59e0b' },
  { key: 'rose', name: 'Rose', color: '#f43f6e' },
  { key: 'cyan', name: 'Cyan', color: '#22b8cf' },
  { key: 'mono', name: 'Mono', color: '#e6e6e6' },
];

// Voice input language (whisper codes; 'auto' = detect per recording).
export const VOICE_LANG_OPTIONS = [
  { value: 'en', label: 'English' },
  { value: 'de', label: 'Deutsch' },
  { value: 'fr', label: 'Français' },
  { value: 'it', label: 'Italiano' },
  { value: 'es', label: 'Español' },
  // Detecting the language costs a second, full-length pass (~4x slower on a Pi 4).
  { value: 'auto', label: 'Automatic (slower)' },
];

// Which player plays YouTube videos (apps/youtube.js, extensions/…/tv-browse.js).
export const PLAYER_MODE_OPTIONS = [
  { value: 'embed', label: 'RaspiCast + fallback' },
  { value: 'native', label: 'YouTube TV only' },
];
export const normalizePlayerMode = (v) => (v === 'native' ? 'native' : 'embed');

// Seconds without a key press before the home screen dims (0 = never).
export const DIM_AFTER_OPTIONS = [
  { value: 15, label: '15 sec' },
  { value: 30, label: '30 sec' },
  { value: 60, label: '1 min' },
  { value: 120, label: '2 min' },
  { value: 300, label: '5 min' },
  { value: 0, label: 'Never' },
];
export const DIM_AFTER_DEFAULT = 15;
export const normalizeDimAfter = (v) =>
  (DIM_AFTER_OPTIONS.some((o) => o.value === v) ? v : DIM_AFTER_DEFAULT);

export const DEFAULTS = {
  accent: 'coral',
  clock24: true,
  voiceLang: 'en',
  playerMode: 'embed',
  dimAfter: DIM_AFTER_DEFAULT,
  bg: { ...BG_DEFAULTS },
};

export function indexOfValue(options, value, fallback = 0) {
  const i = options.findIndex((o) => o.value === value);
  return i === -1 ? fallback : i;
}
