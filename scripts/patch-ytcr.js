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
                // The app itself (start()/stop()/state): src/receiver.js switches the
                // library's Lounge off while the YouTube TV app handles phones (DIAL
                // discovery keeps running — the DIAL server is separate).
                player.__rcYoutubeApp = this;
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

// --- DIAL launch hook (Settings › Player = "YouTube TV only") ----------------
// A phone that taps "RaspiCast" in its Cast menu DIAL-launches the YouTube app
// with a `pairingCode`; the library registers that code for ITS OWN Lounge screen.
// The hook lets our Player (`__rcDialLaunch`, set in src/receiver.js) register it
// for the YouTube TV app (leanback) in the kiosk instead — the phone then talks to
// leanback directly, exactly like with a real smart TV. The hook returns false
// (→ the library's normal path) when that mode is off or the registration fails.
const LAUNCH_START = '/*__RC_LAUNCH_HOOK_START__*/';
const LAUNCH_END = '/*__RC_LAUNCH_HOOK_END__*/';
const LAUNCH_ANCHOR = 'const theme = (Array.isArray(themeData) ? themeData[0] : themeData);';
const LAUNCH_HOOK = `
        ${LAUNCH_START}
        try {
            const __rc_lp = __classPrivateFieldGet(this, _YouTubeApp_player, "f");
            if (pairingCode && __rc_lp && typeof __rc_lp.__rcDialLaunch === 'function' && await __rc_lp.__rcDialLaunch(pairingCode, theme)) {
                return this.pid;
            }
        } catch (__rc_le) { __classPrivateFieldGet(this, _YouTubeApp_logger, "f").warn('[raspicast] DIAL launch hook failed:', __rc_le); }
        ${LAUNCH_END}`;

function patchLaunch(src) {
  const prev = src.indexOf(LAUNCH_START);
  if (prev !== -1) {
    const end = src.indexOf(LAUNCH_END, prev);
    if (end !== -1) {
      const lineStart = src.lastIndexOf('\n', prev) + 1;
      src = src.slice(0, lineStart) + src.slice(end + LAUNCH_END.length + 1);
    }
  }
  const at = src.indexOf(LAUNCH_ANCHOR);
  if (at === -1) {
    console.warn('[patch-ytcr] DIAL launch anchor not found — library layout changed? DIAL → YouTube TV not installed.');
    return src;
  }
  const insertAt = at + LAUNCH_ANCHOR.length;
  console.log('[patch-ytcr] patched: DIAL launch hook installed (pairing → YouTube TV in native mode).');
  return src.slice(0, insertAt) + LAUNCH_HOOK + src.slice(insertAt);
}

// --- Session: stop the endless lounge-token refresh loop ----------------------
// yt-cast-receiver 2.1.0: when begin() fails (YouTube returns no session —
// "Received messages for establishing session: []"), end() tries to send
// `loungeScreenDisconnected` for a session that never existed. That send fails
// (no SID/gsessionid) → the task's onError calls #refreshLoungeToken(), which
// overwrites the STOPPING status with 'refreshing' → begin() fails again → end()
// → … forever: a new lounge token every ~30 ms, ~350 log lines/s and ~half a CPU
// core, from boot on. On the TV's USB port that extra load browned the Pi out.
// Three surgical fixes (each idempotent via its marker):
//   1. end() only sends the disconnect when the bind params can address a
//      session, and never waits longer than 5 s for it;
//   2. #refreshLoungeToken() does nothing while the session is stopping/stopped;
//   3. the refresh's `finally` tolerates a missing old RPC connection.
const SESSION_TARGET = path.join(
  __dirname, '..', 'node_modules', 'yt-cast-receiver', 'dist', 'lib', 'app', 'Session.js'
);
const SESSION_FIXES = [
  {
    name: 'end() skips the disconnect message without a session',
    marker: '/*__RC_END_FIX_v1__*/',
    find: '                await this.sendMessage(new Message.LoungeScreenDisconnected());\n',
    replace: `                /*__RC_END_FIX_v1__*/
                let __rc_canSend = true;
                try { __classPrivateFieldGet(this, _Session_bindParams, "f").toQueryString('sendMessage', null); } catch (__rc_e) { __rc_canSend = false; }
                if (__rc_canSend) {
                    await Promise.race([
                        this.sendMessage(new Message.LoungeScreenDisconnected()),
                        new Promise((__rc_r) => setTimeout(__rc_r, 5000))
                    ]);
                }
`,
  },
  {
    name: 'no lounge-token refresh while stopping/stopped',
    marker: '/*__RC_REFRESH_GUARD_v1__*/',
    find: `_Session_refreshLoungeToken = async function _Session_refreshLoungeToken() {
    __classPrivateFieldSet(this, _Session_status, 'refreshing', "f");`,
    replace: `_Session_refreshLoungeToken = async function _Session_refreshLoungeToken() {
    /*__RC_REFRESH_GUARD_v1__*/
    const __rc_status = __classPrivateFieldGet(this, _Session_status, "f");
    if (__rc_status === STATUSES.STOPPING || __rc_status === STATUSES.STOPPED) {
        __classPrivateFieldGet(this, _Session_logger, "f").debug(\`[yt-cast-receiver] (\${__classPrivateFieldGet(this, _Session_client, "f").name}) Not refreshing lounge token — session is \${__rc_status}.\`);
        return;
    }
    __classPrivateFieldSet(this, _Session_status, 'refreshing', "f");`,
  },
  {
    name: 'refresh tolerates a missing old RPC connection',
    marker: '/*__RC_OLDRPC_FIX_v1__*/',
    find: `        oldRPC.removeAllListeners();
        oldRPC.close();`,
    replace: `        /*__RC_OLDRPC_FIX_v1__*/
        oldRPC?.removeAllListeners();
        oldRPC?.close();`,
  },
];

