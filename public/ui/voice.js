// Voice overlay — what the TV shows while you speak (🟢 green on the remote).
//
// The receiver runs the recording and the speech recognition (src/Voice.js) and
// reports every step over SSE ({type:'voice', state, level, text, error}); this
// overlay only renders those states and maps the remote's keys to start / stop /
// cancel requests. The recognised text is handed to `onResult`, which decides
// where it goes (the field on screen, or a YouTube search — apps/manager.js).
//
// While open the overlay is modal: OK or 🟢 finishes the recording early, BACK
// cancels. It closes by itself after the result or an error.

import { icon } from './icons.js';

const OK_KEYS = new Set(['Enter', 'NumpadEnter', 'Select', 'Accept', ' ', 'Spacebar']);
const BACK_KEYS = new Set(['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'Cancel', 'Close', 'Exit', 'Back']);
const GREEN_KEYS = new Set(['ColorF1Green', 'Green', 'g', 'G']);
const RESULT_CLOSE_MS = 900;
const ERROR_CLOSE_MS = 3500;
const BARS = 5;
// Watchdog: the receiver reports every step; if it goes quiet (SSE dropped,
// receiver restarted) the overlay must not keep swallowing the remote's keys.
const STALE_LISTEN_MS = 20000;
const STALE_TRANSCRIBE_MS = 40000;

const post = (action) => fetch(`/api/voice/${action}`, { method: 'POST' }).then((r) => r.json()).catch(() => ({ ok: false }));

export function createVoice({ onOpen, onResult, onClose } = {}) {
  const root = document.createElement('div');
  root.className = 'voice';
  root.hidden = true;
  root.innerHTML = `
    <div class="voice-card" role="status" aria-live="polite">
      <div class="voice-mic"><span class="voice-ring"></span></div>
      <div class="voice-body">
        <div class="voice-title t-title"></div>
        <div class="voice-meter" aria-hidden="true">${'<i></i>'.repeat(BARS)}</div>
        <div class="voice-hint t-caption"></div>
      </div>
    </div>`;
  root.querySelector('.voice-mic').prepend(icon('mic'));
  document.body.appendChild(root);
  const titleEl = root.querySelector('.voice-title');
  const hintEl = root.querySelector('.voice-hint');
  const bars = [...root.querySelectorAll('.voice-meter i')];

  let state = 'closed'; // closed | starting | listening | transcribing | result | error
  let closeTimer = null;
  let pending = false; // a start request is in flight

  function render(mode, title, hint = '') {
    const opening = state === 'closed';
    state = mode;
    root.dataset.mode = mode;
    titleEl.textContent = title;
    hintEl.textContent = hint;
    // Always (re)show: a close() fades out for 250 ms before `hidden` is set, and a
    // reopen inside that window must not leave an invisible, key-swallowing overlay.
    clearTimeout(closeTimer);
    if (root.hidden) {
      root.hidden = false;
      void root.offsetWidth;
    }
    root.classList.add('show');
    if (opening) onOpen?.();
  }

  function setLevel(lv) {
    // A centred bar meter: the middle bar reacts most.
    bars.forEach((b, i) => {
      const w = 1 - Math.abs(i - (BARS - 1) / 2) / BARS;
      b.style.transform = `scaleY(${Math.max(0.15, Math.min(1, lv * w * 1.6))})`;
    });
    root.style.setProperty('--voice-level', String(lv));
  }

  function close() {
    clearTimeout(closeTimer);
    if (state === 'closed') return;
    const hadResult = state === 'result'; // text is about to be delivered
    state = 'closed';
    root.classList.remove('show');
    setTimeout(() => { if (state === 'closed') root.hidden = true; }, 250);
    setLevel(0);
    onClose?.({ hadResult });
  }

  function closeAfter(ms) {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(close, ms);
  }

  const listenHint = () => (document.documentElement.classList.contains('web')
    ? 'Speak now'
    : 'Speak now · OK to finish · BACK to cancel');

  /** SSE message {type:'voice'} from the receiver. */
  function dispatch(msg) {
    switch (msg.state) {
      case 'listening':
        if (state !== 'listening') render('listening', 'Listening…', listenHint());
        closeAfter(STALE_LISTEN_MS);
        if (typeof msg.level === 'number') setLevel(msg.level);
        if (msg.heard) root.classList.add('is-heard');
        return;
      case 'transcribing':
        setLevel(0);
        render('transcribing', 'Recognizing…', document.documentElement.classList.contains('web') ? '' : 'BACK to cancel');
        closeAfter(STALE_TRANSCRIBE_MS);
        return;
      case 'result':
        render('result', `“${msg.text}”`, '');
        closeAfter(RESULT_CLOSE_MS);
        // Deliver after the overlay is gone, so focus goes back to the target first.
        setTimeout(() => onResult?.(msg.text), RESULT_CLOSE_MS + 50);
        return;
      case 'error':
        render('error', msg.kind === 'nothing' ? 'Didn’t catch that' : 'Voice input unavailable', msg.error || '');
        closeAfter(ERROR_CLOSE_MS);
        return;
      case 'idle':
        close();
        return;
    }
  }

  /** 🟢 pressed outside the overlay: start listening. */
  async function start() {
    if (pending || state === 'listening' || state === 'transcribing') return;
    pending = true;
    root.classList.remove('is-heard');
    render('starting', 'Listening…', listenHint());
    closeAfter(STALE_LISTEN_MS);
    const r = await post('start');
    pending = false;
    // A failure arrives as an 'error' SSE too; this covers a page without SSE.
    if (!r.ok && state === 'starting') { render('error', 'Voice input unavailable', r.error || ''); closeAfter(ERROR_CLOSE_MS); }
  }

  // Modal while open: every key is consumed.
  function handleKey(e) {
    const k = e.key;
    if (state === 'listening' || state === 'starting') {
      if (OK_KEYS.has(k) || GREEN_KEYS.has(k)) post('stop');
      else if (BACK_KEYS.has(k)) { post('cancel'); close(); }
    } else if (state === 'transcribing') {
      if (BACK_KEYS.has(k)) { post('cancel'); close(); }
    } else if (state === 'error' && (OK_KEYS.has(k) || BACK_KEYS.has(k) || GREEN_KEYS.has(k))) {
      close();
      if (GREEN_KEYS.has(k)) start(); // try again right away
    }
    return true;
  }

  root.addEventListener('click', () => {
    if (state === 'listening') post('stop');
    else if (state === 'error') close();
  });

  return { start, dispatch, handleKey, close, isOpen: () => state !== 'closed', state: () => state };
}
