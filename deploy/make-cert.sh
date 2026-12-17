#!/usr/bin/env bash
# Generate a self-signed TLS cert for the screen-share sender page.
#
# The sender's browser only allows getDisplayMedia (screen capture) in a secure
# context. The kiosk reaches the receiver over http://localhost (already secure),
# but the Mac reaches it over the LAN IP — so the receiver serves the sender page
# over HTTPS too (src/Bridge.js), which needs a cert. This makes one.
#
# The cert is self-signed, so the browser shows a one-time warning: click
# "Advanced" -> "proceed". Only Screen Cast uses HTTPS; the hub, Remote and
# Settings stay on plain HTTP, and /share over HTTP explains the warning first. Subject Alternative Names cover localhost,
# raspicast.local and every current IPv4 so the common hosts match cleanly.
#
# Output: <data dir>/.certs/cert.pem + key.pem — the data dir is
# $RASPICAST_DATA_DIR (on the Pi /opt/raspicast/data), else the repository root.
# It overwrites, so re-run after the Pi's IP changes to refresh the SANs.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${RASPICAST_DATA_DIR:-$ROOT}/.certs"
mkdir -p "$OUT"

# Collect current IPv4 addresses (Linux `ip`, macOS `ifconfig`), always + 127.0.0.1.
ips() {
  if command -v ip >/dev/null 2>&1; then
    ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1
  else
    ifconfig 2>/dev/null | awk '/inet /{print $2}' | grep -v '^127\.'
  fi
}

SAN="DNS:localhost,DNS:raspicast.local,IP:127.0.0.1"
while IFS= read -r ip; do
  [ -n "$ip" ] && SAN="$SAN,IP:$ip"
done < <(ips)

echo "make-cert: SANs = $SAN"

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$OUT/key.pem" -out "$OUT/cert.pem" \
  -days 3650 -subj "/CN=RaspiCast" \
  -addext "subjectAltName=$SAN" >/dev/null 2>&1

chmod 600 "$OUT/key.pem"
echo "make-cert: wrote $OUT/cert.pem and $OUT/key.pem (valid 10 years)"
