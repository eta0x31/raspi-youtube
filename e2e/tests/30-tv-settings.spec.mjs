// Settings on the TV, driven with the remote's keys. Every test restores the
// settings it changed.
import { test, expect } from '../lib/fixtures.mjs';
import { kioskEval, press, waitKiosk, waitFor } from '../lib/cdp.mjs';
import { local, getSettings, restoreSettings, dialState } from '../lib/pi.mjs';
import { cfg } from '../lib/config.mjs';

const panelTitle = () => kioskEval("document.querySelector('.panel.show:last-of-type .phead h1')?.textContent || [...document.querySelectorAll('.panel.show')].pop()?.querySelector('h1')?.textContent");
const focusedLabel = () => kioskEval("[...document.querySelectorAll('.panel.show')].pop()?.querySelector('.is-focused .label')?.textContent?.trim()");
const rowValue = (label) => kioskEval(`(() => { const p = [...document.querySelectorAll('.panel.show')].pop(); const r = [...p.querySelectorAll('.ds-row')].find((x) => x.querySelector('.label')?.textContent.trim() === ${JSON.stringify(label)}); return r?.querySelector('.t-value')?.textContent?.trim(); })()`);

async function openSettings() {
  await press('up');
  await waitKiosk("!!document.querySelector('.hub-card.is-focused')");
  await press('ok');
  await expect.poll(panelTitle).toBe('Settings');
}

