// Settings screens, all built from the component kit. Each screen is a { el, fm }
// the router can push/pop. Adding a new settings page later means writing one more
// builder like these and linking a row to it.

import { FocusManager } from './focus.js';
import { icon } from './icons.js';
import { row, toggle, stepper, swatch, elx, panelHead, sectionLabel } from './components.js';
import { buildNetwork } from './network.js';
import { buildKeyboard } from './keyboard.js';
import { buildAbout } from './about.js';
import { buildSoftware, getUpdateInfo } from './update.js';
import { BG_MODE_OPTIONS as MODE_OPTIONS, DURATION_OPTIONS, indexOfValue } from './settings-schema.js';

// A standard settings panel: header (back button + title/subtitle), and a list.
function makePanel(title, sub, onBack) {
  const el = elx('div', 'panel');
  const list = elx('div', 'plist');
  el.append(panelHead({ title, sub, onBack }), list);
  return { el, list, fm: new FocusManager(el) };
}

const labelOf = (options, value) => options.find((o) => o.value === value)?.label ?? '';

// ---- Settings root ---------------------------------------------------------
// Every row shows its current value, so the overview answers "how is it set?"
// without opening each page. el._refresh() re-reads the values when a sub-page
// is popped (the hosts call it on the screen that becomes active again).
export function buildSettingsRoot(ctx) {
  const { el, list, fm } = makePanel('Settings', null, ctx.pop);
  const wifi = row({ iconName: 'wifiRow', label: 'Wi-Fi', value: '', chevron: true,
    onActivate: () => ctx.push(buildNetwork(ctx)) });
  const appearance = row({ iconName: 'palette', label: 'Accent color', value: '', chevron: true,
    onActivate: () => ctx.push(buildAppearance(ctx)) });
  const background = row({ iconName: 'image', label: 'Background', value: '', chevron: true,
    onActivate: () => ctx.push(buildBackground(ctx)) });
  const general = row({ iconName: 'clock', label: 'Clock', value: '', chevron: true,
    onActivate: () => ctx.push(buildGeneral(ctx)) });
  const castName = row({ iconName: 'cast', label: 'Cast name', value: '', chevron: true,
    onActivate: () => ctx.push(buildRename(ctx, () => el._refresh())) });
  const software = row({ iconName: 'download', label: 'Software update', value: '', chevron: true,
    onActivate: () => ctx.push(buildSoftware(ctx)) });
  const about = row({ iconName: 'info', label: 'About', value: 'System & logs', chevron: true,
    onActivate: () => ctx.push(buildAbout(ctx)) });
  list.append(
    sectionLabel('Connection'), wifi,
    sectionLabel('Look & feel'), appearance, background, general,
    sectionLabel('Device'), castName, software, about,
  );
  el._refresh = () => {
    const d = ctx.state.device || {};
    const set = ctx.state.settings;
    wifi._setValue(d.iface === 'wifi' && d.ssid ? d.ssid : d.iface === 'lan' ? 'Ethernet' : 'Not connected');
    appearance._setValue(ctx.PALETTES.find((p) => p.key === set.accent)?.name ?? '');
    background._setValue(labelOf(MODE_OPTIONS, set.bg?.mode));
    general._setValue(set.clock24 ? '24-hour' : '12-hour');
    castName._setValue(d.name || 'RaspiCast');
    getUpdateInfo(false)
      .then((u) => software._setValue(u.available ? `${u.latest.version} available` : u.current))
      .catch(() => {});
  };
  el._refresh();
  return { el, fm };
}

// ---- Appearance: 8 accent palettes ----------------------------------------
function buildAppearance(ctx) {
  const { el, list, fm } = makePanel('Accent color', 'Highlights and focus across RaspiCast', ctx.pop);
  const grid = elx('div', 'swatch-grid');
  const swatches = [];
  ctx.PALETTES.forEach((p) => {
    const sw = swatch({
      key: p.key,
      name: p.name,
      color: p.color,
      selected: ctx.state.settings.accent === p.key,
      onSelect: (key, elSel) => {
        swatches.forEach((s) => s.classList.toggle('selected', s === elSel));
        ctx.applyAccent(key);
        ctx.saveSettings({ accent: key });
      },
    });
    swatches.push(sw);
    grid.appendChild(sw);
  });
  list.appendChild(grid);
  return { el, fm };
}

// ---- Background: mode, duration, fireplace picker --------------------------
function buildBackground(ctx) {
  const { el, list, fm } = makePanel('Background', 'Ambient mode for the home screen', ctx.pop);
  const bg = ctx.state.settings.bg;

  // Duration applies to Image (per still) and Animation (per clip). Fireplaces
  // loop one clip forever, so it's not used there.
  const durationRow = stepper({
    iconName: 'timer',
    label: 'Duration',
    options: DURATION_OPTIONS,
    index: indexOfValue(DURATION_OPTIONS, bg.duration, 2),
    onChange: (value) => ctx.saveSettings({ bg: { duration: value } }, true),
  });

  // Fireplaces mode: a live-preview picker on its own screen.
  const fireplaceRow = row({
    iconName: 'video',
    label: 'Choose fireplace',
    chevron: true,
    onActivate: () => ctx.push(buildFireplacePicker(ctx)),
  });

  // Show only the rows that apply to the current mode (display:none drops them
  // from the focus order too — FocusManager skips non-visible elements).
  function reflectMode(mode) {
    durationRow.style.display = mode === 'images' || mode === 'animation' ? '' : 'none';
    fireplaceRow.style.display = mode === 'fireplaces' ? '' : 'none';
  }

  const modeRow = stepper({
    iconName: 'image',
    label: 'Mode',
    options: MODE_OPTIONS,
    index: indexOfValue(MODE_OPTIONS, bg.mode, 0),
    onChange: (value) => {
      reflectMode(value);
      ctx.saveSettings({ bg: { mode: value } }, true);
    },
  });

  list.append(modeRow, durationRow, fireplaceRow);
  reflectMode(bg.mode);
  return { el, fm };
}

