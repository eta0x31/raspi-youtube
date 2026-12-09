#!/usr/bin/env bash
#
# RaspiCast — installer and updater for a Raspberry Pi 4/5 running Raspberry Pi
# OS (64-bit, Debian 13 "trixie").
#
#   curl -fsSL https://raw.githubusercontent.com/eta0x31/raspi-youtube/main/install.sh | sudo bash
#
# Installs (or updates to) the latest GitHub release: system packages, Node.js,
# the cage + Chromium kiosk, the HDMI-CEC remote, the silent boot with logo and
# the app. Safe to re-run at any time. The in-app updater runs this same script.
#
# Options (environment variables, remembered in /etc/raspicast/install.env):
#   RASPICAST_VERSION    release tag to install (default: latest release;
#                        "main" installs the main branch). Also accepted as the
#                        first argument: install.sh v1.2.0
#   RASPICAST_USER       user that runs the kiosk and the receiver (default: the
#                        user that called sudo, else the first regular user)
#   DEVICE_NAME          cast name shown in the YouTube app (default RaspiCast)
#   WIFI_SSID            harden this NetworkManager Wi-Fi profile (Pi 4
#                        brcmfmac workaround; default: off)
#   WIFI_COUNTRY         regulatory country for that workaround (default CH)
#   RASPICAST_MEDIA_URL  background media archive (.tar.gz) to fetch once when
#                        the device has none ("none" disables it)
#   RASPICAST_NO_REBOOT=1  do not reboot automatically after the first install
#
# Layout on the Pi:
#   /opt/raspicast/releases/<version>   one directory per installed release
#   /opt/raspicast/current              symlink to the active release
#   /opt/raspicast/data                 settings, logs, certificate, backgrounds,
#                                       update.log
#
# Internal entry point (used by stage 1 and deploy/dev-deploy.sh):
#   install.sh --local <source dir> <version>
set -Eeuo pipefail

REPO_DEFAULT="eta0x31/raspi-youtube"
ROOT=/opt/raspicast
RELEASES="$ROOT/releases"
DATA="$ROOT/data"
ETC_DIR=/etc/raspicast
ETC_ENV="$ETC_DIR/install.env"
RUN_DIR=/run/raspicast
APP_PORT=8099

# --- Output -----------------------------------------------------------------
# Progress markers ("::progress <pct> <text>", "::done", "::error", …) are read
# by the in-app updater from the log file. On a terminal they are shown as
# readable headings instead.
if [ -t 1 ]; then
  progress() { printf '\n\033[1;36m==> [%3s%%] %s\033[0m\n' "$1" "$2"; }
  marker()   { :; }
  warn()     { printf '\033[1;33m[warn] %s\033[0m\n' "$*"; }
else
  progress() { printf '::progress %s %s\n' "$1" "$2"; }
  marker()   { printf '::%s\n' "$*"; }
  warn()     { printf '[warn] %s\n' "$*"; }
fi
STEP="starting"
fail() {
  printf '::error %s\n' "$*"
  [ -t 1 ] && printf '\033[1;31mERROR: %s\033[0m\n' "$*" >&2
  exit 1
}
trap 'fail "${STEP} failed (line ${LINENO})"' ERR

[ "$(id -u)" -eq 0 ] || { echo "Please run as root: curl -fsSL … | sudo bash" >&2; exit 1; }

# --- Settings ---------------------------------------------------------------
# Values from the environment win; otherwise the ones remembered from the last
# install; otherwise the defaults below.
load_settings() {
  if [ -f "$ETC_ENV" ]; then
    # shellcheck disable=SC1090
    . "$ETC_ENV"
  fi
  RASPICAST_REPO="${RASPICAST_REPO:-$REPO_DEFAULT}"
  DEVICE_NAME="${DEVICE_NAME:-RaspiCast}"
  WIFI_SSID="${WIFI_SSID:-}"
  WIFI_COUNTRY="${WIFI_COUNTRY:-CH}"
  RASPICAST_MEDIA_URL="${RASPICAST_MEDIA_URL:-https://github.com/${RASPICAST_REPO}/releases/download/media/backgrounds.tar.gz}"
  if [ -z "${RASPICAST_USER:-}" ]; then
    if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
      RASPICAST_USER="$SUDO_USER"
    else
      RASPICAST_USER="$(getent passwd 1000 | cut -d: -f1 || true)"
    fi
  fi
  [ -n "${RASPICAST_USER:-}" ] || RASPICAST_USER=raspicast
}

