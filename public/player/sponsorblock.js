// SponsorBlock — manual skip of in-video sponsor / self-promo / interaction
// segments (community API, open CORS). When playback enters a segment a skip
// prompt appears, styled to match the player design system. The remote's OK key
// skips it (page.js routes OK here while the prompt is visible); never auto-skips.

const SB_CATS = ['sponsor', 'selfpromo', 'interaction'];
const SB_LABELS = { sponsor: 'Sponsor', selfpromo: 'Self-promotion', interaction: 'Reminder' };

export function createSponsorBlock({ log, seek }) {
  let segments = [];
  let active = null;
  let cooldownUntil = 0;

  // Build the prompt once.
  const el = document.createElement('button');
  el.id = 'pico-skip';
  el.className = 'pico-skip';
  el.hidden = true;
  el.innerHTML =
    '<span class="pico-skip-label"></span>' +
    '<span class="pico-skip-arrow">▶▶</span>' +
    '<span class="pico-skip-hint">OK</span>';
  document.body.appendChild(el);
  const labelEl = el.querySelector('.pico-skip-label');

  function show(seg) {
    labelEl.textContent = `Skip ${SB_LABELS[seg.category] || 'segment'}`;
    el.hidden = false;
    el.classList.add('show');
  }
  function hide() {
    el.hidden = true;
    el.classList.remove('show');
  }

  async function load(videoId) {
    segments = []; active = null; hide();
    if (!videoId) return;
    try {
      const cats = encodeURIComponent(JSON.stringify(SB_CATS));
      const res = await fetch(`https://sponsor.ajay.app/api/skipSegments?videoID=${encodeURIComponent(videoId)}&categories=${cats}`);
      if (!res.ok) { log?.(`sponsorblock: none for ${videoId} (${res.status})`); return; }
      const data = await res.json();
      segments = data
        .map((s) => ({ start: s.segment[0], end: s.segment[1], category: s.category }))
        .filter((s) => s.end > s.start)
        .sort((a, b) => a.start - b.start);
      log?.(`sponsorblock: ${segments.length} segment(s) for ${videoId}`);
    } catch (e) {
      log?.('sponsorblock fetch failed: ' + e.message);
    }
  }

  function check(pos) {
    if (!segments.length || Date.now() < cooldownUntil) return;
    const seg = segments.find((s) => pos >= s.start && pos < s.end - 0.4);
    if (seg && seg !== active) { active = seg; show(seg); }
    else if (!seg && active) { active = null; hide(); }
  }

  function doSkip() {
    if (!active) return;
    seek(active.end + 0.3);
    cooldownUntil = Date.now() + 2500;
    active = null;
    hide();
  }

  const OK = new Set(['Enter', 'NumpadEnter', 'Select', 'Accept', ' ', 'Spacebar']);
  function handleKey(e) {
    if (el.hidden) return false;
    if (OK.has(e.key)) { doSkip(); return true; }
    return false;
  }

  return { load, check, handleKey };
}
