#!/usr/bin/env node
// Teach yt-cast-receiver to handle the YouTube app's `setSubtitlesTrack` command.
// The library has no caption support at all — it drops the command at
// `default: Not handled`. We inject a `case 'setSubtitlesTrack'` into its compiled
// message dispatcher that:
//   1. forwards the payload to our Player (BrowserPlayer.doSetSubtitles → browser
//      IFrame captions: empty languageCode = off, otherwise that language), and
//   2. echoes an `onSubtitlesTrackChanged` message back to the sender so the
//      YouTube app's CC button reflects the on/off state (otherwise the app never
//      learns captions are on and its CC toggle stays inert).
//
// Runs on `postinstall` and again from install.sh, so it survives the Pi's
// `npm install`. It REMOVES any previously-injected block and re-injects the
// current one, so updating this file actually takes effect on redeploy even when
// npm reports "up to date". Best-effort: if the library layout ever changes, it
// logs a warning instead of breaking the install.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.join(
  __dirname, '..', 'node_modules', 'yt-cast-receiver', 'dist', 'lib', 'app', 'YouTubeApp.js'
);
const BIND_TARGET = path.join(
  __dirname, '..', 'node_modules', 'yt-cast-receiver', 'dist', 'lib', 'app', 'BindParams.js'
);

const CASE = `        case 'setSubtitlesTrack': {
            const __rc_player = __classPrivateFieldGet(this, _YouTubeApp_player, "f");
            if (__rc_player && typeof __rc_player.doSetSubtitles === 'function') {
                try { await __rc_player.doSetSubtitles(payload); }
                catch (__rc_e) { __classPrivateFieldGet(this, _YouTubeApp_logger, "f").error('[raspicast] doSetSubtitles failed:', __rc_e); }
            }
            try { session.sendMessage(new Message(AID, 'onSubtitlesTrackChanged', payload || {})); }
            catch (__rc_e2) { __classPrivateFieldGet(this, _YouTubeApp_logger, "f").error('[raspicast] subtitles echo failed:', __rc_e2); }
            break;
        }
`;

// Reverse direction: when the on-TV CC button toggles captions, BrowserPlayer needs
// to push `onSubtitlesTrackChanged` to the active sender (phone) so its CC button
// reflects the change. yt-cast-receiver exposes no API for this, so we install a
// `__rcSendToSenders` hook on the Player instance that reaches the active Lounge
// session (captured via `this` in the app). AID `null` matches how the library sends
// its own unsolicited messages (e.g. the volume ack via notifyExternalStateChange).
const HOOK_ANCHOR = '__classPrivateFieldSet(this, _YouTubeApp_player, player, "f");';
const HOOK_START = '/*__RC_SUBS_HOOK_START__*/';
const HOOK_END = '/*__RC_SUBS_HOOK_END__*/';
const HOOK = `
        ${HOOK_START}
        try {
            if (player && typeof player === 'object') {
                player.__rcSendToSenders = (name, payload) => {
                    try {
                        const __rc_s = __classPrivateFieldGet(this, _YouTubeApp_activeSession, "f");
                        if (__rc_s) { __rc_s.sendMessage(new Message(null, name, payload || {})); }
                    } catch (__rc_he) {}
                };
            }
        } catch (__rc_he0) {}
        ${HOOK_END}`;

// --- Advertise a real Chromecast's Lounge identity (compatibility patch) -----
// Discovered during the cast-disconnect investigation (Nov 2026). yt-cast-receiver
// advertises an UNKNOWN receiver (`app=ytcr`, `capabilities=dsp,mic,dpa,ntb`,
// `clientName=TVHTML5`), which the YouTube cloud classifies as `clientName=unknown`.
// A real Chromecast advertises leanback: `app=lb-v4` + `clientName=TVHTML5_CAST`,
// richer capabilities and a clientVersion. We rewrite BindParams to advertise the
// SAME device info we read off a real Chromecast, so the YouTube app treats
// RaspiCast as a genuine cast device (cloud then reports us as `clientName=tvhtml5`).
// The matching `app=lb-v4` is set in src/receiver.js (screenApp). Verified to pair
// and play correctly. Set RC_IMPERSONATE=0 to disable (reverts to the stock identity).
//
// NOTE: this does NOT change the YouTube app's behaviour of playing a *newly-tapped*
// video on the phone instead of the cast. That turned out to be app-side behaviour
// that ALSO happens on a real Chromecast (tested with several phones) — not a
// receiver bug and not fixable from here. See memory: raspicast-cast-disconnect-debug.
const ID_START = '/*__RC_IDENTITY_START__*/';
const ID_END = '/*__RC_IDENTITY_END__*/';
const ID_ANCHOR = `        this.deviceInfo = {
            ...DEFAULT_DEVICE_INFO,
            brand: options.brand,
            model: options.model
        };`;
