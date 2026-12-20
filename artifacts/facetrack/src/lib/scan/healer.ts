/**
 * Phase 9 — Auto-Healer: self-correcting reliability for the scan pipeline.
 *
 * Software twin of the Arduino gate watchdog:
 *  1. STALL WATCHDOG — no frame processed within watchdogMs while the stream
 *     is nominally live → tear down and reinitialize the detection worker
 *     (and notify the camera holder via onRestart so a dead video track can
 *     be re-requested too).
 *  2. LATENCY-TREND RECYCLE — steady per-frame latency climb across a
 *     session is the classic long-running-tfjs memory-leak symptom; the
 *     worker is recycled proactively (intended to fire during a quiet,
 *     low-motion moment via onRecycleCheck) instead of waiting for a freeze.
 *  3. DEGRADATION LADDER — restarts that don't fix sustained slowness step
 *     the pipeline DOWN (lower resolution / reduced fps) rather than
 *     continuing to struggle; every step is reported so the operator sees
 *     WHY the device changed.
 *  4. Every action is reported with the [AUTO-HEALED] tag → server audit
 *     trail, visually distinct from manual admin actions.
 */

export type HealAction = "watchdog-restart" | "latency-recycle" | "degrade-step-down" | "recovered";

export interface HealerOptions {
  /** Label used in audit payload (device id or tile key). */
  subject: string;
  /** No successful frame for this long → restart (default 5s). */
  watchdogMs?: number;
  /** Called to actually restart the pipeline; resolves false on failure. */
  onRestart: () => Promise<boolean>;
  /**
   * Called when the ladder decides to step down a level. Returns false when
   * the pipeline refuses (already at the lightest config) — the healer
   * stops escalating further.
   */
  onStepDown?: (level: number) => Promise<boolean>;
  /** Optional gate: recycle-for-latency only when the scene is quiet. */
  onRecycleCheck?: () => boolean;
  /** Every action flows through here (metrics reporter → server audit). */
  report: (action: HealAction, detail: Record<string, unknown>) => void;
  /** True while the pipeline is supposed to be running. */
  isActive: () => boolean;
}

interface LatencyPoint {
  at: number;
  ms: number;
}

const WATCHDOG_POLL_MS = 2_000;
const TREND_POLL_MS = 30_000;
const RESTART_COOLDOWN_MS = 8_000;
/** Median latency below this counts as healthy — no trend recycling. */
const HEALTHY_MEDIAN_MS = 80;
/** After this many restarts in the ladder window, start stepping down. */
const LADDER_RESTART_TRIGGER = 2;

export class ScanAutoHealer {
  private opts: HealerOptions;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private trendTimer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt = Date.now();
  private lastRestartAt = 0;
  private restarts: number[] = [];
  private latency: LatencyPoint[] = [];
  private degradedLevel = 0;
  private stalled = false;

  constructor(opts: HealerOptions) {
    this.opts = opts;
  }

  start(): void {
    this.stop();
    this.lastFrameAt = Date.now();
    this.watchdogTimer = setInterval(() => {
      if (!this.opts.isActive()) return;
      const idleFor = Date.now() - this.lastFrameAt;
      if (idleFor > (this.opts.watchdogMs ?? 5_000)) {
        void this.fireWatchdog();
      }
    }, WATCHDOG_POLL_MS);
    this.trendTimer = setInterval(() => void this.checkTrend(), TREND_POLL_MS);
  }

  stop(): void {
    if (this.watchdogTimer !== null) clearInterval(this.watchdogTimer);
    if (this.trendTimer !== null) clearInterval(this.trendTimer);
    this.watchdogTimer = null;
    this.trendTimer = null;
    this.stalled = false;
  }

  /** The scan loop calls this on every successfully processed frame. */
  markFrame(latencyMs?: number): void {
    this.lastFrameAt = Date.now();
    if (this.stalled) {
      this.stalled = false;
      this.restarts = [];
      this.opts.report("recovered", { subject: this.opts.subject, afterIdleMs: idleMs(this.lastFrameAt) });
    }
    if (typeof latencyMs === "number" && latencyMs >= 0) {
      this.latency.push({ at: Date.now(), ms: latencyMs });
      if (this.latency.length > 600) this.latency.shift();
    }
  }

  get degradationLevel(): number {
    return this.degradedLevel;
  }

  private async fireWatchdog(): Promise<void> {
    const now = Date.now();
    if (now - this.lastRestartAt < RESTART_COOLDOWN_MS) return;
    this.lastRestartAt = now;
    this.stalled = true;
    this.restarts.push(now);
    this.restarts = this.restarts.filter((t) => now - t < 120_000);
    this.opts.report("watchdog-restart", {
      subject: this.opts.subject,
      stalledForMs: idleMs(this.lastFrameAt),
      level: this.degradedLevel,
    });
    const ok = await this.opts.onRestart().catch(() => false);
    if (ok) {
      this.lastFrameAt = Date.now();
      return;
    }
    // Restart didn't help — consider stepping the pipeline down.
    void this.considerStepDown("watchdog failed restart");
  }

  private async considerStepDown(reason: string): Promise<void> {
    if (!this.opts.onStepDown) return;
    if (this.restarts.length >= LADDER_RESTART_TRIGGER) {
      const next = this.degradedLevel + 1;
      const accepted = await this.opts.onStepDown(next).catch(() => false);
      if (accepted) {
        this.degradedLevel = next;
        this.restarts = [];
        this.latency = [];
        this.opts.report("degrade-step-down", { subject: this.opts.subject, level: next, reason });
      }
    }
  }

  private async checkTrend(): Promise<void> {
    if (!this.opts.isActive() || this.latency.length < 40) return;
    const now = Date.now();
    const recent = this.median(this.latency.filter((p) => now - p.at <= 60_000).map((p) => p.ms));
    const older = this.median(this.latency.filter((p) => now - p.at > 60_000 && now - p.at <= 180_000).map((p) => p.ms));
    if (recent === null || older === null) return;
    // Steady climb: newer windows consistently ~40%+ above the older window,
    // and both above the healthy floor (filters out trivially fast frames).
    if (older >= HEALTHY_MEDIAN_MS && recent > older * 1.4) {
      if (this.opts.onRecycleCheck && !this.opts.onRecycleCheck()) return;
      this.opts.report("latency-recycle", { subject: this.opts.subject, recentMs: recent, olderMs: older });
      const ok = await this.opts.onRestart().catch(() => false);
      if (ok) {
        this.latency = [];
        this.lastFrameAt = Date.now();
      } else {
        await this.considerStepDown("latency recycle failed");
      }
    }
  }

  private median(values: number[]): number | null {
    if (values.length === 0) return null;
    const s = [...values].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }
}

function idleMs(_from: number): number {
  return Date.now() - _from;
}
