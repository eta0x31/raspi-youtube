// KioskCursor — keep the mouse pointer hidden on the TV.
//
// The page hides the pointer with `cursor:none`, but Chromium only applies a page
// cursor after it has RECEIVED a pointer event. pi-kiosk.sh nudges cage's virtual
// pointer (wlrctl) a few times at startup for exactly that — but when the kiosk
// page later RELOADS (idle auto-reload, renderer crash, …) the compositor shows
// the default arrow again and nothing nudges it any more. So: nudge again every
// time the TV page (re)connects. Same user as the kiosk (raspicast), so the cage
// Wayland socket is reachable. No-op where wlrctl/Wayland don't exist (Mac dev).

import { execFile } from 'node:child_process';
import fs from 'node:fs';

const NUDGE_AT_MS = [800, 2500, 6000]; // cover the page's CSS/iframes coming up

function waylandEnv() {
  if (process.platform !== 'linux') return null;
  const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  let sock;
  try { sock = fs.readdirSync(dir).find((f) => /^wayland-\d+$/.test(f)); } catch { return null; }
  return sock ? { ...process.env, XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: sock } : null;
}

function wlrctl(env, args) {
  return new Promise((resolve) => {
    execFile('wlrctl', args, { env, timeout: 3000 }, (err) => resolve(!err));
  });
}

export function hideKioskCursor(logger = console) {
  const env = waylandEnv();
  if (!env) return;
  for (const ms of NUDGE_AT_MS) {
    setTimeout(async () => {
      // Park in the bottom-right corner (wlroots clamps to the output): the
      // pointer event makes Chromium apply cursor:none, and even a visible
      // cursor image would only show its 1px hotspot there.
      await wlrctl(env, ['pointer', 'move', '10000', '10000']);
    }, ms);
  }
  logger.debug?.('[kiosk] pointer nudged to hide the cursor');
}