// --- Screen id secret (YouTube, since December 2026) ---------------------------
// YouTube now rejects every Lounge bind request for a screen without its secret:
// `403 Invalid or missing screen id secret` (the library parses that HTML as "no
// messages" → "Failed to start YouTubeApp"). Like YouTube's own TV client:
//   - generate_screen_id?enable_screen_id_secret_generation=true returns JSON
//     {screenId, screenIdSecret} instead of a plain id;
//   - each bind request (init, rpc, send) and get_pairing_code carries
//     screenIdSecret=<secret>&enforce_screen_id_secret_validation=true.
// The secret lives on BindParams (`screenIdSecret`, untouched by reset()) and is
// stored with the screen id in the MDX context. A stored id WITHOUT a secret is
// discarded, so a fresh id + secret is generated (phones paired with the old
// RaspiCast Lounge screen have to pick "RaspiCast" in the Cast menu once more).
const BIND_SECRET_FIXES = [
  {
    name: 'bind requests carry the screen id secret',
    marker: '/*__RC_SECRET_QS_v1__*/',
    find: "        return params ? queryString.stringify(params) : '';",
    replace: `        /*__RC_SECRET_QS_v1__*/
        if (params && this.screenIdSecret) {
            params.screenIdSecret = this.screenIdSecret;
            params.enforce_screen_id_secret_validation = 'true';
        }
        return params ? queryString.stringify(params) : '';`,
  },
];
const PAIRING_TARGET = path.join(
  __dirname, '..', 'node_modules', 'yt-cast-receiver', 'dist', 'lib', 'app', 'PairingCodeRequestService.js'
);
const PAIRING_SECRET_FIXES = [
  {
    name: 'pairing-code requests carry the screen id secret',
    marker: '/*__RC_SECRET_PAIR_v1__*/',
    find: `        'device_id': __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").id
    });`,
    replace: `        'device_id': __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").id
    });
    /*__RC_SECRET_PAIR_v1__*/
    if (__classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").screenIdSecret) {
        params.set('screenIdSecret', __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").screenIdSecret);
        params.set('enforce_screen_id_secret_validation', 'true');
    }`,
  },
];
SESSION_FIXES.push(
  {
    name: 'screen ids are generated with a secret',
    marker: '/*__RC_SECRET_GEN_v1__*/',
    find: '    const url = URLS.GENERATE_SCREEN_ID;',
    replace: "    /*__RC_SECRET_GEN_v1__*/\n    const url = `${URLS.GENERATE_SCREEN_ID}?enable_screen_id_secret_generation=true`;",
  },
  {
    name: 'the secret is read from the generated screen id',
    marker: '/*__RC_SECRET_PARSE_v1__*/',
    find: '        const screenId = await response.text();\n',
    replace: `        /*__RC_SECRET_PARSE_v1__*/
        const __rc_raw = await response.text();
        let screenId = __rc_raw.trim();
        let __rc_json = null;
        try { __rc_json = JSON.parse(__rc_raw); } catch (__rc_e) { /* old plain-text answer */ }
        if (__rc_json && typeof __rc_json.screenId === 'string') {
            screenId = __rc_json.screenId;
            __classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret = __rc_json.screenIdSecret || undefined;
        }
        else {
            delete __classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret;
        }
`,
  },
  {
    name: 'a stored screen id is only reused with its secret',
    marker: '/*__RC_SECRET_STORED_v1__*/',
    find: `            if (storedMdxContext?.screenId) {
                __classPrivateFieldGet(this, _Session_screen, "f").id = storedMdxContext.screenId;`,
    replace: `            /*__RC_SECRET_STORED_v1__*/
            if (storedMdxContext?.screenId && !storedMdxContext.screenIdSecret) {
                __classPrivateFieldGet(this, _Session_logger, "f").info(\`[yt-cast-receiver] (\${__classPrivateFieldGet(this, _Session_client, "f").name}) Stored screen ID has no secret — generating a new one.\`);
            }
            if (storedMdxContext?.screenId && storedMdxContext.screenIdSecret) {
                __classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret = storedMdxContext.screenIdSecret;
                __classPrivateFieldGet(this, _Session_screen, "f").id = storedMdxContext.screenId;`,
  },
  {
    // Since 2026-12-17 register_pairing_code (DIAL launch from a phone) is
    // rejected without the secret as well: 403 "Invalid or missing screen id secret".
    name: 'DIAL pairing-code registration carries the screen id secret',
    marker: '/*__RC_SECRET_REGPAIR_v1__*/',
    find: `            'device_id': __classPrivateFieldGet(this, _Session_bindParams, "f").id
        });
        const url = URLS.REGISTER_PAIRING_CODE;`,
    replace: `            'device_id': __classPrivateFieldGet(this, _Session_bindParams, "f").id
        });
        /*__RC_SECRET_REGPAIR_v1__*/
        if (__classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret) {
            params.set('screenIdSecret', __classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret);
            params.set('enforce_screen_id_secret_validation', 'true');
        }
        const url = URLS.REGISTER_PAIRING_CODE;`,
  },
  {
    name: 'the secret is stored with the screen id',
    marker: '/*__RC_SECRET_SAVE_v1__*/',
    find: '        screenId: __classPrivateFieldGet(this, _Session_screen, "f").id\n',
    replace: `        screenId: __classPrivateFieldGet(this, _Session_screen, "f").id,
        /*__RC_SECRET_SAVE_v1__*/
        screenIdSecret: __classPrivateFieldGet(this, _Session_bindParams, "f").screenIdSecret
`,
  },
);

