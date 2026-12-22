#!/usr/bin/env bash
# Provision Raspberry Pi OS Lite as a headless MIDI synth (FluidSynth).
# Run: sudo ./setup.sh   (env: AUDIO_DEVICE, GAIN, SOUND_FONT, SERVICE_USER, NEW_HOSTNAME)
set -euo pipefail

AUDIO_DEVICE="${AUDIO_DEVICE:-hw:Loopback,0,0}"
GAIN="${GAIN:-0.5}"
SOUND_FONT="${SOUND_FONT:-/usr/share/sounds/sf2/FluidR3_GM.sf2}"
SERVICE_USER="${SERVICE_USER:-${SUDO_USER:-$(id -un)}}"
HOSTNAME_NEW="${NEW_HOSTNAME:-}"

if [[ $EUID -ne 0 ]]; then
  echo "run with sudo" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> apt packages"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
  fluidsynth fluid-soundfont-gm alsa-utils

if [[ -n "$HOSTNAME_NEW" ]]; then
  echo "==> hostname -> $HOSTNAME_NEW"
  old="$(cat /etc/hostname)"
  echo "$HOSTNAME_NEW" > /etc/hostname
  [[ -n "$old" ]] && sed -i "s/$old/$HOSTNAME_NEW/g" /etc/hosts
  hostnamectl set-hostname "$HOSTNAME_NEW"
fi

echo "==> systemd unit (user=$SERVICE_USER, device=$AUDIO_DEVICE, gain=$GAIN)"
install -Dm644 "$SCRIPT_DIR/systemd/fluidsynth.service" /tmp/fluidsynth.service.new
sed -i \
  -e "s|^User=.*|User=$SERVICE_USER|" \
  -e "s|^Group=.*|Group=audio|" \
  -e "s|^Environment=SOUND_FONT=.*|Environment=SOUND_FONT=$SOUND_FONT|" \
  -e "s|-g 0\.5|-g $GAIN|" \
  -e "s|audio\.alsa\.device=hw:0,0|audio.alsa.device=$AUDIO_DEVICE|" \
  /tmp/fluidsynth.service.new
install -m644 /tmp/fluidsynth.service.new /etc/systemd/system/fluidsynth.service
rm -f /tmp/fluidsynth.service.new

echo "==> udev rule"
install -Dm644 "$SCRIPT_DIR/udev/90-midi-fluidsynth.rules" /etc/udev/rules.d/90-midi-fluidsynth.rules

echo "==> ALSA loopback module (for the VU meter bridge)"
install -Dm644 "$SCRIPT_DIR/systemd/snd-aloop.conf" /etc/modules-load.d/snd-aloop.conf
modprobe snd-aloop || true

echo "==> ALSA softvol output (AudioPiBoost)"
install -Dm644 "$SCRIPT_DIR/alsa/asound.conf" /etc/asound.conf

systemctl daemon-reload
udevadm control --reload
systemctl enable --now fluidsynth.service

sleep 2
echo "==> status"
systemctl --no-pager --lines=5 status fluidsynth.service || true
aconnect -l || true
echo "done"
