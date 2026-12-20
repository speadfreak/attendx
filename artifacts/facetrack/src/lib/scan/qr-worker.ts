/**
 * Phase 9 — QR decode Web Worker (jsQR fallback path).
 *
 * Native BarcodeDetector is hardware-accelerated and runs fine off the main
 * thread on Chrome/Edge/Android — that path lives in qr-fast.ts and needs no
 * worker. This worker covers the browsers WITHOUT BarcodeDetector: jsQR is
 * pure JS, and a 640x480 decode can eat 20-60ms on a mid phone, so it runs
 * here on an OffscreenCanvas instead of stuttering the kiosk HUD.
 */

import jsQR from "jsqr";

/** Decode input width — full-res frames waste ms with no recall gain. */
const DECODE_WIDTH = 640;

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as { type: string; id?: number; bitmap?: ImageBitmap };
  if (msg.type !== "decode" || !msg.bitmap || typeof msg.id !== "number") return;
  const t0 = performance.now();
  const bitmap = msg.bitmap;
  let value: string | null = null;
  try {
    const scale = Math.min(1, DECODE_WIDTH / bitmap.width);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
    if (ctx) {
      ctx.drawImage(bitmap, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);
      const code = jsQR(data, w, h, { inversionAttempts: "dontInvert" });
      value = code?.data && code.data.length > 0 ? code.data : null;
    }
  } catch {
    value = null;
  } finally {
    bitmap.close();
  }
  (self as unknown as Worker).postMessage({
    type: "decoded",
    id: msg.id,
    ms: performance.now() - t0,
    value,
  });
};
