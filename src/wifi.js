// Wi-Fi control for the Settings UI — a thin, resilient wrapper around nmcli.
//
// Reading the current link and the cached scan list needs no privilege, so those
// run nmcli directly. Rescanning and (dis)connecting DO require authorization
// (polkit denies them for the headless service user), so they go through a tiny
// root helper invoked via passwordless sudo:  /usr/local/sbin/raspicast-wifi
// (installed by deploy/setup.sh; see pi/raspicast-wifi). The connect is
// detached and records its outcome in a status file we poll — associating can
// briefly drop wlan0 (brcmfmac), which would otherwise kill the request socket.
//
// On a non-Linux dev box (the Mac) nmcli is absent; every call degrades to a
// best-effort stub so the Settings screens and the on-screen keyboard can still
// be exercised with `npm start`.

import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import os from 'node:os';

const execFileP = promisify(execFile);
const execP = promisify(exec);

const IS_LINUX = os.platform() === 'linux';
const HELPER = '/usr/local/sbin/raspicast-wifi';
const STATUS_FILE = '/run/raspicast/wifi.json';

// nmcli terse output escapes ':' inside fields as '\:'. Split a line into exactly
// `count` fields, treating the LAST field as "everything remaining" so an SSID
// that contains ':' survives intact; then unescape the pieces.
function splitTerse(line, count) {
  const out = [];
  let cur = '';
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) {
      cur += line[i + 1];
      i += 2;
      continue;
    }
    if (c === ':' && out.length < count - 1) {
      out.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    cur += c;
    i += 1;
  }
  out.push(cur);
  return out;
}

// Run a read-only nmcli query. Returns stdout, or '' on any error (nmcli missing,
// NetworkManager down, interface absent) so callers never throw.
async function nmcli(args) {
  if (!IS_LINUX) return '';
  try {
    const { stdout } = await execFileP('nmcli', args, { timeout: 8000 });
    return stdout;
  } catch {
    return '';
  }
}

// Run the privileged helper (sudo -n so it never blocks on a password prompt).
async function helper(args) {
  if (!IS_LINUX) return { ok: false, out: '' };
  try {
    const { stdout } = await execFileP('sudo', ['-n', HELPER, ...args], { timeout: 45000 });
    return { ok: true, out: stdout };
  } catch (err) {
    return { ok: false, out: err?.stderr || err?.message || '' };
  }
}

// Signal (0..100) -> discrete bar level 0..4 for the UI.
export function signalLevel(signal) {
  const s = Number(signal) || 0;
  if (s >= 75) return 4;
  if (s >= 55) return 3;
  if (s >= 35) return 2;
  if (s >= 1) return 1;
  return 0;
}

// The current wlan0 link, as shown on the home screen. No privilege required.
export async function currentStatus() {
  if (!IS_LINUX) {
    return { connected: false, ssid: null, signal: 0, security: null, ip: null };
  }
  let ssid = null;
  let signal = 0;
  let security = null;
  const list = await nmcli(['-t', '-f', 'ACTIVE,SSID,SIGNAL,SECURITY', 'dev', 'wifi']);
  for (const line of list.split('\n')) {
    if (!line.startsWith('yes:')) continue;
    const [, s, sig, sec] = splitTerse(line, 4);
    ssid = s || null;
    signal = Number(sig) || 0;
    security = sec || null;
    break;
  }
  let ip = null;
  const dev = await nmcli(['-t', '-f', 'IP4.ADDRESS', 'device', 'show', 'wlan0']);
  const m = dev.match(/IP4\.ADDRESS\[1\]:([^/\s]+)/);
  if (m) ip = m[1];
  return { connected: !!ssid, ssid, signal, security, ip };
}

// The visible networks, strongest first, one entry per SSID. Triggers a real
// rescan through the helper (best effort), then reads the cached list directly.
export async function scanNetworks() {
  if (!IS_LINUX) {
    // Dev stub so the picker + keyboard are testable on the Mac.
    return [
      { ssid: 'Home Network', signal: 88, secured: true, inUse: true },
      { ssid: 'Home-IoT', signal: 72, secured: true, inUse: false },
      { ssid: 'Cafe Free WiFi', signal: 40, secured: false, inUse: false },
    ];
  }
  await helper(['rescan']); // best effort; the list below works regardless
  const out = await nmcli(['-t', '-f', 'IN-USE,SIGNAL,SECURITY,SSID', 'dev', 'wifi', 'list']);
  const bySsid = new Map();
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [inUse, sig, sec, ssid] = splitTerse(line, 4);
    if (!ssid) continue; // hidden network (no SSID) — skip
    const entry = {
      ssid,
      signal: Number(sig) || 0,
      secured: !!sec && sec !== '--',
      inUse: inUse === '*',
    };
    const prev = bySsid.get(ssid);
    if (!prev || entry.signal > prev.signal || entry.inUse) bySsid.set(ssid, entry);
  }
  return [...bySsid.values()].sort((a, b) => b.signal - a.signal);
}

// Kick off an association. The helper detaches and records the result in
// STATUS_FILE; the UI polls connectStatus() for 'connecting'|'connected'|'failed'.
export async function connect(ssid, password) {
  if (!ssid) return { ok: false, error: 'SSID required' };
  if (!IS_LINUX) return { ok: true, dev: true };
  const args = ['connect-async', ssid];
  if (password) args.push(password);
  const r = await helper(args);
  return r.ok ? { ok: true } : { ok: false, error: r.out.trim() || 'connect failed' };
}

// Outcome of the most recent connect attempt (written by the helper worker).
export async function connectStatus() {
  if (!IS_LINUX) return null;
  try {
    const raw = await readFile(STATUS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Forget a saved network (and disconnect if it is the active one).
export async function forget(ssid) {
  if (!ssid) return { ok: false, error: 'SSID required' };
  if (!IS_LINUX) return { ok: true, dev: true };
  const r = await helper(['forget', ssid]);
  return r.ok ? { ok: true } : { ok: false, error: r.out.trim() || 'forget failed' };
}

// Forget ALL saved networks — a clean reset. Disconnects wlan0 if connected.
export async function forgetAll() {
  if (!IS_LINUX) return { ok: true, dev: true };
  const r = await helper(['forget-all']);
  return r.ok ? { ok: true } : { ok: false, error: r.out.trim() || 'reset failed' };
}
