// Settings → About: live system load, the session's peaks, uptime, and the log
// tools (live log view, log tags, persistence on/off, file-size cap, stored
// lines/size, clear). Built from the same component kit as every settings page,
// so it runs unchanged on the TV (ui/app.js) and the web page (ui/settings-web.js).
//
// Data: GET /api/system/stats (polled every 2 s while the page is on screen) and
// GET /api/system/logs?after=N (polled every second by the live log view).

import { FocusManager } from './focus.js';
import { row, toggle, stepper, dialog, elx, panelHead, sectionLabel } from './components.js';

const STATS_MS = 2000;
const LOGS_MS = 1000;
const MAX_LOG_LINES = 600;

// ---- formatting ---------------------------------------------------------------
export function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
}
export function fmtDuration(sec) {
  let s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60);
  if (d) return `${d} d ${h} h ${m} min`;
  if (h) return `${h} h ${m} min`;
  return `${m} min`;
}
const fmtPct = (v) => (v == null ? '–' : `${Math.round(v)} %`);
const fmtTime = (ms) => {
  const t = new Date(ms);
  return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
};
const fmtNum = (n) => (Number(n) || 0).toLocaleString('en-US');

// A row with a small horizontal meter in front of its value (CPU / memory).
function meterRow(iconName, label) {
  const r = row({ iconName, label, value: '–' });
  const meter = elx('span', 'meter');
  const fill = elx('span', 'meter-fill');
  meter.appendChild(fill);
  r.querySelector('.trail').prepend(meter);
  r._setMeter = (pct) => {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    fill.style.transform = `scaleX(${p / 100})`;
    meter.classList.toggle('is-high', p >= 85);
  };
  return r;
}