// --- DIAL app state while the YouTube TV app serves phones ----------------------
// peer-dial reports YouTubeApp.state as the DIAL app state. In "YouTube TV only"
// mode src/receiver.js stops the library's Lounge (no duplicate "RaspiCast"), so
// DIAL said <state>stopped</state> even though the YouTube TV app is running. The
// phone then pairs and starts the video but never leaves its "connecting" state
// (no remote controls) and keeps re-launching. With `__rcDialRunning` set by the
// receiver, DIAL reports "running" like a real TV.
const DIAL_TARGET = path.join(
  __dirname, '..', 'node_modules', 'yt-cast-receiver', 'dist', 'lib', 'dial', 'DialServer.js'
);
const DIAL_STATE_FIXES = [
  {
    name: 'DIAL reports "running" while the YouTube TV app serves phones',
    marker: '/*__RC_DIAL_STATE_v1__*/',
    find: `        getApp: (appName) => {
            return apps[appName];
        },`,
    replace: `        getApp: (appName) => {
            /*__RC_DIAL_STATE_v1__*/
            const __rc_app = apps[appName];
            if (__rc_app && __rc_app.__rcDialRunning && __rc_app.state !== 'running') {
                return { state: 'running', pid: __rc_app.pid, allowStop: __rc_app.allowStop, additionalData: __rc_app.additionalData, namespaces: __rc_app.namespaces };
            }
            return __rc_app;
        },`,
  },
];

