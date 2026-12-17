// E2E configuration. Values come from the environment or from e2e/.env (which is
// git-ignored — copy .env.example). Nothing personal lives in the repository.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const E2E_DIR = path.resolve(here, '..');

function loadDotEnv(file) {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (/^(['"]).*\1$/.test(val)) val = val.slice(1, -1);
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv(path.join(E2E_DIR, '.env'));

const env = (k, d = '') => (process.env[k] ?? d).trim();
const flag = (k, d = false) => {
  const v = env(k, d ? '1' : '0').toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
};

export const cfg = {
  host: env('PI_HOST'),
  ssh: {
    user: env('PI_SSH_USER', 'raspicast'),
    // Password auth via sshpass (optional — leave empty to use your SSH key/agent).
    password: env('PI_SSH_PASS'),
    // Extra ssh options, e.g. "-o BindInterface=en0" when a VPN hijacks the LAN route.
    extraOpts: env('PI_SSH_OPTS'),
  },
  // Local ports for the SSH tunnels (kiosk DevTools + the bridge as "localhost").
  localCdpPort: Number(env('E2E_LOCAL_CDP_PORT', '19222')),
  localBridgePort: Number(env('E2E_LOCAL_BRIDGE_PORT', '18099')),
  bridgePort: Number(env('PI_HTTP_PORT', '8099')),
  httpsPort: Number(env('PI_HTTPS_PORT', '8443')),
  dialPort: Number(env('PI_DIAL_PORT', '8098')),
  ecpPort: Number(env('PI_ECP_PORT', '8060')),
  // Expected sign-in state of the YouTube TV app on the device: signed-in |
  // signed-out | any. The suite reports the actual state either way; with a
  // concrete value it also fails when the device is in the other state (so a
  // "signed-out" run really covers the signed-out paths).
  tvAccount: env('E2E_TV_ACCOUNT', 'any'),
  // Allow tests that restart the receiver service (needs sudo on the Pi).
  allowRestart: flag('E2E_ALLOW_RESTART', false),
  sudoPassword: env('PI_SUDO_PASS') || env('PI_SSH_PASS'),
};

export function requireHost() {
  if (!cfg.host) {
    throw new Error('PI_HOST is not set — copy e2e/.env.example to e2e/.env and fill it in (see e2e/README.md).');
  }
}

export const urls = {
  lan: () => `http://${cfg.host}:${cfg.bridgePort}`,
  lanHttps: () => `https://${cfg.host}:${cfg.httpsPort}`,
  local: () => `http://127.0.0.1:${cfg.localBridgePort}`, // tunnel → counts as localhost on the Pi
  dial: () => `http://${cfg.host}:${cfg.dialPort}/ytcr/apps/YouTube`,
  ecp: () => `http://${cfg.host}:${cfg.ecpPort}`,
};
