/**
 * Phase 9 — face detection Web Worker.
 *
 * All tfjs inference (TinyFaceDetector + landmarks + descriptors) runs here,
 * OFF the main thread, so the speedometer, live tally and camera preview
 * never stutter while detection runs. The frame arrives as a transferable
 * ImageBitmap; the worker downscales onto an OffscreenCanvas (detection cost
 * scales with pixels — 320px wide loses negligible accuracy at gate
 * distance) and forces the WebGL backend before first inference.
 *
 * Boxes come back NORMALIZED (0..1) so the main thread can map them onto
 * any resolution it likes (HUD canvas, full-res crop, tracker).
 */

import * as faceapi from "@vladmandic/face-api";

// Same model bundle the main-thread faceApi.ts uses — identical accuracy.
const MODEL_URL = "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.14/model";

/** Detection input width — the Phase 9 downscale target. */
const DETECT_WIDTH = 320;
/** Descriptor pass draws wider: boxes must survive at review-crop quality. */
const FULL_WIDTH = 480;
const SCORE_THRESHOLD = 0.3;

let ready = false;

/** Minimal tfjs namespace shape — face-api's bundled typings are narrower than the runtime. */
interface TfLike {
  setBackend?: (name: string) => boolean | Promise<boolean>;
  ready?: () => Promise<void>;
  getBackend?: () => string;
  disposeVariables?: () => void;
}
function tf(): TfLike | undefined {
  return (faceapi as unknown as { tf?: TfLike }).tf;
}

type BBox = { x: number; y: number; w: number; h: number; score: number };

function optionsFor(width: number): faceapi.TinyFaceDetectorOptions {
  // TinyFaceDetector's inputSize MUST be a multiple of 32 — a source frame
  // narrower than 320px would otherwise produce an invalid value and throw.
  const target = Math.max(160, Math.round(Math.min(width, DETECT_WIDTH) / 32) * 32);
  return new faceapi.TinyFaceDetectorOptions({
    inputSize: target,
    scoreThreshold: SCORE_THRESHOLD,
  });
}

async function ensureReady(): Promise<void> {
  if (ready) return;
  const tfns = tf();
  let backend = "unknown";
  try {
    if (tfns?.setBackend) {
      try {
        tfns.setBackend("webgl");
        if (tfns.ready) await tfns.ready();
        backend = tfns.getBackend?.() ?? backend;
      } catch {
        /* webgl unavailable — proceed on whatever tfjs picks */
      }
    }
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68TinyNet.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
    ]);
    ready = true;
    (self as unknown as Worker).postMessage({ type: "ready", backend: tfns?.getBackend?.() ?? backend });
  } catch (err) {
    (self as unknown as Worker).postMessage({ type: "error", message: String(err) });
    throw err;
  }
}

function drawScaled(bitmap: ImageBitmap, targetW: number): { canvas: OffscreenCanvas; scale: number } {
  const scale = Math.min(1, targetW / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error("OffscreenCanvas 2d context unavailable");
  ctx.drawImage(bitmap, 0, 0, w, h);
  return { canvas, scale: w / bitmap.width };
}

async function detectFast(id: number, bitmap: ImageBitmap): Promise<void> {
  const t0 = performance.now();
  const { canvas, scale } = drawScaled(bitmap, DETECT_WIDTH);
  const dets = await faceapi.detectAllFaces(canvas as unknown as HTMLCanvasElement, optionsFor(canvas.width));
  const ms = performance.now() - t0;
  (self as unknown as Worker).postMessage({
    type: "fast",
    id,
    ms,
    faces: dets.map((d) => ({
      // normalized against the SOURCE frame (bitmap), not the downscaled one
      x: d.box.x / (canvas.width / scale),
      y: d.box.y / (canvas.height / scale),
      w: d.box.width / (canvas.width / scale),
      h: d.box.height / (canvas.height / scale),
      score: d.score,
    })) as BBox[],
  });
  bitmap.close();
}

async function detectFull(id: number, bitmap: ImageBitmap): Promise<void> {
  const t0 = performance.now();
  const { canvas, scale } = drawScaled(bitmap, FULL_WIDTH);
  const srcW = canvas.width / scale;
  const srcH = canvas.height / scale;
  const results = await faceapi
    .detectAllFaces(canvas as unknown as HTMLCanvasElement, optionsFor(canvas.width))
    .withFaceLandmarks(true)
    .withFaceDescriptors();
  const ms = performance.now() - t0;
  (self as unknown as Worker).postMessage({
    type: "full",
    id,
    ms,
    faces: results.map((r) => ({
      x: r.detection.box.x / srcW,
      y: r.detection.box.y / srcH,
      w: r.detection.box.width / srcW,
      h: r.detection.box.height / srcH,
      score: r.detection.score,
      descriptor: Array.from(r.descriptor),
    })),
  });
  bitmap.close();
}

self.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data as { type: string; id?: number; bitmap?: ImageBitmap };
  try {
    if (msg.type === "init") {
      await ensureReady();
      return;
    }
    if (!ready) await ensureReady();
    if (msg.type === "fast" && msg.bitmap && typeof msg.id === "number") {
      await detectFast(msg.id, msg.bitmap);
      return;
    }
    if (msg.type === "full" && msg.bitmap && typeof msg.id === "number") {
      await detectFull(msg.id, msg.bitmap);
      return;
    }
    if (msg.type === "dispose") {
      // Quiet-moment teardown: free tfjs GPU memory so long sessions don't
      // climb into swap (the client respawns a fresh worker afterwards).
      try {
        tf()?.disposeVariables?.();
      } catch {
        /* nothing held */
      }
      (self as unknown as Worker).postMessage({ type: "disposed" });
      self.close();
      return;
    }
  } catch (err) {
    msg.bitmap?.close();
    (self as unknown as Worker).postMessage({ type: "error", message: String(err) });
  }
};
