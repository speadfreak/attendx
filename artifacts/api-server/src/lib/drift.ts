/**
 * Phase 9 Section 4.2 — confidence-drift auto-recalibration monitor.
 *
 * Tracks, per gate device, the rolling ratio of review-routed vs committed
 * face-match outcomes (the same signal the Phase 5 Confidence Heatmap
 * visualizes). When a device's RECENT ratio spikes far above its OWN
 * historical baseline, something changed in the physical world — camera
 * angle nudged, lighting collapsed, lens smeared. The spec is explicit:
 * the system must NOTIFY, never silently degrade.
 *
 * Pure in-memory rolling windows on purpose: drift is a live-ops signal,
 * not a durable record — the audit entry written when a drift fires IS
 * the durable record.
 */

export interface DeviceOutcome {
  at: number;
  committed: number;
  review: number;
}

interface DeviceWindow {
  outcomes: DeviceOutcome[];
  /** Last time a drift fired for this device (cooldown gate). */
  lastDriftAt: number;
}

const WINDOW_MS = 90 * 60 * 1000; // keep 90 minutes of outcomes
const RECENT_MS = 10 * 60 * 1000; // "recent" = last 10 minutes
const BASELINE_MIN_BATCHES = 8; // need this much history to trust a baseline
const RECENT_MIN_BATCHES = 3; // need this much recent traffic to judge
/** Review-ratio jump considered a physical-world drift (2.5x baseline). */
const DRIFT_FACTOR = 2.5;
/** And the recent ratio must exceed this absolute floor (noise guard). */
const DRIFT_FLOOR = 0.12;
/** One drift notification per device per cooldown — no alert storms. */
const DRIFT_COOLDOWN_MS = 30 * 60 * 1000;

const devices = new Map<string, DeviceWindow>();

function windowFor(deviceId: string): DeviceWindow {
  let entry = devices.get(deviceId);
  if (!entry) {
    entry = { outcomes: [], lastDriftAt: 0 };
    devices.set(deviceId, entry);
  }
  return entry;
}

function ratio(batches: DeviceOutcome[]): number | null {
  const committed = batches.reduce((s, b) => s + b.committed, 0);
  const review = batches.reduce((s, b) => s + b.review, 0);
  const total = committed + review;
  if (total === 0) return null;
  return review / total;
}

export function recordDeviceOutcome(deviceId: string, committed: number, review: number): void {
  if (!deviceId || deviceId === "unknown") return;
  const entry = windowFor(deviceId);
  const now = Date.now();
  entry.outcomes.push({ at: now, committed, review });
  while (entry.outcomes.length > 0 && now - entry.outcomes[0].at > WINDOW_MS) entry.outcomes.shift();
}

export interface ConfidenceDriftDetail {
  deviceId: string;
  recentRatio: number;
  baselineRatio: number;
  recentBatches: number;
  baselineBatches: number;
}

/**
 * Returns drift detail when the device's recent review-routing ratio has
 * spiked far above its own baseline, else null. Cooldown-gated so a single
 * physical event produces one notification, not a stream.
 */
export function checkConfidenceDrift(deviceId: string): ConfidenceDriftDetail | null {
  if (!deviceId || deviceId === "unknown") return null;
  const entry = windowFor(deviceId);
  const now = Date.now();
  if (now - entry.lastDriftAt < DRIFT_COOLDOWN_MS) return null;

  const recent = entry.outcomes.filter((b) => now - b.at <= RECENT_MS);
  const baseline = entry.outcomes.filter((b) => now - b.at > RECENT_MS);
  if (recent.length < RECENT_MIN_BATCHES || baseline.length < BASELINE_MIN_BATCHES) return null;

  const recentRatio = ratio(recent);
  const baselineRatio = ratio(baseline);
  if (recentRatio === null || baselineRatio === null) return null;

  const spiked = recentRatio > DRIFT_FLOOR && recentRatio > baselineRatio * DRIFT_FACTOR;
  if (!spiked) return null;

  entry.lastDriftAt = now;
  return {
    deviceId,
    recentRatio: Math.round(recentRatio * 100) / 100,
    baselineRatio: Math.round(baselineRatio * 100) / 100,
    recentBatches: recent.length,
    baselineBatches: baseline.length,
  };
}
