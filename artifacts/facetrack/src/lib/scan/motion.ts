/**
 * Phase 9 — cheap motion estimation for adaptive frame sampling.
 *
 * A gate camera staring at an empty corridor produces ~zero motion; a
 * fast-walking student produces a luminance spike across most of the frame.
 * Computing that signal on a 48x27 grayscale downsample costs well under
 * 1ms and lets the scheduler idle at 2-3 fps when nothing moves, then jump
 * to the camera's max rate exactly when someone moves through the view —
 * which is precisely when the system must not miss a frame.
 */

const SAMPLE_W = 48;
const SAMPLE_H = 27;

export interface MotionMeterOptions {
  /** Motion above this (0..1) counts as "active" — sampling boosts. */
  activeThreshold?: number;
  /** How long active mode persists after the last motion spike (ms). */
  activeHoldMs?: number;
}

export class MotionMeter {
  private canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private prev: Uint8ClampedArray | null = null;
  private lastActiveAt = 0;
  private readonly activeThreshold: number;
  private readonly activeHoldMs: number;

  constructor(opts: MotionMeterOptions = {}) {
    this.activeThreshold = opts.activeThreshold ?? 0.06;
    this.activeHoldMs = opts.activeHoldMs ?? 3_000;
  }

  private ensureCanvas(): OffscreenCanvas | HTMLCanvasElement {
    if (!this.canvas) {
      if (typeof OffscreenCanvas !== "undefined") {
        this.canvas = new OffscreenCanvas(SAMPLE_W, SAMPLE_H);
      } else {
        const c = document.createElement("canvas");
        c.width = SAMPLE_W;
        c.height = SAMPLE_H;
        this.canvas = c;
      }
    }
    return this.canvas;
  }

  /**
   * Sample the source frame. Returns motion 0..1 (mean absolute luminance
   * delta vs the previous sample, normalized) plus whether the meter is
   * currently in "active" mode (motion or within the hold window).
   */
  sample(source: CanvasImageSource): { motion: number; active: boolean } {
    try {
      const canvas = this.ensureCanvas();
      const ctx = canvas.getContext("2d", { willReadFrequently: true }) as
        | OffscreenCanvasRenderingContext2D
        | CanvasRenderingContext2D
        | null;
      if (!ctx) return { motion: 0, active: false };
      ctx.drawImage(source, 0, 0, SAMPLE_W, SAMPLE_H);
      const { data } = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H);

      const gray = new Uint8ClampedArray(SAMPLE_W * SAMPLE_H);
      for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        gray[p] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
      }

      let motion = 0;
      if (this.prev && this.prev.length === gray.length) {
        let sum = 0;
        for (let i = 0; i < gray.length; i++) sum += Math.abs(gray[i] - this.prev[i]);
        motion = sum / (gray.length * 255);
      }
      this.prev = gray;

      const now = Date.now();
      if (motion > this.activeThreshold) this.lastActiveAt = now;
      return { motion, active: now - this.lastActiveAt <= this.activeHoldMs };
    } catch {
      return { motion: 0, active: false };
    }
  }
}
