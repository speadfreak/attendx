/**
 * Phase 9 — adaptive frame scheduler + time-window batch shaper.
 *
 * AdaptiveScanLoop:
 *   Captures frames synced to actual video delivery via
 *   requestVideoFrameCallback (rAF fallback), with sampling rate driven by
 *   the MotionMeter: idle scenes relax to ~2.5 fps, motion boosts to the
 *   configured max for the hold window. This is the "fast-walking student"
 *   guarantee — the pipeline gets MORE aggressive exactly when movement
 *   demands it and saves battery/CPU when the corridor is empty.
 *
 * TimeWindowBatcher:
 *   Phase 8's multi-frame consensus counts consecutive frames inside one
 *   submitted batch. With adaptive sampling, a fixed frame COUNT would mean
 *   a wildly varying real-world guarantee. Shaping every batch to span a
 *   bounded TIME window (flush when the batch spans >= minWindowMs and holds
 *   >= consensusMin frames, hard cap at maxWindowMs) keeps the consensus
 *   guarantee correct regardless of how fast frames are flowing.
 */

import { MotionMeter } from "./motion";

interface VideoFrameCallbackHost {
  requestVideoFrameCallback?: (cb: (now: number) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

export interface AdaptiveLoopOptions {
  /** Max frames per second in ACTIVE (motion) mode — the camera's ceiling. */
  maxFps: number;
  /** Frames per second in IDLE mode (static scene, nobody walking). */
  idleFps?: number;
  /** Called for every captured frame with the measured motion level. */
  onFrame: (info: { motion: number; active: boolean }) => void | Promise<void>;
  /** Skip frames when hidden/busy — the callback decides per tick. */
  shouldRun?: () => boolean;
}

export class AdaptiveScanLoop {
  private meter = new MotionMeter();
  private opts: AdaptiveLoopOptions;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFrameAt = 0;
  /** Exposed for the UI: is the loop currently boosted by motion? */
  activeMode = false;

  constructor(opts: AdaptiveLoopOptions) {
    this.opts = opts;
  }

  start(video: HTMLVideoElement | null | undefined): void {
    this.stopped = false;
    // First tick immediately; every tick schedules its own successor.
    this.tick(video, { requestVideoFrameCallback: video?.requestVideoFrameCallback?.bind(video) } as VideoFrameCallbackHost);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(video: HTMLVideoElement | null | undefined, host: VideoFrameCallbackHost): void {
    if (this.stopped) return;
    // Interval depends on mode: boosted during motion, relaxed when idle.
    const fps = this.activeMode ? this.opts.maxFps : this.opts.idleFps ?? 2.5;
    const delay = Math.max(1000 / fps, 40);

    // Sync to real video frame delivery when supported (no wasted/duplicate
    // processing of frames the camera hasn't actually delivered yet).
    if (video && typeof host.requestVideoFrameCallback === "function") {
      const handle = host.requestVideoFrameCallback.call(video, () => {
        this.timer = setTimeout(() => this.tick(video, host), delay);
      });
      // If the video element dies before the callback fires, fall back.
      if (handle === undefined && !this.stopped) {
        this.timer = setTimeout(() => this.tick(video, host), delay);
      }
    } else {
      this.timer = setTimeout(() => this.tick(video, host), delay);
    }
  }

  private async tick(video: HTMLVideoElement | null | undefined, host: VideoFrameCallbackHost): Promise<void> {
    if (this.stopped) return;
    if (video && video.readyState >= 2 && !document.hidden && (this.opts.shouldRun?.() ?? true)) {
      const { motion, active } = this.meter.sample(video);
      this.activeMode = active;
      this.lastFrameAt = Date.now();
      try {
        await this.opts.onFrame({ motion, active });
      } catch {
        /* frame handler hiccup — keep the loop alive */
      }
    }
    this.scheduleNext(video, host);
  }

  /** ms since the last captured frame — watchdog input. */
  msSinceLastFrame(): number {
    return this.lastFrameAt === 0 ? Infinity : Date.now() - this.lastFrameAt;
  }
}

// ── time-window batch shaper ─────────────────────────────────────────

export interface BatcherOptions {
  /** Min real-time span before a batch may flush (consensus window floor). */
  minWindowMs?: number;
  /** Hard cap — a batch never spans longer than this, even when idle. */
  maxWindowMs?: number;
  /** Min frames the server consensus needs (bulkMinConsecutiveFrames). */
  consensusMin?: number;
}

export interface BatchFrame {
  descriptors: number[][];
  boxes?: (number[] | null)[] | null;
  brightness?: number;
  capturedAt: number;
}

export interface ShapedBatch {
  frames: BatchFrame[];
  /** Real-time span of the batch — honest consensus metadata. */
  windowMs: number;
}

export class TimeWindowBatcher {
  private frames: BatchFrame[] = [];
  private opts: Required<BatcherOptions>;

  constructor(opts: BatcherOptions = {}) {
    this.opts = {
      minWindowMs: opts.minWindowMs ?? 500,
      maxWindowMs: opts.maxWindowMs ?? 1_200,
      consensusMin: opts.consensusMin ?? 2,
    };
  }

  push(frame: BatchFrame): ShapedBatch | null {
    this.frames.push(frame);
    return this.tryFlush();
  }

  /** Force-flush whatever is pending (e.g. camera stopping). */
  drain(): ShapedBatch | null {
    return this.tryFlush(true);
  }

  private tryFlush(force = false): ShapedBatch | null {
    if (this.frames.length === 0) return null;
    const first = this.frames[0].capturedAt;
    const last = this.frames[this.frames.length - 1].capturedAt;
    const span = Math.max(0, last - first);
    const ok =
      force ||
      (span >= this.opts.minWindowMs && this.frames.length >= this.opts.consensusMin) ||
      span >= this.opts.maxWindowMs;
    if (!ok) return null;
    const batch: ShapedBatch = { frames: this.frames, windowMs: span };
    this.frames = [];
    return batch;
  }
}
