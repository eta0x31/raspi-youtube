// Shared settings definitions — imported by the settings UI (ui/settings.js) and
// the two hosts that run it: the TV (ui/app.js) and the responsive web page
// (ui/settings-web.js). ONE source of truth for the palettes, background modes,
// durations and defaults; both hosts edit the same settings via the same API.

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

export const BG_MODE_OPTIONS = [
  { label: 'Image', value: 'images' },
  { label: 'Animation', value: 'animation' },
  { label: 'Fireplaces', value: 'fireplaces' },
];

// Shared by Image mode (time per still) and Animation mode (time per clip).
export const DURATION_OPTIONS = [
  { label: '15 sec', value: 15 },
  { label: '30 sec', value: 30 },
  { label: '1 min', value: 60 },
  { label: '5 min', value: 300 },
  { label: '10 min', value: 600 },
];

export const DEFAULTS = {
  accent: 'coral',
  clock24: true,
  // mode: 'images' | 'animation' | 'fireplaces'
  bg: { mode: 'images', duration: 60, fireplace: '' },
};

export function indexOfValue(options, value, fallback = 0) {
  const i = options.findIndex((o) => o.value === value);
  return i === -1 ? fallback : i;
}
