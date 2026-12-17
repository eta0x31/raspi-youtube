// Screen Share app — receives the Mac's screen over WebRTC and shows it full
// screen on the TV. This is the kiosk (answerer) side; the Mac runs the sender
// page served at /share.
//
// Signaling is non-trickle and goes through the Node relay (src/ScreenShare.js):
//   manager SSE  { channel:'screenshare', kind:'offer', id, sdp }  -> dispatch()
//   here         POST /signal { kind:'answer', id, sdp:localDescription }
// On a LAN, host ICE candidates are enough, so we gather fully then send ONE SDP.
//
// H.264 is preferred on the receiving transceiver so the Pi's V4L2 hardware
// decoder engages (same reason YouTube is forced to H.264), keeping 1080p smooth.

/**
 * @param {object} ctx
 * @param {() => void} ctx.requestHome  Ask the manager to return to the home shell.
 */
import { qrSvg } from '../ui/qrcode.js';

export function createScreenshareApp(ctx = {}) {
  const requestHome = ctx.requestHome || (() => {});

  // Beacon diagnostics into the session log (same channel as the YouTube app's
  // log()). Lets the "tab audio never reaches the TV" / "screen share steals the
  // YouTube sound" bugs be investigated from the log after they happen.
  function log(msg) {
    const body = JSON.stringify({ msg: '[screenshare] ' + msg });
    try {
      if (!navigator.sendBeacon('/log', new Blob([body], { type: 'application/json' }))) throw 0;
    } catch {
      fetch('/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    }
  }

  // --- DOM: a video + a waiting/instructions card, inside the #share layer -----
  const root = document.getElementById('share');
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  // Start MUTED and only unmute while screen share is actually foregrounded (see
  // show()/suspend()). This is the fix for "screen share steals YouTube's audio":
  // a share that connected in the background (or after the TV switched back to
  // YouTube) kept its <video> playing with sound, because pausing the element
  // and the sender's ~1s flow-control poll (throttled hard when the Mac tab is in
  // the background) don't reliably silence a live MediaStream. Muting the element
  // locally guarantees no screen-share audio plays unless the TV is showing it.
  video.muted = true;
  video.className = 'share-video';

  const hint = document.createElement('div');
  hint.className = 'share-hint';
  hint.innerHTML = `
    <div class="share-card">
      <div class="share-title">Share your screen</div>
      <div class="share-body">
        <ol class="share-steps">
          <li>On your phone or PC, open:<br>
            <span class="share-url"></span>
            <span class="share-url share-url2"></span>
          </li>
          <li>or scan the QR code →</li>
          <li>then choose “Share screen”.</li>
        </ol>
        <div class="share-qr" aria-hidden="true"></div>
      </div>
      <div class="share-status">Waiting for a connection…</div>
    </div>`;
  root.append(hint, video);

  const urlEl = hint.querySelector('.share-url');
  const urlEl2 = hint.querySelector('.share-url2');
  const statusEl = hint.querySelector('.share-status');
  const qrEl = hint.querySelector('.share-qr');

  // The sender page needs a secure context for getDisplayMedia, but we point the
  // computer at the plain-HTTP page first: it explains the self-signed certificate
  // and then hands off to the HTTPS listener (Bridge's /share/open), instead of
  // dropping the user straight into the browser's security warning.
  const port = location.port ? `:${location.port}` : '';

  let pc = null;
  let currentId = null;
  let connected = false;
  let isForeground = false; // is the manager currently showing us? drives flow
  let shareIp = '';         // IP address, from /device
  let shareMdns = '';       // mDNS (.local) name, from /device
  let shareCode = '';       // 6-digit access code, so the sender auto-logs-in

  function link(host) {
    return host ? `http://${host}${port}/share${shareCode ? `?code=${shareCode}` : ''}` : '';
  }
  function setShareUrl() {
    const ipUrl = link(shareIp) || `http://${location.host}/share`;
    const mdnsUrl = link(shareMdns);
    // Show BOTH the IP and the mDNS URL (code stripped from the display text).
    urlEl.textContent = ipUrl.replace(/\?code=.*/, '');
    urlEl2.textContent = mdnsUrl ? mdnsUrl.replace(/\?code=.*/, '') : '';
    urlEl2.style.display = mdnsUrl ? '' : 'none';
    // QR encodes the IP URL (always resolvable on the LAN) with the code.
    try { qrEl.innerHTML = qrSvg(ipUrl, { eclName: 'M', margin: 1, dark: '#0c0c0e', light: '#ffffff' }); }
    catch { qrEl.textContent = ''; }
  }
  setShareUrl();

  function teardown(tellServer) {
    connected = false;
    if (pc) { try { pc.close(); } catch {} pc = null; }
    currentId = null;
    try { video.srcObject = null; } catch {}
    video.classList.remove('live');
    hint.classList.remove('hidden');
    statusEl.textContent = 'Waiting for a connection…';
    if (tellServer) fetch('/signal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'screenshare', kind: 'bye', id: currentId }), keepalive: true,
    }).catch(() => {});
  }

  // Prefer H.264 on the video transceiver so the Pi hardware-decodes it.
  function preferH264(transceiver) {
    try {
      const caps = RTCRtpReceiver.getCapabilities('video');
      if (!caps || !transceiver.setCodecPreferences) return;
      const h264 = caps.codecs.filter((c) => /h264/i.test(c.mimeType));
      const rest = caps.codecs.filter((c) => !/h264/i.test(c.mimeType));
      if (h264.length) transceiver.setCodecPreferences([...h264, ...rest]);
    } catch { /* best effort */ }
  }

  function waitIceComplete(peer) {
    if (peer.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { peer.removeEventListener('icegatheringstatechange', check); resolve(); };
      const check = () => { if (peer.iceGatheringState === 'complete') done(); };
      peer.addEventListener('icegatheringstatechange', check);
      // Safety net: don't hang forever if 'complete' never fires.
      setTimeout(done, 2500);
    });
  }

  async function handleOffer(msg) {
    // A fresh offer supersedes any previous session.
    if (pc) { try { pc.close(); } catch {} pc = null; }
    currentId = msg.id;
    pc = new RTCPeerConnection();

    pc.ontrack = (e) => {
      if (video.srcObject !== e.streams[0]) video.srcObject = e.streams[0];
      connected = true;
      video.classList.add('live');
      hint.classList.add('hidden');
      // Only make sound when the TV is actually showing screen share — otherwise a
      // background share would steal YouTube's audio (bug). Unmute happens in show().
      video.muted = !isForeground;
      const tracks = (e.streams[0]?.getTracks() || []).map((t) => t.kind);
      log('track ' + e.track.kind + ' (stream has: ' + tracks.join(',') + ') foreground=' + isForeground);
      video.play?.().catch((err) => log('video.play failed: ' + err.message));
      // Match the sender's flow to whether we're actually on screen (so a share
      // that connected in the background doesn't decode behind YouTube).
      signalFlow(isForeground);
    };
    pc.onconnectionstatechange = () => {
      const st = pc?.connectionState;
      if (st === 'failed' || st === 'disconnected' || st === 'closed') {
        if (connected) { teardown(false); requestHome(); }
      }
    };

    try {
      await pc.setRemoteDescription(msg.sdp);
      // Reorder codecs on the video transceiver(s) so H.264 wins (Pi HW decode).
      for (const t of pc.getTransceivers()) {
        if (t.receiver?.track?.kind === 'video' || /video/i.test(t.mid || '')) preferH264(t);
      }
      // Latency vs. smoothness: PC mode minimises the jitter buffer so the mouse
      // feels responsive; Movie mode allows a little buffering for smoother, higher
      // quality playback. `playoutDelayHint` is a Chromium low-latency lever.
      const delay = msg.mode === 'pc' ? 0 : 0.15;
      for (const r of pc.getReceivers()) {
        if (r.track?.kind === 'video' && 'playoutDelayHint' in r) r.playoutDelayHint = delay;
      }
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitIceComplete(pc);
      statusEl.textContent = 'Connecting…';
      await fetch('/signal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'screenshare', kind: 'answer', id: currentId, sdp: pc.localDescription }),
      });
    } catch (err) {
      statusEl.textContent = 'Connection failed';
      try { pc.close(); } catch {}
      pc = null;
    }
  }

  // --- app contract -----------------------------------------------------------
  function dispatch(msg) {
    if (msg.channel !== 'screenshare') return;
    if (msg.kind === 'offer') { handleOffer(msg); return; }
    if (msg.kind === 'stop') { teardown(false); requestHome(); return; }
  }

  // Tell the sender whether to keep streaming. When backgrounded we ask it to stop
  // (track.enabled=false → black frames), so the Pi's single HW decoder is free for
  // YouTube — it can't decode screen share + YouTube at once. PC stays alive, so
  // foregrounding resumes the desktop within a poll (~1s) without re-sharing.
  function signalFlow(on) {
    if (!currentId) return;
    fetch('/signal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'screenshare', kind: 'flow', id: currentId, on }),
      keepalive: true,
    }).catch(() => {});
  }

  function show() {
    isForeground = true;
    root.classList.remove('app-hidden');
    setShareUrl();
    if (!connected) hint.classList.remove('hidden');
    if (connected) { video.muted = false; video.play?.().catch(() => {}); signalFlow(true); }
  }

  function suspend() {
    // Keep the peer connection alive so resume is instant; pause + MUTE + hide +
    // ask the sender to stop sending (frees the Pi decoder for YouTube). Muting the
    // element locally is what actually stops screen-share audio from bleeding over
    // YouTube — the sender's flow poll is too slow/unreliable to rely on for audio.
    isForeground = false;
    video.muted = true;
    try { video.pause(); } catch {}
    root.classList.add('app-hidden');
    signalFlow(false);
  }

  function resume() { show(); }

  function stop() { teardown(true); requestHome(); }

  function handleKey(e) {
    const k = e.key;
    if (['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'Cancel', 'Close', 'Exit', 'Back'].includes(k)) {
      requestHome();
      return true;
    }
    return false;
  }

  function setDevice(info) {
    if (!info) return;
    if (info.ip) shareIp = info.ip;
    if (typeof info.mdns === 'string') shareMdns = info.mdns;
    if (typeof info.code === 'string') shareCode = info.code;
    setShareUrl();
  }

  // Start hidden; the manager reveals it on foreground.
  root.classList.add('app-hidden');

  return {
    id: 'screenshare',
    name: 'Screen share',
    icon: 'cast',
    el: root,
    show,
    suspend,
    resume,
    stop,
    handleKey,
    dispatch,
    setDevice,
    isCasting: () => connected,
  };
}
