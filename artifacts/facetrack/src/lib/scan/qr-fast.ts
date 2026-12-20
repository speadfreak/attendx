/**
 * Phase 9 — fast multi-code QR pipeline for bulk gate scanning.
 *
 * 1. NATIVE path (Chrome/Edge incl. Android): BarcodeDetector.detect()
 *    returns ALL codes visible in one frame — a group of students holding
 *    badges together decodes in ONE pass, not one-at-a-time. Hardware-
 *    accelerated, no worker needed.
 * 2. FALLBACK path (no BarcodeDetector): jsQR in a Web Worker over
 *    OffscreenCanvas/ImageBitmap so the main thread never blocks. jsQR
 *    finds one code per frame — the graceful-degradation ladder handles
 *    it (native devices get full multi-code throughput).
 *
 * Dedupe/debounce stays at the submit layer (existing nonce idempotency +
 * per-token QR_DEBOUNCE_MS) — bulk speed never re-submits a badge visible
 * across several rapid frames because THIS layer reports distinct codes.
 */

interface DetectedBarcodeLike {
  rawValue: string;
  /** Corner points (x,y pairs) when the platform provides them. */
  cornerPoints?: Array<{ x: number; y: number }>;
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource | Blob | ImageData): Promise<DetectedBarcodeLike[]>;
}

interface BarcodeDetectorCtorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

export interface QrHit {
  value: string;
  /** Normalized 0..1 center of the code, when corner points are available. */
  cx?: number;
  cy?: number;
}

let nativeCtor: BarcodeDetectorCtorLike | null = null;
let native: BarcodeDetectorLike | null = null;

function initNative(): BarcodeDetectorLike | null {
  if (native) return native;
  if (typeof window === "undefined") return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtorLike }).BarcodeDetector;
  if (!ctor) return null;
  try {
    nativeCtor = ctor;
    native = new ctor({ formats: ["qr_code"] });
    return native;
  } catch {
    return null;
  }
}

export function qrFastEngine(): "barcodedetector" | "worker-jsqr" | "none" {
  if (initNative()) return "barcodedetector";
  if (typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap === "function") {
    return "worker-jsqr";
  }
  return "none";
}

// ── worker fallback plumbing ─────────────────────────────────────────

let worker: Worker | null = null;
let seq = 0;
const waiters = new Map<number, (v: { ms: number; value: string | null }) => void>();

function ensureWorker(): Worker | null {
  if (worker) return worker;
  try {
    const w = new Worker(new URL("./qr-worker.ts", import.meta.url), { type: "module" });
    w.addEventListener("message", (ev: MessageEvent) => {
      const msg = ev.data as { type: string; id: number; ms: number; value: string | null };
      if (msg.type !== "decoded") return;
      const fn = waiters.get(msg.id);
      waiters.delete(msg.id);
      fn?.({ ms: msg.ms, value: msg.value });
    });
    worker = w;
    return w;
  } catch {
    return null;
  }
}

async function decodeViaWorker(video: HTMLVideoElement): Promise<{ ms: number; hits: QrHit[] }> {
  const w = ensureWorker();
  if (!w || video.readyState < 2 || !video.videoWidth) return { ms: 0, hits: [] };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(video);
  } catch {
    return { ms: 0, hits: [] };
  }
  const id = ++seq;
  const result = await new Promise<{ ms: number; value: string | null }>((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      resolve({ ms: -1, value: null });
    }, 2_000);
    waiters.set(id, (v) => {
      clearTimeout(timer);
      resolve(v);
    });
    w.postMessage({ type: "decode", id, bitmap }, [bitmap]);
  });
  return { ms: result.ms, hits: result.value ? [{ value: result.value }] : [] };
}

// ── public API ───────────────────────────────────────────────────────

/**
 * Decode ALL visible codes from one frame.
 * Native: multi-code in a single hardware-accelerated pass.
 * Worker: jsQR, one code per frame, off the main thread.
 */
export async function decodeAllQrCodes(video: HTMLVideoElement): Promise<{ ms: number; hits: QrHit[]; engine: string }> {
  const engine = qrFastEngine();
  if (engine === "barcodedetector" && native) {
    const t0 = performance.now();
    try {
      const codes = await native.detect(video);
      const ms = performance.now() - t0;
      const hits: QrHit[] = [];
      for (const c of codes) {
        if (!c.rawValue || c.rawValue.length === 0) continue;
        const pts = c.cornerPoints;
        const cx = pts ? pts.reduce((s, p) => s + p.x, 0) / pts.length / (video.videoWidth || 1) : undefined;
        const cy = pts ? pts.reduce((s, p) => s + p.y, 0) / pts.length / (video.videoHeight || 1) : undefined;
        hits.push({ value: c.rawValue, cx, cy });
      }
      return { ms, hits, engine: "barcodedetector" };
    } catch {
      return { ms: performance.now() - t0, hits: [], engine: "barcodedetector" };
    }
  }
  if (engine === "worker-jsqr") {
    const { ms, hits } = await decodeViaWorker(video);
    return { ms, hits, engine: "worker-jsqr" };
  }
  return { ms: 0, hits: [], engine: "none" };
}

/** Rolling decode-latency ledger for the speedometer (ms per frame). */
const decodeLatency: number[] = [];
export function recordQrLatency(ms: number): void {
  if (ms < 0) return;
  decodeLatency.push(ms);
  if (decodeLatency.length > 240) decodeLatency.shift();
}

export function qrLatencyStats(): { p50: number | null; p95: number | null; samples: number } {
  if (decodeLatency.length === 0) return { p50: null, p95: null, samples: 0 };
  const sorted = [...decodeLatency].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { p50: Math.round(pick(0.5)), p95: Math.round(pick(0.95)), samples: decodeLatency.length };
}

export function stopQrWorker(): void {
  worker?.terminate();
  worker = null;
  waiters.clear();
}
