#!/usr/bin/env bash
# Generate a short test MIDI (C major arpeggio + chord) and play it into FluidSynth.
# Usage: ./test-note.sh [client:port]   (default: 128:0, the 'audiopi' port)
set -euo pipefail

PORT="${1:-128:0}"
MIDI_FILE="${MIDI_FILE:-/tmp/test.mid}"

python3 - "$MIDI_FILE" <<'PY'
import struct, sys

def var(n):
    parts = [n & 0x7F]
    n >>= 7
    while n:
        parts.append((n & 0x7F) | 0x80)
        n >>= 7
    return bytes(reversed(parts))

def chunk(tag, data):
    return tag + struct.pack(">I", len(data)) + data

events = []
for note in (60, 64, 67, 72):          # C4 E4 G4 C5
    events.append((0, bytes([0x90, note, 90])))
    events.append((500, bytes([0x80, note, 0])))
for note in (60, 64, 67):              # C major chord
    events.append((0, bytes([0x90, note, 80])))
events.append((2000, bytes([0x80, 60, 0])))
events.append((0, bytes([0x80, 64, 0])))
events.append((0, bytes([0x80, 67, 0])))

track = b"".join(var(delta) + data for delta, data in events) + b"\x00\xff\x2f\x00"
header = chunk(b"MThd", struct.pack(">HHH", 0, 1, 480))
with open(sys.argv[1], "wb") as fh:
    fh.write(header + chunk(b"MTrk", track))
PY

echo "ports:"
aplaymidi -l || true
echo "playing $MIDI_FILE -> $PORT"
aplaymidi -p "$PORT" "$MIDI_FILE"
echo played
