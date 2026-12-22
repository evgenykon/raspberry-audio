#!/usr/bin/env bash
# Install the audio-server binary (built in GitHub Actions) and its systemd unit on the Pi.
# Run on the Pi: sudo ./install.sh
set -euo pipefail

REPO="${REPO:-evgenykon/raspberry-audio}"
URL="https://github.com/${REPO}/releases/latest/download/audio-server"
BIN="/usr/local/bin/audio-server"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $EUID -ne 0 ]]; then
  echo "run with sudo" >&2
  exit 1
fi

echo "==> downloading $URL"
tmp="$(mktemp)"
curl -fsSL -o "$tmp" "$URL"
if ! file "$tmp" | grep -q 'ARM aarch64\|ARM64'; then
  echo "downloaded file is not an aarch64 binary:" >&2
  file "$tmp" >&2
  rm -f "$tmp"
  exit 1
fi
install -m755 "$tmp" "$BIN"
rm -f "$tmp"

echo "==> systemd unit"
install -m644 "$SCRIPT_DIR/audio-server.service" /etc/systemd/system/audio-server.service
systemctl daemon-reload
systemctl enable audio-server.service
systemctl restart audio-server.service
sleep 1
systemctl --no-pager --lines=3 status audio-server.service || true
curl -fsS http://127.0.0.1:3000/healthz && echo
