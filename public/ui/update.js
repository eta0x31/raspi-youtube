// Software updates from GitHub releases — the TV side of src/Updater.js.
//
//   buildSoftware(ctx)          Settings → Software update: installed + latest
//                               version, check now, install, all versions
//   buildVersionList(ctx)       every release: install a newer one or downgrade
//   buildUpdatePrompt(ctx, i)   the "update available" dialog shown on the home
//                               screen after boot (Install now / Later)
//   buildProgress(ctx, ver)     progress bar + step + live installer log
//
// Built from the shared component kit, so the screens run unchanged on the TV
// (ui/app.js) and on the mobile settings page (ui/settings-web.js).
//
// During an install the receiver restarts (and, at the end, the kiosk browser),
// so the progress screen tolerates failed requests and reloads the page once the
// new version answers.

import { FocusManager } from './focus.js';
import { row, dialog, elx, panelHead, sectionLabel } from './components.js';

const STATUS_MS = 1000;
const MAX_LOG_LINES = 800;

async function api(path, body) {
  const r = await fetch(path, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

export const getUpdateInfo = (check = false) => api(`/api/update${check ? '?check=1' : ''}`);

const fmtDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

/** Release notes, shortened for a 10-foot dialog. */
function shortNotes(notes, maxLines = 8) {
  const lines = String(notes || '').split('\n').map((l) => l.trimEnd()).filter((l, i, a) => l || a[i - 1]);
  const cut = lines.slice(0, maxLines);
  if (lines.length > maxLines) cut.push('…');
  return cut.join('\n').trim();
}

/** A dialog screen (default focus on the last action unless told otherwise). */
function dialogScreen({ title, body, actions, focusIndex }) {
  const el = dialog({ title, body, actions });
  const fm = new FocusManager(el);
  fm.focusFirst = (pref) => {
    const items = fm.items();
    const i = focusIndex ?? items.length - 1;
    fm.setFocus(pref && items.includes(pref) ? pref : items[i] || items[0] || null);
  };
  return { el, fm };
}

/** Ask before installing a specific version (upgrade, reinstall or downgrade). */
function confirmInstall(ctx, { version, current, notes, older = false }) {
  const kind = version === 'latest' ? 'update'
    : current && version === current.split('+')[0] ? 'reinstall'
      : null;
  const title = kind === 'reinstall' ? `Reinstall ${version}?` : older ? `Downgrade to ${version}?` : `Install ${version}?`;
  const body = [
    `Installed: ${current || 'unknown'}`,
    notes ? `\n${shortNotes(notes, 6)}` : '',
    older ? '\nSettings are kept. A downgrade can be undone by installing a newer version again.' : '',
    '\nRaspiCast restarts when it is done. Casting stops during the install.',
  ].join('\n').trim();
  return dialogScreen({
    title,
    body,
    focusIndex: 1,
    actions: [
      { label: older ? 'Downgrade' : 'Install', onActivate: () => startInstall(ctx, version, true) },
      { label: 'Cancel', onActivate: () => ctx.pop() },
    ],
  });
}

/** Start the installer and show the progress screen (replacing the dialog). */
export async function startInstall(ctx, version, replaceTop = false) {
  if (replaceTop) ctx.pop();
  const screen = buildProgress(ctx, version, { autostart: false });
  ctx.push(screen);
  try {
    await api('/api/update', { version });
    screen.el._begin();
  } catch (err) {
    screen.el._fail(err.message);
  }
}

// ---- Settings → Software update ------------------------------------------------
export function buildSoftware(ctx) {
  const el = elx('div', 'panel about');
  const list = elx('div', 'plist');
  el.append(panelHead({ title: 'Software update', sub: 'Updates come from GitHub releases', onBack: ctx.pop }), list);
  const fm = new FocusManager(el);

  const installed = row({ iconName: 'info', label: 'Installed version', value: '–' });
  const latest = row({ iconName: 'download', label: 'Latest version', value: 'Checking…' });
  const checked = row({ iconName: 'clock', label: 'Last checked', value: '–' });
  const install = row({ iconName: 'download', label: 'Install update', value: '', chevron: true });
  const check = row({ iconName: 'refresh', label: 'Check for updates', chevron: true });
  const versions = row({ iconName: 'grid', label: 'All versions', value: 'Install or downgrade', chevron: true,
    onActivate: () => ctx.push(buildVersionList(ctx)) });
  const source = row({ iconName: 'cast', label: 'Source', value: '–' });

  list.append(
    sectionLabel('Version'), installed, latest, checked,
    sectionLabel('Update'), install, check, versions,
    sectionLabel('About'), source,
  );
  install.style.display = 'none';

  let info = null;
  function render(i, note) {
    if (!i) return;
    info = i;
    installed._setValue(i.current);
    source._setValue(`github.com/${i.repo}`);
    checked._setValue(i.checkedAt ? new Date(i.checkedAt).toLocaleString('en-GB', {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    }) : '–');
    if (note) latest._setValue(note);
    else if (i.error && !i.latest) latest._setValue(`Offline · ${i.error}`);
    else if (!i.latest) latest._setValue('No release published yet');
    else if (i.available) latest._setValue(`${i.latest.version} · update available`);
    else latest._setValue(`${i.latest.version} · up to date`);
    install.style.display = i.available && i.supported ? '' : 'none';
    if (i.latest) install._setValue(i.latest.version);
    if (!i.supported) versions.classList.add('muted');
    if (i.running) install._setValue('running…');
  }

  install._activate = () => {
    if (!info?.latest) return;
    if (info.running) return ctx.push(buildProgress(ctx, 'latest'));
    ctx.push(confirmInstall(ctx, { version: info.latest.version, current: info.current, notes: info.latest.notes }));
  };
  check._activate = async () => {
    latest._setValue('Checking…');
    try { render(await getUpdateInfo(true)); } catch (err) { latest._setValue(`Check failed · ${err.message}`); }
  };
  versions._activate = () => {
    if (info && !info.supported) {
      ctx.push(dialogScreen({
        title: 'Not available',
        body: 'This installation cannot update itself. Install RaspiCast with install.sh to enable updates.',
        actions: [{ label: 'OK', onActivate: () => ctx.pop() }],
      }));
      return;
    }
    ctx.push(buildVersionList(ctx));
  };

  getUpdateInfo(false).then((i) => render(i)).catch((err) => latest._setValue(`Unavailable · ${err.message}`));
  el._refresh = () => getUpdateInfo(false).then((i) => render(i)).catch(() => {});
  return { el, fm };
}

// ---- All versions (install a newer one, reinstall or downgrade) -------------------
export function buildVersionList(ctx) {
  const el = elx('div', 'panel about');
  const list = elx('div', 'plist');
  el.append(panelHead({ title: 'All versions', sub: 'Pick a release to install — older ones downgrade', onBack: ctx.pop }), list);
  const fm = new FocusManager(el);
  const status = row({ iconName: 'refresh', label: 'Loading releases…' });
  list.append(status);

  // Always ask GitHub afresh: the user opens this to see what is out there now.
  api('/api/update/releases?check=1')
    .then((data) => {
      const rels = data.releases || [];
      if (!rels.length) {
        status.querySelector('.label').textContent = data.error ? `Offline · ${data.error}` : 'No releases published yet';
        return;
      }
      status.remove();
      list.append(sectionLabel(`Installed: ${data.current}`));
      for (const rel of rels) {
        const tagText = rel.installed ? 'installed' : rel.newer ? 'newer' : rel.older ? 'older' : '';
        const value = [fmtDate(rel.publishedAt), tagText, rel.prerelease ? 'pre-release' : ''].filter(Boolean).join(' · ');
        const r = row({
          iconName: rel.installed ? 'check' : 'download',
          label: rel.version,
          value,
          chevron: true,
          onActivate: () => ctx.push(confirmInstall(ctx, {
            version: rel.version, current: data.current, notes: rel.notes, older: !!rel.older,
          })),
        });
        list.append(r);
      }
      fm.focusFirst();
    })
    .catch((err) => {
      status.querySelector('.label').textContent = `Could not load releases · ${err.message}`;
    });

  return { el, fm };
}

// ---- "Update available" prompt (home screen, after boot) --------------------------
export function buildUpdatePrompt(ctx, info) {
  const notes = shortNotes(info.latest?.notes);
  const body = [
    `RaspiCast ${info.latest.version} is ready to install (installed: ${info.current}).`,
    notes ? `\n${notes}` : '',
  ].join('\n').trim();
  const later = () => {
    api('/api/update/dismiss', { version: info.latest.version }).catch(() => {});
    ctx.pop();
  };
  const screen = dialogScreen({
    title: 'Update available',
    body,
    focusIndex: 0,
    actions: [
      { label: 'Install now', onActivate: () => startInstall(ctx, info.latest.version, true) },
      { label: 'Later', onActivate: later },
    ],
  });
  screen.el.classList.add('update-prompt');
  return screen;
}

// ---- Progress + live log ---------------------------------------------------------------
export function buildProgress(ctx, version, { autostart = true } = {}) {
  const el = elx('div', 'panel logs update');
  const target = version === 'latest' ? 'update' : version;
  const head = panelHead({ title: `Installing ${target}`, sub: 'You can leave this screen — the install continues', onBack: ctx.pop });
  const subEl = head.querySelector('.sub');

  const box = elx('div', 'upd-status');
  const stepRow = elx('div', 'upd-step');
  const step = elx('span', 't-body', 'Starting…');
  const pct = elx('span', 't-value', '0 %');
  stepRow.append(step, pct);
  const bar = elx('div', 'upd-bar');
  const fill = elx('div', 'upd-bar-fill');
  bar.appendChild(fill);
  const actions = elx('div', 'upd-actions');
  box.append(stepRow, bar, actions);

  const view = elx('div', 'logview focusable');
  view.setAttribute('data-focusable', '');
  el.append(head, box, view);
  const fm = new FocusManager(el);
  fm.focusFirst = (pref) => {
    const btn = actions.querySelector('[data-focusable]');
    fm.setFocus(pref && fm.items().includes(pref) ? pref : btn || view);
  };

  const atBottom = () => view.scrollTop + view.clientHeight >= view.scrollHeight - 8;
  view._scroll = (dir) => {
    if (dir < 0 && view.scrollTop <= 0) return false;
    view.scrollBy({ top: dir * view.clientHeight * 0.6 });
    return true;
  };

  function appendLog(text) {
    const follow = atBottom();
    const frag = document.createDocumentFragment();
    for (const line of text.split('\n')) {
      if (!line) continue;
      const progressLine = line.match(/^::progress \d+ (.*)$/);
      if (line.startsWith('::') && !progressLine) continue; // markers stay internal
      const shown = progressLine ? `==> ${progressLine[1]}` : line;
      const cls = progressLine ? 'is-step' : /error|failed/i.test(line) ? 'is-error' : /^\[warn\]|warn/i.test(line) ? 'is-warn' : '';
      frag.appendChild(elx('div', `logline ${cls}`, shown));
    }
    view.appendChild(frag);
    while (view.childElementCount > MAX_LOG_LINES) view.firstElementChild.remove();
    if (follow) view.scrollTop = view.scrollHeight;
  }

  function setProgress(p) {
    const v = Math.max(0, Math.min(100, Number(p) || 0));
    fill.style.transform = `scaleX(${v / 100})`;
    pct.textContent = `${Math.round(v)} %`;
  }

  function setActions(list) {
    actions.replaceChildren();
    for (const a of list) {
      const b = elx('div', 'ds-button focusable t-body');
      b.setAttribute('data-focusable', '');
      b.appendChild(elx('span', null, a.label));
      b._activate = a.onActivate;
      actions.appendChild(b);
    }
    fm.focusFirst();
  }

  let offset = 0;
  let finished = false;
  let misses = 0;
  let wantVersion = version === 'latest' ? null : version;

  // Once the new version answers, reload the page so the new UI is used (on the
  // TV the installer restarts the kiosk browser anyway).
  async function waitForNewVersion() {
    for (let i = 0; i < 120 && el.isConnected; i++) {
      try {
        const v = await api('/api/version');
        if (!wantVersion || v.current === wantVersion || v.current.startsWith(`${wantVersion}+`)) {
          setTimeout(() => location.reload(), 2500);
          return;
        }
      } catch { /* receiver restarting */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  function done(job) {
    finished = true;
    setProgress(100);
    el.classList.add('is-done');
    step.textContent = `RaspiCast ${job.version || target} is installed`;
    wantVersion = job.version || wantVersion;
    if (job.rebootRequired) {
      subEl.textContent = 'A restart applies the new boot settings';
      setActions([
        { label: 'Restart now', onActivate: () => api('/api/update/reboot', {}).catch((err) => { step.textContent = err.message; }) },
        { label: 'Later', onActivate: () => location.reload() },
      ]);
    } else {
      subEl.textContent = 'Restarting into the new version…';
      waitForNewVersion();
    }
  }

  el._fail = (message) => {
    finished = true;
    el.classList.add('is-failed');
    step.textContent = `Update failed: ${message}`;
    subEl.textContent = 'The previously installed version keeps running';
    setActions([{ label: 'Close', onActivate: () => ctx.pop() }]);
  };

  async function poll() {
    if (finished) return;
    if (el.isConnected || offset === 0) {
      try {
        const s = await api(`/api/update/status?offset=${offset}`);
        misses = 0;
        if (s.reset) { view.replaceChildren(); }
        if (s.text) appendLog(s.text);
        offset = s.offset;
        const job = s.job || {};
        if (job.target && !wantVersion) {
          wantVersion = job.target;
          head.querySelector('h1').textContent = `Installing ${job.target}`;
        }
        if (job.state === 'running') {
          setProgress(job.progress);
          if (job.step) step.textContent = job.step;
        } else if (job.state === 'done') {
          return done(job);
        } else if (job.state === 'failed') {
          return el._fail(job.error || 'unknown error');
        }
      } catch {
        // The receiver restarts near the end of an install — keep waiting.
        misses += 1;
        if (misses > 3) step.textContent = 'Restarting RaspiCast…';
      }
    }
    if (!el.isConnected && offset > 0) return; // screen closed → stop polling
    setTimeout(poll, STATUS_MS);
  }

  // Poll only once the install was started, so the previous run's log (which the
  // new run truncates) is never mistaken for this one.
  el._begin = () => setTimeout(poll, 300);
  if (autostart) el._begin();
  return { el, fm };
}