// --- Re-casting the same video ------------------------------------------------
// setPlaylist only started playback when the queue's current video CHANGED. After
// stopVideo (or the end of a video) that video is still "current", so casting it
// again from the phone did nothing until the user pressed play. Also start it
// when the player is stopped.
const YTAPP_FIXES = [
  {
    // After stopVideo the stopped video stayed "current" in the queue. A phone that
    // connected later was told it is nowPlaying, and YouTube's Lounge server merged
    // it into the phone's NEW playlist (updatePlaylist [new1, OLD, new2]) — "next"
    // then jumped to the old video. A real TV forgets the queue on stop; so do we
    // (the same clearing the library does for a playlist without listId).
    name: 'stopVideo from a phone clears the queue',
    marker: '/*__RC_STOP_CLEARS_QUEUE_v1__*/',
    find: `        case 'stopVideo': {
            if (!isSessionActive)
                return;
            await __classPrivateFieldGet(this, _YouTubeApp_player, "f").stop(AID);
            break;
        }`,
    replace: `        case 'stopVideo': {
            if (!isSessionActive)
                return;
            await __classPrivateFieldGet(this, _YouTubeApp_player, "f").stop(AID);
            /*__RC_STOP_CLEARS_QUEUE_v1__*/
            await __classPrivateFieldGet(this, _YouTubeApp_player, "f").queue.updateByMessage({ name: 'updatePlaylist', payload: {} });
            break;
        }`,
  },
  {
    name: 'setPlaylist plays the same video again when the player is stopped',
    marker: '/*__RC_RECAST_SAME_v1__*/',
    find: `            if (message.name === 'setPlaylist' && (stateBeforeSet.current?.id !== stateAfterSet.current?.id ||
                stateBeforeSet.current?.context?.index !== stateAfterSet.current?.context?.index)) {`,
    replace: `            if (message.name === 'setPlaylist' && (stateBeforeSet.current?.id !== stateAfterSet.current?.id ||
                stateBeforeSet.current?.context?.index !== stateAfterSet.current?.context?.index ||
                /*__RC_RECAST_SAME_v1__*/ (stateAfterSet.current && __classPrivateFieldGet(this, _YouTubeApp_player, "f").status === PLAYER_STATUSES.STOPPED))) {`,
  },
];

// Apply marker-guarded, exactly-once text replacements to one library file.
function patchFile(target, fixes, check) {
  const label = path.basename(target);
  if (!existsSync(target)) {
    console.warn(`[patch-ytcr] ${label} not found, skipping: ${target}`);
    return;
  }
  let src = readFileSync(target, 'utf8');
  if (check && !check.test(src)) {
    console.warn(`[patch-ytcr] ${label}: unexpected layout — library changed? Fixes not installed.`);
    return;
  }
  let changed = false;
  for (const fix of fixes) {
    if (src.includes(fix.marker)) continue;
    const count = src.split(fix.find).length - 1;
    if (count !== 1) {
      console.warn(`[patch-ytcr] ${label}: anchor for "${fix.name}" found ${count}× — library layout changed? Not applied.`);
      continue;
    }
    src = src.replace(fix.find, () => fix.replace);
    changed = true;
    console.log(`[patch-ytcr] patched ${label}: ${fix.name}.`);
  }
  if (changed) writeFileSync(target, src, 'utf8');
}

function patchSession() {
  patchFile(SESSION_TARGET, SESSION_FIXES, /^import \{[^}]*\bSTATUSES\b[^}]*\} from '\.\.\/Constants\.js';/m);
  patchFile(BIND_TARGET, BIND_SECRET_FIXES);
  patchFile(PAIRING_TARGET, PAIRING_SECRET_FIXES);
  patchFile(DIAL_TARGET, DIAL_STATE_FIXES);
  patchFile(TARGET, YTAPP_FIXES);
}

function main() {
  patchBindParams();
  patchSession();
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

  src = patchLaunch(src);
  writeFileSync(TARGET, src, 'utf8');
  console.log('[patch-ytcr] patched: setSubtitlesTrack → doSetSubtitles() + CC echo; reverse CC sync hook installed.');
}

main();
