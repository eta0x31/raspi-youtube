#!/bin/bash
# Launch the RaspiCast page fullscreen on the Pi's HDMI via cage (a minimal
# wlroots kiosk compositor) + Pi-patched Chromium. Extra Chromium flags are read
# from chromium-flags.txt so HW-decode tuning can be iterated without editing
# this script (just resync the flags file and restart the service).
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
# --- Cursor hiding -----------------------------------------------------------
# The mouse pointer is hidden by the page's `cursor:none` CSS — but Chromium only
# applies that once it has RECEIVED a pointer event, and in a kiosk it never gets
# one, so cage's startup cursor (dead-centre) just sits there. The transparent
# Xcursor theme (install.sh) doesn't help because the Pi's vc4 hardware-cursor
# plane renders it opaque anyway. THE FIX: once Chromium is up, synthesise a tiny
# pointer move via cage's virtual-pointer protocol (wlrctl) so Chromium gets a
# pointer event and applies `cursor:none` — then the cursor is gone and stays
# gone. We nudge a few times to cover page-load timing. WLR_NO_HARDWARE_CURSORS=1
# makes the pre-nudge cursor a software (alpha-composited) one too.
export WLR_NO_HARDWARE_CURSORS=1
export XCURSOR_THEME=raspicast-blank
export XCURSOR_SIZE=24
# Chromium (GTK) does NOT use cage's "default" theme for its OWN cursors — it
# asks GTK/gsettings (org.gnome.desktop.interface cursor-theme, 'Adwaita' by
# default → a visible arrow whenever a page cursor other than `none` is set,
# e.g. the progress cursor while the YouTube iframe loads). install.sh points
# gsettings + gtk settings.ini at raspicast-blank; this re-asserts it per boot.
if command -v gsettings >/dev/null 2>&1 && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
  DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus" \
    gsettings set org.gnome.desktop.interface cursor-theme raspicast-blank 2>/dev/null || true
fi
URL="${KIOSK_URL:-http://localhost:8099/}"
HERE="$(cd "$(dirname "$0")" && pwd)"
FLAGS_FILE="$HERE/chromium-flags.txt"
EXTENSION_DIR="$(cd "$HERE/../extensions/force-h264" && pwd)"

# Background pointer-nudge: wait for cage's Wayland socket, then wiggle the
# virtual pointer so Chromium receives a pointer event and hides the cursor.
if command -v wlrctl >/dev/null 2>&1; then
(
  for _ in $(seq 1 30); do
    WD=""
    for s in "$XDG_RUNTIME_DIR"/wayland-[0-9]*; do
      case "$s" in *.lock) continue ;; esac
      [ -S "$s" ] && { WD="$(basename "$s")"; break; }
    done
    [ -n "${WD:-}" ] && [ -S "$XDG_RUNTIME_DIR/$WD" ] && break
    sleep 1
  done
  [ -n "${WD:-}" ] || exit 0
  export WAYLAND_DISPLAY="$WD"
  # Nudge repeatedly: the first moves may land before the page's cursor:none is
  # live; once it is, the cursor disappears for good.
  for _ in 1 2 3 4 5 6; do
    sleep 2
    # Park the pointer in the bottom-right corner (wlroots clamps it to the
    # output): even if some cursor image were ever visible, its hotspot is the
    # top-left pixel, so at most 1px of it stays on screen.
    wlrctl pointer move 10000 10000 >/dev/null 2>&1 || true
  done
) &
fi

# --- Output resolution cap (max Full HD) -------------------------------------
# cage/wlroots always takes the TV's "preferred" mode and ignores video= on the
# kernel cmdline. On a 4K TV that is typically 3840x2160 @ 30 Hz: Chromium then
# composites every frame at 4K (≈4× the GPU work) and 24/25/60 fps video judders
# on the 30 Hz refresh. Measured 2026-12-20 (Pi 4, Mi TV): 4K30 → visible stutter;
# 1080p60 → 0 dropped frames, ~12 % CPU. So pick the best mode ≤ 1920x1080 (the
# highest refresh ≤ 60 Hz) via wlr-randr, and re-check every 10 s because a TV
# hotplug (TV off/on, input switch) makes wlroots fall back to the preferred mode.
# Override: RASPICAST_MAX_HEIGHT (e.g. 720) in /etc/raspicast/raspicast.env.
MAX_H="${RASPICAST_MAX_HEIGHT:-1080}"
if command -v wlr-randr >/dev/null 2>&1; then
(
  for _ in $(seq 1 60); do
    WD=""
    for s in "$XDG_RUNTIME_DIR"/wayland-[0-9]*; do
      case "$s" in *.lock) continue ;; esac
      [ -S "$s" ] && { WD="$(basename "$s")"; break; }
    done
    [ -n "${WD:-}" ] && break
    sleep 1
  done
  [ -n "${WD:-}" ] || exit 0
  export WAYLAND_DISPLAY="$WD"
  while sleep 2; do
    # One line per enabled output whose current mode is over the cap:
    # "<output> <best WxH> <refresh>" (best = tallest mode ≤ MAX_H, then highest
    # refresh ≤ 61 Hz; interlaced modes are not listed by wlr-randr).
    wlr-randr 2>/dev/null | awk -v max="$MAX_H" '
      function flush() {
        if (out != "" && enabled && cur_h > max && best != "") print out, best, best_r
      }
      /^[^ ]/ { flush(); out = $1; enabled = 1; cur_h = 0; best = ""; best_h = 0; best_r = 0; next }
      /^  Enabled: no/ { enabled = 0 }
      /^    [0-9]+x[0-9]+ px,/ {
        split($1, wh, "x"); h = wh[2] + 0; r = $3 + 0
        if ($0 ~ /current/) cur_h = h
        if (h <= max && r <= 61 && (h > best_h || (h == best_h && r > best_r))) {
          best = $1; best_h = h; best_r = r
        }
      }
      END { flush() }' |
    while read -r out mode rate; do
      if wlr-randr --output "$out" --mode "${mode}@${rate}Hz" >/dev/null 2>&1 ||
         wlr-randr --output "$out" --mode "$mode" >/dev/null 2>&1; then
        echo "[kiosk] $out capped to ${mode}@${rate}Hz (max ${MAX_H}p)"
      fi
    done
    sleep 8
  done
) &
fi

EXTRA=()
if [[ -f "$FLAGS_FILE" ]]; then
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    EXTRA+=("$line")
  done < "$FLAGS_FILE"
fi

# Wait for the receiver to be listening BEFORE launching the browser. Chromium
# does not retry a failed navigation, so if it requests the page before the local
# server's port is open it lands on a permanent "can't reach" error — exactly what
# happened on an offline boot (no network to wait for, but Node still starting).
# Poll the TCP port (bash builtin, no curl dependency) up to ~60s, then launch
# anyway so a genuinely-broken receiver still shows something rather than hang.
hostport="${URL#*://}"; hostport="${hostport%%/*}"
host="${hostport%%:*}"; port="${hostport##*:}"
[[ "$port" == "$host" ]] && port=80
for _ in $(seq 1 60); do
  if (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null; then
    exec 3>&- 3<&-
    break
  fi
  sleep 1
done

exec cage -- chromium \
  --ozone-platform=wayland \
  --kiosk \
  --noerrdialogs --disable-infobars --disable-session-crashed-bubble \
  --no-first-run --no-default-browser-check \
  --autoplay-policy=no-user-gesture-required \
  --remote-debugging-port=9222 \
  --user-data-dir="${HOME}/.raspicast-kiosk" \
  --load-extension="$EXTENSION_DIR" \
  "${EXTRA[@]}" \
  "$URL"
