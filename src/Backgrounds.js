// Home-screen backgrounds from the internet — nothing is stored on the device or
// in the repository except a short "already shown" list.
//
//   photos  Wikimedia Commons "Featured pictures" (anonymous API, no key)
//   videos  YouTube search through youtubei.js (anonymous, no key)
//
// The kiosk asks for one item at a time (next()); behind that, every
// mode+category keeps a small shuffled pool that is refilled from a random
// source of the category (a random sample of a Commons category tree, or a
// YouTube search term with random extra result pages), so the screen rarely
// repeats itself. Shown, skipped and broken items are remembered in
// DATA_DIR/.bg-history.json.
//
//   next('photos', 'street') -> { kind: 'photo', id, url }
//   next('videos', 'fireplace') -> { kind: 'video', id, videoId, start }

import fs from 'node:fs';
import path from 'node:path';
import { CATEGORIES, MIX } from '../public/ui/background-catalog.js';
import { getInnertube } from './AutoplayResolver.js';
import { currentVersion } from './paths.js';

// Wikimedia asks automated clients to name themselves in the User-Agent.
const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const COMMONS_HEADERS = { 'User-Agent': `RaspiCast/${currentVersion()} (home-screen backgrounds; +https://github.com/eta0x31/raspi-youtube)` };
const COMMONS_SAMPLE = 50;
const SEEN_MAX = 3000;
const BLOCKED_MAX = 2000;

// photo quality: big originals (served scaled to the TV) in a landscape ratio
// that fills a 16:9 screen
const MIN_PHOTO_WIDTH = 3000;
const PHOTO_WIDTH = 1920; // one of the thumbnail sizes Wikimedia keeps ready
const MIN_RATIO = 1.3;
const MAX_RATIO = 2.2;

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
  #logger;
  #pools = new Map(); // "mode:category" -> items
  #refills = new Map(); // "mode:category" -> pending refill promise
  #seen = new Set(); // insertion-ordered: oldest first
  #blocked = new Set();
  #saveTimer = null;

  constructor(dataDir, logger = console) {
    this.#historyFile = path.join(dataDir, '.bg-history.json');
    this.#logger = logger;
    const history = this.#read(this.#historyFile);
    for (const id of history.seen || []) this.#seen.add(id);
    for (const id of history.blocked || []) this.#blocked.add(id);
  }

  // ---- public API -----------------------------------------------------------

  /** The next item to show, or null (offline, nothing found). */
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

  /** Never pick this item again: the viewer skipped it, or the kiosk could not show it. */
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

  // The category (a random one for "mix").
  #category(mode, category) {
    const cats = CATEGORIES[mode];
    return category === MIX ? pick(cats) : cats.find((c) => c.key === category) || cats[0];
  }

  // Prefer items not shown yet; when a search only brings known ones, repeat.
  #fresh(items) {
    const usable = items.filter((i) => !this.#blocked.has(i.id));
    const unseen = usable.filter((i) => !this.#seen.has(i.id));
    return unseen.length ? unseen : usable;
  }

  // A random sample of big landscape photos from one Commons category tree.
  async #searchPhotos(category) {
    const source = pick(this.#category('photos', category).sources);
    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      formatversion: '2',
      generator: 'search',
      gsrsearch: `deepcat:"${source}" filew:>${MIN_PHOTO_WIDTH - 1} filetype:bitmap`,
      gsrnamespace: '6',
      gsrlimit: String(COMMONS_SAMPLE),
      gsrsort: 'random',
      prop: 'imageinfo',
      iiprop: 'url|size',
      iiurlwidth: String(PHOTO_WIDTH),
    });
    const res = await fetch(`${COMMONS_API}?${params}`, { headers: COMMONS_HEADERS });
    if (!res.ok) throw new Error(`Wikimedia Commons answered ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(`Wikimedia Commons: ${data.error.info || data.error.code}`);
    const photos = (data.query?.pages || []).filter((p) => {
      const info = p.imageinfo?.[0];
      const ratio = info ? info.width / info.height : 0;
      return info?.thumburl && ratio >= MIN_RATIO && ratio <= MAX_RATIO;
    });
    return this.#fresh(
      photos.map((p) => ({ kind: 'photo', id: `commons:${p.pageid}`, url: p.imageinfo[0].thumburl.split('?')[0] }))
    );
  }

  async #searchVideos(category) {
    const yt = await getInnertube();
    const query = pick(this.#category('videos', category).queries);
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
      fs.writeFileSync(file, JSON.stringify(data));
    } catch (err) {
      this.#logger.warn?.(`[backgrounds] could not write ${path.basename(file)}: ${err.message}`);
    }
  }
}
