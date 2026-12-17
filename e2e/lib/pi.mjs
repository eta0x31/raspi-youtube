// HTTP helpers for the device. `local` goes through the SSH tunnel and therefore
// counts as localhost on the Pi (no access code needed, /device includes the code);
// `lan` is what a phone on the network sees.
import { urls, cfg } from './config.mjs';

async function req(base, method, path, body, headers = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, headers: r.headers, text, json };
}

export const local = {
  get: (p) => req(urls.local(), 'GET', p),
  post: (p, b = {}) => req(urls.local(), 'POST', p, b),
};
export const lan = {
  get: (p, headers) => req(urls.lan(), 'GET', p, undefined, headers),
  post: (p, b = {}, headers) => req(urls.lan(), 'POST', p, b, headers),
};

export async function accessCode() {
  const r = await local.get('/device');
  if (!r.json?.code) throw new Error('could not read the access code from /device (tunnel down?)');
  return r.json.code;
}

export async function getSettings() {
  const r = await local.get('/settings');
  if (r.status !== 200) throw new Error(`GET /settings → ${r.status}`);
  return r.json;
}

/** POST /settings replaces the whole object → always merge into the current one. */
export async function patchSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  const r = await local.post('/settings', next);
  if (r.status !== 200) throw new Error(`POST /settings → ${r.status}`);
  return r.json;
}

export async function restoreSettings(snapshot) {
  if (!snapshot) return;
  await local.post('/settings', snapshot);
}

/** Marker in the device log, so a failing test is easy to find in the journal. */
export async function logMarker(msg) {
  try { await local.post('/log', { msg: `[e2e] ${msg}`.slice(0, 590) }); } catch { /* best effort */ }
}

/** Remote button through the real remote path (POST /api/remote). */
export async function remote(button) {
  const r = await local.post('/api/remote', typeof button === 'string' ? { button } : button);
  if (!r.json?.ok) throw new Error(`/api/remote ${JSON.stringify(button)} failed: ${r.text}`);
}

export async function dialState() {
  const xml = await (await fetch(urls.dial())).text();
  return (xml.match(/<state>([^<]*)<\/state>/) || [])[1] || '?';
}

export { cfg };