// Poll `fn` every `ms` while `el` is on screen (stops once it's been removed).
function pollWhileMounted(el, ms, fn) {
  let seen = false;
  const tick = async () => {
    if (el.isConnected) seen = true;
    else if (seen) return; // screen popped / reset → stop
    try { await fn(); } catch { /* transient (offline, receiver restarting) */ }
    setTimeout(tick, ms);
  };
  setTimeout(tick, 0);
}

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// ---- About ----------------------------------------------------------------------
export function buildAbout(ctx) {
  const el = elx('div', 'panel about');
  const list = elx('div', 'plist');
  el.append(panelHead({ title: 'About', sub: 'System, uptime and logs', onBack: ctx.pop }), list);
  const fm = new FocusManager(el);

  // System now
  const cpu = meterRow('sliders', 'CPU');
  const mem = meterRow('monitor', 'Memory');
  const temp = row({ iconName: 'warning', label: 'Temperature', value: '–' });
  const load = row({ iconName: 'timer', label: 'Load average', value: '–' });
  // Peaks since this RaspiCast session started
  const pCpu = row({ iconName: 'sliders', label: 'CPU', value: '–' });
  const pMem = row({ iconName: 'monitor', label: 'Memory', value: '–' });
  const pTemp = row({ iconName: 'warning', label: 'Temperature', value: '–' });
  // Uptime
  const up = row({ iconName: 'clock', label: 'Pi uptime', value: '–' });
  const sess = row({ iconName: 'cast', label: 'RaspiCast uptime', value: '–' });

  // Logs
  const live = row({ iconName: 'keyboard', label: 'Live logs', chevron: true,
    onActivate: () => ctx.push(buildLogViewer(ctx)) });
  const onWeb = document.documentElement.classList.contains('web');
  const tag = row({ iconName: 'check', label: 'Write log tag', value: onWeb ? '' : 'or press 🟡', chevron: true,
    onActivate: () => ctx.openLogTag?.() });
  let stats = null;
  const persist = toggle({ iconName: 'lock', label: 'Save logs to disk', value: true });
  const SIZES = [1, 2, 5, 10, 20].map((mb) => ({ label: `${mb} MB`, value: mb }));
  let syncing = false; // true while the stepper is aligned to the server value
  const size = stepper({ iconName: 'refresh', label: 'Rotate log file at', options: SIZES, index: 2,
    onChange: (mb) => { if (!syncing) api('/api/system/logging', { maxMB: mb }).then(render).catch(() => {}); } });
  const lines = row({ iconName: 'info', label: 'Saved log lines', value: '–' });
  const bytes = row({ iconName: 'image', label: 'Saved log size', value: '–' });
  const clear = row({ iconName: 'trash', label: 'Delete saved logs', chevron: true,
    onActivate: () => ctx.push(confirmClear(ctx, render)) });
  // Phone only: get the log file off the device to send it to whoever helps.
  const download = row({ iconName: 'download', label: 'Download log file', value: '', chevron: true,
    onActivate: () => downloadLog(download) });
  const share = row({ iconName: 'share', label: 'Share log file', value: '', chevron: true,
    onActivate: () => shareLog(ctx, share) });

  // Device
  const name = row({ iconName: 'cast', label: 'Cast name', value: ctx.state.device?.name || 'RaspiCast' });
  const addr = row({ iconName: 'wifiRow', label: 'Address', value: '–' });
  const version = row({ iconName: 'info', label: 'Version', value: '–' });

  list.append(
    sectionLabel('System load'), cpu, mem, temp, load,
    sectionLabel('Peak this session'), pCpu, pMem, pTemp,
    sectionLabel('Uptime'), up, sess,
    sectionLabel('Logs'), live, tag, ...(onWeb ? [share, download] : []), persist, size, lines, bytes, clear,
    sectionLabel('Device'), name, addr, version,
  );

  // Persist toggle: the server owns the state (it may change from another
  // screen), so read it from the DOM and reflect each stats poll.
  const setToggle = (on) => persist.querySelector('.ds-toggle').classList.toggle('on', !!on);
  persist._activate = () => {
    const on = !persist.querySelector('.ds-toggle').classList.contains('on');
    setToggle(on);
    api('/api/system/logging', { enabled: on }).then(render).catch(() => setToggle(!on));
  };

  let sizeSynced = false;
  function render(s) {
    if (!s) return;
    stats = s;
    cpu._setValue(`${fmtPct(s.cpu)} · ${s.cores} cores`);
    cpu._setMeter(s.cpu);
    mem._setValue(`${fmtPct(s.mem.pct)} · ${fmtBytes(s.mem.used)} / ${fmtBytes(s.mem.total)}`);
    mem._setMeter(s.mem.pct);
    temp.style.display = s.tempC == null ? 'none' : '';
    pTemp.style.display = s.peak?.temp ? '' : 'none';
    if (s.tempC != null) temp._setValue(`${s.tempC.toFixed(1)} °C`);
    load._setValue((s.load || []).map((v) => v.toFixed(2)).join(' · '));
    const p = s.peak || {};
    pCpu._setValue(p.cpu ? `${fmtPct(p.cpu.value)} · ${fmtTime(p.cpu.at)}` : '–');
    pMem._setValue(p.mem ? `${fmtPct(p.mem.value)} · ${fmtTime(p.mem.at)}` : '–');
    if (p.temp) pTemp._setValue(`${p.temp.value.toFixed(1)} °C · ${fmtTime(p.temp.at)}`);
    up._setValue(fmtDuration(s.uptimeSec));
    sess._setValue(fmtDuration(s.sessionSec));

    const L = s.log || {};
    setToggle(L.enabled);
    if (!sizeSynced) {
      // align the stepper with the stored cap once (later steps are the user's)
      const mb = Math.round((L.maxBytes || 0) / 1048576);
      const want = SIZES.findIndex((o) => o.value === mb);
      if (want >= 0) {
        syncing = true;
        while (size._getIndex() !== want) size._step(1);
        syncing = false;
      }
      sizeSynced = true;
    }
    lines._setValue(L.enabled ? fmtNum(L.lines) : `${fmtNum(L.lines)} · saving off`);
    bytes._setValue(`${fmtBytes(L.bytes)} · file ${fmtBytes(L.fileBytes)}`);

    name._setValue(s.name || ctx.state.device?.name || '');
    const d = ctx.state.device || {};
    addr._setValue(d.ip && d.iface !== 'none' ? d.ip : 'not connected');
    version._setValue(`RaspiCast ${s.version || ''}`.trim());
  }

  pollWhileMounted(el, STATS_MS, async () => render(await api('/api/system/stats')));
  el._stats = () => stats;
  return { el, fm };
}

