#!/usr/bin/env bash
#
# RaspiCast — system setup on the Raspberry Pi (run as root by install.sh).
#
# Idempotent: runs on every install and update, so a new release can change any
# part of the system: packages, Node.js, the services and the updater, the kiosk
# session, the boot splash and boot configuration. It does not install the app's
# npm packages or start it (install.sh does that).
#
# When boot files change (config.txt, cmdline.txt, splash theme) it creates
# $RUN_DIR/setup-reboot so install.sh can ask for a reboot.
set -Eeuo pipefail
trap 'echo "setup.sh: command failed at line ${LINENO}: ${BASH_COMMAND}"' ERR

: "${PI_USER:?}" "${APP_ROOT:?}" "${DATA_DIR:?}" "${SRC_DIR:?}" "${RUN_DIR:?}"
APP_PORT="${APP_PORT:-8099}"
KIOSK_URL="http://localhost:${APP_PORT}/"
DEVICE_NAME="${DEVICE_NAME:-RaspiCast}"
WIFI_SSID="${WIFI_SSID:-}"
WIFI_COUNTRY="${WIFI_COUNTRY:-CH}"
RASPICAST_REPO="${RASPICAST_REPO:-eta0x31/raspi-youtube}"
NODE_MAJOR=22
USER_HOME="$(getent passwd "$PI_USER" | cut -d: -f6)"
PI_UID="$(id -u "$PI_USER")"
CURRENT="${APP_ROOT}/current"

if [ -t 1 ]; then
  progress() { printf '\n\033[1;36m==> [%3s%%] %s\033[0m\n' "$1" "$2"; }
else
  progress() { printf '::progress %s %s\n' "$1" "$2"; }
fi
warn() { printf '[warn] %s\n' "$*"; }

BOOTDIR=/boot/firmware
[ -d "$BOOTDIR" ] || BOOTDIR=/boot
CMDLINE="$BOOTDIR/cmdline.txt"
CONFIG="$BOOTDIR/config.txt"
THEME_DIR=/usr/share/plymouth/themes/raspicast

