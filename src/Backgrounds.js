// Home-screen backgrounds from the internet — nothing is stored on the device or
// in the repository except a short "already shown" list.
//
//   photos  Pexels API (curated stock photos, free to use; needs a free API key)
//   videos  YouTube search through youtubei.js (anonymous, no key)
//
// The kiosk asks for one item at a time (next()); behind that, every
// mode+category keeps a small shuffled pool that is refilled from a random
// search term and a random result page, so the screen rarely repeats itself.
// Shown and broken items are remembered in DATA_DIR/.bg-history.json.
//
//   next('photos', 'street') -> { kind: 'photo', id, url }
//   next('videos', 'fireplace') -> { kind: 'video', id, videoId, start }

import fs from 'node:fs';
import path from 'node:path';
import { CATEGORIES, MIX } from '../public/ui/background-catalog.js';
import { getInnertube } from './AutoplayResolver.js';

const PEXELS_API = 'https://api.pexels.com/v1';
const PER_PAGE = 80;
const MAX_PAGE = 40; // deep result pages drift off-topic
const SEEN_MAX = 3000;
const BLOCKED_MAX = 2000;

// photo quality: big originals in a landscape ratio that fills a 16:9 screen
const MIN_PHOTO_WIDTH = 3000;
const MIN_RATIO = 1.4;
const MAX_RATIO = 2.1;

// video quality: long, not live, not a short / compilation
const MIN_VIDEO_SECONDS = 20 * 60;
const BAD_TITLE_RE = /#shorts|compilation|reaction|\blive\b/i;

