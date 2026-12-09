#!/bin/bash
# Install everything needed to run RaspiCast locally the way it runs on the Pi —
# the Mac twin of deploy/setup.sh.
#
# Installs:
#   1. A Chromium browser. NOT Google Chrome: Chrome 157 no longer reliably
#      honours --load-extension, so the force-h264 addon silently doesn't load
#      (→ VP9/AV1 + YouTube's native UI come back, and the iframe GPU path can
#      crash). ungoogled-chromium 156 matches the Pi's Chromium 156 and loads the
#      extension. The plain Homebrew `chromium` cask is Gatekeeper-disabled on
#      macOS, so we use ungoogled-chromium.
#   2. Node dependencies (npm install → runs the patch-ytcr postinstall, same as
#      the Pi).
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

# Install into ~/Applications: this user isn't an admin, and /Applications needs
# root (an interactive sudo password) — ~/Applications is user-owned, no sudo.
APPDIR="$HOME/Applications"

have_chromium() {
  [[ -x "$APPDIR/Chromium.app/Contents/MacOS/Chromium" ]] && return 0
  [[ -x "/Applications/Chromium.app/Contents/MacOS/Chromium" ]] && return 0
  command -v chromium >/dev/null 2>&1 && return 0
  return 1
}

if have_chromium; then
  echo "✓ Chromium already installed"
else
  if ! command -v brew >/dev/null 2>&1; then
    echo "Homebrew is required to install Chromium: https://brew.sh" >&2
    exit 1
  fi
  echo "==> installing ungoogled-chromium (matches the Pi's Chromium 156) into ${APPDIR} ..."
  mkdir -p "$APPDIR"
  brew install --cask ungoogled-chromium --appdir="$APPDIR"
  # Strip the quarantine flag so macOS Gatekeeper doesn't block first launch of
  # the unsigned build (modern Homebrew dropped the --no-quarantine option).
  xattr -dr com.apple.quarantine "$APPDIR/Chromium.app" 2>/dev/null || true
fi

echo "==> installing node dependencies (runs patch-ytcr postinstall)…"
npm install

chmod +x dev/local-kiosk.sh dev/dev.sh 2>/dev/null || true

echo
echo "✓ Local kiosk ready. Start it with:  dev/dev.sh"
echo "  (windowed dev instead of fullscreen:  KIOSK=0 dev/dev.sh)"
