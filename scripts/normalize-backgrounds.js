#!/usr/bin/env node
// Normalize the ambient-background library so it's safe to ship and fast on the Pi.
//
//   - every file gets a random UUID v4 name (no more author/source slugs leaking
//     into URLs; two files can never collide)
//   - images are renamed in place (jpg/jpeg/png/webp), extension lower-cased
//   - videos (default-videos + default-fireplaces) are RE-ENCODED to H.264 so the
//     Pi 4's hardware decoder engages: capped at 1080p (its decoder tops out
//     there — many sources here are 1440p and would software-decode and stutter),
//     High@4.2, yuv420p, faststart, audio stripped.
//
// Idempotent: files already named like a UUID are skipped, so re-running is cheap.
// Originals are deleted only after the new file is verified to exist and be non-empty.
//
//   node scripts/normalize-backgrounds.js            # process everything
//   node scripts/normalize-backgrounds.js --dry-run  # show what would happen

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', 'public', 'backgrounds');
const DRY = process.argv.includes('--dry-run');

const IMAGE_RE = /\.(jpe?g|png|webp)$/i;
const VIDEO_RE = /\.(mp4|mov|webm|m4v)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const IMAGE_DIRS = ['default-images'];
const VIDEO_DIRS = ['default-videos', 'default-fireplaces'];

function isNamed(file) {
  return UUID_RE.test(path.parse(file).name);
}

function log(...a) {
  console.log(...a);
}

// Rename an image to <uuid>.<ext> (extension normalized to lower-case; .jpeg -> .jpg).
function renameImage(dir, file) {
  if (isNamed(file)) return;
  let ext = path.extname(file).toLowerCase();
  if (ext === '.jpeg') ext = '.jpg';
  const dest = path.join(dir, `${randomUUID()}${ext}`);
  log(`  rename ${file} -> ${path.basename(dest)}`);
  if (!DRY) fs.renameSync(path.join(dir, file), dest);
}

// Re-encode a video to a Pi-friendly H.264 .mp4 named <uuid>.mp4, then drop the source.
function reencodeVideo(dir, file) {
  if (isNamed(file) && path.extname(file).toLowerCase() === '.mp4') {
    log(`  keep   ${file} (already uuid.mp4)`);
    return;
  }
  const src = path.join(dir, file);
  const dest = path.join(dir, `${randomUUID()}.mp4`);
  log(`  encode ${file} -> ${path.basename(dest)}`);
  if (DRY) return;

  const args = [
    '-y', '-i', src,
    '-an', // ambient wallpaper is always muted — strip audio entirely
    '-c:v', 'libx264',
    '-profile:v', 'high',
    '-level:v', '4.2',
    '-pix_fmt', 'yuv420p',
    '-preset', 'medium',
    '-crf', '21',
    '-maxrate', '10M',
    '-bufsize', '16M',
    // Downscale to fit within 1920x1080 preserving aspect — but never UPSCALE:
    // target box is min(1920,iw) x min(1080,ih), so a 1280x720 source stays 1280x720.
    '-vf', "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-movflags', '+faststart',
    dest,
  ];
  const r = spawnSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'inherit'] });
  if (r.status !== 0) {
    log(`  !! ffmpeg failed for ${file} (status ${r.status}); leaving original in place`);
    try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    return;
  }
  // verify the output before removing the source
  let ok = false;
  try { ok = fs.statSync(dest).size > 0; } catch { /* ignore */ }
  if (!ok) {
    log(`  !! output missing/empty for ${file}; leaving original in place`);
    return;
  }
  fs.rmSync(src, { force: true });
}

function processDir(name, handler, matchRe) {
  const dir = path.join(ROOT, name);
  let files;
  try { files = fs.readdirSync(dir); } catch { log(`(skip ${name}: not found)`); return; }
  const targets = files.filter((f) => matchRe.test(f));
  log(`\n${name}  (${targets.length} file${targets.length === 1 ? '' : 's'})`);
  for (const f of targets) handler(dir, f);
}

log(DRY ? 'DRY RUN — no files will change\n' : 'Normalizing background library…');
for (const d of IMAGE_DIRS) processDir(d, renameImage, IMAGE_RE);
for (const d of VIDEO_DIRS) processDir(d, reencodeVideo, VIDEO_RE);
log('\nDone.');
