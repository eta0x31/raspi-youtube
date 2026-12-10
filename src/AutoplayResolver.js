// AutoplayResolver — resolves the "up next" video to extend the queue with.
//
// FIRST asks the personalised source (src/Recommendations.js: the signed-in
// youtube.com/tv in the kiosk's Browse frame — what YouTube would autoplay for this
// account); if that isn't available in time, falls back to an anonymous youtubei.js
// (Innertube) session. yt-cast-receiver's own
// DefaultPlaylistRequestHandler resolved autoplay via a TV-client `/next` request
// whose parsing broke against current YouTube; the high-level `getInfo().watch_next_feed`
// still works, so we use that. (Account-personalised recommendations would need
// cookie-based auth — YouTube's OAuth path 400s on the innertube endpoints — but the
// user opted to keep generic recommendations.)

import Innertube from 'youtubei.js';

// A real YouTube video id is exactly 11 url-safe chars. watch_next_feed can also
// contain playlists / mixes (longer ids, "RD…") and non-video shelves — reject those.
const VIDEO_ID_RE = /^[\w-]{11}$/;

let innertubePromise = null;

/** @type {null | ((videoId: string, timeoutMs: number) => Promise<null|{autoplayId: string|null, items: {videoId: string}[], personalized: boolean}>)} */
let personalSource = null;
/** Plug in the account-personalised recommendation source (Recommendations#get). */
export function setPersonalSource(fn) { personalSource = typeof fn === 'function' ? fn : null; }
const PERSONAL_BUDGET_MS = 2000;

// Pick the first usable id from a personalised result: its up-next (the first
// unwatched home-feed video, else YouTube's autoplay choice), then the list in
// order (home feed, then related; already-watched ones are filtered out).
function pickPersonal(r, exclude) {
  if (!r) return null;
  const ids = [r.autoplayId, ...(r.items || []).filter((i) => !i.live).map((i) => i.videoId)];
  return ids.find((id) => typeof id === 'string' && VIDEO_ID_RE.test(id) && !exclude.has(id)) || null;
}

export function getInnertube() {
  if (!innertubePromise) innertubePromise = Innertube.create();
  return innertubePromise;
}

// Pre-create the Innertube session at startup. `Innertube.create()` is a cold
// multi-second network handshake on first use; doing it lazily inside the
// setPlaylist play-path (via the autoplay handler) stalled the very first cast
// long enough that the phone's session handoff disconnected and the receiver
// reset the player before playback ever started — "first cast always fails,
// retry works". Warming it here keeps the first real resolution fast.
export function warmUpAutoplayResolver(logger = console) {
  const t0 = Date.now();
  getInnertube()
    .then(() => logger.info?.(`[autoplay] Innertube warmed up in ${Date.now() - t0}ms`))
    .catch((err) => logger.warn?.(`[autoplay] warm-up failed: ${err.message}`));
}

/**
 * Resolve the top related video to play after `videoId`, skipping anything in
 * `excludeIds` (the current queue + recently played, to avoid repeats).
 *
 * `timeoutMs > 0` caps how long this may take: on the critical setPlaylist
 * play-path a slow network call must NEVER delay playback (that's what killed the
 * first cast). On timeout it resolves to null — the queue just doesn't self-extend
 * that round; BrowserPlayer still resolves autoplay at the actual end of the video
 * (where there's plenty of time), so continuous autoplay is unaffected.
 * @returns {Promise<string|null>} a video id, or null if none / timed out.
 */
export async function resolveAutoplayId(videoId, excludeIds = [], logger = console, timeoutMs = 0) {
  if (!videoId) return null;
  const work = (async () => {
    const exclude = new Set([videoId, ...excludeIds]);
    if (personalSource) {
      const budget = timeoutMs ? Math.min(PERSONAL_BUDGET_MS, timeoutMs - 300) : PERSONAL_BUDGET_MS * 2;
      try {
        const r = await personalSource(videoId, Math.max(500, budget));
        const id = pickPersonal(r, exclude);
        if (id) {
          logger.info?.(`[autoplay] ${r.personalized ? 'personalised' : 'TV-client'} up next for ${videoId} → ${id}`);
          return id;
        }
      } catch (err) {
        logger.debug?.(`[autoplay] personalised source failed: ${err.message}`);
      }
    }
    try {
      const yt = await getInnertube();
      const info = await yt.getInfo(videoId);
      const feed = info?.watch_next_feed || [];
      for (const item of feed) {
        const id = item?.content_id || item?.id || item?.video_id;
        if (typeof id === 'string' && VIDEO_ID_RE.test(id) && !exclude.has(id)) {
          return id;
        }
      }
      logger.warn?.(`[autoplay] no related video found for ${videoId}`);
      return null;
    } catch (err) {
      logger.warn?.(`[autoplay] resolve failed for ${videoId}: ${err.message}`);
      return null;
    }
  })();
  if (!timeoutMs) return work;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      logger.warn?.(`[autoplay] resolve for ${videoId} exceeded ${timeoutMs}ms — not blocking playback`);
      resolve(null);
    }, timeoutMs);
  });
  return Promise.race([work.finally(() => clearTimeout(timer)), timeout]);
}

// Keep the anonymous session cached across player resets (nothing to tear down).
export function resetAutoplayResolver() {}
