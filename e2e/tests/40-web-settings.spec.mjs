// External settings page (/config on the phone): the TV's settings screens in the
// browser. Changes must be saved AND reach the TV live. Settings are restored.
import { test, expect } from '../lib/fixtures.mjs';
import { kioskEval } from '../lib/cdp.mjs';
import { accessCode, getSettings, restoreSettings, local } from '../lib/pi.mjs';
import { urls } from '../lib/config.mjs';

let snapshot;
test.beforeEach(async ({ page }) => {
  snapshot = await getSettings();
  await page.goto(`${urls.lan()}/config?code=${await accessCode()}`);
  await expect(page.locator('.panel.show h1').last()).toHaveText('Settings');
});
test.afterEach(async () => { await restoreSettings(snapshot); });

const top = (page) => page.locator('.panel.show').last();
const rowByLabel = (page, label) => top(page).locator('.ds-row', { has: page.locator('.label', { hasText: new RegExp(`^${label}$`) }) });

test.describe('web settings (/config)', () => {
  test('root screen lists every section with current values', async ({ page }) => {
    for (const label of ['Wi-Fi', 'Accent color', 'Background', 'Clock', 'Dimming', 'Player', 'Voice input', 'Cast name', 'Software update', 'About']) {
      await expect(rowByLabel(page, label), label).toBeVisible();
    }
    const s = await getSettings();
    await expect(rowByLabel(page, 'Clock').locator('.t-value')).toHaveText(s.clock24 ? '24-hour' : '12-hour');
  });

  test('Clock toggle is saved and the TV follows live', async ({ page }) => {
    const before = (await getSettings()).clock24;
    await rowByLabel(page, 'Clock').click();
    await expect(top(page).locator('h1')).toHaveText('Clock');
    await top(page).locator('.ds-toggle, .ds-row').first().click();
    await expect.poll(async () => (await getSettings()).clock24).toBe(!before);
    await expect.poll(() => kioskEval("/AM|PM/i.test(document.querySelector('.t-clock')?.textContent || '')")).toBe(before);
  });

  test('Accent color: picking a swatch is saved, applied on the page and on the TV', async ({ page }) => {
    const before = (await getSettings()).accent;
    await rowByLabel(page, 'Accent color').click();
    await top(page).locator('.swatch:not(.selected)').first().click();
    await expect.poll(async () => (await getSettings()).accent).not.toBe(before);
    const now = (await getSettings()).accent;
    await expect(page.locator('html')).toHaveAttribute('data-accent', now);
    await expect.poll(() => kioskEval('document.documentElement.dataset.accent')).toBe(now);
  });

  test('Player mode stepper switches the mode', async ({ page }) => {
    const before = (await getSettings()).playerMode;
    await rowByLabel(page, 'Player').click();
    await expect(top(page).locator('h1')).toHaveText('Player');
    const stepper = top(page).locator('.ds-stepper').first();
    await stepper.locator('.arrow').nth(before === 'native' ? 0 : 1).click();
    await expect.poll(async () => (await getSettings()).playerMode).toBe(before === 'native' ? 'embed' : 'native');
  });

  test('Background category picker saves the category', async ({ page }) => {
    const s = await getSettings();
    const field = s.bg.mode === 'photos' ? 'photoCategory' : 'videoCategory';
    await rowByLabel(page, 'Background').click();
    await rowByLabel(page, 'Category').click();
    await expect(top(page).locator('h1')).toHaveText('Category');
    // pick a row other than the current one
    const rows = top(page).locator('.ds-row');
    const n = await rows.count();
    for (let i = 0; i < n; i++) {
      await rows.nth(i).click();
      if ((await getSettings()).bg[field] !== s.bg[field]) break;
    }
    expect((await getSettings()).bg[field]).not.toBe(s.bg[field]);
  });

  test('About (deep link #about) shows version and live stats', async ({ page }) => {
    await page.goto('about:blank'); // a hash-only change would not reload the page
    await page.goto(`${urls.lan()}/config#about`);
    await expect(top(page).locator('h1')).toHaveText('About');
    const v = (await local.get('/api/version')).json.current;
    await expect(top(page)).toContainText(v);
  });

  test('browser Back walks the screen stack', async ({ page }) => {
    await rowByLabel(page, 'Clock').click();
    await expect(top(page).locator('h1')).toHaveText('Clock');
    await page.goBack();
    await expect(top(page).locator('h1')).toHaveText('Settings');
  });
});