save_settings() {
  install -d -m 755 "$ETC_DIR"
  cat > "$ETC_ENV" <<EOF
# RaspiCast install settings (written by install.sh, reused by updates).
# Environment variables passed to install.sh take precedence.
RASPICAST_REPO="\${RASPICAST_REPO:-${RASPICAST_REPO}}"
RASPICAST_USER="\${RASPICAST_USER:-${RASPICAST_USER}}"
DEVICE_NAME="\${DEVICE_NAME:-${DEVICE_NAME}}"
WIFI_SSID="\${WIFI_SSID:-${WIFI_SSID}}"
WIFI_COUNTRY="\${WIFI_COUNTRY:-${WIFI_COUNTRY}}"
RASPICAST_MEDIA_URL="\${RASPICAST_MEDIA_URL:-${RASPICAST_MEDIA_URL}}"
EOF
}

# Serialize installs (UI update vs. a manual run). The lock is inherited by
# stage 2 through exec.
take_lock() {
  [ "${RASPICAST_LOCKED:-}" = 1 ] && return 0
  install -d -m 755 "$RUN_DIR"
  exec 9> "$RUN_DIR/install.lock"
  flock -n 9 || fail "another install or update is already running"
  export RASPICAST_LOCKED=1
}

# --- Stage 1: download a release, hand over to its own installer -----------
# github.com/<repo>/releases/latest redirects to .../releases/tag/<tag> (no
# API rate limit); without any release it redirects to .../releases.
latest_tag() {
  local url
  url="$(curl -fsSLI --max-time 20 -o /dev/null -w '%{url_effective}' \
    "https://github.com/${RASPICAST_REPO}/releases/latest" 2>/dev/null || true)"
  case "$url" in */releases/tag/*) printf '%s\n' "${url##*/releases/tag/}" ;; esac
}

stage1() {
  load_settings
  take_lock
  STEP="Checking for the latest version"
  progress 2 "$STEP"
  local version="${1:-${RASPICAST_VERSION:-latest}}" url
  if [ "$version" = latest ]; then
    version="$(latest_tag)"
    if [ -z "$version" ]; then
      curl -fsSI --max-time 20 -o /dev/null "https://github.com/${RASPICAST_REPO}" \
        || fail "GitHub is not reachable — check the internet connection"
      warn "No GitHub release found for ${RASPICAST_REPO} — installing branch main"
      version=main
    fi
  fi
  case "$version" in *[!A-Za-z0-9._-]*|"") fail "invalid version name: ${version}" ;; esac
  marker "target ${version}"
  if [ "$version" = main ]; then
    url="https://codeload.github.com/${RASPICAST_REPO}/tar.gz/refs/heads/main"
  else
    url="https://codeload.github.com/${RASPICAST_REPO}/tar.gz/refs/tags/${version}"
  fi
  echo "Version: ${version}"

  STEP="Downloading ${version}"
  progress 5 "$STEP"
  local tmp; tmp="$(mktemp -d)"
  curl -fsSL --retry 3 "$url" -o "$tmp/src.tar.gz" || fail "could not download ${version} (does the release exist?)"
  install -d "$tmp/src"
  tar -xzf "$tmp/src.tar.gz" -C "$tmp/src" --strip-components=1
  [ -f "$tmp/src/install.sh" ] || fail "downloaded archive does not contain install.sh"
  rm -f "$tmp/src.tar.gz"
  # The new release installs itself: its own setup and build logic applies.
  exec bash "$tmp/src/install.sh" --local "$tmp/src" "$version" --cleanup-source
}

# --- Stage 2: install a source tree as a release, build, activate ----------
as_user() {
  runuser -u "$RASPICAST_USER" -- env HOME="$USER_HOME" \
    PATH="/usr/local/bin:/opt/nodejs/bin:/usr/bin:/bin" \
    npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false "$@"
}

ensure_user() {
  if ! id "$RASPICAST_USER" >/dev/null 2>&1; then
    echo "Creating user ${RASPICAST_USER}"
    useradd -m -s /bin/bash "$RASPICAST_USER"
  fi
  USER_HOME="$(getent passwd "$RASPICAST_USER" | cut -d: -f6)"
}

