// Recommendations — account-personalised "up next" + "Recommended for you".
//
// The server can't ask YouTube for personalised recommendations itself (YouTube's
// TV OAuth is rejected by youtubei.js's innertube calls, see AutoplayResolver). But
// the kiosk already runs a SIGNED-IN youtube.com/tv (the Browse app). The extension
// script inside that frame (extensions/force-h264/tv-browse.js) can make the same
// authenticated requests leanback makes and return, FOR THIS ACCOUNT:
//   - `home`: the home feed (FEwhat_to_watch, what the start page shows) — the
//     primary source, it's what the user would actually pick from;
//   - `autoplayId` + `items`: YouTube's up-next + related shelf for the current
//     video — the fallback once the home feed is used up.
// Already-watched videos are dropped: YouTube's own watched marker (>= WATCHED_PCT)
// and everything that ever started playing on RaspiCast (WatchHistory).
//
//   server ──SSE {type:'recsRequest', reqId, videoId}──▶ kiosk page (manager.js)
//            ──postMessage──▶ Browse iframe (tv-browse.js) ── /next (signed in)
//   server ◀──POST /recs {reqId, videoId, ok, personalized, autoplayId, items}──
//
// Raw results are cached per video id; the watched-filter is applied on every read,
// so a video drops out as soon as it has been played. Every result for the video that is currently
// playing is also pushed to the player page (SSE {type:'recs'}) for the
// "Recommended for you" row under the queue.
//
// Everything is best-effort with hard timeouts: no kiosk / not signed in / frame
// not loaded → null, and callers fall back to the anonymous resolver.

const VIDEO_ID_RE = /^[\w-]{11}$/;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 60;
const MAX_ITEMS = 40;
const MAX_RAW = 80;
const WATCHED_PCT = 10; // YouTube's resume bar at/over this = already watched

// Keep only well-formed, bounded fields from the (page-supplied) item list.
function cleanItem(it) {
  if (!it || typeof it !== 'object' || !VIDEO_ID_RE.test(it.videoId)) return null;
  const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    videoId: it.videoId,
    title: str(it.title),
    channelName: str(it.channelName, 100),
    meta: str(it.meta, 120), // "1.2m views · 5 days ago"
    durationSeconds: num(it.durationSeconds),
    durationText: str(it.durationText, 16),
    watchedPct: Math.max(0, Math.min(100, num(it.watchedPct))),
    live: !!it.live,
    thumbnailUrl: /^https:\/\/i\d?\.ytimg\.com\//.test(it.thumbnailUrl) ? str(it.thumbnailUrl, 400) : '',
  };
}

export default class Recommendations {
  #bridge;
  #logger;
  #cache = new Map(); // videoId -> { at, data }
  #pending = new Map(); // reqId -> { videoId, resolve, timer }
  #inflight = new Map(); // videoId -> Promise
  #seq = 0;
  #currentId = null; // video currently playing (its recs are pushed to the page)

  #seen; // (videoId) => boolean — played on RaspiCast before

  constructor({ bridge, logger = console, seen = () => false }) {
    this.#bridge = bridge;
    this.#logger = logger;
    this.#seen = seen;
  }

