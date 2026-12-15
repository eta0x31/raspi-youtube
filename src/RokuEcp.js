// RokuEcp — lets universal TV-remote apps (TVRem and most others on iOS/Android)
// control RaspiCast, by speaking Roku's External Control Protocol (ECP).
//
// ECP is the simplest widely supported remote protocol: discovery is plain SSDP
// (ST "roku:ecp") and every button is an unauthenticated HTTP POST to port 8060
// (/keypress/Up, /keydown/Select, /keypress/Lit_a …). Apps that list "Roku" find
// RaspiCast under its device name and drive it like a Roku stick; each button is
// handed to Remote, the same path the phone web remote uses.
//
// Disable with RASPICAST_ECP=0. Like a real Roku, anyone on the LAN can press keys.

import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { APPS } from './Remote.js';

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const ST = 'roku:ecp';

// Roku key name → Remote button. Unlisted keys are accepted and ignored.
const ROKU_KEYS = {
  Up: 'up', Down: 'down', Left: 'left', Right: 'right',
  Select: 'ok', Enter: 'ok',
  Back: 'back', Home: 'home', Info: 'apps',
  Backspace: 'backspace',
  Play: 'playpause', Rev: 'rewind', Fwd: 'forward', InstantReplay: 'rewind',
  VolumeUp: 'volup', VolumeDown: 'voldown', VolumeMute: 'mute',
  ChannelUp: 'up', ChannelDown: 'down',
  Search: 'voice',
};
const REPEATABLE = new Set(['up', 'down', 'left', 'right', 'volup', 'voldown', 'backspace']);

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

export default class RokuEcp {
  #remote;
  #name;
  #port;
  #log;
  #iconPath;
  #http = null;
  #ssdp = null;
  #notifyTimer = null;
  #serial;
  #uuid;
  #repeat = null; // { button, timer } while a keydown is held

  constructor({ remote, name = 'RaspiCast', port = 8060, iconPath = null, logger = console }) {
    this.#remote = remote;
    this.#name = name;
    this.#port = port;
    this.#iconPath = iconPath;
    this.#log = logger;
    const hash = crypto.createHash('sha1').update(`raspicast:${os.hostname()}`).digest('hex');
    this.#serial = hash.slice(0, 12).toUpperCase();
    this.#uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
  }

  async start() {
    await this.#startHttp();
    this.#startSsdp();
  }

  /** Rename at runtime (Settings → Cast name); served on the next device-info query. */
  setName(name) {
    if (name) this.#name = name;
  }