# An install made with the old rsync deploy kept code and data together in
# /opt/raspicast. Move the data into $DATA once and park the old code in
# /opt/raspicast/legacy-<date> (safe to delete afterwards).
migrate_legacy_layout() {
  [ -L "$ROOT/current" ] && return 0
  [ -f "$ROOT/src/receiver.js" ] || return 0
  echo "Migrating the previous installation in ${ROOT}"
  local f d legacy
  # The old receiver writes its state files at the old paths: stop it first.
  systemctl stop raspicast-receiver.service 2>/dev/null || true
  for f in .settings.json .access.json .system.json .data.json .resume.json .history.json; do
    [ -f "$ROOT/$f" ] && [ ! -e "$DATA/$f" ] && mv "$ROOT/$f" "$DATA/$f"
  done
  for d in logs .certs; do
    [ -d "$ROOT/$d" ] && [ ! -e "$DATA/$d" ] && mv "$ROOT/$d" "$DATA/$d"
  done
  for d in default-images default-videos default-fireplaces; do
    if [ -d "$ROOT/public/backgrounds/$d" ]; then
      install -d "$DATA/backgrounds/$d"
      find "$ROOT/public/backgrounds/$d" -maxdepth 1 -type f ! -name '.*' \
        -exec mv -n {} "$DATA/backgrounds/$d/" \;
    fi
  done
  legacy="$ROOT/legacy-$(date +%Y%m%d%H%M%S)"
  install -d "$legacy"
  for f in "$ROOT"/* "$ROOT"/.[!.]*; do
    [ -e "$f" ] || continue
    case "$(basename "$f")" in releases|data|current|legacy-*) continue ;; esac
    mv "$f" "$legacy/"
  done
  echo "Old program files moved to ${legacy} (can be deleted)."
}

# Fetch the background media once, if the device has none yet. Optional: the
# home screen falls back to a plain background without it.
fetch_media() {
  local bg="$DATA/backgrounds" d
  for d in default-images default-videos default-fireplaces; do install -d "$bg/$d"; done
  if find "$bg" -type f ! -name '.*' -print -quit | grep -q .; then return 0; fi
  [ "$RASPICAST_MEDIA_URL" = none ] && return 0
  echo "Downloading background media from ${RASPICAST_MEDIA_URL}"
  local tmp; tmp="$(mktemp -d)"
  if curl -fsSL --retry 2 "$RASPICAST_MEDIA_URL" -o "$tmp/media.tar.gz"; then
    tar -xzf "$tmp/media.tar.gz" -C "$bg" --no-same-owner || warn "background media archive is damaged"
  else
    warn "no background media found at ${RASPICAST_MEDIA_URL} — the home screen uses a plain background"
  fi
  rm -rf "$tmp"
}

http_version() {
  curl -fsS --max-time 3 "http://127.0.0.1:${APP_PORT}/api/version" 2>/dev/null \
    | sed -n 's/.*"current":"\([^"]*\)".*/\1/p' || true
}

# Wait until the restarted receiver answers with the expected version.
wait_for_app() {
  local want="$1"
  for _ in $(seq 1 90); do
    [ "$(http_version)" = "$want" ] && return 0
    sleep 1
  done
  return 1
}

