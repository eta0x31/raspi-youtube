// Screen share from a phone/PC browser to the TV (WebRTC). The test browser's
// getDisplayMedia is replaced by an animated canvas, so it runs headless and the
// TV shows a moving test picture.
import { test, expect } from '../lib/fixtures.mjs';
import { kioskEval, waitKiosk } from '../lib/cdp.mjs';
import { accessCode, local } from '../lib/pi.mjs';
import { urls, cfg } from '../lib/config.mjs';

const FAKE_DISPLAY = (piHost) => {
  // The kiosk offers only an mDNS ICE candidate (<uuid>.local). Phones on the same
  // Wi-Fi resolve it; a dev machine behind a VPN often cannot. Put the device's IP
  // in its place, so the real media path is still tested end to end.
  const setRD = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function (desc) {
    if (desc?.sdp) desc = { type: desc.type, sdp: desc.sdp.replace(/[0-9a-f-]{36}\.local/g, piHost) };
    return setRD.call(this, desc);
  };
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas');
    c.width = 1280; c.height = 720;
    const g = c.getContext('2d');
    let f = 0;
    setInterval(() => {
      f++;
      g.fillStyle = `hsl(${(f * 3) % 360} 70% 45%)`;
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#fff';
      g.font = 'bold 96px sans-serif';
      g.fillText(`RaspiCast E2E ${f}`, 80, 380);
    }, 66);
    return c.captureStream(15);
  };
};

const shareVideo = `(() => { const v = document.querySelector('#share .share-video'); return v ? { w: v.videoWidth, t: v.currentTime, paused: v.paused } : null; })()`;

test.describe('screen share', () => {

  test('over plain HTTP the page explains the certificate step', async ({ page }) => {
    await page.goto(`${urls.lan()}/share?code=${await accessCode()}`);
    await expect(page.locator('#trust')).toBeVisible();
    await expect(page.locator('#open-share')).toBeVisible();
  });

  for (const mode of ['movie', 'pc']) {
    test(`HTTPS: share in "${mode}" mode shows the picture on the TV, Stop ends it`, async ({ page }) => {
      await page.addInitScript(FAKE_DISPLAY, cfg.host);
      await page.goto(`${urls.lanHttps()}/share?code=${await accessCode()}`);
      await expect(page.locator('#modes')).toBeVisible();
      await page.locator(`#modes .mode[data-mode="${mode}"]`).click();
      await expect(page.locator(`#modes .mode[data-mode="${mode}"]`)).toHaveClass(/sel/);
      await page.locator('#share').click();
      await expect(page.locator('#status')).toHaveClass(/live/, { timeout: 20000 });

      await expect.poll(() => kioskEval('window.__apps.current()')).toBe('screenshare');
      await expect.poll(async () => (await kioskEval(shareVideo))?.w || 0, { timeout: 20000, message: 'no video on the TV' }).toBeGreaterThan(0);
      const t1 = (await kioskEval(shareVideo)).t;
      await expect.poll(async () => (await kioskEval(shareVideo)).t, { message: 'TV picture is frozen' }).toBeGreaterThan(t1 + 0.5);
      expect((await local.get('/share/status')).json.active).toBe(true);

      await page.locator('#stop').click();
      await waitKiosk("window.__apps.current() !== 'screenshare' || !window.__apps.screenshare.isCasting()", { timeoutMs: 15000 });
      await expect.poll(async () => (await local.get('/share/status')).json.active).toBe(false);
    });
  }
});
