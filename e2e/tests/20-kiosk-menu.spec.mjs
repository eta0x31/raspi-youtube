// TV home screen and menus, driven with real key presses (like the TV remote).
import { test, expect } from '../lib/fixtures.mjs';
import { kioskEval, press, waitKiosk } from '../lib/cdp.mjs';
import { remote, local } from '../lib/pi.mjs';

const focusedTile = () => kioskEval("document.querySelector('.app-tile.is-focused')?.dataset.app || (document.querySelector('.hub-card.is-focused') ? 'hub' : null)");
const fg = () => kioskEval('window.__apps.current()');

test.describe('home screen', () => {
  test('shows name, clock, network, access code and QR', async () => {
    const info = await kioskEval(`JSON.stringify({
      name: document.querySelector('.identity .t-title')?.textContent,
      clock: document.querySelector('.t-clock')?.textContent,
      code: document.querySelector('.hub-code')?.textContent,
      qr: !!document.querySelector('.hub-qr svg'),
      offline: !!document.querySelector('.network.is-offline'),
      tiles: [...document.querySelectorAll('.app-tile')].map((e) => e.dataset.app),
    })`).then(JSON.parse);
    const dev = (await local.get('/device')).json;
    expect(info.name).toBe(dev.name);
    expect(info.clock).toMatch(/\d{1,2}:\d{2}/);
    expect(info.code.replace(/\D/g, '')).toBe(dev.code);
    expect(info.qr).toBe(true);
    expect(info.offline).toBe(false);
    expect(info.tiles).toEqual(['tvbrowse', 'screenshare', 'next']);
  });

  test('arrow keys move the focus between tiles and the hub card', async () => {
    expect(await focusedTile()).toBe('tvbrowse');
    await press('right');
    await expect.poll(focusedTile).toBe('screenshare');
    await press('right');
    await expect.poll(focusedTile).toBe('next');
    await press('left');
    await press('left');
    await expect.poll(focusedTile).toBe('tvbrowse');
    await press('up');
    await expect.poll(focusedTile).toBe('hub');
  });

  test('OK on "YouTube" opens the YouTube TV app, Home returns', async () => {
    await press('ok');
    await expect.poll(fg, { timeout: 15000 }).toBe('tvbrowse');
    expect(await kioskEval("!document.querySelector('#tvbrowse').classList.contains('app-hidden')")).toBe(true);
    await remote('home');
    await expect.poll(fg).toBe('home');
  });

  test('OK on "Screen share" opens the screen-share app, Back returns', async () => {
    await press('right');
    await press('ok');
    await expect.poll(fg).toBe('screenshare');
    await press('back');
    await expect.poll(fg).toBe('home');
  });

  test('OK on "Next" changes the background', async () => {
    // Photos are CSS background-images on .bg-layer, videos an iframe in .bg-video.
    const sig = "(() => { const b = document.querySelector('#bg'); return [...b.querySelectorAll('.bg-layer')].map((e) => e.style.backgroundImage).join('|') + '|' + [...b.querySelectorAll('iframe')].map((e) => e.src).join('|'); })()";
    const before = await kioskEval(sig);
    await press('right');
    await press('right');
    await press('ok');
    await expect.poll(() => kioskEval(sig), { timeout: 30000, message: 'background did not change' }).not.toBe(before);
  });
});

test.describe('app switcher (notch)', () => {
  test('opens, moves, launches the RaspiCast player and closes', async () => {
    await remote('apps');
    await waitKiosk('window.__apps.notch.isOpen()');
    const nf = () => kioskEval("document.querySelector('.notch-tile.is-focus')?.dataset.id");
    expect(await nf()).toBe('home');
    await press('right');
    await expect.poll(nf).toBe('tvbrowse');
    await press('right');
    await expect.poll(nf).toBe('youtube');
    await press('ok');
    await expect.poll(fg).toBe('youtube');
    expect(await kioskEval('window.__apps.notch.isOpen()')).toBe(false);
  });

  test('Down closes it without switching', async () => {
    await remote('apps');
    await waitKiosk('window.__apps.notch.isOpen()');
    await press('right');
    await press('down');
    await waitKiosk('!window.__apps.notch.isOpen()');
    expect(await fg()).toBe('home');
  });
});

test.describe('colour keys', () => {
  test('red opens the RaspiCast player, Back returns home', async () => {
    await press('red');
    await expect.poll(fg).toBe('youtube');
    await press('back');
    await expect.poll(fg).toBe('home');
  });

  test('blue opens screen share', async () => {
    await press('blue');
    await expect.poll(fg).toBe('screenshare');
  });

  test('yellow opens the log-tag overlay, Back closes it without tagging', async () => {
    await press('yellow');
    await waitKiosk("!!document.querySelector('.logtag.show')");
    await press('back');
    await waitKiosk("!document.querySelector('.logtag.show')");
    expect(await fg()).toBe('home');
  });

  test('green starts voice input when a microphone is present', async () => {
    const v = (await local.get('/api/voice')).json;
    test.skip(!v.available || !v.mic, 'no microphone / speech engine on this device');
    await press('green');
    await waitKiosk("!!document.querySelector('.voice.show')");
    await press('back');
    await waitKiosk("!document.querySelector('.voice.show')", { timeoutMs: 15000 });
  });
});
