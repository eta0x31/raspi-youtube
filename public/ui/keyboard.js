// On-screen keyboard — a reusable 10-foot text entry screen driven entirely by
// the remote's D-pad + OK. Built to the same contract as the settings panels: it
// returns a { el, fm } the router can push(), and every key is a plain
// [data-focusable] element so app.js's existing key pipeline and the geometric
// focus walker move the ring across the grid for free — the keyboard itself
// listens for no keys.
//
// Reused wherever a setting needs free text (Wi-Fi password/SSID today; more
// later). Usage:
//
//   ctx.push(buildKeyboard(ctx, {
//     title: 'Enter password',
//     label: 'Password for "MyWiFi"',
//     password: true,
//     submitLabel: 'Connect',
//     onSubmit: (text) => { ctx.pop(); doConnect(text); },
//   }));

import { FocusManager } from './focus.js';
import { icon } from './icons.js';
import { button, elx, panelHead } from './components.js';

// Character planes. The digit row is shared; shift upper-cases the letter plane.
const LETTER_ROWS = [
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
  ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
  ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
  ['z', 'x', 'c', 'v', 'b', 'n', 'm', '.', '-', '_'],
];
const SYMBOL_ROWS = [
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
  ['@', '#', '$', '%', '&', '*', '-', '_', '+', '='],
  ['(', ')', '[', ']', '{', '}', '/', '\\', '|', '~'],
  ['!', '?', '.', ',', ';', ':', '"', "'", '`', '^'],
];

export function buildKeyboard(ctx, opts) {
  const {
    title = 'Enter text',
    label = '',
    value: initial = '',
    password = false,
    submitLabel = 'Done',
    onSubmit,
  } = opts || {};

  let value = String(initial);
  let shifted = false;
  let plane = 'letters'; // 'letters' | 'symbols'
  let reveal = !password; // non-password text is always visible

  const el = elx('div', 'panel kb');

  // ---- header (back + title) ------------------------------------------------
  const head = panelHead({ title, sub: label, onBack: () => ctx.pop() });

  // ---- text field -----------------------------------------------------------
  const field = elx('div', 'kb-field');
  const fieldText = elx('span', 'kb-text');
  const caret = elx('span', 'kb-caret');
  field.append(fieldText, caret);

  function renderField() {
    const empty = value.length === 0;
    field.classList.toggle('is-empty', empty);
    if (empty) {
      fieldText.textContent = label || 'Type here';
    } else if (password && !reveal) {
      fieldText.textContent = '•'.repeat(value.length);
    } else {
      fieldText.textContent = value;
    }
  }

  // ---- key factory ----------------------------------------------------------
  function keyEl(cls, child, onActivate) {
    const k = elx('div', `kb-key focusable ${cls}`.trim());
    k.setAttribute('data-focusable', '');
    if (typeof child === 'string') k.textContent = child;
    else if (child) k.appendChild(child);
    k._activate = onActivate;
    return k;
  }

  function insert(ch) {
    value += ch;
    if (shifted) {
      // Behave like a phone keyboard: a single shift applies to one letter.
      shifted = false;
      syncShift();
    }
    renderField();
  }

  // ---- character planes -----------------------------------------------------
  const letterKeys = []; // {el, base} for case syncing
  function buildPlane(rows, isLetters) {
    const planeEl = elx('div', `kb-plane ${isLetters ? 'letters' : 'symbols'}`);
    rows.forEach((row) => {
      const r = elx('div', 'kb-row');
      row.forEach((ch) => {
        const k = keyEl('', ch, () => insert(shifted && isLetters ? ch.toUpperCase() : ch));
        if (isLetters && /[a-z]/.test(ch)) letterKeys.push({ el: k, base: ch });
        r.appendChild(k);
      });
      planeEl.appendChild(r);
    });
    return planeEl;
  }

  const lettersPlane = buildPlane(LETTER_ROWS, true);
  const symbolsPlane = buildPlane(SYMBOL_ROWS, false);
  const planes = elx('div', 'kb-planes');
  planes.append(lettersPlane, symbolsPlane);

  function syncPlane() {
    const letters = plane === 'letters';
    lettersPlane.style.display = letters ? '' : 'none';
    symbolsPlane.style.display = letters ? 'none' : '';
    planeKey.querySelector('.kb-cap').textContent = letters ? '?#=' : 'ABC';
    // Shift only applies to letters. Keep its slot (visibility, not display, so the
    // action row doesn't reflow) but drop it from the focus order on the symbol
    // plane — aria-disabled is what FocusManager.items() filters on.
    shiftKey.style.visibility = letters ? '' : 'hidden';
    shiftKey.setAttribute('aria-disabled', letters ? 'false' : 'true');
  }
  function syncShift() {
    shiftKey.classList.toggle('is-active', shifted);
    letterKeys.forEach(({ el: k, base }) => {
      k.textContent = shifted ? base.toUpperCase() : base;
    });
  }

  // ---- action row (persistent) ----------------------------------------------
  const shiftKey = keyEl('kb-fn', icon('shift'), () => {
    shifted = !shifted;
    syncShift();
  });
  const planeKey = (() => {
    const k = keyEl('kb-fn', elx('span', 'kb-cap', '?#='), () => {
      plane = plane === 'letters' ? 'symbols' : 'letters';
      syncPlane();
    });
    return k;
  })();
  const spaceKey = keyEl('kb-space', 'space', () => insert(' '));
  const backspaceKey = keyEl('kb-fn', icon('backspace'), () => {
    if (value.length) {
      value = value.slice(0, -1);
      renderField();
    }
  });
  const clearKey = keyEl('kb-fn kb-clear', 'clear', () => {
    value = '';
    renderField();
  });

  const actions = elx('div', 'kb-actions');
  actions.append(planeKey, shiftKey, spaceKey, backspaceKey, clearKey);
  if (password) {
    const eyeKey = keyEl('kb-fn', icon('eye'), () => {
      reveal = !reveal;
      eyeKey.replaceChildren(icon(reveal ? 'eyeOff' : 'eye'));
      renderField();
    });
    actions.appendChild(eyeKey);
  }

  // Primary action (accent, wide) — commit the text.
  const submitKey = keyEl('kb-submit', submitLabel, () => onSubmit?.(value));
  actions.appendChild(submitKey);

  el.append(head, field, planes, actions);

  // ---- focus ----------------------------------------------------------------
  const fm = new FocusManager(el);
  // Land on the first character key, not the header back button.
  fm.focusFirst = ((orig) => (preferred) => {
    const items = fm.items();
    if (preferred && items.includes(preferred)) return fm.setFocus(preferred);
    if (fm.current && items.includes(fm.current)) return fm.setFocus(fm.current);
    const firstKey = lettersPlane.querySelector('[data-focusable]');
    fm.setFocus(firstKey || items[0] || null);
  })(fm.focusFirst);

  // Typed input (phone remote / a real keyboard): the host routes printable
  // characters and Backspace here while this screen is on top, so a Wi-Fi password
  // can be typed on the phone instead of walked through key by key.
  el._typeChar = (ch) => {
    value += ch;
    renderField();
  };
  el._backspace = () => {
    if (value.length) { value = value.slice(0, -1); renderField(); }
  };

  renderField();
  syncPlane();
  syncShift();

  return { el, fm };
}
