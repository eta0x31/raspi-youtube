// The reusable component kit. Each factory returns a DOM element and attaches a
// tiny behaviour contract that app.js's key router understands:
//
//   el._activate()        called on OK for buttons/rows/toggles/swatches
//   el._adjustable=true   OK enters "adjust mode"; Left/Right then call _step(d)
//   el._step(dir)         dir is -1 | +1, for steppers/sliders in adjust mode
//
// Nothing here listens for keys; interaction flows through the FocusManager.

import { icon } from './icons.js';

function elx(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** A focusable button (icon + label). Used for the home Settings button. */
export function button({ iconName, label, onActivate }) {
  const b = elx('div', 'ds-button focusable t-body');
  b.setAttribute('data-focusable', '');
  if (iconName) b.appendChild(icon(iconName));
  b.appendChild(elx('span', null, label));
  b._activate = onActivate;
  return b;
}

/**
 * The standard panel header: back button + a title block (title, optional
 * subtitle stacked underneath). Shared by every settings screen, the Wi-Fi
 * picker and the on-screen keyboard so they all line up identically.
 */
export function panelHead({ title, sub, onBack }) {
  const head = elx('div', 'phead');
  if (onBack) {
    const btn = button({ iconName: 'back', onActivate: onBack });
    btn.classList.add('phead-back');
    btn.setAttribute('data-secondary', '');
    btn.setAttribute('aria-label', 'Back');
    head.appendChild(btn);
  }
  const text = elx('div', 'phead-text');
  text.appendChild(elx('h1', 't-h1', title));
  if (sub) text.appendChild(elx('span', 'sub t-caption', sub));
  head.appendChild(text);
  return head;
}

/** A small section label above a group of rows. */
export function sectionLabel(text) {
  return elx('div', 'psection t-caption', text);
}

/** A focusable settings/list row: lead icon, label, trailing control, chevron. */
export function row({ iconName, label, value, chevron = false, onActivate }) {
  const r = elx('div', 'ds-row focusable');
  r.setAttribute('data-focusable', '');
  if (iconName) {
    const lead = elx('span', 'lead');
    lead.appendChild(icon(iconName));
    r.appendChild(lead);
  }
  r.appendChild(elx('span', 'label t-body', label));
  const trail = elx('span', 'trail');
  if (value != null) {
    const v = elx('span', 't-value', value);
    trail.appendChild(v);
    r._setValue = (t) => (v.textContent = t);
  }
  if (chevron) trail.appendChild(icon('chevronRight', 'chevron'));
  r.appendChild(trail);
  r._activate = onActivate;
  return r;
}

/** A row carrying an on/off toggle. OK flips it. */
export function toggle({ iconName, label, value, onChange }) {
  let on = !!value;
  const sw = elx('span', 'ds-toggle' + (on ? ' on' : ''));
  const r = row({ iconName, label });
  r.querySelector('.trail').appendChild(sw);
  r._activate = () => {
    on = !on;
    sw.classList.toggle('on', on);
    onChange?.(on);
  };
  return r;
}

/** A row whose value cycles through `options` with Left/Right in adjust mode. */
export function stepper({ iconName, label, options, index = 0, onChange }) {
  let i = Math.max(0, Math.min(options.length - 1, index));
  const wrap = elx('span', 'ds-stepper');
  const left = icon('chevronLeft', 'arrow');
  const val = elx('span', 'val t-value', options[i].label);
  const right = icon('chevronRight', 'arrow');
  wrap.append(left, val, right);

  const r = row({ iconName, label });
  r.querySelector('.trail').appendChild(wrap);
  r._adjustable = true;
  r._step = (dir) => {
    i = (i + dir + options.length) % options.length;
    val.textContent = options[i].label;
    onChange?.(options[i].value, i);
  };
  r._getIndex = () => i;
  return r;
}

/** An accent-palette swatch for the Appearance grid. */
export function swatch({ key, name, color, selected, onSelect }) {
  const s = elx('div', 'swatch focusable' + (selected ? ' selected' : ''));
  s.setAttribute('data-focusable', '');
  s.style.setProperty('--sw', color);
  s.appendChild(icon('check', 'tick'));
  s.appendChild(elx('span', 'name t-caption', name));
  s._activate = () => onSelect?.(key, s);
  return s;
}

// Signal strength (0..100) -> discrete bar level 0..4. Kept in lockstep with the
// backend's signalLevel() in src/wifi.js so the home screen and the Wi-Fi picker
// read identically.
export function signalLevel(signal) {
  const s = Number(signal) || 0;
  if (s >= 75) return 4;
  if (s >= 55) return 3;
  if (s >= 35) return 2;
  if (s >= 1) return 1;
  return 0;
}

/** A four-bar Wi-Fi strength meter. `signal` is 0..100. */
export function signalBars(signal) {
  const level = signalLevel(signal);
  const wrap = elx('span', 'signal' + (level === 0 ? ' is-weak' : ''));
  wrap.setAttribute('aria-label', `${Math.round(Number(signal) || 0)}%`);
  for (let i = 1; i <= 4; i += 1) {
    wrap.appendChild(elx('span', 'bar' + (i <= level ? ' on' : '')));
  }
  return wrap;
}

/** A modal dialog with focusable actions. Returns { el, fm-less helpers }. */
export function dialog({ title, body, actions }) {
  const scrim = elx('div', 'ds-scrim');
  const d = elx('div', 'ds-dialog');
  d.appendChild(elx('h2', 't-h2', title));
  if (body) {
    const p = elx('p', 't-body-regular');
    p.style.color = 'var(--text-muted)';
    p.style.whiteSpace = 'pre-line';
    p.textContent = body;
    d.appendChild(p);
  }
  const bar = elx('div', 'actions');
  (actions || []).forEach((a) => bar.appendChild(button(a)));
  d.appendChild(bar);
  scrim.appendChild(d);
  return scrim;
}

export { elx };
