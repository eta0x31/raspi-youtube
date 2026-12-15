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
import {
  indexOfValue, VOICE_LANG_OPTIONS, PLAYER_MODE_OPTIONS, normalizePlayerMode,
  DIM_AFTER_OPTIONS, normalizeDimAfter,
} from './settings-schema.js';
import { BG_MODE_OPTIONS, DURATION_OPTIONS, categoryOptions } from './background-catalog.js';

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
  const dimming = row({ iconName: 'eye', label: 'Dimming', value: '', chevron: true,
    onActivate: () => ctx.push(buildDimming(ctx)) });
  const voice = row({ iconName: 'mic', label: 'Voice input', value: '', chevron: true,
    onActivate: () => ctx.push(buildVoice(ctx)) });
  const playerRow = row({ iconName: 'youtube', label: 'Player', value: '', chevron: true,
    onActivate: () => ctx.push(buildPlayer(ctx)) });
  const castName = row({ iconName: 'cast', label: 'Cast name', value: '', chevron: true,
    onActivate: () => ctx.push(buildRename(ctx, () => el._refresh())) });
  const software = row({ iconName: 'download', label: 'Software update', value: '', chevron: true,
    onActivate: () => ctx.push(buildSoftware(ctx)) });
  const about = row({ iconName: 'info', label: 'About', value: 'System & logs', chevron: true,
    onActivate: () => ctx.push(buildAbout(ctx)) });
  list.append(
    sectionLabel('Connection'), wifi,
    sectionLabel('Look & feel'), appearance, background, general, dimming,
    sectionLabel('Playback'), playerRow,
    sectionLabel('Device'), voice, castName, software, about,
  );
  el._refresh = () => {
    const d = ctx.state.device || {};
    const set = ctx.state.settings;
    wifi._setValue(d.iface === 'wifi' && d.ssid ? d.ssid : d.iface === 'lan' ? 'Ethernet' : 'Not connected');
    appearance._setValue(ctx.PALETTES.find((p) => p.key === set.accent)?.name ?? '');
    background._setValue(labelOf(BG_MODE_OPTIONS, set.bg?.mode));
    general._setValue(set.clock24 ? '24-hour' : '12-hour');
    const dimAfter = normalizeDimAfter(set.dimAfter);
    dimming._setValue(dimAfter ? `After ${labelOf(DIM_AFTER_OPTIONS, dimAfter)}` : 'Never');
    playerRow._setValue(labelOf(PLAYER_MODE_OPTIONS, normalizePlayerMode(set.playerMode)));
    castName._setValue(d.name || 'RaspiCast');
    voiceStatus().then((v) => voice._setValue(!v ? '' : !v.mic ? 'No microphone' : labelOf(VOICE_LANG_OPTIONS, set.voiceLang || 'en')));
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

// ---- Background: mode, category, duration ---------------------------------
// Photos come from Wikimedia Commons, videos from YouTube. Every mode has its
// own category and its own time per item.
function buildBackground(ctx) {
  const { el, list, fm } = makePanel('Background', 'What the home screen shows', ctx.pop);
  const bg = () => ctx.state.settings.bg;
  const key = (mode, field) => `${mode === 'photos' ? 'photo' : 'video'}${field}`;

  const categoryRow = row({
    iconName: 'grid',
    label: 'Category',
    value: '',
    chevron: true,
    onActivate: () => ctx.push(buildCategoryPicker(ctx, bg().mode)),
  });

  // the duration options differ per mode, so the stepper is rebuilt on a mode change
  let durationRow = null;
  function makeDurationRow(mode) {
    const options = DURATION_OPTIONS[mode];
    return stepper({
      iconName: 'timer',
      label: mode === 'photos' ? 'Time per photo' : 'Time per video',
      options,
      index: indexOfValue(options, bg()[key(mode, 'Duration')], 0),
      onChange: (value) => ctx.saveSettings({ bg: { [key(mode, 'Duration')]: value } }, true),
    });
  }

  const modeRow = stepper({
    iconName: 'image',
    label: 'Mode',
    options: BG_MODE_OPTIONS,
    index: indexOfValue(BG_MODE_OPTIONS, bg().mode, 0),
    onChange: (value) => {
      ctx.saveSettings({ bg: { mode: value } }, true);
      const next = makeDurationRow(value);
      durationRow.replaceWith(next);
      durationRow = next;
      el._refresh();
    },
  });

  durationRow = makeDurationRow(bg().mode);
  list.append(modeRow, categoryRow, durationRow);

  el._refresh = () => {
    const mode = bg().mode;
    categoryRow._setValue(labelOf(categoryOptions(mode), bg()[key(mode, 'Category')]));
  };
  el._refresh();
  return { el, fm };
}

// ---- Category picker: one row per category, the current one ticked -----------
function buildCategoryPicker(ctx, mode) {
  const { el, list, fm } = makePanel('Category', mode === 'photos' ? 'Photos from Wikimedia Commons' : 'Videos from YouTube', ctx.pop);
  const field = mode === 'photos' ? 'photoCategory' : 'videoCategory';
  const current = ctx.state.settings.bg[field];
  let currentRow = null;
  for (const opt of categoryOptions(mode)) {
    const r = row({
      label: opt.label,
      onActivate: () => {
        ctx.saveSettings({ bg: { [field]: opt.value } }, true);
        ctx.pop();
      },
    });
    if (opt.value === current) {
      r.querySelector('.trail').appendChild(icon('check'));
      currentRow = r;
    }
    list.appendChild(r);
  }
  // open on the ticked category
  const focusFirst = fm.focusFirst.bind(fm);
  fm.focusFirst = (preferred) => focusFirst(preferred || fm.current || currentRow);
  return { el, fm };
}

// ---- Voice input (🟢 green): language + microphone / recognizer status -------
const voiceStatus = () => fetch('/api/voice').then((r) => (r.ok ? r.json() : null)).catch(() => null);

function buildVoice(ctx) {
  const { el, list, fm } = makePanel('Voice input', 'Press 🟢 green on the remote and speak', ctx.pop);
  const lang = stepper({
    iconName: 'globe',
    label: 'Language',
    options: VOICE_LANG_OPTIONS,
    index: indexOfValue(VOICE_LANG_OPTIONS, ctx.state.settings.voiceLang || 'en', 0),
    onChange: (value) => ctx.saveSettings({ voiceLang: value }),
  });
  const mic = row({ iconName: 'mic', label: 'Microphone', value: '…' });
  const engine = row({ iconName: 'sliders', label: 'Speech recognition', value: '…' });
  list.append(lang, sectionLabel('Status'), mic, engine,
    elx('p', 'phint t-caption',
      'Recognition runs on the device; no audio leaves RaspiCast. In YouTube the text becomes a search, in a text field it is typed.'));
  el._refresh = () => voiceStatus().then((v) => {
    mic._setValue(v?.mic || 'Not connected');
    engine._setValue(!v ? 'Unavailable' : v.engine ? `Whisper (${v.model})` : 'Not installed');
  });
  el._refresh();
  return { el, fm };
}

// ---- Player: RaspiCast player + fallback, or the YouTube TV player only -------
function buildPlayer(ctx) {
  const { el, list, fm } = makePanel('Player', 'Which player plays YouTube videos', ctx.pop);
  const mode = stepper({
    iconName: 'youtube',
    label: 'Player',
    options: PLAYER_MODE_OPTIONS,
    index: indexOfValue(PLAYER_MODE_OPTIONS, normalizePlayerMode(ctx.state.settings.playerMode), 0),
    onChange: (value) => ctx.saveSettings({ playerMode: value }),
  });
  list.append(mode,
    elx('p', 'phint t-caption',
      'RaspiCast + fallback: videos play in the RaspiCast player (SponsorBlock, own controls); '
      + 'videos with embedding disabled play in the YouTube TV player.'),
    elx('p', 'phint t-caption',
      'YouTube TV only: every video plays in the YouTube TV player, with its own controls. '
      + 'A phone that casts to RaspiCast then controls the YouTube TV player directly. '
      + 'Applies from the next video.'));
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

// ---- Dimming: how long the home screen waits before it dims -----------------
function buildDimming(ctx) {
  const { el, list, fm } = makePanel('Dimming', 'Protects the TV from burn-in', ctx.pop);
  list.append(
    stepper({
      iconName: 'timer',
      label: 'Dim after',
      options: DIM_AFTER_OPTIONS,
      index: indexOfValue(DIM_AFTER_OPTIONS, normalizeDimAfter(ctx.state.settings.dimAfter), 0),
      onChange: (value) => {
        ctx.saveSettings({ dimAfter: value });
        ctx.onDimAfterChange?.();
      },
    }),
    elx('p', 'phint t-caption',
      'Without a key press on the remote, the clock, tiles and QR card fade after this time. '
      + 'The background keeps playing. Any key brings them back.'));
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