// ---- Fireplace picker: a carousel you page through with ◀ / ▶ ---------------
// One focusable "carousel": Left/Right flips through the clips in place (see the
// _page hook in app.js) and OK picks the one on screen (it then loops forever on
// the home screen). The preview is a small home-screen mock-up — same scrim, a
// miniature identity row and clock — so the user sees how it will really look.
function buildFireplacePicker(ctx) {
  const { el, list, fm } = makePanel('Fireplace', 'Browse with ◀ ▶ and pick one', ctx.pop);

  const preview = document.createElement('video');
  preview.className = 'fp-screen-video';
  preview.muted = true;
  preview.loop = true;
  preview.playsInline = true;
  preview.autoplay = true;

  const screen = elx('div', 'fp-screen');
  const scrim = elx('div', 'fp-screen-scrim');
  const ui = elx('div', 'fp-screen-ui');
  const top = elx('div', 'fp-screen-top');
  top.append(icon('cast'), elx('span', 'fp-screen-name', ctx.state.device?.name || 'RaspiCast'));
  const now = new Date();
  const hh = ctx.state.settings.clock24
    ? String(now.getHours()).padStart(2, '0')
    : String(now.getHours() % 12 || 12);
  const clock = elx('div', 'fp-screen-clock', `${hh}:${String(now.getMinutes()).padStart(2, '0')}`);
  ui.append(top, clock);
  screen.append(preview, scrim, ui);

  // the carousel: ◀  [ preview ]  ▶ — a single focusable element
  const carousel = elx('div', 'fp-carousel focusable');
  carousel.setAttribute('data-focusable', '');
  carousel.append(icon('chevronLeft', 'fp-arrow'), screen, icon('chevronRight', 'fp-arrow'));

  const meta = elx('div', 'fp-meta t-caption', 'Loading…');
  list.append(carousel, meta);

  let fireplaces = [];
  let idx = 0;
  const selected = ctx.state.settings.bg.fireplace || '';

  const render = () => {
    if (!fireplaces.length) return;
    const url = fireplaces[idx];
    if (preview.getAttribute('src') !== url) {
      preview.src = url;
      preview.play?.().catch(() => {});
    }
    meta.textContent =
      `Fireplace ${idx + 1} of ${fireplaces.length}` + (url === selected ? ' · current' : '');
  };

  carousel._page = (dir) => {
    if (!fireplaces.length) return;
    idx = (idx + dir + fireplaces.length) % fireplaces.length;
    render();
  };
  carousel._activate = () => {
    if (!fireplaces.length) return;
    ctx.saveSettings({ bg: { fireplace: fireplaces[idx] } }, true);
    ctx.pop();
  };

  fetch('/api/backgrounds')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      fireplaces = Array.isArray(data?.fireplaces) ? data.fireplaces : [];
      if (!fireplaces.length) {
        meta.textContent = 'No fireplaces found.';
        carousel.removeAttribute('data-focusable');
        return;
      }
      const si = fireplaces.indexOf(selected);
      idx = si >= 0 ? si : 0;
      render();
    })
    .catch(() => {
      meta.textContent = 'Could not load fireplaces.';
    });

  return { el, fm };
}

// ---- General: clock format -------------------------------------------------
function buildGeneral(ctx) {
  const { el, list, fm } = makePanel('Clock', 'How the time is shown on the home screen', ctx.pop);
  list.append(
    toggle({
      iconName: 'clock',
      label: '24-hour clock',
      value: ctx.state.settings.clock24,
      onChange: (on) => {
        ctx.saveSettings({ clock24: on });
        ctx.onClockFormatChange?.();
      },
    })
  );
  return { el, fm };
}

// ---- Cast name: the name phones see in the YouTube app's Cast menu ------------
// Saved server-side (POST /api/system/name), which restarts the DIAL/Lounge
// receiver under the new name. An empty name restores the default.
function buildRename(ctx, onRenamed) {
  return buildKeyboard(ctx, {
    title: 'Cast name',
    label: 'Shown in the YouTube app when you tap Cast',
    value: ctx.state.device?.name || 'RaspiCast',
    submitLabel: 'Save',
    onSubmit: async (text) => {
      ctx.pop();
      try {
        const r = await fetch('/api/system/name', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: text }),
        });
        const res = await r.json();
        if (res.ok) ctx.state.device = { ...ctx.state.device, name: res.name };
      } catch { /* offline: keep the old name */ }
      onRenamed?.();
    },
  });
}
