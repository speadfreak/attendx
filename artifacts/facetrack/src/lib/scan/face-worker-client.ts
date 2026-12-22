/**
 * Phase 9 — main-thread client for the face worker.
 *
 * Feature-detects the worker path (Worker + OffscreenCanvas + ImageBitmap +
 * WebGL context); falls back transparently to the existing main-thread
 * faceApi.ts pipeline when any leg is missing (older Safari, disabled
 * workers) so scanning NEVER gets slower or breaks — it just stays on the
 * old path. Boxes returned are in SOURCE video pixel coordinates.
 */

import type { FaceDetectionDetail } from "@/lib/faceApi";

// PERF: the main-thread face-api bundle (~1.3 MB) is a FALLBACK only.
// It must never be statically imported here, or every page that touches
// the scan engine pays its download+parse cost before first paint.
// Load it lazily, once, only if the worker path is unavailable.
type FaceApiModule = typeof import("@/lib/faceApi");
let faceApiPromise: Promise<FaceApiModule> | null = null;
function loadFaceApiFallback(): Promise<FaceApiModule> {
  faceApiPromise ??= import("@/lib/faceApi");
  return faceApiPromise;
}
async function mainDetectFast(video: HTMLVideoElement) {
  const m = await loadFaceApiFallback();
  return m.detectFacesFast(video);
}
async function mainDetectDetailed(video: HTMLVideoElement) {
  const m = await loadFaceApiFallback();
  return m.detectFacesDetailed(video);
}

export interface FastBox {
  box: { x: number; y: number; width: number; height: number };
  score: number;
}

type Pending = {
  resolve: (v: never) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

let seq = 0;
let worker: Worker | null = null;
let workerBroken = false;
let workerReady = false;
let backend = "unknown";
const pending = new Map<number, Pending>();
const readyWaiters: Array<() => void> = [];
let initPromise: Promise<boolean> | null = null;

// Rolling per-frame latency ledger (ms) — feeds the speedometer + healer.
const latencySamples: number[] = [];
export const LATENCY_RING = 240;

function recordLatency(ms: number): void {
  latencySamples.push(ms);
  if (latencySamples.length > LATENCY_RING) latencySamples.shift();
}

function supportsWorkerPath(): boolean {
  if (typeof Worker === "undefined") return false;
  if (typeof OffscreenCanvas === "undefined") return false;
  if (typeof createImageBitmap !== "function") return false;
  return true;
}

function spawnWorker(): Promise<boolean> {
  if (workerBroken || worker) return initPromise ?? Promise.resolve(false);
  initPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    try {
      const w = new Worker(new URL("./face-worker.ts", import.meta.url), { type: "module" });
      worker = w;
      const fail = (why: string) => {
        if (settled) return;
        settled = true;
        workerBroken = true;
        worker = null;
        workerReady = false;
        console.warn(`[face-worker] unavailable (${why}) — main-thread fallback engaged`);
        resolve(false);
      };
      // Model download + WebGL warmup can take a while on cold devices.
      const giveUp = setTimeout(() => fail("init timeout"), 30_000);
      w.addEventListener("message", (ev: MessageEvent) => {
        const msg = ev.data as { type: string; backend?: string };
        if (msg.type === "ready") {
          settled = true;
          clearTimeout(giveUp);
          workerReady = true;
          backend = msg.backend ?? "unknown";
          readyWaiters.splice(0).forEach((fn) => fn());
          resolve(true);
          return;
        }
        if (msg.type === "error") {
          const p = msg as unknown as { type: string; message?: string };
          if (!workerReady && p.message) fail(p.message.slice(0, 120));
        }
      });
      w.addEventListener("error", () => fail("worker load error"));
      w.postMessage({ type: "init" });
    } catch (err) {
      settled = true;
      workerBroken = true;
      worker = null;
      resolve(false);
      console.warn("[face-worker] spawn failed — main-thread fallback engaged", err);
    }
  });
  return initPromise;
}

/** Warm the engine (worker init or main-thread models) ahead of scanning. */
export async function ensureFaceEngine(): Promise<boolean> {
  if (supportsWorkerPath()) {
    const ok = await spawnWorker();
    if (ok) return true;
  }
  // Fallback path — make sure the main-thread models are loaded.
  const { loadModels } = await import("@/lib/faceApi");
  await loadModels();
  return false;
}

