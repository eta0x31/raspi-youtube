#!/usr/bin/env bash
# RaspiCast HDMI-CEC setup — auto-detecting, so the remote works on any TV / any
# HDMI port without hardcoding.
#
# The Pi 4 exposes two HDMI connectors, each with its own CEC adapter
# (/dev/cec0 = HDMI0, /dev/cec1 = HDMI1). The CEC *physical address* is handed to
# us by the TV based on the port we're plugged into (e.g. 2.0.0.0 on the TV's
# HDMI-2). BOTH the adapter we talk to AND the physical address we announce as
# "active source" must match reality — otherwise the TV doesn't consider us the
# active source and never forwards its remote keys. The previous unit hardcoded
# /dev/cec0 + phys-addr 4.0.0.0, which only worked on one specific TV/port.
#
# So: find the adapter the TV actually gave an address to, claim a Playback
# logical address on it, announce active-source at THAT address, and remap the
# remote's OK button to Enter for the on-screen UI.
set -u

OSD="RaspiCast"

# Read an adapter's current physical address, or "" if it can't be read.
phys_addr() {
  cec-ctl -d "$1" 2>/dev/null | sed -n 's/.*Physical Address *: *//p' | head -1
}

# Find the connected adapter. At boot the HDMI link / EDID may not be up yet, so
# the address reads as f.f.f.f (unassigned) for a few seconds — retry a while.
DEV=""
PA=""
for _ in $(seq 1 24); do
  for dev in /dev/cec0 /dev/cec1; do
    [ -e "$dev" ] || continue
    pa="$(phys_addr "$dev")"
    if [ -n "$pa" ] && [ "$pa" != "f.f.f.f" ]; then
      DEV="$dev"; PA="$pa"; break 2
    fi
  done
  sleep 2
done

if [ -z "$DEV" ]; then
  echo "raspicast-cec: no CEC adapter has a physical address yet — is a TV" \
       "connected and is HDMI-CEC/Anynet+ enabled?" >&2
  exit 0   # don't fail the unit; nothing to do until a CEC TV is attached
fi

echo "raspicast-cec: using $DEV at physical address $PA"

# Claim a Playback logical address (what lets us become the active source) and
# announce ourselves as active source at OUR real physical address so the TV
# routes its remote keys to us.
cec-ctl -d "$DEV" --playback --osd-name "$OSD" >/dev/null 2>&1
cec-ctl -d "$DEV" --active-source "phys-addr=$PA" >/dev/null 2>&1

# Chromium/cage does NOT deliver some CEC keys as web keys (same story as OK).
# We remap those to keys Chromium DOES deliver, so the on-screen UI can see them:
#   - OK button           -> KEY_ENTER  (focus "confirm")
#   - the 4 COLOR buttons  -> KEY_R/G/B/Y (app switching in the app manager:
#       red=YouTube, blue=Bildschirm, green=Home, yellow=Launcher)
#
# The color buttons' raw scancodes are TV/keymap-dependent, so instead of
# hardcoding them we READ the kernel's current scancode->keycode table and remap
# whatever scancode is currently bound to KEY_RED/GREEN/BLUE/YELLOW. TV-agnostic,
# and harmless if the TV doesn't send color buttons (nothing to remap). The remap
# is re-applied on every boot because the kernel rebuilds the default keymap.

# Remap the scancode currently bound to keycode $2 to keycode $3, on rc device $1.
remap_by_keycode() {
  local dev="$1" from="$2" to="$3" sc
  sc="$(ir-keytable -s "$dev" -r 2>/dev/null \
    | awk -v k="$from" 'index($0,k){for(i=1;i<=NF;i++) if($i ~ /^0x[0-9a-fA-F]+$/){print $i; exit}}')"
  [ -n "$sc" ] && ir-keytable -s "$dev" -k "${sc}=${to}" >/dev/null 2>&1 || true
}

for rc in /sys/class/rc/rc*; do
  [ -e "$rc" ] || continue
  name="$(basename "$rc")"
  ir-keytable -s "$name" -k 0x0000=KEY_ENTER >/dev/null 2>&1 || true
  remap_by_keycode "$name" KEY_RED    KEY_R
  remap_by_keycode "$name" KEY_GREEN  KEY_G
  remap_by_keycode "$name" KEY_BLUE   KEY_B
  remap_by_keycode "$name" KEY_YELLOW KEY_Y
done

echo "raspicast-cec: ready (playback claimed, active source $PA, OK->Enter + color->RGBY mapped)"
