#!/bin/bash
# Local kiosk launcher — the Mac twin of pi/pi-kiosk.sh.
#
# Runs the SAME browser engine (Chromium), loads the SAME unpacked extension
# (force-h264 + hide-yt-ui + skip-ads) and reuses the SAME shared flags
# (pi/chromium-flags.txt) the Pi uses, so `localhost` dev behaves like the TV.
#
# The only differences are the ones the hardware forces:
#   - macOS has no cage / no V4L2 decoder; we run Chromium's own --kiosk and let
#     the Mac GPU decode. (Forcing H.264 via the extension is harmless here and
#     keeps behaviour identical to the Pi.)
#   - macOS has no OpenGL ANGLE backend in this Chromium build — only Metal
#     (forcing --use-angle=gl makes the GPU process exit on init / crash-loop).
#     So we let it use Metal by default. The old Metal-deadlock crash was a
#     Google-Chrome-157 regression; Chromium 156 (the Pi's exact version) uses
#     Metal fine. If you still hit a GPU crash, set GL_BACKEND=swiftshader for a
#     software ANGLE fallback (stable, slower).
#
# Why Chromium and not Google Chrome: Chrome 157 no longer reliably honours
# --load-extension (it silently disables "developer mode" command-line
# extensions), so the force-h264 addon never loads → VP9/AV1 + YouTube's native
# UI come back. ungoogled-chromium 156 matches the Pi's Chromium 156 and honours
# --load-extension. Install it with dev/install.sh.
#
# Env:
#   KIOSK_URL   page to open            (default http://localhost:8099/)
#   KIOSK       1 = fullscreen kiosk, 0 = normal window for dev (default 1)
#   KIOSK_PROFILE  chromium profile dir (default /tmp/raspicast-dev-profile)
#   GL_BACKEND  ANGLE backend override: metal (default) | swiftshader | <name>
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
URL="${KIOSK_URL:-http://localhost:8099/}"
EXTENSION_DIR="$HERE/extensions/force-h264"
PROFILE="${KIOSK_PROFILE:-/tmp/raspicast-dev-profile}"

# Locate a Chromium binary (ungoogled-chromium installs as /Applications/Chromium.app).
CHROMIUM=""
for c in \
  "$HOME/Applications/Chromium.app/Contents/MacOS/Chromium" \
  "/Applications/Chromium.app/Contents/MacOS/Chromium" \
  "/Applications/Ungoogled Chromium.app/Contents/MacOS/Chromium" \
  "$(command -v chromium 2>/dev/null || true)"; do
  if [[ -n "$c" && -x "$c" ]]; then CHROMIUM="$c"; break; fi
done
if [[ -z "$CHROMIUM" ]]; then
  echo "No Chromium found. Install it first:  dev/install.sh" >&2
  exit 1
fi

# Window mode: kiosk by default (matches the Pi), windowed for interactive dev.
MODE="--kiosk"
[[ "${KIOSK:-1}" == "0" ]] && MODE="--new-window"

# GPU backend: Metal (default) is fine on Chromium 156. Only pass --use-angle if
# the user overrides it (e.g. GL_BACKEND=swiftshader as a crash fallback).
ANGLE=()
[[ -n "${GL_BACKEND:-}" ]] && ANGLE=(--use-angle="$GL_BACKEND")

# Reuse the Pi's shared flags (HW-decode tuning, gpu blocklist, the
# --load-extension opt-out) — but drop the Pi-absolute --load-extension path;
# we point it at the local repo copy below.
EXTRA=()
FLAGS_FILE="$HERE/pi/chromium-flags.txt"
if [[ -f "$FLAGS_FILE" ]]; then
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" == --load-extension=* ]] && continue   # Pi path; replaced below
    EXTRA+=("$line")
  done < "$FLAGS_FILE"
fi

echo "kiosk: $CHROMIUM"
echo "  mode=$MODE  url=$URL"
echo "  extension=$EXTENSION_DIR"

exec "$CHROMIUM" \
  "$MODE" \
  --user-data-dir="$PROFILE" \
  --no-first-run --no-default-browser-check \
  --noerrdialogs --disable-infobars --disable-session-crashed-bubble \
  --autoplay-policy=no-user-gesture-required \
  --remote-debugging-port=9222 \
  --load-extension="$EXTENSION_DIR" \
  ${ANGLE[@]+"${ANGLE[@]}"} \
  ${EXTRA[@]+"${EXTRA[@]}"} \
  "$URL"
