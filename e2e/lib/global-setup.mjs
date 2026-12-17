// Opens the SSH tunnels (kiosk DevTools + bridge as localhost) for the whole run
// and checks that the device is reachable. Returns the teardown.
import { cfg, requireHost } from './config.mjs';
import { openTunnel } from './ssh.mjs';

export default async function globalSetup() {
  requireHost();
  const lan = await fetch(`http://${cfg.host}:${cfg.bridgePort}/api/version`).catch((e) => ({ ok: false, statusText: e.message }));
  if (!lan.ok) throw new Error(`device not reachable on the LAN at http://${cfg.host}:${cfg.bridgePort} (${lan.statusText}) — VPN on?`);
  const tunnel = await openTunnel([[cfg.localCdpPort, 9222], [cfg.localBridgePort, cfg.bridgePort]]);
  const v = await (await fetch(`http://127.0.0.1:${cfg.localBridgePort}/api/version`)).json();
  console.log(`[e2e] device ${cfg.host} — RaspiCast ${v.current}`);
  return async () => { tunnel.kill(); };
}
