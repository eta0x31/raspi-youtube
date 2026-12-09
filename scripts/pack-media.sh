#!/usr/bin/env bash
#
# Package background media for the home screen into backgrounds.tar.gz.
#
#   scripts/pack-media.sh <backgrounds dir> [output.tar.gz]
#
# <backgrounds dir> holds the three mode folders default-images/,
# default-videos/ and default-fireplaces/ (run scripts/normalize-backgrounds.js
# on them first). Upload the archive as the asset "backgrounds.tar.gz" of a
# GitHub release tagged "media" (mark it as a pre-release so it never becomes
# the "latest" release). install.sh downloads it once on devices without media.
set -euo pipefail

SRC="${1:?usage: pack-media.sh <backgrounds dir> [output.tar.gz]}"
OUT="${2:-backgrounds.tar.gz}"

dirs=()
for d in default-images default-videos default-fireplaces; do
  [ -d "$SRC/$d" ] && dirs+=("$d")
done
[ "${#dirs[@]}" -gt 0 ] || { echo "no default-* folders in $SRC" >&2; exit 1; }

COPYFILE_DISABLE=1 tar -czf "$OUT" -C "$SRC" --exclude '.*' "${dirs[@]}"
echo "wrote $OUT ($(du -h "$OUT" | cut -f1))"
