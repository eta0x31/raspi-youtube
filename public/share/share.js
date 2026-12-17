// RaspiCast screen-share SENDER (runs in the Mac's browser). Captures the screen
// with getDisplayMedia and streams it to the TV over WebRTC. We are the offerer;
// the Pi kiosk answers. Signaling is non-trickle through the Node relay:
//   POST /share/offer {sdp}        -> relayed to the kiosk over SSE
//   GET  /share/answer?id=...      -> poll until the kiosk's answer appears
//
// IMPORTANT: getDisplayMedia needs a secure context. This page works over
// http://localhost (dev) or https:// (the Pi serves it over HTTPS with a
// self-signed cert). Over plain http://<lan-ip> index.html shows the certificate
// notice instead of the sender; the guard below covers browsers that can't share
// at all (phones).

const $ = (id) => document.getElementById(id);
const shareBtn = $('share');
const stopBtn = $('stop');
const statusEl = $('status');

let pc = null;
let stream = null;
let sessionId = null;
let pollTimer = null;
let controlTimer = null;
let mode = 'movie'; // 'movie' = max quality · 'pc' = low latency for mouse use

// Mode picker (chosen before casting).
const modesEl = $('modes');
if (modesEl) {
  modesEl.addEventListener('click', (e) => {
    const card = e.target.closest('.mode');
    if (!card) return;
    mode = card.dataset.mode;
    modesEl.querySelectorAll('.mode').forEach((m) => m.classList.toggle('sel', m === card));
  });
}

// Per-mode capture + encoder tuning. Movie keeps full resolution and lets the
// encoder trade framerate for sharpness; PC caps resolution, favours framerate and
// drops the jitter buffer so the pointer feels responsive.
const MODES = {
  movie: {
    constraints: { video: { frameRate: { ideal: 30 } }, audio: true },
    contentHint: 'detail',
    degradationPreference: 'maintain-resolution',
    maxBitrate: 12_000_000,
    maxFramerate: 30,
  },
  pc: {
    constraints: { video: { frameRate: { ideal: 60, max: 60 }, width: { max: 1920 }, height: { max: 1080 } }, audio: true },
    contentHint: 'motion',
    degradationPreference: 'maintain-framerate',
    maxBitrate: 6_000_000,
    maxFramerate: 60,
  },
};

function setStatus(text, kind = '') {
  statusEl.className = 'web-status' + (kind ? ' ' + kind : '');
  statusEl.innerHTML = kind === 'live' ? `<span class="dot"></span>${text}` : text;
}

// Capability guard: no screen capture on plain http (non-localhost; index.html
// shows the certificate notice then) nor in most mobile browsers.
if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
  shareBtn.disabled = true;
  if (window.isSecureContext) {
    setStatus('This browser can’t share its screen. Use Chrome, Edge, Firefox or Safari on a computer.', 'err');
  }
}

// Prefer H.264 so the Raspberry Pi can hardware-decode the stream.
function preferH264(transceiver) {
  try {
    const caps = RTCRtpSender.getCapabilities('video');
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
    setTimeout(done, 2500);
  });
}

async function start() {
  const cfg = MODES[mode] || MODES.movie;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(cfg.constraints);
  } catch (err) {
    setStatus('Cancelled or no access to the screen.', 'err');
    return;
  }

  // The user can stop sharing from the browser's own control — clean up then.
  const videoTrack = stream.getVideoTracks()[0];
  videoTrack.addEventListener('ended', () => stop());
  try { videoTrack.contentHint = cfg.contentHint; } catch {}

  pc = new RTCPeerConnection();
  stream.getTracks().forEach((t) => pc.addTrack(t, stream));
  pc.getTransceivers().forEach((t) => { if (t.sender?.track?.kind === 'video') preferH264(t); });

  // Apply the mode's encoder preferences (degradation + bitrate + framerate).
  try {
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
    if (sender) {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.degradationPreference = cfg.degradationPreference;
      params.encodings[0].maxBitrate = cfg.maxBitrate;
      params.encodings[0].maxFramerate = cfg.maxFramerate;
      await sender.setParameters(params);
    }
  } catch { /* best effort — not all browsers honour every field */ }

  pc.onconnectionstatechange = () => {
    const st = pc?.connectionState;
    if (st === 'connected') setStatus('Connected — your screen is on the TV.', 'live');
    else if (st === 'failed' || st === 'disconnected') setStatus('Connection lost.', 'err');
  };

  setStatus('Connecting…');
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitIceComplete(pc);

  let res;
  try {
    res = await fetch('/share/offer', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sdp: pc.localDescription, mode }),
    }).then((r) => r.json());
  } catch {
    setStatus('Receiver unreachable.', 'err');
    return stop();
  }
  if (!res?.ok) { setStatus('Receiver rejected the offer.', 'err'); return stop(); }
  sessionId = res.id;

  shareBtn.hidden = true;
  stopBtn.hidden = false;
  pollAnswer();
  pollControl();
}

// Honour the TV's flow control: when screen share is backgrounded on the TV we
// pause our tracks (black frames, near-zero bitrate) so the Pi's HW decoder is
// free for YouTube; when it's foregrounded again we resume — no re-share needed.
function pollControl() {
  clearTimeout(controlTimer);
  controlTimer = setTimeout(async () => {
    if (!sessionId || !stream) return;
    try {
      const r = await fetch('/share/control?id=' + encodeURIComponent(sessionId)).then((x) => x.json());
      if (r.ok && !r.stale && typeof r.flow === 'boolean') {
        stream.getTracks().forEach((t) => { t.enabled = r.flow; });
        if (!r.flow && !statusEl.classList.contains('err')) {
          setStatus('Paused (the TV is showing something else)…');
        } else if (r.flow && pc?.connectionState === 'connected') {
          setStatus('Connected — your screen is on the TV.', 'live');
        }
      }
    } catch { /* keep polling */ }
    pollControl();
  }, 1000);
}

function pollAnswer() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!sessionId) return;
    try {
      const r = await fetch('/share/answer?id=' + encodeURIComponent(sessionId)).then((x) => x.json());
      if (r.stale) { setStatus('Session expired — please share again.', 'err'); return stop(); }
      if (r.answer) {
        await pc.setRemoteDescription(r.answer);
        return; // onconnectionstatechange reports the rest
      }
    } catch { /* keep polling */ }
    pollAnswer();
  }, 600);
}

async function stop() {
  clearTimeout(pollTimer);
  clearTimeout(controlTimer);
  sessionId = null;
  try { stream?.getTracks().forEach((t) => t.stop()); } catch {}
  stream = null;
  try { pc?.close(); } catch {}
  pc = null;
  shareBtn.hidden = false;
  stopBtn.hidden = true;
  if (!statusEl.classList.contains('err')) setStatus('');
  fetch('/share/stop', { method: 'POST', keepalive: true }).catch(() => {});
}

shareBtn.addEventListener('click', start);
stopBtn.addEventListener('click', stop);

// Show the device name if the status endpoint knows it.
fetch('/device').then((r) => r.json()).then((d) => {
  if (d?.name) $('target').textContent = d.name;
}).catch(() => {});