# Fingerprint of everything that only takes effect after a reboot. Missing
# files are fine (plymouth is not installed yet on a fresh system).
boot_state() {
  { cat "$CMDLINE" "$CONFIG" "$THEME_DIR"/* 2>/dev/null || true
    /usr/sbin/plymouth-set-default-theme 2>/dev/null || true; } | sha256sum | cut -c1-16
}
BOOT_BEFORE="$(boot_state)"

# Write a file only when its content changes (keeps mtimes and avoids
# needless reloads). Content on stdin.
put() { # $1 = path, $2 = mode
  local tmp; tmp="$(mktemp)"
  cat > "$tmp"
  if [ -f "$1" ] && cmp -s "$tmp" "$1"; then rm -f "$tmp"; return 0; fi
  install -D -m "${2:-644}" "$tmp" "$1"; rm -f "$tmp"
}

# Ensure a bare token exists on the single-line cmdline.txt.
cmdline_ensure() { # $1 = token
  grep -qw -- "$1" "$CMDLINE" || sed -i "s|\$| ${1}|" "$CMDLINE"
}

# ---------------------------------------------------------------------------
progress 15 "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y -o Dpkg::Progress-Fancy=0
# cage (wlroots kiosk compositor) + Xwayland (cage aborts without it), Pi-OS
# Chromium WITH rpi-chromium-mods (the V4L2 H.264 decode patches), seatd for
# DRM/input access, wlr-randr to cap the HDMI mode at 1080p (pi-kiosk.sh), Plymouth for the splash, cec-utils + ir-keytable for the TV
# remote, openssl for the screen-share certificate, alsa-utils (arecord) for the
# voice-input microphone.
apt-get install -y --no-install-recommends -o Dpkg::Progress-Fancy=0 \
  cage xwayland seatd wlrctl wlr-randr \
  chromium chromium-common rpi-chromium-mods \
  plymouth plymouth-themes plymouth-label \
  cec-utils v4l-utils ir-keytable alsa-utils \
  xz-utils ca-certificates curl openssl python3 \
  fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji
fc-cache -f >/dev/null 2>&1 || true
command -v chromium >/dev/null || { echo "Chromium not installed"; exit 1; }
command -v cage >/dev/null     || { echo "cage not installed"; exit 1; }

# ---------------------------------------------------------------------------
progress 35 "Node.js ${NODE_MAJOR}"
need_node=1
if [ -x /usr/local/bin/node ]; then
  cur="$(/usr/local/bin/node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "${cur:-0}" -ge "$NODE_MAJOR" ] && need_node=0
fi
if [ "$need_node" -eq 1 ]; then
  arch="$(uname -m)"; case "$arch" in aarch64|arm64) narch=arm64 ;; armv7l) narch=armv7l ;; *) narch=x64 ;; esac
  fname="$(curl -fsSL "https://nodejs.org/dist/latest-v${NODE_MAJOR}.x/" \
            | grep -o "node-v${NODE_MAJOR}[0-9.]*-linux-${narch}.tar.xz" | head -1 || true)"
  [ -n "$fname" ] || { echo "Could not find Node.js ${NODE_MAJOR} on nodejs.org"; exit 1; }
  ver="${fname#node-}"; ver="${ver%%-linux*}"
  echo "Downloading Node.js ${ver}"
  curl -fsSL "https://nodejs.org/dist/${ver}/${fname}" -o /tmp/node.tar.xz
  rm -rf /opt/nodejs && install -d /opt/nodejs
  tar -xJf /tmp/node.tar.xz -C /opt/nodejs --strip-components=1
  rm -f /tmp/node.tar.xz
  for b in node npm npx; do ln -sf "/opt/nodejs/bin/$b" "/usr/local/bin/$b"; done
fi
echo "node $(/usr/local/bin/node -v)"

# ---------------------------------------------------------------------------
# Voice input (🟢 green): on-device speech recognition with whisper.cpp. Built
# from source on the Pi (no armv8.0 binaries upstream; -mcpu=native for NEON)
# into /opt/raspicast/whisper, outside the releases, so updates only rebuild when
# WHISPER_VERSION or the CPU changes. Two compile jobs only: a full-load -j4
# build browned out a Pi 4 on a marginal power supply (hard reset, under-voltage). A failure here never fails the install:
# voice input then reports "not installed" and everything else works.
WHISPER_VERSION=1.9.6
WHISPER_MODEL=base-q5_1
WHISPER_DIR="${APP_ROOT}/whisper"
progress 37 "Speech recognition (whisper.cpp ${WHISPER_VERSION})"
install_whisper() {
  local cpu stamp want build
  cpu="$(awk -F: '/CPU part/{gsub(/ /,"",$2); print $2; exit}' /proc/cpuinfo)"
  want="${WHISPER_VERSION} $(uname -m) ${cpu:-unknown}"
  stamp="${WHISPER_DIR}/bin/.build"
  if [ -x "${WHISPER_DIR}/bin/whisper-cli" ] && [ "$(cat "$stamp" 2>/dev/null)" = "$want" ]; then
    echo "whisper.cpp ${WHISPER_VERSION} already built"
  else
    apt-get install -y --no-install-recommends -o Dpkg::Progress-Fancy=0 cmake build-essential || return 1
    build="$(mktemp -d)"
    echo "Building whisper.cpp ${WHISPER_VERSION} (takes about 20 minutes on a Pi 4)"
    { curl -fsSL "https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v${WHISPER_VERSION}.tar.gz" \
        | tar -xz -C "$build" --strip-components=1; } \
      && cmake -S "$build" -B "$build/out" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
           -DGGML_NATIVE=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DWHISPER_SDL2=OFF >/dev/null \
      && cmake --build "$build/out" -j 2 --target whisper-cli >/dev/null \
      && install -D -m 755 "$build/out/bin/whisper-cli" "${WHISPER_DIR}/bin/whisper-cli" \
      && echo "$want" > "$stamp"
    local rc=$?
    rm -rf "$build"
    [ "$rc" -eq 0 ] || return 1
  fi
  local model="${WHISPER_DIR}/models/ggml-${WHISPER_MODEL}.bin"
  if [ ! -s "$model" ]; then
    install -d "${WHISPER_DIR}/models"
    curl -fsSL "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${WHISPER_MODEL}.bin" -o "${model}.part" \
      && mv "${model}.part" "$model" || { rm -f "${model}.part"; return 1; }
  fi
  # Models of earlier releases.
  find "${WHISPER_DIR}/models" -name 'ggml-*.bin' ! -name "ggml-${WHISPER_MODEL}.bin" -delete 2>/dev/null || true
}
# Every step returns on failure explicitly: `set -e` is off inside an `||` list.
install_whisper || warn "speech recognition not installed — voice input is unavailable"

# ---------------------------------------------------------------------------
progress 40 "Kiosk access (seat, video, input)"
systemctl enable --now seatd 2>/dev/null || true
# cage needs a seat (DRM master + libinput). These groups grant it.
usermod -aG seat,video,render,input,audio "$PI_USER" 2>/dev/null || true
# enable-linger makes systemd-logind create /run/user/<uid> at boot WITHOUT an
# interactive login, so the kiosk's Wayland socket exists when cage starts.
loginctl enable-linger "$PI_USER" 2>/dev/null || true
# /run is a tmpfs: recreate the helper state dir on every boot.
put /etc/tmpfiles.d/raspicast.conf <<EOF
d ${RUN_DIR} 0755 ${PI_USER} ${PI_USER} -
EOF
systemd-tmpfiles --create /etc/tmpfiles.d/raspicast.conf 2>/dev/null || true

# ---------------------------------------------------------------------------
progress 45 "Services and updater"
install -d /etc/raspicast
# Service environment (read by the units). Never holds a password.
put /etc/raspicast/raspicast.env <<EOF
# Written by deploy/setup.sh on every install/update.
DEVICE_NAME=${DEVICE_NAME}
KIOSK_URL=${KIOSK_URL}
BRIDGE_PORT=${APP_PORT}
RASPICAST_DATA_DIR=${DATA_DIR}
RASPICAST_REPO=${RASPICAST_REPO}
EOF

put /etc/systemd/system/raspicast-receiver.service <<EOF
[Unit]
Description=RaspiCast receiver (Node bridge + DIAL/Lounge)
# Start as soon as NetworkManager is up — NOT network-online.target, which never
# completes on an offline boot. The bridge binds localhost regardless, so the
# home screen and Wi-Fi settings work without a network; the NM dispatcher
# restarts the receiver when a link appears so DIAL advertises on it.
After=NetworkManager.service

[Service]
Type=simple
User=${PI_USER}
WorkingDirectory=${CURRENT}
Environment=NO_BROWSER=1
Environment=LOG_LEVEL=info
EnvironmentFile=-/etc/raspicast/raspicast.env
ExecStart=/usr/local/bin/node ${CURRENT}/src/receiver.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

put /etc/systemd/system/raspicast-kiosk.service <<EOF
[Unit]
Description=RaspiCast kiosk (cage + Chromium on HDMI)
After=systemd-logind.service raspicast-receiver.service
Wants=raspicast-receiver.service
# Own tty1 / the HDMI console.
Conflicts=getty@tty1.service

[Service]
Type=simple
User=${PI_USER}
TTYPath=/dev/tty1
StandardInput=tty
StandardOutput=journal
StandardError=journal
TTYReset=yes
TTYVHangup=yes
Environment=XDG_RUNTIME_DIR=/run/user/${PI_UID}
EnvironmentFile=-/etc/raspicast/raspicast.env
ExecStart=${CURRENT}/pi/pi-kiosk.sh
Restart=on-failure
RestartSec=3
# Memory guardrails: only fire on a runaway Chromium, turning a whole-Pi OOM
# reboot into a contained kiosk restart (needs the memory cgroup, see below).
MemoryHigh=2.8G
MemoryMax=3.2G
MemorySwapMax=512M
TasksMax=8192

[Install]
WantedBy=multi-user.target
EOF
# Superseded by the limits in the unit above (older installs).
rm -rf /etc/systemd/system/raspicast-kiosk.service.d

put /etc/systemd/system/raspicast-cec.service <<EOF
[Unit]
Description=RaspiCast HDMI-CEC remote (auto-detect adapter + physical address)
After=multi-user.target raspicast-kiosk.service
Wants=raspicast-kiosk.service

[Service]
# One-shot: the logical-address claim persists in the kernel CEC adapter and the
# kernel's rc-cec keymap turns remote presses into input events on its own.
# Runs as root so ir-keytable may rewrite the keymap.
Type=oneshot
RemainAfterExit=yes
ExecStart=${CURRENT}/pi/raspicast-cec.sh

[Install]
WantedBy=multi-user.target
EOF

# In-app updater: raspicast-update@<version>.service installs that release
# (or "latest"). It runs outside the receiver's cgroup, so restarting the
# receiver does not stop it. The receiver starts it through the root helper
# raspicast-update-ctl (sudoers rule below).
install -m 755 "${SRC_DIR}/install.sh" /usr/local/sbin/raspicast-update
install -m 755 "${SRC_DIR}/pi/raspicast-update-ctl" /usr/local/sbin/raspicast-update-ctl
put /etc/systemd/system/raspicast-update@.service <<EOF
[Unit]
Description=RaspiCast update (installs release %i from GitHub)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=RASPICAST_FROM_UI=1
ExecStart=/usr/local/sbin/raspicast-update %i
StandardOutput=truncate:${DATA_DIR}/update.log
StandardError=inherit
TimeoutStartSec=90min
EOF

# Privileged Wi-Fi helper for Settings → Wi-Fi: a rescan / (dis)connect needs
# root (polkit denies the service user); it only ever runs nmcli.
install -m 755 "${SRC_DIR}/pi/raspicast-wifi" /usr/local/sbin/raspicast-wifi
put /etc/sudoers.d/010-raspicast 440 <<EOF
# RaspiCast (deploy/setup.sh): root helpers the receiver may call.
${PI_USER} ALL=(root) NOPASSWD: /usr/local/sbin/raspicast-wifi, /usr/local/sbin/raspicast-wifi *
${PI_USER} ALL=(root) NOPASSWD: /usr/local/sbin/raspicast-update-ctl *
EOF
visudo -cf /etc/sudoers.d/010-raspicast >/dev/null || { rm -f /etc/sudoers.d/010-raspicast; echo "invalid sudoers rule"; exit 1; }
rm -f /etc/sudoers.d/010-raspicast-wifi  # older installs

chmod 755 "${SRC_DIR}/pi/pi-kiosk.sh" "${SRC_DIR}/pi/raspicast-cec.sh" \
  "${SRC_DIR}/deploy/make-cert.sh" 2>/dev/null || true
systemctl daemon-reload
systemctl enable raspicast-receiver.service raspicast-kiosk.service raspicast-cec.service >/dev/null 2>&1
# The kiosk owns tty1 — make sure the login getty never fights it for the console.
systemctl disable getty@tty1.service >/dev/null 2>&1 || true

# ---------------------------------------------------------------------------
progress 50 "Boot splash and silent boot"
install -d "$THEME_DIR"
install -m 644 "${SRC_DIR}/deploy/files/plymouth/raspicast.plymouth" "$THEME_DIR/"
install -m 644 "${SRC_DIR}/deploy/files/plymouth/raspicast.script"   "$THEME_DIR/"
install -m 644 "${SRC_DIR}/deploy/assets/boot-logo.png"             "$THEME_DIR/boot-logo.png"
if [ "$(/usr/sbin/plymouth-set-default-theme 2>/dev/null || true)" != raspicast ]; then
  /usr/sbin/plymouth-set-default-theme raspicast || warn "could not set the Plymouth theme"
fi
if [ -f "$CMDLINE" ]; then
  cp -n "$CMDLINE" "${CMDLINE}.raspicast.bak" 2>/dev/null || true
  cp -n "$CONFIG"  "${CONFIG}.raspicast.bak"  2>/dev/null || true
  # Kernel console to an unused VT so no boot text appears on HDMI.
  sed -i 's/\bconsole=tty1\b/console=tty3/' "$CMDLINE"
  for tok in quiet splash plymouth.ignore-serial-consoles logo.nologo \
             vt.global_cursor_default=0 loglevel=3 consoleblank=0 \
             cgroup_enable=memory cgroup_memory=1; do
    cmdline_ensure "$tok"
  done
  sed -i 's/  */ /g' "$CMDLINE"
  grep -q '^disable_splash=1' "$CONFIG" || printf '\n# RaspiCast: silent boot\ndisable_splash=1\n' >> "$CONFIG"
fi
# No login banner / MOTD flashing on the console before the kiosk.
: > /etc/issue
: > /etc/motd 2>/dev/null || true
touch "${USER_HOME}/.hushlogin" && chown "${PI_USER}:${PI_USER}" "${USER_HOME}/.hushlogin"

# ---------------------------------------------------------------------------
progress 53 "Hidden mouse cursor"
# cage always loads the Xcursor theme literally named "default", and Chromium
# its GTK cursor theme: both get a fully transparent cursor. pi-kiosk.sh also
# forces software cursors and parks the pointer in a corner.
make_blank_cursor() { # $1 = cursors dir
  install -d "$1"
  python3 - "$1/left_ptr" <<'PY' || warn "could not write the blank cursor"
import struct, os, sys
path = sys.argv[1]; W = H = 24; size = 24; TYPE_IMAGE = 0xfffd0002
file_hdr = b"Xcur" + struct.pack("<III", 16, 0x10000, 1)
toc      = struct.pack("<III", TYPE_IMAGE, size, 16 + 12)
chunk    = struct.pack("<9I", 36, TYPE_IMAGE, size, 1, W, H, 0, 0, 0)
chunk   += struct.pack("<%dI" % (W * H), *([0] * (W * H)))
with open(path, "wb") as f:
    f.write(file_hdr + toc + chunk)
names = {"default", "pointer", "text", "arrow", "xterm", "crosshair", "hand1",
         "hand2", "watch", "left_ptr_watch", "top_left_arrow", "progress", "wait"}
try: names |= set(os.listdir("/usr/share/icons/Adwaita/cursors"))
except OSError: pass
names.discard("left_ptr")
for name in sorted(names):
    p = os.path.join(os.path.dirname(path), name)
    if not os.path.lexists(p):
        os.symlink("left_ptr", p)
PY
}
put /usr/share/icons/raspicast-blank/index.theme <<'EOF'
[Icon Theme]
Name=raspicast-blank
Comment=Fully transparent cursor for the RaspiCast kiosk
EOF
make_blank_cursor /usr/share/icons/raspicast-blank/cursors
write_default_override() { # $1 = theme dir (…/icons/default)
  install -d "$1"
  # /usr/share/icons/default/index.theme may be an alternatives symlink: never write through it.
  [ -L "$1/index.theme" ] && rm -f "$1/index.theme"
  printf '[Icon Theme]\nName=default\nComment=RaspiCast kiosk: no cursor\nInherits=raspicast-blank\n' > "$1/index.theme"
  make_blank_cursor "$1/cursors"
}
write_default_override "${USER_HOME}/.local/share/icons/default"
chown -R "${PI_USER}:${PI_USER}" "${USER_HOME}/.local" 2>/dev/null || true
write_default_override /usr/share/icons/default
for v in 3.0 4.0; do
  install -d -o "$PI_USER" -g "$PI_USER" "${USER_HOME}/.config/gtk-$v"
  printf '[Settings]\ngtk-cursor-theme-name=raspicast-blank\ngtk-cursor-theme-size=24\n' \
    > "${USER_HOME}/.config/gtk-$v/settings.ini"
  chown "$PI_USER:$PI_USER" "${USER_HOME}/.config/gtk-$v/settings.ini"
done

# ---------------------------------------------------------------------------
progress 55 "Performance and resilience"
# Pi-OS adds --force-renderer-accessibility to Chromium: on a kiosk it only
# burns CPU. Keep --enable-remote-extensions (the force-h264 extension needs it).
if [ -f /etc/chromium.d/00-rpi-vars ]; then
  cp -n /etc/chromium.d/00-rpi-vars /etc/chromium.d.00-rpi-vars.raspicast.bak 2>/dev/null || true
  printf 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --enable-remote-extensions"\n' \
    | put /etc/chromium.d/00-rpi-vars
fi
# Persistent journal (capped), so a crash leaves a trail in the previous boot.
install -d -g systemd-journal -m 2755 /var/log/journal 2>/dev/null || true
put /etc/systemd/journald.conf.d/raspicast.conf <<'EOF'
[Journal]
Storage=persistent
SystemMaxUse=200M
EOF
systemctl restart systemd-journald 2>/dev/null || true
# Keep the long-lived Chromium resident instead of swapping it to zram early.
put /etc/sysctl.d/99-raspicast.conf <<'EOF'
vm.swappiness=10
vm.vfs_cache_pressure=50
EOF
sysctl -q --system 2>/dev/null || true

# ---------------------------------------------------------------------------
# Optional Pi 4 brcmfmac workaround: the firmware boots at country "world"
# (ch13 forbidden) and can crash-loop on some access points. Re-assert the
# country, harden the existing NetworkManager profile and keep re-associating.
if [ -n "$WIFI_SSID" ]; then
  progress 57 "Wi-Fi hardening (${WIFI_SSID})"
  for f in /lib/firmware/brcm/brcmfmac43455-sdio.raspberrypi,4-model-b.txt \
           /lib/firmware/brcm/brcmfmac43455-sdio.txt; do
    [ -f "$f" ] || continue
    grep -q "^ccode=${WIFI_COUNTRY}" "$f" || printf 'ccode=%s\nregrev=0\n' "$WIFI_COUNTRY" >> "$f"
  done
  if nmcli -t -f NAME con show 2>/dev/null | grep -qxF "$WIFI_SSID"; then
    nmcli con mod "$WIFI_SSID" connection.autoconnect yes connection.autoconnect-retries 0 \
      802-11-wireless.powersave 2 802-11-wireless-security.pmf 1 2>/dev/null || true
  else
    warn "NetworkManager profile '${WIFI_SSID}' not found — skipping its hardening"
  fi
  put /usr/local/sbin/raspicast-wifi-ensure.sh 755 <<'EOF'
#!/usr/bin/env bash
# Re-associate wlan0 until it has an IPv4 (rides through firmware crash/reload).
set -u
SSID="${WIFI_SSID:-}"
[ -n "$SSID" ] || exit 0
have_ip() { ip -4 addr show wlan0 2>/dev/null | grep -q 'inet '; }
have_ip && exit 0
for i in 1 2 3 4 5 6 7 8; do
  nmcli dev disconnect wlan0 >/dev/null 2>&1
  nmcli -w 25 con up "$SSID" ifname wlan0 >/dev/null 2>&1
  if have_ip; then logger -t raspicast-wifi "wlan0 associated on try $i"; exit 0; fi
  sleep 3
done
logger -t raspicast-wifi "wlan0 still down after 8 tries"
EOF
  put /etc/systemd/system/raspicast-wifi-ensure.service <<EOF
[Unit]
Description=Ensure wlan0 associates (Pi 4 brcmfmac workaround)
After=NetworkManager.service
Wants=NetworkManager.service

[Service]
Type=oneshot
Environment="WIFI_SSID=${WIFI_SSID}"
ExecStart=/usr/local/sbin/raspicast-wifi-ensure.sh
EOF
  put /etc/systemd/system/raspicast-wifi-ensure.timer <<'EOF'
[Unit]
Description=Periodically ensure wlan0 is associated (RaspiCast)

[Timer]
OnBootSec=20s
OnUnitActiveSec=2min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now raspicast-wifi-ensure.timer >/dev/null 2>&1 || true
fi

# Wi-Fi on: Raspberry Pi OS soft-blocks the radio when no Wi-Fi was set up in
# the imager (Settings › Wi-Fi then finds no networks). Unblock it, switch the
# NetworkManager radio on and set the regulatory country if none is set yet.
progress 58 "Wi-Fi radio"
/usr/sbin/rfkill unblock wifi 2>/dev/null || true
nmcli radio wifi on 2>/dev/null || true
if command -v raspi-config >/dev/null 2>&1 && [ -z "$(raspi-config nonint get_wifi_country 2>/dev/null || true)" ]; then
  raspi-config nonint do_wifi_country "$WIFI_COUNTRY" 2>/dev/null || warn "could not set the Wi-Fi country"
fi

# Restart the receiver when a network link comes up, so DIAL/SSDP advertises on it.
put /etc/NetworkManager/dispatcher.d/90-raspicast 755 <<'EOF'
#!/bin/sh
# RaspiCast: re-advertise the cast receiver when a link comes up.
case "$1" in wlan*|eth*|end*|enx*) ;; *) exit 0 ;; esac
case "$2" in
  up) systemctl is-active --quiet raspicast-receiver && systemctl restart raspicast-receiver ;;
esac
exit 0
EOF
rm -f /etc/NetworkManager/dispatcher.d/90-raspicast-wifi  # older installs

# ---------------------------------------------------------------------------
if [ "$(boot_state)" != "$BOOT_BEFORE" ]; then
  echo "Boot configuration changed — a reboot is required."
  update-initramfs -u 2>/dev/null || warn "update-initramfs not run (no initramfs?)"
  touch "${RUN_DIR}/setup-reboot"
fi
