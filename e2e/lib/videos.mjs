// Generic, public test videos — nothing from a personal account, history or
// playlist, so every run is comparable.
//
// Embeddable (play in RaspiCast's own player):
//   jNQXAC9IVRw  "Me at the zoo" — the first YouTube video (2005), 19 s
//   M7lc1UVf-VE  YouTube Developers — IFrame Player API demo video
// Embedding disabled by the owner (RaspiCast must hand them to the YouTube TV app):
//   public match highlights from SRF Sport (FIFA World Cup 2026). Rights-holder
//   uploads can disappear, so the suite takes the first candidate that still
//   exists and is still not embeddable — and skips (not fails) when none is left.
//   Add newer candidates here when that happens.
export const VIDEOS = {
  short: 'jNQXAC9IVRw',
  second: 'M7lc1UVf-VE',
};

export const NO_EMBED_CANDIDATES = [
  'h7LDFVd8DSk', // Spanien - Argentinien, Final WM 2026 (SRF Sport)
  'GmNurBSeST0', // Argentinien - Schweiz, Viertelfinal WM 2026 (SRF Sport)
  'UhapLaWN33Y', // Frankreich - England, Spiel um Platz 3 WM 2026 (SRF Sport)
  'SCfgIU5prKg', // Niederlande - Marokko, Sechzehntelfinal WM 2026 (SRF Sport)
];

const UA = 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** { exists, embeddable, lengthSeconds } from the public watch page. */
export async function probeVideo(id) {
  const r = await fetch(`https://www.youtube.com/watch?v=${id}&hl=en`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en', Cookie: 'CONSENT=YES+1; SOCS=CAI' },
  });
  const html = await r.text();
  const status = html.match(/"playabilityStatus":\{"status":"([A-Z_]+)"/)?.[1];
  const emb = html.match(/"playableInEmbed":(true|false)/)?.[1];
  return {
    exists: status === 'OK',
    embeddable: emb === 'true',
    lengthSeconds: Number(html.match(/"lengthSeconds":"(\d+)"/)?.[1] || 0),
  };
}

let noEmbedCache;
/** First candidate that exists and is not embeddable, or null. */
export async function pickNoEmbedVideo() {
  if (noEmbedCache !== undefined) return noEmbedCache;
  noEmbedCache = null;
  for (const id of NO_EMBED_CANDIDATES) {
    const p = await probeVideo(id).catch(() => null);
    if (p?.exists && !p.embeddable) { noEmbedCache = id; break; }
  }
  return noEmbedCache;
}
