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

export const DEFAULTS = {
  accent: 'coral',
  clock24: true,
  bg: { ...BG_DEFAULTS },
};

export function indexOfValue(options, value, fallback = 0) {
  const i = options.findIndex((o) => o.value === value);
  return i === -1 ? fallback : i;
}
