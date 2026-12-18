#!/usr/bin/env bash
# ============================================================================
# AttendX — ATmega328P fuse / BODLEVEL audit (the brownout investigation)
# ============================================================================
#
# WHY: the Uno was ADD/REMOVE-cycling in chrome://device-log every 10–20 s.
# The sketch now reports the reset cause (PORF/EXTRF/BORF/WDRF) on every boot;
# this script reads the FUSES so you know how close to the edge the supply is
# allowed to sag before the MCU brown-outs — the companion half of the boot
# diagnostic. If efuse BODLEVEL is 2.7 V (the Uno R3 factory default) and the
# boot line keeps saying BORF, your rail is dipping below 2.7 V under load —
# that is a hard power problem, not a software one.
#
# USAGE:
#   ./read-uno-fuses.sh /dev/ttyACM0
#
# REQUIREMENTS:
#   avrdude (sudo apt install avrdude) — and the user in the dialout group.
#   Close EVERY serial monitor first (the Arduino Lab included): a serial
#   port is single-tenant and avrdude cannot talk to a busy port.
#
# WHAT IT READS:
#   lfuse / hfuse / efuse via avrdude -U <fuse>:r:-:h, then decodes:
#     - BODLEVEL (efuse bits 2..0) — brown-out detector trigger voltage
#     - WDTON     (hfuse bit 6)    — watchdog always-on fuse
#     - SPIEN     (hfuse bit 5)    — serial programming enable
#     - RSTDISBL  (hfuse bit 7)    — reset pin disabled (would be alarming)
# ============================================================================
set -euo pipefail

PORT="${1:-/dev/ttyACM0}"

if ! command -v avrdude >/dev/null 2>&1; then
  echo "ERROR: avrdude not installed — run: sudo apt install avrdude" >&2
  exit 1
fi

echo ">> Auditing ATmega328P fuses on ${PORT}"
echo ">> (close every serial monitor first — the port is single-tenant)"

read_fuse() {
  local fuse="$1"
  local value
  value="$(avrdude -q -q -p atmega328p -c arduino -P "${PORT}" -U "${fuse}:r:-:h" 2>/dev/null | tail -n 1 | tr -d '[:space:]')"
  if [[ -z "${value}" ]]; then
    echo "ERROR: could not read ${fuse} — is the board plugged in, is another program holding the port?" >&2
    exit 1
  fi
  echo "${value}"
}

LF="$(read_fuse lfuse)"
HF="$(read_fuse hfuse)"
EF="$(read_fuse efuse)"

hex_to_int() {
  local v="${1#0x}"
  echo "$(( 16#${v} ))"
}

LF_I="$(hex_to_int "${LF}")"
HF_I="$(hex_to_int "${HF}")"
EF_I="$(hex_to_int "${EF}")"

echo ""
echo "FUSES: lfuse=${LF}  hfuse=${HF}  efuse=${EF}"
echo ""

# ── BODLEVEL: efuse bits 2..0 (ATmega328P datasheet, Table 28-8) ────────────
BOD_BITS=$(( EF_I & 0x07 ))
case "${BOD_BITS}" in
  7) BOD="disabled — no brown-out protection: the MCU keeps running through supply sags (corruption territory)" ;;
  6) BOD="1.8 V" ;;
  5) BOD="2.7 V (Arduino Uno R3 factory default)" ;;
  4) BOD="4.3 V" ;;
  *) BOD="reserved value (${BOD_BITS}) — treat as factory default" ;;
esac

# ── Interesting hfuse bits ──────────────────────────────────────────────────
WDTON=$(( (HF_I >> 6) & 1 ))
SPIEN=$(( (HF_I >> 5) & 1 ))
RSTDISBL=$(( (HF_I >> 7) & 1 ))

echo "BODLEVEL (brown-out trigger): ${BOD}"
echo "WDTON (watchdog always-on):   ${WDTON} (0 = normal — watchdog controlled by firmware)"
echo "SPIEN (serial programming):   ${SPIEN} (1 = normal)"
if (( RSTDISBL )); then
  echo "RSTDISBL: RESET PIN DISABLED — alarming configuration, reprogram hfuse"
fi

echo ""
echo ">> How to read this against the boot diagnostic:"
echo ">>   BORF + BODLEVEL 2.7 V  → the 5 V rail is dipping below 2.7 V under load."
echo ">>                          Fan/motor on the Arduino 5 V pin or the USB rail is the"
echo ">>                          classic cause — see hardware/ARDUINO-POWER-STABILITY.md."
echo ">>   BORF + BODLEVEL disabled → the rail is collapsing deep enough to reset via"
echo ">>                          PORF/EXTRF instead; supply integrity is even worse."
echo ">>   PORF/EXTRF repeating   → USB re-enumeration / cable, not the BOD path."
echo ">> After the hardware fix (separate fan supply, flyback diode, bulk cap), re-run"
echo ">> this script and watch the serial boot line flip from BORF to PORF/EXTRF."
