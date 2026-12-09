// FocusManager — the heart of the 10-foot UI. One instance owns focus within one
// screen (home, a settings panel, or a dialog). It tracks the focusable elements,
// moves the focus ring with the D-pad using a geometric walker (the same scoring
// the player's control bar already proved out), and restores focus on return.
//
// It does NOT read key events itself; app.js routes keys to move()/activate() so
// there is a single, ordered key pipeline for the whole UI.

export class FocusManager {
  constructor(container) {
    this.container = container;
    this.current = null;
  }

  // Visible, enabled focusables in this screen, in DOM order.
  items() {
    return [...this.container.querySelectorAll('[data-focusable]')].filter(
      (el) => el.offsetParent !== null && el.getAttribute('aria-disabled') !== 'true'
    );
  }

  setFocus(el) {
    if (this.current && this.current !== el) this.current.classList.remove('is-focused');
    this.current = el || null;
    if (el) {
      el.classList.add('is-focused');
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  // Focus the remembered element if still valid, else the first non-secondary one.
  focusFirst(preferred) {
    const items = this.items();
    if (!items.length) return;
    if (preferred && items.includes(preferred)) this.setFocus(preferred);
    else if (this.current && items.includes(this.current)) this.setFocus(this.current);
    else {
      const primary = items.find((el) => !el.hasAttribute('data-secondary')) ?? items[0];
      this.setFocus(primary);
    }
  }

  clear() {
    if (this.current) this.current.classList.remove('is-focused');
    this.current = null;
  }

  // Move the focus ring. dir is 'up' | 'down' | 'left' | 'right'.
  move(dir) {
    const items = this.items();
    if (!items.length) return;
    if (!this.current || !items.includes(this.current)) {
      this.setFocus(items[0]);
      return;
    }
    const cr = this.current.getBoundingClientRect();
    const cx = cr.left + cr.width / 2;
    const cy = cr.top + cr.height / 2;

    let best = null;
    let bestScore = Infinity;
    for (const el of items) {
      if (el === this.current) continue;
      const r = el.getBoundingClientRect();
      const dx = r.left + r.width / 2 - cx;
      const dy = r.top + r.height / 2 - cy;
      let primary;
      let secondary;
      let horizontal;
      if (dir === 'right') { if (dx <= 2) continue; primary = dx; secondary = Math.abs(dy); horizontal = true; }
      else if (dir === 'left') { if (dx >= -2) continue; primary = -dx; secondary = Math.abs(dy); horizontal = true; }
      else if (dir === 'down') { if (dy <= 2) continue; primary = dy; secondary = Math.abs(dx); horizontal = false; }
      else { if (dy >= -2) continue; primary = -dy; secondary = Math.abs(dx); horizontal = false; }
      // Horizontal and vertical moves want OPPOSITE priorities, so the axis of
      // travel decides the weighting:
      //   • Left/Right: stay on the same row — weight the cross axis (|dy|) heavily
      //     so a same-row key always beats a diagonally-closer one in another row.
      //   • Up/Down: reach the nearest row — weight the travel axis (dy) heavily so
      //     an offset adjacent row never gets skipped for an aligned farther one.
      // (On the on-screen keyboard the centred 9-key middle row sits half a cell
      // inboard of the 10-key rows, which breaks any single fixed weighting.)
      const score = horizontal ? secondary * 3 + primary : primary * 3 + secondary;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (best) this.setFocus(best);
  }
}
