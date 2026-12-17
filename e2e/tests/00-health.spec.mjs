// Device health: every service is up and answers with the expected shape.
// Read-only — safe to run any time.
import { test, expect } from '../lib/fixtures.mjs';
import { local, lan, dialState } from '../lib/pi.mjs';
import { cfg, urls } from '../lib/config.mjs';
import { kioskEval, hasLeanbackFrame } from '../lib/cdp.mjs';

test.describe('health', () => {
  test('bridge: /api/version and /device', async () => {
    const v = await lan.get('/api/version');
    expect(v.status).toBe(200);
    expect(v.json.current).toBeTruthy();
    const d = await local.get('/device');
    expect(d.json).toMatchObject({ httpPort: cfg.bridgePort });
    expect(d.json.name).toBeTruthy();
    expect(['wifi', 'lan']).toContain(d.json.iface);
    expect(d.json.code).toMatch(/^\d{6}$/);
  });

  test('kiosk page is connected to the bridge (SSE)', async () => {
    const dbg = await local.get('/debug');
    expect(dbg.json.connected).toBe(true);
    expect(await kioskEval("typeof window.__apps === 'object' && typeof window.RaspiHome === 'object'")).toBe(true);
  });

  test('YouTube TV app frame is loaded in the kiosk', async () => {
    expect(await hasLeanbackFrame()).toBe(true);
  });

  test('DIAL server answers for YouTube', async () => {
    const st = await dialState();
    expect(['running', 'stopped']).toContain(st);
    const desc = await fetch(`http://${cfg.host}:${cfg.dialPort}/ytcr/ssdp/device-desc.xml`);
    expect(desc.status).toBe(200);
    expect(await desc.text()).toContain('<friendlyName>');
  });

  test('Roku ECP answers', async () => {
    const r = await fetch(`${urls.ecp()}/query/device-info`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('<device-info>');
    const apps = await (await fetch(`${urls.ecp()}/query/apps`)).text();
    expect(apps).toContain('<app');
  });

  test('screen share: HTTPS is up and the receiver side is ready', async () => {
    const r = await local.get('/share/status');
    expect(r.json).toMatchObject({ ok: true, receiverConnected: true });
    const d = await local.get('/device');
    expect(d.json.httpsPort, 'HTTPS for screen share (certificate missing → deploy/make-cert.sh)').toBe(cfg.httpsPort);
  });

  test('system stats, logs, voice and update status', async () => {
    const s = await local.get('/api/system/stats');
    expect(s.json).toHaveProperty('version');
    expect(s.json.tempC).toBeLessThan(85);
    const logs = await local.get('/api/system/logs?limit=5');
    expect(Array.isArray(logs.json.lines)).toBe(true);
    const voice = await local.get('/api/voice');
    expect(voice.json).toHaveProperty('available');
    const up = await local.get('/api/update');
    expect(up.status).toBe(200);
    expect(up.json.current).toBeTruthy();
  });

  test('settings have the expected shape', async () => {
    const s = (await local.get('/settings')).json;
    expect(['embed', 'native']).toContain(s.playerMode);
    expect(typeof s.clock24).toBe('boolean');
    expect(s.accent).toBeTruthy();
    expect(s.bg?.mode).toMatch(/^(photos|videos)$/);
  });
});
