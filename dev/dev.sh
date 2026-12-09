#!/bin/bash
# Run RaspiCast locally exactly like the Pi runs it — the Mac twin of the Pi's
# two systemd units (raspicast-receiver.service + raspicast-kiosk.service).
#
# On the Pi the receiver (node, no built-in browser) and the kiosk browser are
# SEPARATE processes; this script mirrors that split so local behaviour matches.
#
# Usage:
#   dev/dev.sh              start both (receiver + kiosk); Ctrl-C stops both
#   dev/dev.sh install      install Chromium + node deps (dev/install.sh)
#   dev/dev.sh receiver     just the receiver (node, NO_BROWSER)
#   dev/dev.sh kiosk        just the kiosk browser (dev/local-kiosk.sh)
#
# Env: KIOSK=0 → windowed instead of fullscreen; DEVICE_NAME, BRIDGE_PORT, …
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"
cmd="${1:-start}"

case "$cmd" in
  install)
    exec dev/install.sh
    ;;
  receiver)
    exec env NO_BROWSER=1 node src/receiver.js
    ;;
  kiosk)
    exec dev/local-kiosk.sh
    ;;
  start)
    if ! { [[ -x "$HOME/Applications/Chromium.app/Contents/MacOS/Chromium" ]] || [[ -x "/Applications/Chromium.app/Contents/MacOS/Chromium" ]] || command -v chromium >/dev/null 2>&1; }; then
      echo "Chromium not installed — running dev/install.sh first…"
      dev/install.sh
    fi
    # Receiver in the background (no built-in browser, like the Pi service);
    # kiosk in the foreground. Killing the kiosk (or Ctrl-C) tears down both.
    NO_BROWSER=1 node src/receiver.js &
    RECV=$!
    trap 'kill "$RECV" 2>/dev/null || true' INT TERM EXIT
    # Let the bridge bind :8099 before the browser hits it.
    sleep 1
    dev/local-kiosk.sh || true
    ;;
  *)
    echo "usage: $0 [start|install|receiver|kiosk]" >&2
    exit 1
    ;;
esac
