// Shared test fixture: every test starts on the TV's home screen and leaves a
// marker in the device log; a failing test gets a screenshot of the TV attached.
import { test as base, expect } from '@playwright/test';
import { kioskScreenshot, waitKiosk } from './cdp.mjs';
import { logMarker, remote } from './pi.mjs';

export async function goHome() {
  await remote('home');
  await waitKiosk("window.__apps?.current() === 'home' && !document.querySelector('.panel.show') && !window.__apps.notch.isOpen()",
    { what: 'home screen without panels/notch', timeoutMs: 15000 });
}

export const test = base.extend({
  tv: [async ({}, use, testInfo) => {
    await logMarker(`START ${testInfo.titlePath.slice(1).join(' › ')}`);
    await goHome();
    await use(null);
    if (testInfo.status !== testInfo.expectedStatus) {
      const png = await kioskScreenshot().catch(() => null);
      if (png) await testInfo.attach('tv-screen.png', { body: png, contentType: 'image/png' });
    }
    await logMarker(`END ${testInfo.title} — ${testInfo.status}`);
  }, { auto: true }],
});

export { expect };
