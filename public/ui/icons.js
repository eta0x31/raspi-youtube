// Inline, bundled line icons (Phosphor/Feather style, 24px grid). Bundling keeps
// the kiosk offline-safe — no icon font or network fetch at boot. Every icon is a
// single-colour stroke path so it inherits the element's focus/selection colour.

const PATHS = {
  cast:
    '<path d="M3 17a4 4 0 0 1 4 4"/><path d="M3 13a8 8 0 0 1 8 8"/>' +
    '<path d="M3 7V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6"/>' +
    '<path d="M3 21h.01"/>',
  wifi:
    '<path d="M5 12.5a10 10 0 0 1 14 0"/><path d="M8.5 16a5 5 0 0 1 7 0"/>' +
    '<path d="M12 19.5h.01"/>',
  lan:
    '<path d="M4 7h16v6H4z"/><path d="M8 13v3"/><path d="M12 13v3"/>' +
    '<path d="M16 13v3"/><path d="M6 16h12"/>',
  offline:
    '<path d="M12 20h.01"/><path d="M3 5l18 14"/><path d="M8.5 16a5 5 0 0 1 6-0.8"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/>' +
    '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  chevronRight: '<path d="M9 6l6 6-6 6"/>',
  chevronLeft: '<path d="M15 6l-6 6 6 6"/>',
  chevronUp: '<path d="M6 15l6-6 6 6"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  playPause: '<path d="M4 5l9 7-9 7z"/><path d="M16 5v14"/><path d="M20 5v14"/>',
  rewind: '<path d="M11 6l-8 6 8 6z"/><path d="M21 6l-8 6 8 6z"/>',
  forward: '<path d="M13 6l8 6-8 6z"/><path d="M3 6l8 6-8 6z"/>',
  volume: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  mute: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9l5 6"/><path d="M22 9l-5 6"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/><path d="M8 21h8"/>',
  keyboard: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  remote: '<rect x="7" y="2" width="10" height="20" rx="3"/><circle cx="12" cy="8" r="2"/><path d="M10 13h.01M14 13h.01M10 16h.01M14 16h.01"/>',
  back: '<path d="M19 12H5"/><path d="M11 18l-6-6 6-6"/>',
  check: '<path d="M5 13l4 4L19 7"/>',
  palette: '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.7-.9 1.7-1.8 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.8 1.8-1.8H16a5 5 0 0 0 5-5c0-3.9-4-7-9-7z"/><circle cx="7.5" cy="11.5" r="1"/><circle cx="10.5" cy="7.5" r="1"/><circle cx="15" cy="8" r="1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  timer: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2"/><path d="M9 2h6"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8"/><path d="M12 16v4"/>',
  image:
    '<path d="M3 5h18v14H3z"/><circle cx="8.5" cy="10" r="1.5"/>' +
    '<path d="M3 17l5-5 4 4 3-3 6 6"/>',
    sliders: '<path d="M4 6h16"/><path d="M4 12h10"/><path d="M4 18h7"/><circle cx="18" cy="12" r="2"/><circle cx="15" cy="18" r="2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  // Wi-Fi tower (used for the Settings → Wi-Fi row and the network screen header).
  wifiRow:
    '<path d="M5 12.5a10 10 0 0 1 14 0"/><path d="M8.5 16a5 5 0 0 1 7 0"/>' +
    '<path d="M12 19.5h.01"/>',
  lock:
    '<rect x="5" y="11" width="14" height="9" rx="2"/>' +
    '<path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  download: '<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>',
  share:
    '<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/>' +
    '<path d="M8.2 10.8l7.6-4.4"/><path d="M8.2 13.2l7.6 4.4"/>',
  refresh:
    '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v5h-5"/>',
  // On-screen keyboard specials.
  shift: '<path d="M12 4l8 8h-5v8H9v-8H4z"/>',
  backspace:
    '<path d="M21 5H9L3 12l6 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/>' +
    '<path d="M16 9l-5 6M11 9l5 6"/>',
  space: '<path d="M4 9v6M20 9v6M4 15h16"/>',
  eye: '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff:
    '<path d="M3 3l18 18"/>' +
    '<path d="M10.6 6.1A10.9 10.9 0 0 1 12 6c7 0 11 6 11 6a18.4 18.4 0 0 1-3.2 3.7"/>' +
    '<path d="M6.6 6.6A18.4 18.4 0 0 0 1 12s4 6 11 6a10.9 10.9 0 0 0 3.9-.7"/>' +
    '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  warning:
    '<path d="M12 3l9 16H3z"/><path d="M12 10v4"/><path d="M12 17h.01"/>',
  trash:
    '<path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/>' +
    '<path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
  // App icons (launcher / app switcher).
  youtube:
    '<rect x="3" y="6" width="18" height="12" rx="3"/><path d="M11 9.5l4 2.5-4 2.5z"/>',
  tv:
    '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  home:
    '<path d="M4 11l8-7 8 7"/><path d="M6 10v9h12v-9"/><path d="M10 19v-5h4v5"/>',
  grid:
    '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/>' +
    '<rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
};

/** Build an <svg> icon element. `name` is a key above; `cls` extra classes. */
export function icon(name, cls = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon ${cls}`.trim());
  svg.innerHTML = PATHS[name] || '';
  return svg;
}

export const NET_ICON = { wifi: 'wifi', lan: 'lan', none: 'offline' };
