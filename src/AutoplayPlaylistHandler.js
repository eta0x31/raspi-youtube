// AutoplayPlaylistHandler — replaces yt-cast-receiver's DefaultPlaylistRequestHandler.
//
// The library calls getPreviousNextVideos() to resolve the current video's neighbours,
// and this drives ALL queue navigation (not just autoplay). So we return the real
// in-queue neighbours by index, and — when the current video is the LAST one — we
// resolve a recommended video and APPEND it to the queue's live videoIds. That makes
// the current video no longer "last" (so hasNext becomes true and you can always skip
// forward) and the recommendation a real, visible queue item. Doing this every time we
// reach the end yields an ever-extending autoplay queue, like a Chromecast's mix —
// personalised when the user has linked their account (see AutoplayResolver).

import { PlaylistRequestHandler } from 'yt-cast-receiver';
import { resolveAutoplayId, resetAutoplayResolver } from './AutoplayResolver.js';

export default class AutoplayPlaylistHandler extends PlaylistRequestHandler {
  async getPreviousNextVideos(target, playlist) {
    const ids = playlist?.videoIds || []; // live reference — pushing to it extends the queue
    const client = target.client;

    // Index of the current video in the queue (trust context.index, else look it up).
    let idx = target?.context?.index;
    if (typeof idx !== 'number' || ids[idx] !== target.id) {
      idx = ids.indexOf(target.id);
    }

    // Carry the queue/playlist id onto neighbours so their context is complete and the
    // next refresh (after we navigate to them) can find their index again.
    const base = target.context?.playlistId ? { playlistId: target.context.playlistId } : {};

    let previous = null;
    let next = null;
    if (idx > 0) {
      previous = { id: ids[idx - 1], client, context: { ...base, index: idx - 1 } };
    }
    if (idx >= 0 && idx < ids.length - 1) {
      next = { id: ids[idx + 1], client, context: { ...base, index: idx + 1 } };
    }

    // At the end of the queue: resolve a recommendation and APPEND it so there's always
    // a real next video to skip to. Repeats every time we reach the end → endless queue.
    //
    // CRITICAL: this runs INSIDE the library's setPlaylist handling, which is awaited
    // BEFORE playback starts. A slow resolution here delays the whole first cast and the
    // phone gives up (session handoff disconnects → player reset → cast dies before it
    // begins). So cap it hard with a timeout — on a miss the video still plays now, and
    // BrowserPlayer resolves the related video at the actual end of playback instead.
    const RESOLVE_BUDGET_MS = 2500;
    if (!next && idx >= 0) {
      const autoId = await resolveAutoplayId(target.id, ids, this.logger, RESOLVE_BUDGET_MS);
      if (autoId && !ids.includes(autoId)) {
        ids.push(autoId); // extend the queue's live videoIds
        next = { id: autoId, client, context: { ...base, index: ids.length - 1 } };
        this.logger?.debug?.(`[autoplay] appended ${autoId} → queue now ${ids.length} videos`);
      }
    } else if (!next && idx < 0) {
      // Current video isn't in the list (e.g. the queue was just reset) — still offer a
      // related video so playback continues, even if we can't position it in the queue.
      const autoId = await resolveAutoplayId(target.id, ids, this.logger, RESOLVE_BUDGET_MS);
      if (autoId) next = { id: autoId, client };
    }

    return { previous, next };
  }

  reset() {
    resetAutoplayResolver();
  }
}
