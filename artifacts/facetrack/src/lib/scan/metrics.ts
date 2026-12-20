/**
 * Phase 9 — real scan-speed metrics reporter.
 *
 * The Dashboard "Scan Speed" card shows REAL numbers from ACTIVE scan
 * sessions, never simulations: every active camera-node / Active Scan tile
 * batches its measured per-frame latencies into a 5-second report that
 * POSTs to /api/scan-metrics. The server keeps a rolling window per device
 * AND republishes each report on the live SSE bus, so dashboards watch the
 * speedometer move in real time.
 *
 * P50/P95 over the rolling latency ring — a single slow frame spike matters
 * for a live demo, and an average alone hides it.
 */

export interface ScanMetricsSnapshot {
  deviceId: string;
  mode: "face" | "qr";
  fps: number;
  p50Ms: number | null;
  p95Ms: number | null;
  avgMs: number | null;
  processedPerMin: number;
  codesPerMin: number;
  backend: string;
  engine: string;
  degradationLevel: number;
}

interface Ring {
  stamps: number[];
  latencies: number[];
}

export class ScanMetricsReporter {
  private deviceId: string;
  private mode: "face" | "qr";
  private getToken: () => string | null;
  private ring: Ring = { stamps: [], latencies: [] };
  private codes: number[] = [];
  private extra: Partial<ScanMetricsSnapshot> = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly intervalMs: number;
  private readonly path: string;
  private readonly auth: "device" | "admin";
  private lastError: string | null = null;

  constructor(opts: {
    deviceId: string;
    mode: "face" | "qr";
    /** Current credential — re-read every POST (device tokens rotate!). */
    getToken: () => string | null;
    intervalMs?: number;
    /** Device-token path posts to the device route, admin JWT to the admin route. */
    auth?: "device" | "admin";
  }) {
    this.deviceId = opts.deviceId;
    this.mode = opts.mode;
    this.getToken = opts.getToken;
    this.intervalMs = opts.intervalMs ?? 5_000;
    this.auth = opts.auth ?? "device";
    this.path = "/api/scan-metrics";
  }

  setDeviceId(id: string): void {
    this.deviceId = id;
  }

  setMode(mode: "face" | "qr"): void {
    this.mode = mode;
  }

  /** Every processed frame (hit or miss) counts toward fps + latency. */
  recordFrame(latencyMs?: number): void {
    const now = Date.now();
    this.ring.stamps.push(now);
    if (typeof latencyMs === "number" && latencyMs >= 0) this.ring.latencies.push(latencyMs);
    // keep 60s of history
    while (this.ring.stamps.length > 0 && now - this.ring.stamps[0] > 60_000) this.ring.stamps.shift();
    if (this.ring.latencies.length > 240) this.ring.latencies.shift();
  }

  recordCodes(count: number): void {
    const now = Date.now();
    for (let i = 0; i < count; i++) this.codes.push(now);
    while (this.codes.length > 0 && now - this.codes[0] > 60_000) this.codes.shift();
  }

  setMeta(meta: Partial<ScanMetricsSnapshot>): void {
    this.extra = { ...this.extra, ...meta };
  }

  start(): void {
    this.stop();
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  snapshot(): ScanMetricsSnapshot {
    const now = Date.now();
    const stamps = this.ring.stamps.filter((t) => now - t <= 60_000);
    const fps = stamps.length / 60;
    const codes = this.codes.filter((t) => now - t <= 60_000).length;
    const lats = [...this.ring.latencies].sort((a, b) => a - b);
    const pick = (q: number) => (lats.length ? Math.round(lats[Math.min(lats.length - 1, Math.floor(q * lats.length))]) : null);
    return {
      deviceId: this.deviceId,
      mode: this.mode,
      fps: Math.round(fps * 10) / 10,
      p50Ms: pick(0.5),
      p95Ms: pick(0.95),
      avgMs: lats.length ? Math.round(lats.reduce((s, v) => s + v, 0) / lats.length) : null,
      processedPerMin: stamps.length,
      codesPerMin: codes,
      backend: "unknown",
      engine: "unknown",
      degradationLevel: 0,
      ...this.extra,
    };
  }

  async flush(): Promise<void> {
    const token = this.getToken();
    if (!token) return;
    const snap = this.snapshot();
    if (snap.processedPerMin === 0 && snap.codesPerMin === 0) return; // idle — don't spam
    // Dual auth: phone nodes hold device tokens (X-Pi-Token); the Active Scan
    // console reports under the staff JWT (Authorization header). The two are
    // NOT interchangeable — sending a JWT as a device token 401s on the server.
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.auth === "admin") headers.Authorization = `Bearer ${token}`;
    else headers["X-Pi-Token"] = token;
    try {
      const res = await fetch(this.path, { method: "POST", headers, body: JSON.stringify(snap) });
      this.lastError = res.ok ? null : `HTTP ${res.status}`;
    } catch (err) {
      this.lastError = String(err);
    }
  }

  get lastFlushError(): string | null {
    return this.lastError;
  }
}

// ── dashboard-side reader ────────────────────────────────────────────

export interface ScanMetricsDevice extends ScanMetricsSnapshot {
  updatedAt: string;
  /** Server-side liveness: reported within the last 90s. */
  live?: boolean;
  /** Recent per-report fps + p95 samples for the sparkline (oldest first). */
  trend: Array<{ at: string; fps: number; p95Ms: number | null }>;
}

export interface ScanMetricsResponse {
  devices: ScanMetricsDevice[];
  serverTime: string;
}