function confirmClear(ctx, onDone) {
  const el = dialog({
    title: 'Delete saved logs?',
    body: 'All stored log files are removed. The live log keeps running.',
    actions: [
      { label: 'Delete', onActivate: () => { api('/api/system/logging/clear', {}).then(onDone).catch(() => {}); ctx.pop(); } },
      { label: 'Cancel', onActivate: () => ctx.pop() },
    ],
  });
  const fm = new FocusManager(el);
  fm.focusFirst = ((orig) => (pref) => {
    // default to Cancel — deleting should be a deliberate move
    const items = fm.items();
    fm.setFocus(pref && items.includes(pref) ? pref : items[items.length - 1] || null);
  })(fm.focusFirst);
  return { el, fm };
}

// ---- Download / share the log file (web page only) --------------------------------
// GET /api/system/logs/download returns the current log file as text. Download
// works over the plain-HTTP settings page; sharing to WhatsApp & co. uses the Web
// Share API, which only exists in a secure context — so over HTTP the Share row
// offers to reopen Settings on the HTTPS listener (self-signed cert, one-time
// warning) and lands straight back on About.

async function fetchLogFile() {
  const r = await fetch('/api/system/logs/download', { cache: 'no-store' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const name = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') || '')?.[1]
    || 'raspicast-log.txt';
  return new File([await r.blob()], name, { type: 'text/plain' });
}

function saveFile(file) {
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Show a short status in a row's value slot, then restore it.
function flash(r, text, restore, ms = 4000) {
  r._setValue(text);
  clearTimeout(r._flashT);
  if (restore != null) r._flashT = setTimeout(() => r._setValue(restore), ms);
}

async function downloadLog(r) {
  if (r._busy) return;
  r._busy = true;
  flash(r, 'Preparing …');
  try {
    const file = await fetchLogFile();
    saveFile(file);
    flash(r, `Saved · ${fmtBytes(file.size)}`, '');
  } catch {
    flash(r, 'Failed — try again', '');
  } finally { r._busy = false; }
}

const canShareFiles = () => window.isSecureContext && typeof navigator.canShare === 'function';

async function shareLog(ctx, r) {
  const idle = '';
  if (r._busy) return;
  if (!canShareFiles()) {
    if (window.isSecureContext) { downloadLog(r); return; } // no share sheet on this browser
    // Plain-HTTP page → hop to the HTTPS page (navigating straight to its address,
    // no redirect). If this phone already trusts the certificate, go right away.
    r._busy = true;
    flash(r, 'Opening …');
    const url = await api('/config/secure-url').then((d) => d.url).catch(() => null);
    r._busy = false;
    if (!url) { downloadLog(r); return; } // no HTTPS on this device
    if (await httpsTrusted(url)) { location.href = url; return; }
    flash(r, idle);
    ctx.push(secureHandOff(ctx, r, url));
    return;
  }
  r._busy = true;
  flash(r, 'Preparing …');
  let file;
  try {
    file = await fetchLogFile();
  } catch {
    r._busy = false;
    flash(r, 'Failed — try again', idle);
    return;
  }
  r._busy = false;
  const data = {
    files: [file],
    title: file.name,
    text: `RaspiCast log from ${ctx.state.device?.name || 'RaspiCast'}`,
  };
  if (!navigator.canShare(data)) { saveFile(file); flash(r, 'Sharing not supported · saved', idle); return; }
  try {
    await navigator.share(data);
    flash(r, 'Shared', idle);
  } catch (err) {
    if (err?.name === 'AbortError') { flash(r, idle); return; } // closed the share sheet
    // NotAllowedError: the fetch outlived the tap's "user gesture" (slow Wi-Fi,
    // Safari) — the file is ready now, so one more tap shares it right away.
    if (err?.name === 'NotAllowedError') { flash(r, idle); ctx.push(shareReady(ctx, data, r)); return; }
    saveFile(file);
    flash(r, 'Sharing failed · saved instead', idle);
  }
}

function shareReady(ctx, data, r) {
  const el = dialog({
    title: 'Log file ready',
    body: `${data.files[0].name} · ${fmtBytes(data.files[0].size)}`,
    actions: [
      { iconName: 'share', label: 'Share', onActivate: () => {
        ctx.pop();
        navigator.share(data).then(() => flash(r, 'Shared', '')).catch(() => {});
      } },
      { label: 'Cancel', onActivate: () => ctx.pop() },
    ],
  });
  return { el, fm: new FocusManager(el) };
}

// Does the browser already accept the HTTPS listener's self-signed certificate?
// A no-cors request resolves (opaque) if the TLS handshake succeeds and rejects
// if the certificate is refused. Static file, not gated.
async function httpsTrusted(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 2500);
  try {
    await fetch(`${new URL(url).origin}/ui/icons.js`, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal });
    return true;
  } catch { return false; } finally { clearTimeout(t); }
}

function secureHandOff(ctx, r, url) {
  const el = dialog({
    title: 'Share needs the secure page',
    body: 'Your phone can only share files from the secure (HTTPS) version of this page.\n\n' +
      'The first time, it warns about the certificate. On iPhone, tap "Show Details" → ' +
      '"visit this website". On Android, tap "Advanced" → "Proceed". Then tap "Share log file" again.',
    actions: [
      { iconName: 'lock', label: 'Open secure page', onActivate: () => { location.href = url; } },
      { iconName: 'download', label: 'Download instead', onActivate: () => { ctx.pop(); downloadLog(r); } },
      { label: 'Cancel', onActivate: () => ctx.pop() },
    ],
  });
  return { el, fm: new FocusManager(el) };
}

// ---- Live log viewer --------------------------------------------------------------
// One focusable scroll area. ▲/▼ scroll it (via the hosts' `_scroll` hook); it
// follows the tail while scrolled to the bottom, and stops following when you
// scroll up to read — scroll back down to resume.
export function buildLogViewer(ctx) {
  const el = elx('div', 'panel logs');
  el.appendChild(panelHead({ title: 'Live logs', sub: 'Newest at the bottom · ▲ ▼ to scroll', onBack: ctx.pop }));
  const view = elx('div', 'logview focusable');
  view.setAttribute('data-focusable', '');
  el.appendChild(view);
  const fm = new FocusManager(el);
  fm.focusFirst = () => fm.setFocus(view);

  const atBottom = () => view.scrollTop + view.clientHeight >= view.scrollHeight - 8;
  view._scroll = (dir) => {
    if (dir < 0 && view.scrollTop <= 0) return false; // at the top → let focus move to Back
    view.scrollBy({ top: dir * view.clientHeight * 0.6 });
    return true;
  };

  let seq = 0;
  pollWhileMounted(el, LOGS_MS, async () => {
    const data = await api(`/api/system/logs?after=${seq}&limit=${MAX_LOG_LINES}`);
    if (!data?.lines?.length) { seq = data?.seq ?? seq; return; }
    const follow = seq === 0 || atBottom();
    const frag = document.createDocumentFragment();
    for (const line of data.lines) {
      const cls = / ERROR /.test(line) ? 'is-error' : / WARN /.test(line) ? 'is-warn' : '';
      const div = elx('div', `logline ${cls}${line.includes('LOG TAG #') ? ' is-tag' : ''}`, line);
      frag.appendChild(div);
    }
    view.appendChild(frag);
    while (view.childElementCount > MAX_LOG_LINES) view.firstElementChild.remove();
    seq = data.seq;
    if (follow) view.scrollTop = view.scrollHeight;
  });

  return { el, fm };
}
