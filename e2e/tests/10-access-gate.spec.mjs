// Access code: the phone pages and APIs need the 6-digit code from the TV; the
// code must never leak to the LAN. Uses the LAN address (a phone's view).
import { test, expect } from '../lib/fixtures.mjs';
import { lan, accessCode } from '../lib/pi.mjs';
import { urls } from '../lib/config.mjs';

const PROTECTED_API = ['/settings', '/api/wifi/status', '/api/system/stats', '/api/voice', '/api/update', '/logs'];

test.describe('access gate', () => {
  test('protected APIs answer 401 without the code', async () => {
    for (const p of PROTECTED_API) {
      const r = await lan.get(p);
      expect(r.status, p).toBe(401);
    }
  });

  test('/device does not leak the access code to the LAN', async () => {
    const r = await lan.get('/device');
    expect(r.status).toBe(200);
    expect(r.json.code).toBeUndefined();
  });

  test('wrong code shows the gate with an error', async ({ page }) => {
    await page.goto(`${urls.lan()}/remote?code=000000`);
    await expect(page.locator('#code')).toBeVisible();
    await expect(page.locator('#err')).toContainText(/wrong/i);
  });

  test('entering the code on the gate opens the page and sets the cookie', async ({ page, context }) => {
    const code = await accessCode();
    await page.goto(`${urls.lan()}/remote`);
    await expect(page.locator('#code')).toBeVisible();
    await expect(page.locator('#go')).toBeDisabled();
    await page.locator('#code').fill(code);
    await expect(page.locator('#go')).toBeEnabled();
    await page.locator('#go').click();
    await expect(page.locator('[data-btn="ok"]')).toBeVisible();
    const cookies = await context.cookies(urls.lan());
    expect(cookies.find((c) => c.name === 'rc_access')?.httpOnly).toBe(true);
    // The cookie now opens the APIs too.
    const r = await page.request.get(`${urls.lan()}/settings`);
    expect(r.status()).toBe(200);
  });

  test('hub page (/go via QR code) lists remote, screen share and settings', async ({ page }) => {
    const code = await accessCode();
    await page.goto(`${urls.lan()}/go?code=${code}`);
    await expect(page.locator('#t-remote')).toBeVisible();
    await expect(page.locator('#t-share')).toBeVisible();
    await expect(page.locator('#t-settings')).toBeVisible();
    const name = (await lan.get('/device')).json.name;
    await expect(page.locator('#title')).toHaveText(name);
  });
});
