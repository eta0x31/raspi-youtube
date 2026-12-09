// App notch — a slim app switcher that drops down from the TOP edge of the screen
// (notch style). It's hidden until the user navigates all the way up with the
// remote; then one more UP opens it over whatever screen is showing. D-pad
// LEFT/RIGHT selects an app, OK opens it, DOWN/BACK (or UP again) closes it.
//
// Replaces the old full-screen launcher + its coloured-button shortcut, so the
// green/yellow buttons are free again. Self-contained focus handling so it can sit
// above every app and the home shell without entangling their focus managers.

import { icon } from '../ui/icons.js';

const OK = new Set(['Enter', 'NumpadEnter', 'Select', 'Accept', ' ', 'Spacebar']);
const BACK = new Set(['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'Cancel', 'Close', 'Exit', 'Back']);
const UP = new Set(['ArrowUp']);
const DOWN = new Set(['ArrowDown']);
const LEFT = new Set(['ArrowLeft']);
const RIGHT = new Set(['ArrowRight']);

/**
 * @param {object} opts
 * @param {Array<{id,name,icon}>} opts.items  Apps to show, in order (Home first).
 * @param {(id:string)=>void} opts.onPick     Called with the chosen app id.
 */
export function buildNotch({ items, onPick }) {
  const root = document.createElement('div');
  root.id = 'notch';
  root.className = 'app-hidden';

  const bar = document.createElement('div');
  bar.className = 'notch-bar';

  const tiles = items.map((app, i) => {
    const tile = document.createElement('button');
    tile.className = 'notch-tile';
    tile.type = 'button';
    tile.dataset.id = app.id;
    tile.append(icon(app.icon || 'grid', 'notch-icon'));
    const label = document.createElement('span');
    label.className = 'notch-label';
    label.textContent = app.name || app.id;
    tile.append(label);
    tile.addEventListener('click', () => pick(i));
    bar.appendChild(tile);
    return tile;
  });

  const grip = document.createElement('div');
  grip.className = 'notch-grip';
  root.append(bar, grip);
  document.body.appendChild(root);

  let open = false;
  let idx = 0;

  function paint() {
    tiles.forEach((t, i) => t.classList.toggle('is-focus', i === idx));
  }
  function move(delta) {
    idx = (idx + delta + tiles.length) % tiles.length;
    paint();
  }
  function pick(i) {
    close();
    onPick?.(items[i].id);
  }
  function openNotch(startIdx = 0) {
    if (open) return;
    open = true;
    idx = startIdx;
    paint();
    root.classList.remove('app-hidden');
    void root.offsetWidth; // reflow, then slide down
    root.classList.add('is-open');
  }
  function close() {
    if (!open) return;
    open = false;
    root.classList.remove('is-open');
    setTimeout(() => { if (!open) root.classList.add('app-hidden'); }, 240);
  }
  function handleKey(e) {
    const k = e.key;
    if (LEFT.has(k)) { move(-1); return true; }
    if (RIGHT.has(k)) { move(1); return true; }
    if (OK.has(k)) { pick(idx); return true; }
    if (DOWN.has(k) || BACK.has(k) || UP.has(k)) { close(); return true; }
    return true; // swallow everything else while open
  }

  return { open: openNotch, close, isOpen: () => open, handleKey, el: root };
}
