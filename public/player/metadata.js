// Metadata — best-effort per-video details for queue items and the up-next card.
//
// The receiver only knows the queue's video IDs (yt-cast-receiver never carries
// titles). For the *current* video we read title/author straight from the IFrame
// API; for *queued* videos we have only the ID, so we look up title + channel via
// YouTube's public oEmbed endpoint. Thumbnails are derived from the ID (no fetch).
// Everything degrades gracefully: a failed lookup just leaves the thumbnail + ID.

const cache = new Map(); // videoId -> { videoId, title, channelName, thumbnailUrl }
const inflight = new Map(); // videoId -> Promise

export const thumbUrl = (id, q = 'mqdefault') => (id ? `https://i.ytimg.com/vi/${id}/${q}.jpg` : '');

// Has this id been looked up already (successfully OR not)? A failed lookup stays
// title-less — e.g. oEmbed answers 401 for videos with embedding disabled — so
// "no title yet" alone must never trigger another fetch-and-rerender, or callers
// that re-render after prefetch() spin forever (it resolves instantly from cache).
export function hasMeta(videoId) {
  return cache.has(videoId);
}

export function cachedMeta(videoId) {
  return cache.get(videoId) || { videoId, title: '', channelName: '', thumbnailUrl: thumbUrl(videoId) };
}

export function fetchMeta(videoId) {
  if (!videoId) return Promise.resolve(null);
  if (cache.has(videoId)) return Promise.resolve(cache.get(videoId));
  if (inflight.has(videoId)) return inflight.get(videoId);

  const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    'https://www.youtube.com/watch?v=' + videoId
  )}&format=json`;

  const p = fetch(url)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const meta = {
        videoId,
        title: data?.title || '',
        channelName: data?.author_name || '',
        thumbnailUrl: data?.thumbnail_url || thumbUrl(videoId),
      };
      cache.set(videoId, meta);
      return meta;
    })
    .catch(() => {
      const meta = { videoId, title: '', channelName: '', thumbnailUrl: thumbUrl(videoId) };
      cache.set(videoId, meta); // negative-cache so we don't hammer on every render
      return meta;
    })
    .finally(() => inflight.delete(videoId));

  inflight.set(videoId, p);
  return p;
}

// Prime the cache for a list of IDs; resolves when all are loaded (best-effort).
export function prefetch(videoIds = []) {
  return Promise.all(videoIds.map((id) => fetchMeta(id).catch(() => null)));
}

// Seed the cache with details we already have (the recommendations carry title,
// channel, duration and thumbnail) so queue cards don't need an oEmbed round-trip.
export function seedMeta(items = []) {
  for (const it of items) {
    if (!it?.videoId || !it.title) continue;
    const prev = cache.get(it.videoId);
    cache.set(it.videoId, {
      videoId: it.videoId,
      title: it.title,
      channelName: it.channelName || prev?.channelName || '',
      thumbnailUrl: it.thumbnailUrl || prev?.thumbnailUrl || thumbUrl(it.videoId),
      durationSeconds: it.durationSeconds || prev?.durationSeconds || 0,
    });
  }
}