stage2() {
  local src="$1" version="$2" cleanup_src="${3:-}"
  load_settings
  take_lock
  ensure_user
  save_settings
  local first_install=0
  [ -L "$ROOT/current" ] || [ -f "$ROOT/src/receiver.js" ] || first_install=1

  STEP="Preparing release ${version}"
  progress 8 "$STEP"
  case "$version" in *[!A-Za-z0-9._+-]*|"") fail "invalid version name: ${version}" ;; esac
  install -d -m 755 "$ROOT" "$RELEASES"
  install -d -o "$RASPICAST_USER" -g "$RASPICAST_USER" -m 755 "$DATA"
  migrate_legacy_layout
  local dir="$RELEASES/$version" active=""
  [ -L "$ROOT/current" ] && active="$(readlink -f "$ROOT/current")"
  # Never build into the running release: re-installing the same version gets
  # a fresh directory next to it.
  if [ "$dir" = "$active" ]; then dir="$RELEASES/${version}+$(date +%Y%m%d%H%M%S)"; fi
  if [ "$(readlink -f "$src")" != "$dir" ]; then
    rm -rf "$dir"
    install -d "$dir"
    tar -C "$src" --exclude=./node_modules --exclude=./.git -cf - . | tar -C "$dir" -xf -
    [ "$cleanup_src" = --cleanup-source ] && rm -rf "$(dirname "$src")"
  fi
  printf '%s\n' "$version" > "$dir/RELEASE"
  chown -R "$RASPICAST_USER:$RASPICAST_USER" "$dir" "$DATA"

  STEP="System setup"
  progress 10 "$STEP"
  install -d -m 755 "$RUN_DIR"
  rm -f "$RUN_DIR/setup-reboot"
  env PI_USER="$RASPICAST_USER" APP_ROOT="$ROOT" DATA_DIR="$DATA" SRC_DIR="$dir" \
    APP_PORT="$APP_PORT" DEVICE_NAME="$DEVICE_NAME" WIFI_SSID="$WIFI_SSID" \
    WIFI_COUNTRY="$WIFI_COUNTRY" RASPICAST_REPO="$RASPICAST_REPO" RUN_DIR="$RUN_DIR" \
    bash "$dir/deploy/setup.sh"

  STEP="Installing Node packages"
  progress 60 "$STEP"
  # One retry: npm on a freshly installed system occasionally fails on a
  # transient network error.
  if ! as_user bash -c "cd '$dir' && npm ci --omit=dev --no-progress"; then
    warn "npm ci failed — retrying once"
    as_user bash -c "cd '$dir' && npm ci --omit=dev --no-progress"
  fi

  STEP="Certificate and background media"
  progress 80 "$STEP"
  # Self-signed TLS cert for the screen-share sender page (made on the Pi so its
  # names carry the Pi's own address). Re-run deploy/make-cert.sh after an IP change.
  if [ ! -f "$DATA/.certs/cert.pem" ]; then
    as_user env RASPICAST_DATA_DIR="$DATA" bash "$dir/deploy/make-cert.sh" || warn "could not create the TLS certificate"
  fi
  fetch_media
  chown -R "$RASPICAST_USER:$RASPICAST_USER" "$DATA/backgrounds"

  STEP="Starting the new version"
  progress 90 "$STEP"
  ln -sfn "$dir" "$ROOT/current.new" && mv -Tf "$ROOT/current.new" "$ROOT/current"
  systemctl daemon-reload
  systemctl restart raspicast-receiver.service 9>&-  # do not pass the install lock on
  if ! wait_for_app "$version"; then
    if [ -n "$active" ] && [ -d "$active" ]; then
      warn "the new version did not start — rolling back to $(cat "$active/RELEASE" 2>/dev/null || basename "$active")"
      ln -sfn "$active" "$ROOT/current.new" && mv -Tf "$ROOT/current.new" "$ROOT/current"
      systemctl restart raspicast-receiver.service 9>&-
      journalctl -u raspicast-receiver.service -n 30 --no-pager || true
      fail "${version} did not start; the previous version is active again"
    fi
    journalctl -u raspicast-receiver.service -n 30 --no-pager || true
    [ "$first_install" = 1 ] || fail "the receiver did not start (journalctl -u raspicast-receiver)"
    warn "the receiver did not answer yet — it starts after the reboot"
  fi

  STEP="Cleaning up"
  progress 97 "$STEP"
  # Keep the active and the previous release (for a quick manual rollback).
  local keep_prev="${active:-}" d
  for d in "$RELEASES"/*; do
    [ -d "$d" ] || continue
    [ "$d" = "$dir" ] || [ "$d" = "$keep_prev" ] || rm -rf "$d"
  done

  progress 100 "RaspiCast ${version} is installed"
  if [ -f "$RUN_DIR/setup-reboot" ]; then
    marker "reboot-required"
    touch "$RUN_DIR/reboot-required"
  fi
  marker "done ${version}"

  # The kiosk browser picks up the new UI, extension and flags on a restart.
  # From the UI: a few seconds later, so the progress screen can show "done".
  if [ "$first_install" = 0 ]; then
    if [ -n "${RASPICAST_FROM_UI:-}" ]; then
      systemd-run --quiet --collect --on-active=4 \
        systemctl restart raspicast-kiosk.service raspicast-cec.service 9>&- || true
    else
      systemctl restart raspicast-kiosk.service raspicast-cec.service 9>&- || true
    fi
  fi

  if [ "$first_install" = 1 ] && [ -z "${RASPICAST_FROM_UI:-}" ]; then
    echo
    echo "Installation complete. The kiosk starts after a reboot."
    if [ -z "${RASPICAST_NO_REBOOT:-}" ]; then
      echo "Rebooting in 10 seconds (Ctrl+C to cancel) …"
      sleep 10
      systemctl reboot
    fi
  elif [ -f "$RUN_DIR/reboot-required" ] && [ -z "${RASPICAST_FROM_UI:-}" ]; then
    echo "Boot settings changed — reboot to apply them (sudo reboot)."
  fi
}

case "${1:-}" in
  --local)
    [ $# -ge 3 ] || { echo "usage: install.sh --local <source dir> <version>" >&2; exit 1; }
    stage2 "$2" "$3" "${4:-}" ;;
  -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
  *) stage1 "${1:-}" ;;
esac
