#!/usr/bin/env bash
#
# Development deploy: install the local working tree on a Pi, without a GitHub
# release. Uses the same install path as a release (install.sh --local), so the
# result is identical, just with the version "dev-<time>".
#
#   deploy/dev-deploy.sh <user>@<host>          sync + install + restart
#   deploy/dev-deploy.sh <user>@<host> logs     follow the receiver + kiosk logs
#
# Needs ssh access to the Pi (sudo asks for the password when required).
# Extra ssh options via SSH_OPTS, e.g. SSH_OPTS="-p 2222".
set -euo pipefail

TARGET="${1:?usage: dev-deploy.sh <user>@<host> [logs]}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC2206
SSH=(ssh ${SSH_OPTS:-})

case "${2:-deploy}" in
  logs) exec "${SSH[@]}" -t "$TARGET" "journalctl -u raspicast-receiver -u raspicast-kiosk -f -n 100" ;;
  deploy) ;;
  *) echo "usage: dev-deploy.sh <user>@<host> [logs]" >&2; exit 1 ;;
esac

VERSION="dev-$(date +%Y%m%d-%H%M%S)"
SRC="raspicast-src"   # in the remote user's home

echo "==> Syncing the working tree to ${TARGET}:~/${SRC}"
rsync -az --delete -e "${SSH[*]}" \
  --exclude '.git' --exclude 'node_modules' --exclude '.DS_Store' \
  --exclude '/logs/' --exclude '/.certs/' --exclude '/.*.json' --exclude '/.*.json.*' \
  --exclude '/update.log' \
  --exclude '/e2e/.env' --exclude '/e2e/test-results/' --exclude '/e2e/playwright-report/' \
  "${REPO_ROOT}/" "${TARGET}:${SRC}/"

echo "==> Installing ${VERSION}"
"${SSH[@]}" -t "$TARGET" "sudo RASPICAST_NO_REBOOT=1 bash ~/${SRC}/install.sh --local ~/${SRC} ${VERSION}"
