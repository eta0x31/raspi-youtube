// Settings → Wi-Fi. Scan, pick a network, type the password on the on-screen
// keyboard, and watch it connect — all from the remote. Built to the router's
// { el, fm } contract like the other settings panels.

import { FocusManager } from './focus.js';
import { icon } from './icons.js';
import { button, elx, signalBars, dialog, panelHead } from './components.js';
import { buildKeyboard } from './keyboard.js';

// A standalone settings panel header (back + title + subtitle). Mirrors the
// private makePanel() in settings.js; kept local so network.js has no import
// cycle with the settings module that links to it.
// Unlike the generic settings panel (one scrolling .plist), the Wi-Fi screen
// keeps the header, current-connection card and Rescan fixed, and scrolls ONLY
// the scanned-network list — so a long list never pushes the whole screen around.
// `top` is the fixed block; `scroll` is the internally-scrolling list region.
function panel(title, sub, onBack) {
  const el = elx('div', 'panel net-panel');
  const top = elx('div', 'net-top');
  const scroll = elx('div', 'net-scroll');
  const footer = elx('div', 'net-footer');
  el.append(panelHead({ title, sub, onBack }), top, scroll, footer);
  return { el, top, scroll, footer, fm: new FocusManager(el) };
}

export function buildNetwork(ctx) {
  const { el, top, scroll, footer, fm } = panel('Wi-Fi', 'Connect this device to a network', ctx.pop);

  // ---- current-connection card ---------------------------------------------
  const card = elx('div', 'net-current');
  function renderCurrent(st) {
    card.replaceChildren();
    const connected = st && st.connected && st.ssid;
    card.classList.toggle('is-off', !connected);
    const lead = elx('span', 'net-current-ico');
    lead.appendChild(icon(connected ? 'wifiRow' : 'offline'));
    card.appendChild(lead);
    const body = elx('div', 'net-current-body');
    body.appendChild(elx('span', 'net-current-label t-caption',
      connected ? 'Connected to' : 'Not connected'));
    body.appendChild(elx('span', 'net-current-ssid t-body',
      connected ? st.ssid : 'Pick a network below'));
    card.appendChild(body);
    if (connected) card.appendChild(signalBars(st.signal));
  }
  renderCurrent(ctx.state.device?.iface === 'wifi'
    ? { connected: true, ssid: ctx.state.device.ssid, signal: ctx.state.device.signal }
    : { connected: false });

  // ---- status banner (connecting / failed) ---------------------------------
  const banner = elx('div', 'net-banner');
  banner.style.display = 'none';
  function showBanner(kind, msg) {
    banner.className = `net-banner ${kind}`;
    banner.replaceChildren(
      icon(kind === 'err' ? 'warning' : kind === 'ok' ? 'check' : 'wifiRow'),
      elx('span', 't-caption', msg),
    );
    banner.style.display = '';
  }
  function hideBanner() {
    banner.style.display = 'none';
  }

  // ---- the networks list ----------------------------------------------------
  const rescanBtn = button({ iconName: 'refresh', label: 'Rescan', onActivate: () => scan() });
  rescanBtn.classList.add('ds-button-sm');
  const listWrap = elx('div', 'net-list');
  const hint = elx('div', 'net-hint t-caption', 'Scanning…');
  // Section header: "Networks nearby · 3" on the left, Rescan on the right.
  const section = elx('div', 'net-section');
  section.append(hint, rescanBtn);

  // Destructive reset, kept in a fixed footer away from the frequent actions.
  const forgetAllBtn = button({
    iconName: 'trash',
    label: 'Forget all networks',
    onActivate: () => confirmForgetAll(),
  });
  forgetAllBtn.classList.add('net-danger');

  top.append(card, banner, section); // fixed
  scroll.append(listWrap);                    // the only scrolling region
  footer.append(forgetAllBtn);                // fixed

  let busy = false; // true while a connect is in flight (locks the list)

  function netRow(n) {
    const r = elx('div', 'ds-row net-row focusable');
    r.setAttribute('data-focusable', '');
    const lead = elx('span', 'lead');
    lead.appendChild(icon('wifiRow'));
    r.appendChild(lead);
    r.appendChild(elx('span', 'label t-body', n.ssid));
    const trail = elx('span', 'trail');
    if (n.inUse) trail.appendChild(icon('check', 'net-tick'));
    if (n.secured) trail.appendChild(icon('lock', 'net-lock'));
    trail.appendChild(signalBars(n.signal));
    r.appendChild(trail);
    r._activate = () => chooseNetwork(n);
    return r;
  }

  function renderList(networks) {
    listWrap.replaceChildren();
    if (!networks || !networks.length) {
      hint.textContent = 'No networks found. Try Rescan.';
      return;
    }
    hint.textContent = `Networks nearby · ${networks.length}`;
    networks.forEach((n) => listWrap.appendChild(netRow(n)));
  }

  async function scan() {
    if (busy) return;
    hint.textContent = 'Scanning…';
    listWrap.replaceChildren();
    try {
      const r = await fetch('/api/wifi/scan', { cache: 'no-store' });
      const j = await r.json();
      renderList(j.networks || []);
    } catch {
      hint.textContent = 'Scan failed.';
    }
    // keep the current-connection card fresh too
    refreshStatus();
  }

  async function refreshStatus() {
    try {
      const r = await fetch('/api/wifi/status', { cache: 'no-store' });
      if (r.ok) renderCurrent(await r.json());
    } catch { /* leave the last snapshot */ }
  }

  // Reset: forget every saved network. Destructive (disconnects the device), so
  // it goes through a confirm dialog first.
  function confirmForgetAll() {
    if (busy) return;
    const scrim = dialog({
      title: 'Forget all networks?',
      body: 'This deletes every saved Wi-Fi network and disconnects the device. '
        + 'You can reconnect right here afterwards.',
      actions: [
        { label: 'Cancel', onActivate: () => ctx.pop() },
        { iconName: 'trash', label: 'Forget all', onActivate: () => { ctx.pop(); doForgetAll(); } },
      ],
    });
    // Mark the second (destructive) action red.
    scrim.querySelectorAll('.ds-button')[1]?.classList.add('net-danger');
    ctx.push({ el: scrim, fm: new FocusManager(scrim) });
  }

  async function doForgetAll() {
    busy = true;
    showBanner('busy', 'Forgetting all networks…');
    try {
      await fetch('/api/wifi/forget-all', { method: 'POST' });
    } catch { /* best effort; we refresh below regardless */ }
    busy = false;
    showBanner('ok', 'All saved networks removed');
    setTimeout(hideBanner, 4000);
    // The device is now disconnected — refresh the card (→ "Not connected") and
    // rescan so the user can immediately pick a network to join.
    refreshStatus();
    scan();
  }

  // Pick a network: secured ones route through the keyboard for the password;
  // open ones connect straight away.
  function chooseNetwork(n) {
    if (busy) return;
    if (n.secured) {
      ctx.push(buildKeyboard(ctx, {
        title: 'Wi-Fi password',
        label: `Password for "${n.ssid}"`,
        password: true,
        submitLabel: 'Connect',
        onSubmit: (pw) => {
          ctx.pop(); // close the keyboard, back to this screen
          connect(n.ssid, pw);
        },
      }));
    } else {
      connect(n.ssid, '');
    }
  }

  async function connect(ssid, password) {
    busy = true;
    hideBanner();
    showBanner('busy', `Connecting to "${ssid}"…`);
    try {
      const r = await fetch('/api/wifi/connect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ssid, password }),
      });
      const j = await r.json();
      if (!j.ok) {
        busy = false;
        showBanner('err', j.error || 'Could not start the connection');
        return;
      }
    } catch {
      busy = false;
      showBanner('err', 'Could not reach the device');
      return;
    }
    pollConnect(ssid);
  }

  // Poll the connect outcome the helper records. Stops when the screen is gone.
  function pollConnect(ssid) {
    let tries = 0;
    const tick = async () => {
      if (!el.isConnected) return; // screen popped — abandon
      tries += 1;
      let st = null;
      try {
        st = await (await fetch('/api/wifi/status', { cache: 'no-store' })).json();
      } catch { /* transient — retry */ }
      if (st) renderCurrent(st);
      const lc = st?.lastConnect;
      if (lc && lc.ssid === ssid && lc.state === 'connected') {
        busy = false;
        showBanner('ok', `Connected to "${ssid}"`);
        setTimeout(hideBanner, 4000);
        scan();
        return;
      }
      if (lc && lc.ssid === ssid && lc.state === 'failed') {
        busy = false;
        showBanner('err', friendlyError(lc.error, ssid));
        return;
      }
      if (tries > 40) { // ~60s ceiling
        busy = false;
        showBanner('err', `Timed out connecting to "${ssid}"`);
        return;
      }
      setTimeout(tick, 1500);
    };
    setTimeout(tick, 1500);
  }

  function friendlyError(raw, ssid) {
    const s = (raw || '').toLowerCase();
    if (s.includes('secrets were required') || s.includes('password') || s.includes('802-1x') || s.includes('key-mgmt')) {
      return `Wrong password for "${ssid}"`;
    }
    if (s.includes('no network with ssid') || s.includes('not found')) {
      return `"${ssid}" is out of range`;
    }
    return `Could not connect to "${ssid}"`;
  }

  scan(); // kick off on open
  return { el, fm };
}
