// Background source abstraction.
//
// A source answers one question: "what wallpaper items are available?" The UI and
// the Bridge only know this interface, not where the files live. v1 ships one
// implementation — a local folder on the Pi, split into three fixed sub-folders,
// one per home-screen mode:
//
//   default-images/      still photos  -> Image mode (random crossfading slideshow)
//   default-videos/      short clips   -> Animation mode (random, looped per duration)
//   default-fireplaces/  fireplaces    -> Fireplaces mode (one picked clip, looped)
//
// Adding a URL list, a photo service, or a connected drive later means writing
// another class with the same `list()` and registering it; no UI change.
//
//   source.list() -> { images: string[], videos: string[], fireplaces: string[], folder }
//
// All arrays hold URLs the browser can load (served by the Bridge at /bg/<sub>/<file>).

import fs from 'node:fs';
import path from 'node:path';

const IMAGE_RE = /\.(jpe?g|png|webp)$/i;
const VIDEO_RE = /\.(mp4|mov|webm|m4v)$/i;

const SUBDIRS = {
  images: 'default-images',
  videos: 'default-videos',
  fireplaces: 'default-fireplaces',
};

export class LocalFolderSource {
  #dir;
  #urlBase;

  constructor(dir, urlBase = '/bg') {
    this.#dir = dir;
    this.#urlBase = urlBase;
  }

  get dir() {
    return this.#dir;
  }

  #scan(sub, matchRe) {
    const abs = path.join(this.#dir, sub);
    let files = [];
    try {
      files = fs.readdirSync(abs);
    } catch {
      return [];
    }
    return files
      .filter((f) => matchRe.test(f))
      .sort()
      .map((f) => `${this.#urlBase}/${sub}/${encodeURIComponent(f)}`);
  }

  async list() {
    return {
      images: this.#scan(SUBDIRS.images, IMAGE_RE),
      videos: this.#scan(SUBDIRS.videos, VIDEO_RE),
      fireplaces: this.#scan(SUBDIRS.fireplaces, VIDEO_RE),
      folder: this.#dir,
    };
  }
}

export default LocalFolderSource;
