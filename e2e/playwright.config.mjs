// RaspiCast E2E — runs from a dev machine against ONE real device, so strictly
// serial (one worker): every test drives the same TV.
import { defineConfig } from '@playwright/test';
import './lib/config.mjs'; // loads e2e/.env into process.env

export default defineConfig({
  testDir: './tests',
  testMatch: /.*\.spec\.mjs$/,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  globalSetup: './lib/global-setup.mjs',
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    ignoreHTTPSErrors: true, // the device's screen-share certificate is self-signed
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    viewport: { width: 412, height: 915 }, // the external pages are phone pages
    // Screen share: real LAN IPs in the WebRTC ICE candidates instead of mDNS
    // names — a dev machine behind a VPN often can't publish its mDNS name.
    launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] },
    // Optional: a signed system browser (e.g. "chrome") — on macOS the application
    // firewall silently drops incoming WebRTC packets to Playwright's own unsigned
    // headless shell, which breaks the screen-share tests.
    ...(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {}),
  },
});
