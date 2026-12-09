// Log tag — mark "the bug happened NOW" in the logs from the couch.
//
// Press 🟡 yellow on the remote (or Settings → About → Write log tag): a random
// two-digit number pops up; OK writes `########## LOG TAG #42 ##########` into the
// log at that moment (POST /api/system/tag), BACK cancels, 🟡 again rolls a new
// number. Later: "bug X happened at tag 42" → `grep "LOG TAG #42" logs/*.log`.
//
// Self-contained modal overlay (mounted on <body>), so it works over ANY screen —
// home, settings, a playing video, screen share. The host routes keys to
// handleKey() while isOpen(); the buttons are clickable for the web page.

const OK_KEYS = new Set(['Enter', 'NumpadEnter', 'Select', 'Accept', ' ', 'Spacebar']);
const BACK_KEYS = new Set(['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'Cancel', 'Close', 'Exit', 'Back']);
const YELLOW_KEYS = new Set(['ColorF2Yellow', 'Yellow', 'y', 'Y']);
const AUTO_CANCEL_MS = 30000;
const DONE_CLOSE_MS = 4000;

export function createLogTag({ onClose } = {}) {
  const root = document.createElement('div');
  root.className = 'logtag';
  root.hidden = true;
  root.innerHTML = `
    <div class="logtag-card" role="dialog" aria-label="Log tag">
      <div class="logtag-kicker t-caption">Log tag</div>
      <div class="logtag-code"></div>
      <div class="logtag-text t-body-regular"></div>
      <div class="logtag-actions">
        <button type="button" class="ds-button logtag-ok t-body" data-act="ok">Write to log</button>
        <button type="button" class="ds-button t-body" data-act="new">New number</button>
        <button type="button" class="ds-button t-body" data-act="cancel">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(root);
  const codeEl = root.querySelector('.logtag-code');
  const textEl = root.querySelector('.logtag-text');
  const actions = root.querySelector('.logtag-actions');

  let state = 'closed'; // closed | confirm | saving | done
  let code = '';
  let last = '';
  let timer = null;

  const roll = () => {
    do { code = String(10 + Math.floor(Math.random() * 90)); } while (code === last);
  };

  function show(text, mode) {
    codeEl.textContent = `#${code}`;
    textEl.textContent = text;
    root.dataset.mode = mode;
    actions.hidden = mode !== 'confirm';
  }

  function arm(ms, fn) {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  }

  function open() {
    roll();
    state = 'confirm';
    show(document.documentElement.classList.contains('web')
      ? 'Write this tag into the log now?'
      : 'Press OK to write this tag into the log now. BACK cancels · 🟡 new number.', 'confirm');
    root.hidden = false;
    void root.offsetWidth;
    root.classList.add('show');
    arm(AUTO_CANCEL_MS, close);
  }

  function close() {
    clearTimeout(timer);
    if (state === 'closed') return;
    state = 'closed';
    root.classList.remove('show');
    setTimeout(() => { if (state === 'closed') root.hidden = true; }, 250);
    onClose?.();
  }

  async function confirm() {
    if (state !== 'confirm') return;
    state = 'saving';
    show('Writing…', 'saving');
    try {
      const r = await fetch('/api/system/tag', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tag: code }),
      });
      const res = await r.json();
      if (!r.ok || !res.ok) throw new Error(res.error || `HTTP ${r.status}`);
      last = code;
      const t = new Date(res.at);
      const hhmmss = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
      state = 'done';
      show(res.persisted
        ? `Saved at ${hhmmss}. Mention tag #${code} when you report the bug.`
        : `Logged at ${hhmmss} — but saving logs to disk is OFF, so it is only in the live log.`, 'done');
    } catch (err) {
      state = 'done';
      show(`Could not write the tag (${err.message}).`, 'error');
    }
    arm(DONE_CLOSE_MS, close);
  }

  function reroll() {
    if (state !== 'confirm') return;
    roll();
    show(textEl.textContent, 'confirm');
    arm(AUTO_CANCEL_MS, close);
  }

  // While open the overlay is modal: every key is consumed.
  function handleKey(e) {
    const k = e.key;
    if (state === 'confirm') {
      if (OK_KEYS.has(k)) confirm();
      else if (BACK_KEYS.has(k)) close();
      else if (YELLOW_KEYS.has(k)) reroll();
    } else if (state === 'done' && (OK_KEYS.has(k) || BACK_KEYS.has(k))) {
      close();
    }
    return true;
  }

  root.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'ok') confirm();
    else if (act === 'new') reroll();
    else if (act === 'cancel') close();
    else if (e.target === root && state !== 'saving') close();
  });

  return { open, close, isOpen: () => state !== 'closed', handleKey };
}
