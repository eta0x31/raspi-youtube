// The home (idle) screen: identity, clock, network status, the tiles (YouTube,
// Screen Cast, and "Next" to skip the background photo/video), and one QR card (titled "Settings") that opens the Pi's web hub (Settings / Screen share) on a
// phone. This module owns the content and keeps it current; the background, scrim
// and burn-in dimming are styling.

import { FocusManager } from './focus.js';
import { icon, NET_ICON } from './icons.js';
import { elx, signalBars } from './components.js';
import { qrSvg } from './qrcode.js';

const NET_LABEL = { wifi: 'Wi-Fi', lan: 'LAN', none: 'Not connected' };

// The web hub (Remote, Settings, Screen Cast) runs over plain HTTP on the same
// port as this kiosk page, so phones never meet a certificate warning. Only
// Screen Cast switches to HTTPS, after a notice (see public/share/index.html).
const hubOrigin = (ip) => `http://${ip}${location.port ? `:${location.port}` : ''}`;

// App tiles shown bottom-right on the home screen (id = app manager id).
const HOME_APPS = [
  { id: 'tvbrowse', label: 'YouTube', iconName: 'youtube' },
  { id: 'screenshare', label: 'Screen Cast', iconName: 'cast' },
];

export function buildHome({ state, openSettings, openApp, nextBackground }) {
  const el = elx('div', 'home');

  // identity (top-left)
  const identity = elx('div', 'identity');
  identity.appendChild(icon('cast', 'lg'));
  const name = elx('span', 't-title', state.device.name);
  identity.appendChild(name);
  el.appendChild(identity);

  // Connection status, directly under the RaspiCast name (top-left): the connected
  // phone(s), or — while a cast is spinning up from here — a "starting a video…"
  // hint (the home screen stays up until the video is actually playing).
  const conns = elx('div', 'conns');
  el.appendChild(conns);

  // One QR card (top-right): scan to open the web hub on a phone, or press OK on the
  // remote to open Settings on the TV. Shows QR, then IP, mDNS and the access code.
  const card = elx('div', 'hub-card focusable');
  card.setAttribute('data-focusable', '');
  const qrFrame = elx('div', 'hub-qr');
  const info = elx('div', 'hub-info');
  const ipLine = elx('div', 'hub-line hub-ip');
  const mdnsLine = elx('div', 'hub-line hub-mdns');
  const codeLine = elx('div', 'hub-line hub-code');
  info.append(ipLine, mdnsLine, codeLine);
  // Header inside the card: a settings badge + "Settings" title (OK opens Settings).
  const head = elx('div', 'hub-head');
  const badge = elx('span', 'hub-badge');
  badge.appendChild(icon('settings', 'hub-badge-icon'));
  head.append(badge, elx('span', 'hub-title', 'Settings'));
  card.append(head, qrFrame, info);
  card._activate = () => openSettings();
  el.appendChild(card);

  el.appendChild(elx('div', 'spacer'));

  // bottom row: clock + network (left), app tiles (right, level with the clock)
  const bottom = elx('div', 'bottom');
  const left = elx('div', 'clockblock');
  const clock = elx('div', 't-clock', '--:--');
  // Network block: up to three lines — (1) icon + name + signal, (2) IP, (3) mDNS.
  const network = elx('div', 'network');
  left.append(clock, network);

  const appsRow = elx('div', 'home-apps');
  const appTiles = HOME_APPS.map((app) => {
    const tile = elx('div', 'app-tile focusable');
    tile.setAttribute('data-focusable', '');
    tile.dataset.app = app.id;
    const badge = elx('span', 'app-tile-badge');
    badge.appendChild(icon(app.iconName, 'app-tile-icon'));
    tile.append(badge, elx('span', 'app-tile-label', app.label));
    tile._activate = () => openApp?.(app.id);
    appsRow.appendChild(tile);
    return tile;
  });

  // "Next": skip the background photo/video on screen; labelled after the mode
  const nextTile = elx('div', 'app-tile focusable');
  nextTile.setAttribute('data-focusable', '');
  nextTile.dataset.app = 'next';
  const nextBadge = elx('span', 'app-tile-badge');
  nextBadge.appendChild(icon('forward', 'app-tile-icon'));
  const nextLabel = elx('span', 'app-tile-label');
  nextTile.append(nextBadge, nextLabel);
  nextTile._activate = () => nextBackground?.();
  appsRow.appendChild(nextTile);

  bottom.append(left, appsRow);
  el.appendChild(bottom);

  const fm = new FocusManager(el);

  function renderClock() {
    const d = new Date();
    let h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, '0');
    let text;
    if (state.settings.clock24) {
      text = `${String(h).padStart(2, '0')}:${m}`;
    } else {
      const ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12 || 12;
      text = `${h}:${m} ${ampm}`;
    }
    clock.textContent = text;
  }

  function renderNext() {
    nextLabel.textContent = state.settings.bg?.mode === 'videos' ? 'Next video' : 'Next photo';
  }

  function renderHubCard() {
    const d = state.device;
    const connected = d.iface && d.iface !== 'none' && d.ip;
    ipLine.textContent = connected ? `IP  ${d.ip}` : 'Offline';
    mdnsLine.textContent = d.mdns ? d.mdns : '';
    mdnsLine.style.display = d.mdns ? '' : 'none';
    codeLine.textContent = d.code ? `Code  ${d.code}` : '';
    codeLine.style.display = d.code ? '' : 'none';
    // QR encodes the web hub using the IP (always resolvable on the LAN; no reliance
    // on mDNS from the phone) + the access code so the phone is logged straight in.
    if (connected && d.code) {
      const url = `${hubOrigin(d.ip)}/go?code=${d.code}`;
      qrFrame.innerHTML = qrSvg(url, { eclName: 'M', margin: 1, dark: '#0c0c0e', light: '#ffffff' });
    } else {
      qrFrame.textContent = '—';
    }
  }

  function renderDevice() {
    const { device } = state;
    name.textContent = device.name || 'RaspiCast';
    const iface = device.iface || 'none';
    const connected = iface !== 'none' && device.ip;

    network.className = 'network' + (connected ? '' : ' is-offline');
    network.replaceChildren();
    if (!connected) {
      const row = elx('div', 'net-line');
      row.append(icon('warning'), elx('span', 't-caption', NET_LABEL.none));
      network.appendChild(row);
      renderHubCard();
      return;
    }
    // Line 1: icon + network name (+ signal bars on Wi-Fi).
    const line1 = elx('div', 'net-line');
    if (iface === 'wifi') {
      line1.append(icon('wifiRow'), elx('span', 't-caption', device.ssid || NET_LABEL.wifi), signalBars(device.signal));
    } else {
      line1.append(icon(NET_ICON[iface] || 'lan'), elx('span', 't-caption', NET_LABEL[iface]));
    }
    network.appendChild(line1);
    // Line 2: IP address.
    const line2 = elx('div', 'net-line net-sub');
    line2.append(elx('span', 't-caption', device.ip));
    network.appendChild(line2);
    // Line 3: mDNS name.
    if (device.mdns) {
      const line3 = elx('div', 'net-line net-sub');
      line3.append(elx('span', 't-caption', device.mdns));
      network.appendChild(line3);
    }
    renderHubCard();
  }

  // Connected senders + the "starting a video…" preparing hint. Reads state.senders
  // (array of device labels) and state.preparingLabel (set while a cast spins up).
  function renderConnections() {
    conns.replaceChildren();
    const prep = state.preparingLabel;
    if (prep) {
      const row = elx('div', 'conn-line is-preparing');
      row.append(icon('cast'), elx('span', 't-caption', `${prep} is starting a video…`), elx('span', 'conn-dots'));
      conns.appendChild(row);
      conns.style.display = '';
      return;
    }
    const senders = state.senders || [];
    if (!senders.length) { conns.style.display = 'none'; return; }
    const row = elx('div', 'conn-line');
    const label = senders.length === 1
      ? `${senders[0]} connected`
      : `${senders.length} devices connected`;
    row.append(icon('cast'), elx('span', 't-caption', label));
    conns.appendChild(row);
    conns.style.display = '';
  }

  renderClock();
  renderDevice();
  renderConnections();
  renderNext();

  return { el, fm, firstFocus: appTiles[0], renderClock, renderDevice, renderConnections, renderNext };
}