export function faceEngineBackend(): string {
  if (workerReady) return backend;
  return backend !== "unknown" ? backend : "main-thread";
}

export function faceEngineInWorker(): boolean {
  return workerReady;
}

function postJob(bitmap: ImageBitmap, kind: "fast" | "full", timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!worker || !workerReady) {
      reject(new Error("worker not ready"));
      return;
    }
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`worker ${kind} timeout`));
    }, timeoutMs);
    pending.set(id, { resolve: resolve as (v: never) => void, reject, timer });
    worker.postMessage({ type: kind, id, bitmap }, [bitmap]);
  });
}

async function grabBitmap(video: HTMLVideoElement): Promise<ImageBitmap | null> {
  if (video.readyState < 2 || !video.videoWidth) return null;
  try {
    return await createImageBitmap(video);
  } catch {
    return null;
  }
}

/** Detector-only pass — boxes in SOURCE pixels. Worker or main-thread. */
export async function engineDetectFast(video: HTMLVideoElement): Promise<FastBox[]> {
  if (workerReady && worker) {
    const bitmap = await grabBitmap(video);
    if (!bitmap) return [];
    try {
      const res = (await postJob(bitmap, "fast", 4_000)) as {
        ms: number;
        faces: Array<{ x: number; y: number; w: number; h: number; score: number }>;
      };
      recordLatency(res.ms);
      return res.faces.map((f) => ({
        box: {
          x: f.x * video.videoWidth,
          y: f.y * video.videoHeight,
          width: f.w * video.videoWidth,
          height: f.h * video.videoHeight,
        },
        score: f.score,
      }));
    } catch {
      /* fall through to main-thread for this frame */
    }
  }
  return mainDetectFast(video);
}

/** Identity-grade pass — descriptors + boxes in SOURCE pixels. */
export async function engineDetectFull(video: HTMLVideoElement): Promise<FaceDetectionDetail[]> {
  if (workerReady && worker) {
    const bitmap = await grabBitmap(video);
    if (!bitmap) return [];
    try {
      const res = (await postJob(bitmap, "full", 8_000)) as {
        ms: number;
        faces: Array<{ x: number; y: number; w: number; h: number; score: number; descriptor: number[] }>;
      };
      recordLatency(res.ms);
      return res.faces.map((f) => ({
        descriptor: new Float32Array(f.descriptor),
        box: {
          x: f.x * video.videoWidth,
          y: f.y * video.videoHeight,
          width: f.w * video.videoWidth,
          height: f.h * video.videoHeight,
        },
        score: f.score,
      }));
    } catch {
      /* fall through */
    }
  }
  return mainDetectDetailed(video);
}

/** Latency percentiles over the rolling ring (worker path only, honestly empty otherwise). */
export function latencyStats(): { p50: number | null; p95: number | null; avg: number | null; samples: number } {
  if (latencySamples.length === 0) return { p50: null, p95: null, avg: null, samples: 0 };
  const sorted = [...latencySamples].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const avg = latencySamples.reduce((s, v) => s + v, 0) / latencySamples.length;
  return {
    p50: Math.round(pick(0.5)),
    p95: Math.round(pick(0.95)),
    avg: Math.round(avg),
    samples: latencySamples.length,
  };
}

/** Clear the latency ring (session boundary / healer recycle). */
export function resetLatencyStats(): void {
  latencySamples.length = 0;
}

function drainPending(err: Error): void {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pending.clear();
}

/**
 * Recycle the worker — called by the auto-healer on stall or steady latency
 * climb (a classic long-running-tfjs memory-leak symptom). Fresh worker,
 * fresh GPU memory, zero lost frames.
 */
export async function recycleFaceWorker(): Promise<boolean> {
  if (!worker) return false;
  const old = worker;
  worker = null;
  workerReady = false;
  drainPending(new Error("worker recycled"));
  try {
    old.postMessage({ type: "dispose" });
  } catch {
    /* already gone */
  }
  setTimeout(() => {
    try {
      old.terminate();
    } catch {
      /* noop */
    }
  }, 1_500);
  initPromise = null;
  return spawnWorker();
}
