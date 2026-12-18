/**
 * AttendX Arduino Lab — connection-stability instrumentation.
 *
 * Three problems this module solves, all born from the field finding that the
 * Uno kept getting ADDED then REMOVED in chrome://device-log every 10–20 s:
 *
 * 1. BOOT DIAGNOSTIC PARSING — every AttendX sketch now emits, as the very
 *    first serial write after ANY reset, the line
 *      {"event":"boot","reset_cause":"BORF","mcusr":2,"fw":"..."}
 *    with the ATmega328P MCUSR flag captured in .init3 before the Arduino
 *    core can wipe it. This turns every silent reboot into hard evidence:
 *    BORF = brown-out (power sag), WDRF = watchdog, EXTRF = external reset
 *    / USB re-enumeration, PORF = clean power-on.
 *
 * 2. RESET-CYCLE DETECTION — navigator.serial connect/disconnect events are
 *    tracked per USB identity in a rolling 60 s window. Two or more
 *    disconnects inside the window mean the board is power-cycling, which is
 *    a wiring/supply problem, not a software one — the page surfaces a clear
 *    banner instead of leaving the user staring at an empty picker.
 *
 * 3. RECONNECT BACKOFF LADDER — a genuinely transient blip (someone bumped
 *    the cable) should not force the user back through the picker. The page
 *    retries the last authorized port at 1 s → 2 s → 5 s, capped at 10 s,
 *    while the cycle banner above keeps warning if the cycling continues.
 */

import type { SerialPortInfo } from "./serial";

// ─────────────────────────────────────────────────────────────────────────────
// Boot diagnostic line parsing (Section 1 ↔ Section 3 contract)
// ─────────────────────────────────────────────────────────────────────────────

export type ResetCause = "PORF" | "EXTRF" | "BORF" | "WDRF" | "UNKNOWN";

export interface BootReport {
  cause: ResetCause;
  /** Raw MCUSR snapshot reported by the firmware (decimal), when present. */
  mcusr: number | null;
  /** Firmware version string from the boot line, when present. */
  fw: string | null;
}

const BOOT_EVENT_RE = /"event"\s*:\s*"boot"/;
const KNOWN_CAUSES: readonly ResetCause[] = ["PORF", "EXTRF", "BORF", "WDRF"];

/**
 * Parse one serial line into a BootReport, or null when the line is not a
 * boot diagnostic. Tolerates ATX1-prefixed variants and whitespace so the
 * same parser serves the direct Web Serial monitor and the remote bridge.
 */
export function parseBootLine(text: string): BootReport | null {
  const line = text.trim();
  if (!BOOT_EVENT_RE.test(line)) return null;
  const jsonStart = line.indexOf("{");
  if (jsonStart < 0) return null;
  try {
    const payload = JSON.parse(line.slice(jsonStart)) as Record<string, unknown>;
    if (payload["event"] !== "boot") return null;
    const rawCause = payload["reset_cause"];
    const cause =
      typeof rawCause === "string" && KNOWN_CAUSES.includes(rawCause.toUpperCase() as ResetCause)
        ? (rawCause.toUpperCase() as ResetCause)
        : "UNKNOWN";
    const mcusr =
      typeof payload["mcusr"] === "number" && Number.isFinite(payload["mcusr"]) && payload["mcusr"] >= 0
        ? (payload["mcusr"] as number)
        : null;
    const fw = typeof payload["fw"] === "string" && payload["fw"].length > 0 ? (payload["fw"] as string) : null;
    return { cause, mcusr, fw };
  } catch {
    return null;
  }
}

export interface ResetCauseInfo {
  headline: string;
  detail: string;
  tone: "ok" | "info" | "warn" | "danger";
}

/**
 * What each MCUSR flag means for the user, in plain hardware language. The
 * BORF entry is the smoking-gun message: brown-out = the 5V rail sagged and
 * the MCU reset — power or wiring, not software.
 */