const pick = (list) => list[Math.floor(Math.random() * list.length)];

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export default class Backgrounds {
  #historyFile;
  #keyFile;
  #logger;
  #pools = new Map(); // "mode:category" -> items
  #refills = new Map(); // "mode:category" -> pending refill promise
  #totals = new Map(); // pexels query -> total_results
  #seen = new Set(); // insertion-ordered: oldest first
  #blocked = new Set();
  #key = '';
  #saveTimer = null;

  constructor(dataDir, logger = console) {
    this.#historyFile = path.join(dataDir, '.bg-history.json');
    this.#keyFile = path.join(dataDir, '.pexels.json');
    this.#logger = logger;
    const history = this.#read(this.#historyFile);
    for (const id of history.seen || []) this.#seen.add(id);
    for (const id of history.blocked || []) this.#blocked.add(id);
    this.#key = String(this.#read(this.#keyFile).key || '');
  }

  // ---- public API -----------------------------------------------------------

  get hasPexelsKey() {
    return this.#key !== '';
  }

  /** Check a Pexels API key against the API and store it. '' removes it. */
  async setPexelsKey(key) {
    const k = String(key || '').trim();
    if (k) {
      const res = await fetch(`${PEXELS_API}/curated?per_page=1`, { headers: { Authorization: k } });
      if (!res.ok) return { ok: false, error: res.status === 401 ? 'invalid key' : `Pexels answered ${res.status}` };
    }
    this.#key = k;
    this.#write(this.#keyFile, { key: k });
    for (const id of [...this.#pools.keys()]) if (id.startsWith('photos:')) this.#pools.delete(id);
    return { ok: true };
  }

  /** The next item to show, or null (no key, offline, nothing found). */
  async next(mode, category) {
    if (!CATEGORIES[mode]) return null;
    const id = `${mode}:${category}`;
    let pool = this.#pools.get(id);
    if (!pool?.length) {
      await this.#refill(id, mode, category);
      pool = this.#pools.get(id);
    }
    const item = pool?.shift() ?? null;
    if (item) this.#markSeen(item.id);
    return item;
  }

  /** The kiosk could not play this item (e.g. embedding disabled): never pick it again. */
  reject(id) {
    if (typeof id !== 'string' || !id) return;
    this.#blocked.add(id);
    while (this.#blocked.size > BLOCKED_MAX) this.#blocked.delete(this.#blocked.values().next().value);
    this.#scheduleSave();
  }

  // ---- pool refill ------------------------------------------------------------

  #refill(id, mode, category) {
    if (!this.#refills.has(id)) {
      const run = (async () => {
        try {
          const items = await (mode === 'photos' ? this.#searchPhotos(category) : this.#searchVideos(category));
          this.#pools.set(id, shuffle(items));
        } catch (err) {
          this.#logger.warn?.(`[backgrounds] ${mode} search failed: ${err.message}`);
        } finally {
          this.#refills.delete(id);
        }
      })();
      this.#refills.set(id, run);
    }
    return this.#refills.get(id);
  }

  // A random search term of the category (or of any category for "mix").
  #query(mode, category) {
    const cats = CATEGORIES[mode];
    const cat = category === MIX ? pick(cats) : cats.find((c) => c.key === category) || cats[0];
    return pick(cat.queries);
  }

  // Prefer items not shown yet; when a search only brings known ones, repeat.
  #fresh(items) {
    const usable = items.filter((i) => !this.#blocked.has(i.id));
    const unseen = usable.filter((i) => !this.#seen.has(i.id));
    return unseen.length ? unseen : usable;
  }

  async #searchPhotos(category) {
    if (!this.#key) return [];
    const query = this.#query('photos', category);
    const total = this.#totals.get(query);
    const pages = total ? Math.min(MAX_PAGE, Math.ceil(total / PER_PAGE)) : 1;
    const page = 1 + Math.floor(Math.random() * pages);
    const params = new URLSearchParams({ query, orientation: 'landscape', size: 'large', per_page: String(PER_PAGE), page: String(page) });
    const res = await fetch(`${PEXELS_API}/search?${params}`, { headers: { Authorization: this.#key } });
    if (!res.ok) throw new Error(`Pexels answered ${res.status}`);
    const data = await res.json();
    if (Number.isFinite(data.total_results)) this.#totals.set(query, data.total_results);
    const photos = (data.photos || []).filter((p) => {
      const ratio = p.width / p.height;
      return p.width >= MIN_PHOTO_WIDTH && ratio >= MIN_RATIO && ratio <= MAX_RATIO && p.src?.original;
    });
    return this.#fresh(
      photos.map((p) => ({ kind: 'photo', id: `pexels:${p.id}`, url: `${p.src.original}?auto=compress&cs=tinysrgb&w=1920` }))
    );
  }

  async #searchVideos(category) {
    const yt = await getInnertube();
    const query = this.#query('videos', category);
    let search = await yt.search(query, { type: 'video', duration: 'over_twenty_mins', features: ['4k'] });
    const found = [...search.videos];
    // a random number of extra result pages, so the same term brings new videos
    for (let more = Math.floor(Math.random() * 3); more > 0 && search.has_continuation; more -= 1) {
      search = await search.getContinuation();
      found.push(...search.videos);
    }
    const videos = found.filter((v) => {
      const seconds = v.duration?.seconds || 0;
      return v.type === 'Video' && v.video_id && !v.is_live && seconds >= MIN_VIDEO_SECONDS
        && !BAD_TITLE_RE.test(v.title?.toString() || '');
    });
    return this.#fresh(
      videos.map((v) => {
        // start somewhere between 10% and 70% in: even a repeat shows a new scene
        const seconds = v.duration.seconds;
        const start = Math.floor(seconds * (0.1 + Math.random() * 0.6));
        return { kind: 'video', id: `youtube:${v.video_id}`, videoId: v.video_id, start };
      })
    );
  }

  // ---- history ------------------------------------------------------------------

  #markSeen(id) {
    this.#seen.delete(id);
    this.#seen.add(id);
    while (this.#seen.size > SEEN_MAX) this.#seen.delete(this.#seen.values().next().value);
    this.#scheduleSave();
  }

  #scheduleSave() {
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#write(this.#historyFile, { seen: [...this.#seen], blocked: [...this.#blocked] });
    }, 5000);
    this.#saveTimer.unref?.();
  }

  #read(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch {
      return {};
    }
  }

  #write(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    } catch (err) {
      this.#logger.warn?.(`[backgrounds] could not write ${path.basename(file)}: ${err.message}`);
    }
  }
}