  stop() {
    clearInterval(this.#notifyTimer);
    this.#stopRepeat();
    try { this.#ssdp?.close(); } catch { /* ignore */ }
    try { this.#http?.close(); } catch { /* ignore */ }
  }

  // --- HTTP (the ECP API) -----------------------------------------------------
  #startHttp() {
    return new Promise((resolve) => {
      this.#http = http.createServer((req, res) => this.#handle(req, res));
      this.#http.on('error', (err) => {
        this.#log.warn?.(`[ecp] HTTP :${this.#port} unavailable (${err.message}) — universal remote apps disabled`);
        resolve();
      });
      this.#http.listen(this.#port, () => {
        this.#log.info?.(`[ecp] Roku-compatible remote control on :${this.#port}`);
        resolve();
      });
    });
  }

  #handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const xml = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="UTF-8" ?>\n${body}`);
    };
    const ok = () => { res.writeHead(200); res.end(); };

    if (req.method === 'GET' && p === '/') return xml(this.#deviceXml());
    if (req.method === 'GET' && p === '/query/device-info') return xml(this.#deviceInfoXml(req));
    if (req.method === 'GET' && p === '/query/apps') {
      return xml(`<apps>\n${APPS.map((a, i) =>
        `  <app id="${i + 1}" type="appl" version="1.0.0">${esc(a.name)}</app>`).join('\n')}\n</apps>`);
    }
    if (req.method === 'GET' && p === '/query/active-app') {
      return xml(`<active-app>\n  <app>${esc(this.#name)}</app>\n</active-app>`);
    }
    if (req.method === 'GET' && p === '/query/media-player') {
      return xml('<player error="false" state="none"/>');
    }
    if (req.method === 'GET' && p.startsWith('/query/icon/')) {
      if (this.#iconPath && fs.existsSync(this.#iconPath)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return fs.createReadStream(this.#iconPath).pipe(res);
      }
      res.writeHead(404); return res.end();
    }
    if (req.method === 'POST') {
      let m;
      if ((m = p.match(/^\/(keypress|keydown|keyup)\/(.+)$/))) {
        this.#key(m[1], decodeURIComponent(m[2]));
        return ok();
      }
      if ((m = p.match(/^\/launch\/(\d+)$/))) {
        const app = APPS[Number(m[1]) - 1];
        if (app) this.#remote.launch(app.id);
        return ok();
      }
      if (p === '/search/browse') { this.#remote.launch('tvbrowse'); return ok(); }
      if (p.startsWith('/input')) return ok();
    }
    res.writeHead(404);
    res.end();
  }

  #key(kind, rokuKey) {
    // Literal characters (keyboard in the app): "Lit_a", "Lit_%20" …
    if (rokuKey.startsWith('Lit_')) {
      if (kind !== 'keyup') this.#remote.text(rokuKey.slice(4));
      return;
    }
    const button = ROKU_KEYS[rokuKey];
    if (!button) return;
    if (kind === 'keyup') { this.#stopRepeat(); return; }
    this.#remote.button(button);
    // keydown = button held: repeat directional keys until keyup (like a real remote).
    if (kind === 'keydown' && REPEATABLE.has(button)) {
      this.#stopRepeat();
      const timer = setTimeout(function tick(self) {
        self.#remote.button(button);
        self.#repeat.timer = setTimeout(tick, 140, self);
      }, 450, this);
      this.#repeat = { button, timer };
      // Safety net: never repeat forever if the app forgets the keyup.
      setTimeout(() => { if (this.#repeat?.button === button) this.#stopRepeat(); }, 8000);
    }
  }

  #stopRepeat() {
    if (this.#repeat) clearTimeout(this.#repeat.timer);
    this.#repeat = null;
  }

  #deviceXml() {
    return `<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>urn:roku-com:device:player:1-0</deviceType>
    <friendlyName>${esc(this.#name)}</friendlyName>
    <manufacturer>Roku</manufacturer>
    <manufacturerURL>https://www.roku.com/</manufacturerURL>
    <modelDescription>RaspiCast (Roku ECP compatible)</modelDescription>
    <modelName>${esc(this.#name)}</modelName>
    <modelNumber>3930X</modelNumber>
    <serialNumber>${this.#serial}</serialNumber>
    <UDN>uuid:${this.#uuid}</UDN>
    <serviceList>
      <service>
        <serviceType>urn:roku-com:service:ecp:1</serviceType>
        <serviceId>urn:roku-com:serviceId:ecp1-0</serviceId>
        <controlURL/>
        <eventSubURL/>
        <SCPDURL>ecp_SCPD.xml</SCPDURL>
      </service>
    </serviceList>
  </device>
</root>`;
  }

  #deviceInfoXml(req) {
    const ip = req.socket.localAddress?.replace(/^::ffff:/, '') || '';
    const mac = macFor(ip);
    return `<device-info>
  <udn>${this.#uuid}</udn>
  <serial-number>${this.#serial}</serial-number>
  <device-id>${this.#serial}</device-id>
  <vendor-name>Roku</vendor-name>
  <model-name>${esc(this.#name)}</model-name>
  <model-number>3930X</model-number>
  <model-region>US</model-region>
  <is-tv>false</is-tv>
  <is-stick>true</is-stick>
  <supports-ethernet>true</supports-ethernet>
  <wifi-mac>${mac}</wifi-mac>
  <ethernet-mac>${mac}</ethernet-mac>
  <network-type>wifi</network-type>
  <user-device-name>${esc(this.#name)}</user-device-name>
  <friendly-device-name>${esc(this.#name)}</friendly-device-name>
  <friendly-model-name>${esc(this.#name)}</friendly-model-name>
  <default-device-name>${esc(this.#name)}</default-device-name>
  <software-version>11.5.0</software-version>
  <software-build>4312</software-build>
  <power-mode>PowerOn</power-mode>
  <supports-suspend>false</supports-suspend>
  <supports-find-remote>false</supports-find-remote>
  <supports-audio-volume-control>false</supports-audio-volume-control>
  <supports-private-listening>false</supports-private-listening>
  <headphones-connected>false</headphones-connected>
  <developer-enabled>false</developer-enabled>
  <keyed-developer-id/>
  <search-enabled>true</search-enabled>
  <voice-search-enabled>false</voice-search-enabled>
  <notifications-enabled>false</notifications-enabled>
  <supports-ecs-textedit>false</supports-ecs-textedit>
  <supports-ecs-microphone>false</supports-ecs-microphone>
  <supports-wake-on-wlan>false</supports-wake-on-wlan>
  <has-play-on-roku>false</has-play-on-roku>
  <has-mobile-screensaver>false</has-mobile-screensaver>
</device-info>`;
  }

  // --- SSDP discovery -----------------------------------------------------------
  #startSsdp() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.#ssdp = sock;
    sock.on('error', (err) => {
      this.#log.warn?.(`[ecp] SSDP unavailable (${err.message}) — apps must add RaspiCast by IP`);
      try { sock.close(); } catch { /* ignore */ }
    });
    sock.on('message', (buf, rinfo) => {
      const msg = buf.toString();
      if (!msg.startsWith('M-SEARCH')) return;
      const st = (msg.match(/^ST:\s*(.+)$/im)?.[1] || '').trim();
      if (st !== ST && st !== 'ssdp:all') return;
      const ip = localAddressFor(rinfo.address);
      if (!ip) return;
      const reply =
        'HTTP/1.1 200 OK\r\n' +
        'Cache-Control: max-age=3600\r\n' +
        `ST: ${ST}\r\n` +
        `USN: uuid:roku:ecp:${this.#serial}\r\n` +
        'Ext: \r\n' +
        'Server: Roku/11.5.0 UPnP/1.0 Roku/11.5.0\r\n' +
        `LOCATION: http://${ip}:${this.#port}/\r\n` +
        '\r\n';
      sock.send(reply, rinfo.port, rinfo.address);
    });
    sock.bind(SSDP_PORT, () => {
      for (const a of ipv4Addrs()) {
        try { sock.addMembership(SSDP_ADDR, a.address); } catch { /* already joined / no multicast */ }
      }
      try { sock.setMulticastTTL(2); } catch { /* ignore */ }
      this.#notify();
      this.#notifyTimer = setInterval(() => this.#notify(), 60000);
      this.#log.info?.('[ecp] answering SSDP discovery (roku:ecp)');
    });
  }

  // Periodic "alive" announcement, so apps that only listen (don't search) find us.
  #notify() {
    for (const a of ipv4Addrs()) {
      const msg =
        'NOTIFY * HTTP/1.1\r\n' +
        `Host: ${SSDP_ADDR}:${SSDP_PORT}\r\n` +
        'Cache-Control: max-age=3600\r\n' +
        `NT: ${ST}\r\n` +
        'NTS: ssdp:alive\r\n' +
        `USN: uuid:roku:ecp:${this.#serial}\r\n` +
        `Location: http://${a.address}:${this.#port}/\r\n` +
        '\r\n';
      try {
        this.#ssdp.setMulticastInterface(a.address);
        this.#ssdp.send(msg, SSDP_PORT, SSDP_ADDR);
      } catch { /* interface gone */ }
    }
  }
}

function ipv4Addrs() {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) out.push(a);
  }
  return out;
}

// The local IPv4 on the same subnet as `remote` (what the phone can reach).
function localAddressFor(remote) {
  const toInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
  const r = toInt(remote);
  const addrs = ipv4Addrs();
  const same = addrs.find((a) => ((toInt(a.address) & toInt(a.netmask)) >>> 0) === ((r & toInt(a.netmask)) >>> 0));
  return (same || addrs[0])?.address || null;
}

function macFor(ip) {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.address === ip && a.mac) return a.mac;
  }
  return '00:00:00:00:00:00';
}
