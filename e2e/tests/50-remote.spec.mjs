// External remotes: the phone web remote (/remote) and the Roku ECP emulation
// (universal remote apps). Both must drive the TV exactly like the TV remote.
import { test, expect } from '../lib/fixtures.mjs';
import { kioskEval, waitKiosk } from '../lib/cdp.mjs';
import { accessCode, local } from '../lib/pi.mjs';
import { urls } from '../lib/config.mjs';

const fg = () => kioskEval('window.__apps.current()');
const focusedTile = () => kioskEval("document.querySelector('.app-tile.is-focused')?.dataset.app || (document.querySelector('.hub-card.is-focused') ? 'hub' : null)");
const panelTitle = () => kioskEval("[...document.querySelectorAll('.panel.show')].pop()?.querySelector('h1')?.textContent || null");

test.describe('web remote (/remote)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${urls.lan()}/remote?code=${await accessCode()}`);
    await expect(page.locator('[data-btn="ok"]')).toBeVisible();
  });

  test('D-pad moves the focus on the TV', async ({ page }) => {
    await page.locator('[data-btn="right"]').click();
    await expect.poll(focusedTile).toBe('screenshare');
    await page.locator('[data-btn="left"]').click();
    await expect.poll(focusedTile).toBe('tvbrowse');
    await page.locator('[data-btn="up"]').click();
    await expect.poll(focusedTile).toBe('hub');
  });

  test('OK opens settings, Back closes them', async ({ page }) => {
    await page.locator('[data-btn="up"]').click();
    await expect.poll(focusedTile).toBe('hub');
    await page.locator('[data-btn="ok"]').click();
    await expect.poll(panelTitle).toBe('Settings');
    await page.locator('[data-btn="back"]').click();
    await expect.poll(panelTitle).toBe(null);
  });

  test('launch buttons open YouTube TV and screen share, Home returns', async ({ page }) => {
    await page.locator('[data-launch="tvbrowse"]').click();
    await expect.poll(fg, { timeout: 15000 }).toBe('tvbrowse');
    await page.locator('[data-btn="home"]').click();
    await expect.poll(fg).toBe('home');
    await page.locator('[data-launch="screenshare"]').click();
    await expect.poll(fg).toBe('screenshare');
    await page.locator('[data-btn="home"]').click();
    await expect.poll(fg).toBe('home');
  });

  test('Apps opens the app switcher', async ({ page }) => {
    await page.locator('[data-btn="apps"]').click();
    await waitKiosk('window.__apps.notch.isOpen()');
    await page.locator('[data-btn="back"]').click();
    await waitKiosk('!window.__apps.notch.isOpen()');
  });

  test('typing reaches the TV keyboard (rename screen, not saved)', async ({ page }) => {
    const name = (await local.get('/device')).json.name;
    // Settings › Cast name via the remote
    await page.locator('[data-btn="up"]').click();
    await page.locator('[data-btn="ok"]').click();
    await expect.poll(panelTitle).toBe('Settings');
    for (let i = 0; i < 16 && (await kioskEval("[...document.querySelectorAll('.panel.show')].pop()?.querySelector('.is-focused .label')?.textContent")) !== 'Cast name'; i++) {
      await page.locator('[data-btn="down"]').click();
    }
    await page.locator('[data-btn="ok"]').click();
    await expect.poll(panelTitle).toBe('Cast name');
    const field = "[...document.querySelectorAll('.panel.show')].pop()?.querySelector('.kb-field')?.textContent || ''";
    await page.locator('#type').pressSequentially('xyz', { delay: 80 });
    await expect.poll(() => kioskEval(field)).toContain('xyz');
    await page.locator('[data-btn="back"]').click();
    await expect.poll(panelTitle).toBe('Settings');
    expect((await local.get('/device')).json.name).toBe(name); // not saved
  });
});

test.describe('Roku ECP (universal remote apps)', () => {
  const ecp = (path) => fetch(`${urls.ecp()}${path}`, { method: 'POST' });

  test('keypress moves the focus, launch opens apps, Home returns', async () => {
    await ecp('/keypress/Right');
    await expect.poll(focusedTile).toBe('screenshare');
    await ecp('/keypress/Left');
    await expect.poll(focusedTile).toBe('tvbrowse');
    await ecp('/launch/1');
    await expect.poll(fg, { timeout: 15000 }).toBe('tvbrowse');
    const active = await (await fetch(`${urls.ecp()}/query/active-app`)).text();
    expect(active).toContain('<active-app>'); // RaspiCast reports itself as the active app
    await ecp('/keypress/Home');
    await expect.poll(fg).toBe('home');
    await ecp('/launch/2');
    await expect.poll(fg).toBe('screenshare');
  });

  test('Select opens settings from the hub card, Back closes', async () => {
    await ecp('/keypress/Up');
    await expect.poll(focusedTile).toBe('hub');
    await ecp('/keypress/Select');
    await expect.poll(panelTitle).toBe('Settings');
    await ecp('/keypress/Back');
    await expect.poll(panelTitle).toBe(null);
  });
});