export const RESET_CAUSE_INFO: Record<ResetCause, ResetCauseInfo> = {
  PORF: {
    headline: "Board reports a clean power-on reset (PORF)",
    detail:
      "Fresh power-up with no fault flags — this is the healthy signature you want to see after the board has been stable for a while.",
    tone: "ok",
  },
  EXTRF: {
    headline: "Board was reset externally (EXTRF)",
    detail:
      "The RESET button was pressed or the USB link re-enumerated. Benign on its own — but repeated EXTRF cycling alongside disconnects means the USB connection itself is dropping (cable, port, or connector).",
    tone: "info",
  },
  BORF: {
    headline: "Device reports brown-out reset — check power supply",
    detail:
      "BORF means the 5V rail sagged below the brown-out threshold and the MCU reset to protect itself. The usual culprits: a fan/motor or other high-draw component fed from the Arduino's 5V pin or the USB rail, a loose wire shorting, or a weak USB supply. This is a power/wiring problem, not a software problem — power the load separately, add a flyback diode across the motor, and put a 100–470 µF capacitor across the Arduino's 5V/GND.",
    tone: "danger",
  },
  WDRF: {
    headline: "Board reports a watchdog reset (WDRF)",
    detail:
      "The firmware hung and the watchdog rebooted it, or a supply glitch corrupted execution. If it repeats, check the sketch loop for a blocking hang and verify the supply with the BORF checklist.",
    tone: "warn",
  },
  UNKNOWN: {
    headline: "Board rebooted — reset cause not reported",
    detail:
      "The running firmware does not carry the MCUSR boot diagnostic. Flash the latest AttendX firmware (any built-in sketch or hardware/arduino/*.ino) to get hard reset-cause evidence on every boot.",
    tone: "info",
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Reset-cycle detection (rolling window per USB identity)
// ─────────────────────────────────────────────────────────────────────────────

export type PortCycleKind = "connect" | "disconnect";

/** Window for the repeated-disconnect verdict. */
const CYCLE_WINDOW_MS = 60_000;
/** 2+ disconnects inside the window = the board is power-cycling. */
const CYCLE_ALERT_THRESHOLD = 2;

interface CycleEvent {
  kind: PortCycleKind;
  at: number;
}

export interface CycleWarning {
  /** Disconnect count inside the window. */
  cycles: number;
  /** Human label, e.g. "3 disconnects in the last 60 s". */
  label: string;
  /** First event of the current window. */
  since: Date;
}

/**
 * Rolling connect/disconnect tracker keyed on USB identity (vendor:product),
 * so a board that re-enumerates with a fresh SerialPort object — exactly what
 * a brownout loop produces — still counts as the same device.
 */
export class ResetCycleMonitor {
  private events: CycleEvent[] = [];
  private key: string | null = null;

  /** Stable identity for a port that survives USB re-enumeration. */
  static keyForPort(info: SerialPortInfo | null | undefined): string {
    if (!info || info.usbVendorId === undefined) return "unknown";
    return `${info.usbVendorId.toString(16).padStart(4, "0")}:${(info.usbProductId ?? 0).toString(16).padStart(4, "0")}`;
  }

  /** Record one navigator.serial connect/disconnect event for a device. */
  record(kind: PortCycleKind, info: SerialPortInfo | null | undefined): void {
    const key = ResetCycleMonitor.keyForPort(info);
    if (key !== this.key) {
      // A different device started cycling — the old history is irrelevant.
      this.key = key;
      this.events = [];
    }
    this.events.push({ kind, at: Date.now() });
    this.prune();
  }

  /** Verdict for the tracked device, or null when it looks stable. */
  assess(): CycleWarning | null {
    this.prune();
    const disconnects = this.events.filter((e) => e.kind === "disconnect").length;
    if (disconnects < CYCLE_ALERT_THRESHOLD) return null;
    const first = this.events[0];
    return {
      cycles: disconnects,
      label: `${disconnects} disconnect${disconnects === 1 ? "" : "s"} in the last ${Math.round(CYCLE_WINDOW_MS / 1000)} s`,
      since: new Date(first ? first.at : Date.now()),
    };
  }

  private prune(): void {
    const cutoff = Date.now() - CYCLE_WINDOW_MS;
    this.events = this.events.filter((e) => e.at >= cutoff);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Auto-reconnect backoff ladder
// ─────────────────────────────────────────────────────────────────────────────

/** Delays between auto-reconnect attempts: 1 s → 2 s → 5 s, then capped. */
export const RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 5_000];
export const RECONNECT_BACKOFF_CAP_MS = 10_000;
/** Give up after this many attempts — the user picks the moment to stop. */
export const RECONNECT_MAX_ATTEMPTS = 8;

/** Delay before attempt N (1-based): 1 s, 2 s, 5 s, then 10 s forever. */
export function backoffDelayMs(attempt: number): number {
  const n = Math.max(1, attempt);
  if (n <= RECONNECT_BACKOFF_MS.length) return RECONNECT_BACKOFF_MS[n - 1] as number;
  return RECONNECT_BACKOFF_CAP_MS;
}