  // Raw cached result → what callers get: home feed first, then YouTube's up-next
  // and the related shelf; without the current video, duplicates and watched ones.
  #view(raw) {
    if (!raw) return null;
    const byId = new Map();
    for (const it of [...raw.home, ...raw.items]) if (!byId.has(it.videoId)) byId.set(it.videoId, it);
    const fresh = (it) => it.videoId !== raw.videoId && it.watchedPct < WATCHED_PCT && !this.#seen(it.videoId);
    const home = raw.home.filter(fresh);
    const related = raw.items.filter(fresh);
    const upNext = raw.autoplayId && byId.get(raw.autoplayId);
    const relOk = raw.autoplayId && raw.autoplayId !== raw.videoId && !this.#seen(raw.autoplayId)
      && (!upNext || upNext.watchedPct < WATCHED_PCT);
    const items = [...home, ...related].filter((it, i, a) => a.findIndex((x) => x.videoId === it.videoId) === i);
    const autoplayId = home[0]?.videoId || (relOk ? raw.autoplayId : null) || related[0]?.videoId || null;
    return { videoId: raw.videoId, personalized: raw.personalized, autoplayId, items: items.slice(0, MAX_ITEMS) };
  }

  /** Mount POST /recs (the kiosk page's answers). */
  routes(app) {
    app.post('/recs', (req, res) => {
      this.#onResult(req.body || {});
      res.sendStatus(204);
    });
  }

  /**
   * Personalised recommendations for `videoId`, or null within `timeoutMs`.
   * @returns {Promise<null|{videoId, personalized, autoplayId, items}>}
   */
  get(videoId, timeoutMs = 3000) {
    if (!VIDEO_ID_RE.test(videoId || '')) return Promise.resolve(null);
    const hit = this.#cache.get(videoId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return Promise.resolve(this.#view(hit.data));

    let p = this.#inflight.get(videoId);
    if (!p) {
      p = new Promise((resolve) => {
        const reqId = `r${++this.#seq}`;
        const timer = setTimeout(() => {
          this.#pending.delete(reqId);
          this.#logger.debug?.(`[recs] no answer for ${videoId} within 8s`);
          resolve(null);
        }, 8000); // the request itself may outlive a caller's shorter budget
        timer.unref?.();
        this.#pending.set(reqId, { videoId, resolve, timer });
        this.#bridge.send({ type: 'recsRequest', reqId, videoId });
      }).finally(() => this.#inflight.delete(videoId));
      this.#inflight.set(videoId, p);
    }
    p = p.then((raw) => this.#view(raw));
    if (!timeoutMs) return p;
    return Promise.race([p, new Promise((r) => setTimeout(() => r(null), timeoutMs))]);
  }

  /** The player started `videoId`: make sure its recs reach the page. */
  setCurrent(videoId) {
    if (!VIDEO_ID_RE.test(videoId || '')) return;
    this.#currentId = videoId;
    const hit = this.#cache.get(videoId);
    if (hit) this.#push(hit.data);
    else this.get(videoId, 0); // #onResult pushes it when it arrives
  }

  /** Page (re)connected: resend the current video's recs. */
  resend() {
    const hit = this.#currentId && this.#cache.get(this.#currentId);
    if (hit) this.#push(hit.data);
  }

  #push(raw) {
    const data = this.#view(raw);
    if (!data || data.videoId !== this.#currentId) return;
    this.#bridge.send({ type: 'recs', videoId: data.videoId, personalized: data.personalized, items: data.items });
  }

  #onResult(body) {
    const pend = this.#pending.get(String(body.reqId || ''));
    if (!pend) return; // late / unknown
    this.#pending.delete(body.reqId);
    clearTimeout(pend.timer);
    if (!body.ok || body.videoId !== pend.videoId) {
      this.#logger.info?.(`[recs] ${pend.videoId}: unavailable (${String(body.error || 'no data').slice(0, 120)})`);
      pend.resolve(null);
      return;
    }
    const list = (arr) => (Array.isArray(arr) ? arr : []).map(cleanItem).filter(Boolean)
      .filter((it, i, a) => a.findIndex((x) => x.videoId === it.videoId) === i)
      .slice(0, MAX_RAW);
    const items = list(body.items);
    const home = list(body.home);
    const autoplayId = VIDEO_ID_RE.test(body.autoplayId || '') ? body.autoplayId : null;
    const data = { videoId: pend.videoId, personalized: !!body.personalized, autoplayId, items, home };
    this.#cache.set(pend.videoId, { at: Date.now(), data });
    while (this.#cache.size > CACHE_MAX) this.#cache.delete(this.#cache.keys().next().value);
    const v = this.#view(data);
    this.#logger.info?.(`[recs] ${pend.videoId}: ${data.personalized ? 'personalised' : 'generic (not signed in)'} · home ${home.length} + related ${items.length} → ${v.items.length} unwatched · up next ${v.autoplayId}`);
    pend.resolve(data);
    this.#push(data);
  }
}
