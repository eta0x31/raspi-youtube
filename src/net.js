import os from 'node:os';

// The device's mDNS/Bonjour name (`<hostname>.local`) — reachable from phones on
// the same LAN without knowing the IP, and stable across DHCP lease changes. We
// show it next to the IP everywhere and use it in the QR-code URLs. Strip any DNS
// domain suffix and lowercase so it matches what Avahi actually advertises.
export function getMdnsName() {
  const host = (os.hostname() || 'raspicast').split('.')[0].toLowerCase();
  return `${host}.local`;
}

// Best-effort LAN IPv4 address (the one a phone on the same Wi-Fi would reach).
export function getLanIp() {
  const ifaces = os.networkInterfaces();
  // Prefer common LAN interface names, then any non-internal IPv4.
  const preferred = ['en0', 'eth0', 'wlan0', 'wlp', 'enp'];
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) {
        candidates.push({ name, address: a.address });
      }
    }
  }
  candidates.sort((a, b) => rank(a.name, preferred) - rank(b.name, preferred));
  return candidates[0]?.address || '127.0.0.1';
}

function rank(name, preferred) {
  const i = preferred.findIndex((p) => name.startsWith(p));
  return i === -1 ? 99 : i;
}

// Classify an interface name into the connection type the home screen shows.
// On the Pi this is unambiguous (wlan0 = Wi-Fi, eth0 = LAN); on a Mac dev box
// en0 is typically Wi-Fi.
function classifyIface(name) {
  if (/^(wlan|wlp|wl)/.test(name)) return 'wifi';
  if (/^(eth|enp|eno)/.test(name)) return 'lan';
  if (/^en\d/.test(name)) return os.platform() === 'darwin' ? 'wifi' : 'lan';
  return 'lan';
}

// Best-effort network info for the home screen: the LAN IPv4 and whether it is a
// Wi-Fi or wired link (or 'none' when offline).
export function getNetworkInfo() {
  const ifaces = os.networkInterfaces();
  const preferred = ['en0', 'eth0', 'wlan0', 'wlp', 'enp'];
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) candidates.push({ name, address: a.address });
    }
  }
  candidates.sort((a, b) => rank(a.name, preferred) - rank(b.name, preferred));
  const best = candidates[0];
  if (!best) return { ip: '', iface: 'none' };
  return { ip: best.address, iface: classifyIface(best.name) };
}

export default getLanIp;