const ID_BLOCK = `
        ${ID_START}
        this.capabilities = 'dsp,dpa,ads,asw,apw,pas,dcn,dcp,drq,que,mus';
        this.deviceInfo = {
            ...this.deviceInfo,
            clientName: 'TVHTML5_CAST',
            clientVersion: '7.20190924',
            os: 'X11',
            osVersion: '',
            brand: 'Google Inc.',
            model: 'CHROMECAST/CHORIZO'
        };
        ${ID_END}`;

function patchBindParams() {
  if (!existsSync(BIND_TARGET)) {
    console.warn(`[patch-ytcr] BindParams not found, skipping identity patch: ${BIND_TARGET}`);
    return;
  }
  if (process.env.RC_IMPERSONATE === '0') {
    console.log('[patch-ytcr] RC_IMPERSONATE=0 — skipping Chromecast identity patch.');
    return;
  }
  let src = readFileSync(BIND_TARGET, 'utf8');
  // Strip any prior injected block (idempotent / update-safe).
  const prev = src.indexOf(ID_START);
  if (prev !== -1) {
    const end = src.indexOf(ID_END, prev);
    if (end !== -1) {
      const lineStart = src.lastIndexOf('\n', prev) + 1;
      src = src.slice(0, lineStart) + src.slice(end + ID_END.length + 1);
    }
  }
  const at = src.indexOf(ID_ANCHOR);
  if (at === -1) {
    console.warn('[patch-ytcr] BindParams deviceInfo anchor not found — library layout changed? Identity not patched.');
    return;
  }
  const insertAt = at + ID_ANCHOR.length;
  src = src.slice(0, insertAt) + ID_BLOCK + src.slice(insertAt);
  writeFileSync(BIND_TARGET, src, 'utf8');
  console.log('[patch-ytcr] patched: BindParams now advertises a Chromecast Lounge identity (set RC_IMPERSONATE=0 to disable).');
}

function main() {
  patchBindParams();
  if (!existsSync(TARGET)) {
    console.warn(`[patch-ytcr] target not found, skipping: ${TARGET}`);
    return;
  }
  let src = readFileSync(TARGET, 'utf8');

  // Anchor on the message switch's default branch (unique in the file).
  const anchor = "Not handled: '${name}'";
  const findDefaultLineStart = (s) => {
    const a = s.indexOf(anchor);
    if (a === -1) return -1;
    const d = s.lastIndexOf('default:', a);
    return s.lastIndexOf('\n', d) + 1;
  };

  let defLineStart = findDefaultLineStart(src);
  if (defLineStart === -1) {
    console.warn('[patch-ytcr] could not find dispatcher default branch — library layout changed? Not patching.');
    return;
  }

  // Our injected case always sits immediately before `default:`. Strip any prior
  // version so an updated CASE actually replaces it (idempotent & update-safe).
  const prevCaseIdx = src.lastIndexOf("case 'setSubtitlesTrack':", defLineStart);
  if (prevCaseIdx !== -1) {
    const caseLineStart = src.lastIndexOf('\n', prevCaseIdx) + 1;
    src = src.slice(0, caseLineStart) + src.slice(defLineStart);
    defLineStart = findDefaultLineStart(src);
  }

  src = src.slice(0, defLineStart) + CASE + src.slice(defLineStart);

  // --- inject the reverse-sync hook (idempotent via marker comments) ----------
  const prevHookStart = src.indexOf(HOOK_START);
  if (prevHookStart !== -1) {
    const prevHookEnd = src.indexOf(HOOK_END, prevHookStart);
    if (prevHookEnd !== -1) {
      // strip the whole marked block (incl. the leading newline/indent we added)
      const lineStart = src.lastIndexOf('\n', prevHookStart) + 1;
      src = src.slice(0, lineStart) + src.slice(prevHookEnd + HOOK_END.length + 1);
    }
  }
  const anchorIdx = src.indexOf(HOOK_ANCHOR);
  if (anchorIdx === -1) {
    console.warn('[patch-ytcr] CASE injected, but player-assignment anchor not found — reverse CC sync not installed.');
  } else {
    const insertAt = anchorIdx + HOOK_ANCHOR.length;
    src = src.slice(0, insertAt) + HOOK + src.slice(insertAt);
  }

  writeFileSync(TARGET, src, 'utf8');
  console.log('[patch-ytcr] patched: setSubtitlesTrack → doSetSubtitles() + CC echo; reverse CC sync hook installed.');
}

main();
