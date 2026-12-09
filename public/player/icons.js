// SVG icons for the player UI, drawn on a 24px grid. `currentColor` lets CSS drive the colour; accent strokes use the
// --accent variable via the `accent` flag. Each returns an SVG string.

const svg = (attrs, body) => `<svg ${attrs} fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  cast: svg(
    'viewBox="0 0 24 24" stroke-width="2"',
    '<path d="M2 16.1A5 5 0 0 1 5.9 20"></path><path d="M2 12.05A9 9 0 0 1 9.95 20"></path><path d="M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6"></path><line x1="2" y1="20" x2="2.01" y2="20"></line>'
  ),
  play: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><polygon points="7 4 20 12 7 20 7 4"></polygon></svg>',
  pause: svg('viewBox="0 0 24 24" stroke-width="2.6"', '<line x1="8" y1="5" x2="8" y2="19"></line><line x1="16" y1="5" x2="16" y2="19"></line>'),
  pauseThin: svg('viewBox="0 0 24 24" stroke-width="2.4"', '<line x1="8" y1="5" x2="8" y2="19"></line><line x1="16" y1="5" x2="16" y2="19"></line>'),
  prev: svg('viewBox="0 0 24 24" stroke-width="2"', '<polygon points="19 20 9 12 19 4 19 20"></polygon><line x1="5" y1="19" x2="5" y2="5"></line>'),
  next: svg('viewBox="0 0 24 24" stroke-width="2"', '<polygon points="5 4 15 12 5 20 5 4"></polygon><line x1="19" y1="5" x2="19" y2="19"></line>'),
  rewind: svg(
    'viewBox="0 0 24 24" stroke-width="1.8"',
    '<path d="M3 12a9 9 0 1 0 3-6.7"></path><path d="M3 3v5h5"></path><text x="12.5" y="15.5" font-size="8" text-anchor="middle" fill="currentColor" stroke="none" font-weight="700" font-family="Manrope, sans-serif">10</text>'
  ),
  forward: svg(
    'viewBox="0 0 24 24" stroke-width="1.8"',
    '<path d="M21 12a9 9 0 1 1-3-6.7"></path><path d="M21 3v5h-5"></path><text x="11.5" y="15.5" font-size="8" text-anchor="middle" fill="currentColor" stroke="none" font-weight="700" font-family="Manrope, sans-serif">10</text>'
  ),
  volume: svg(
    'viewBox="0 0 24 24" stroke-width="2"',
    '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.5 8.5a5 5 0 0 1 0 7"></path>'
  ),
  volumeHud: svg(
    'viewBox="0 0 24 24" stroke-width="2"',
    '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M19 5a10 10 0 0 1 0 14"></path>'
  ),
  volumeMuted: svg(
    'viewBox="0 0 24 24" stroke-width="2"',
    '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>'
  ),
  chevronDown: svg('viewBox="0 0 24 24" stroke-width="2.2"', '<polyline points="6 9 12 15 18 9"></polyline>'),
  plus: svg('viewBox="0 0 24 24" stroke-width="2.6"', '<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>'),
  seekBoth: (accent) =>
    `<svg viewBox="0 0 24 24" fill="${accent}" stroke="${accent}" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><polygon points="3 5 11 12 3 19 3 5"></polygon><polygon points="12 5 20 12 12 19 12 5"></polygon></svg>`,
  spinner: (accent) =>
    `<svg viewBox="0 0 50 50" role="img" aria-label="Loading" class="pico-spin"><circle cx="25" cy="25" r="20" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="4"></circle><circle cx="25" cy="25" r="20" fill="none" stroke="${accent}" stroke-width="4" stroke-linecap="round" stroke-dasharray="32 126"></circle></svg>`,
};