/** Move the focus down (then up) until the row with this label is focused. */
async function focusRow(label) {
  for (const dir of ['down', 'up']) {
    for (let i = 0; i < 16; i++) {
      if ((await focusedLabel()) === label) return;
      await press(dir);
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw new Error(`row "${label}" not reachable (focused: ${await focusedLabel()})`);
}

async function openRow(label, title = label) {
  await focusRow(label);
  await press('ok');
  await expect.poll(panelTitle).toBe(title);
}

let snapshot;
test.beforeEach(async () => { snapshot = await getSettings(); });
test.afterEach(async () => { await restoreSettings(snapshot); });

test.describe('TV settings', () => {
  test('root screen shows the current values', async () => {
    await openSettings();
    const s = await getSettings();
    const dev = (await local.get('/device')).json;
    expect(await rowValue('Player')).toBe(s.playerMode === 'native' ? 'YouTube TV only' : 'RaspiCast + fallback');
    expect(await rowValue('Clock')).toBe(s.clock24 ? '24-hour' : '12-hour');
    expect(await rowValue('Cast name')).toBe(dev.name);
    expect(await rowValue('Wi-Fi')).toBe(dev.iface === 'lan' ? 'Ethernet' : dev.ssid);
    await press('back');
    await waitKiosk("!document.querySelector('.panel.show')");
  });

  test('Clock: toggling the 24-hour clock is saved and shown', async () => {
    await openSettings();
    await openRow('Clock');
    const before = (await getSettings()).clock24;
    await focusRow('24-hour clock');
    await press('ok');
    await expect.poll(async () => (await getSettings()).clock24).toBe(!before);
    const ampm = await kioskEval("/AM|PM/i.test(document.querySelector('.t-clock')?.textContent || '')");
    expect(ampm).toBe(before); // 12-hour clock shows AM/PM
  });

  test('Accent color: a new swatch is saved and applied live', async () => {
    await openSettings();
    await openRow('Accent color');
    const before = (await getSettings()).accent;
    await press('right');
    await press('ok');
    await expect.poll(async () => (await getSettings()).accent).not.toBe(before);
    const now = (await getSettings()).accent;
    expect(await kioskEval('document.documentElement.dataset.accent')).toBe(now);
  });

  test('Player: the stepper switches the player mode (and the cast receiver follows)', async () => {
    await openSettings();
    await openRow('Player');
    const before = (await getSettings()).playerMode;
    await focusRow('Player');
    await press('ok'); // adjust mode
    await waitKiosk("!!document.querySelector('.is-adjust')");
    await press(before === 'native' ? 'left' : 'right');
    await press('ok');
    const want = before === 'native' ? 'embed' : 'native';
    await expect.poll(async () => (await getSettings()).playerMode).toBe(want);
    // DIAL keeps answering "running" for phones in both modes.
    await waitFor(async () => (await dialState()) === 'running', { what: 'DIAL running', timeoutMs: 15000 });
  });

  test('Dimming: the stepper changes the dim delay', async () => {
    await openSettings();
    await openRow('Dimming');
    const before = (await getSettings()).dimAfter;
    await focusRow((await focusedLabel()) || 'Dim after');
    await press('ok');
    await waitKiosk("!!document.querySelector('.is-adjust')");
    await press(before === 0 ? 'left' : 'right');
    await press('ok');
    await expect.poll(async () => (await getSettings()).dimAfter).not.toBe(before);
  });

  test('Background: switching photos ↔ videos is saved', async () => {
    await openSettings();
    await openRow('Background');
    const before = (await getSettings()).bg.mode;
    await focusRow('Mode');
    await press('ok');
    await waitKiosk("!!document.querySelector('.is-adjust')");
    await press(before === 'photos' ? 'right' : 'left');
    await press('ok');
    await expect.poll(async () => (await getSettings()).bg.mode).toBe(before === 'photos' ? 'videos' : 'photos');
  });

  test('Voice input screen shows microphone and engine status', async () => {
    await openSettings();
    await openRow('Voice input');
    await expect.poll(() => rowValue('Microphone')).not.toBe('…');
    await expect.poll(() => rowValue('Speech recognition')).not.toBe('…');
  });

  test('Software update screen shows the installed version', async () => {
    await openSettings();
    await focusRow('Software update');
    await press('ok');
    await expect.poll(panelTitle).not.toBe('Settings');
    const v = (await local.get('/api/version')).json.current;
    await expect.poll(() => kioskEval("[...document.querySelectorAll('.panel.show')].pop()?.textContent || ''")).toContain(v);
  });

  test('About screen shows version and system values', async () => {
    await openSettings();
    await focusRow('About');
    await press('ok');
    await expect.poll(panelTitle).toBe('About');
    const v = (await local.get('/api/version')).json.current;
    await expect.poll(() => kioskEval("[...document.querySelectorAll('.panel.show')].pop()?.textContent || ''")).toContain(v);
  });

  test('Wi-Fi screen opens (read-only check)', async () => {
    await openSettings();
    await openRow('Wi-Fi');
    await press('back');
    await expect.poll(panelTitle).toBe('Settings');
  });

  test('Cast name: the keyboard screen shows the current name', async () => {
    await openSettings();
    await openRow('Cast name');
    const dev = (await local.get('/device')).json;
    await expect.poll(() => kioskEval("[...document.querySelectorAll('.panel.show')].pop()?.textContent || ''")).toContain(dev.name);
  });

  test('Back closes one screen at a time, then the settings', async () => {
    await openSettings();
    await openRow('Clock');
    await press('back');
    await expect.poll(panelTitle).toBe('Settings');
    await press('back');
    await waitKiosk("!document.querySelector('.panel.show')");
  });
});

test.describe('rename (restarts the cast receiver)', () => {
  test('a new cast name reaches the home screen and DIAL, then is restored', async () => {
    const old = (await local.get('/device')).json.name;
    const tmp = `E2E ${Date.now() % 10000}`;
    try {
      const r = await local.post('/api/system/name', { name: tmp });
      expect(r.status).toBe(200);
      await expect.poll(async () => (await local.get('/device')).json.name).toBe(tmp);
      await expect.poll(() => kioskEval("document.querySelector('.identity .t-title')?.textContent")).toBe(tmp);
      await expect.poll(async () => (await (await fetch(`http://${cfg.host}:${cfg.dialPort}/ytcr/ssdp/device-desc.xml`)).text()).includes(tmp),
        { timeout: 20000 }).toBe(true);
    } finally {
      await local.post('/api/system/name', { name: old });
      await waitFor(async () => (await local.get('/device')).json.name === old, { what: 'name restored' });
      await waitFor(async () => ['running', 'stopped'].includes(await dialState().catch(() => '')), { what: 'DIAL back', timeoutMs: 30000 });
    }
  });
});
