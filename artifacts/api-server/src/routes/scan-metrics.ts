/**
 * Phase 9 — scan-speed metrics + auto-healer audit channel.
 *
 * POST /scan-metrics       — active scan sessions push REAL measured metrics
 *                            (fps, p50/p95 per-frame latency, codes/min,
 *                            backend, degradation level). Auth: device token
 *                            (X-Pi-Token) OR staff JWT. Each accepted report
 *                            is stored in a rolling per-device window AND
 *                            republished on the SSE bus ("scan.metrics") so
 *                            dashboards watch the speedometer live.
 *
 * POST /scan-metrics/heal  — auto-healer action reports. Every action is
 *                            written to the audit trail tagged [AUTO-HEALED]
 *                            (distinct from manual admin actions) and pushed
 *                            on the bus ("scan.healed").
 *
 * GET  /scan-metrics       — dashboard read: per-device aggregate + recent
 *                            trend for the sparkline. Staff only.
 *
 * In-memory rolling windows (bounded, self-expiring) on purpose: metrics are
 * a live-ops surface, not a durable record — the audit trail IS the durable
 * record for healer actions.
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod/v4";
import { requireStaff, verifyToken } from "../lib/auth";
import { deviceForToken } from "../lib/pi-auth";
import { publishEvent } from "../lib/events";
import { writeAudit } from "../lib/audit";

const router = Router();

// ── in-memory store ──────────────────────────────────────────────────

interface MetricPoint {
  at: string;
  fps: number;
  p50Ms: number | null;
  p95Ms: number | null;
  avgMs: number | null;
  processedPerMin: number;
  codesPerMin: number;
  mode: string;
  backend: string;
  engine: string;
  degradationLevel: number;
}

const WINDOW = 24; // ~2 minutes of trend at the 5s report cadence
const devices = new Map<string, { trend: MetricPoint[]; updatedAt: number }>();

function recordMetric(deviceId: string, point: MetricPoint): void {
  const entry = devices.get(deviceId) ?? { trend: [], updatedAt: 0 };
  entry.trend.push(point);
  if (entry.trend.length > WINDOW) entry.trend.shift();
  entry.updatedAt = Date.now();
  devices.set(deviceId, entry);
}

// ── validation ───────────────────────────────────────────────────────

const metricInput = z.object({
  deviceId: z.string().trim().min(1).max(80),
  mode: z.enum(["face", "qr"]).default("face"),
  fps: z.number().min(0).max(60).default(0),
  p50Ms: z.number().min(0).max(10_000).nullable().optional(),
  p95Ms: z.number().min(0).max(10_000).nullable().optional(),
  avgMs: z.number().min(0).max(10_000).nullable().optional(),
  processedPerMin: z.number().int().min(0).max(10_000).default(0),
  codesPerMin: z.number().int().min(0).max(10_000).default(0),
  backend: z.string().trim().max(30).optional(),
  engine: z.string().trim().max(40).optional(),
  degradationLevel: z.number().int().min(0).max(5).default(0),
});

const healInput = z.object({
  subject: z.string().trim().min(1).max(80),
  action: z.enum(["watchdog-restart", "latency-recycle", "degrade-step-down", "recovered"]),
  detail: z.record(z.string(), z.unknown()).default({}),
});

// ── dual auth: device token or staff JWT ─────────────────────────────

interface DualAuth {
  deviceId: string | null;
  adminId: number | null;
}

async function dualAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const piToken = req.header("X-Pi-Token");
  if (piToken) {
    const device = await deviceForToken(piToken).catch(() => null);
    if (device) {
      (req as Request & { piDeviceId?: string }).piDeviceId = device.id;
      next();
      return;
    }
    // Presented a device token but it's dead — reject rather than letting a
    // revoked node hide behind an admin fallback.
    res.status(401).json({ error: "Device session expired; pair the device again" });
    return;
  }
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    try {
      const admin = verifyToken(authHeader.slice(7));
      (req as Request & { admin: unknown }).admin = admin;
      next();
      return;
    } catch {
      /* fall through to 401 */
    }
  }
  res.status(401).json({ error: "Unauthorized — device token or staff session required" });
}

// ── routes ───────────────────────────────────────────────────────────

router.post("/scan-metrics", dualAuth, async (req: Request, res: Response): Promise<void> => {
  const parsed = metricInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid metrics payload", issues: parsed.error.issues });
    return;
  }
  const body = parsed.data;
  // Device-token path: pin the report to the authenticated device — a
  // device can never spoof another device's speed numbers.
  const requestor = (req as Request & { piDeviceId?: string }).piDeviceId;
  const deviceId = requestor ?? body.deviceId;

  const point: MetricPoint = {
    at: new Date().toISOString(),
    fps: body.fps,
    p50Ms: body.p50Ms ?? null,
    p95Ms: body.p95Ms ?? null,
    avgMs: body.avgMs ?? null,
    processedPerMin: body.processedPerMin,
    codesPerMin: body.codesPerMin,
    mode: body.mode,
    backend: body.backend ?? "unknown",
    engine: body.engine ?? "unknown",
    degradationLevel: body.degradationLevel,
  };
  recordMetric(deviceId, point);

  publishEvent("scan.metrics", { ...point, deviceId });
  res.json({ ok: true });
});

router.post("/scan-metrics/heal", dualAuth, async (req: Request, res: Response): Promise<void> => {
  const parsed = healInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid heal payload", issues: parsed.error.issues });
    return;
  }
  const { subject, action, detail } = parsed.data;
  const requestor = (req as Request & { piDeviceId?: string }).piDeviceId;
  const admin = (req as Request & { admin?: { adminId: number } }).admin;
  const deviceId = requestor ?? subject;

  // [AUTO-HEALED] tag in the audit payload makes machine-healed actions
  // visually and queryably distinct from manual admin actions.
  await writeAudit({
    actorAdminId: admin?.adminId ?? null,
    action: `scan.auto_heal.${action}`,
    targetType: "gate_device",
    targetId: deviceId,
    payload: { tag: "[AUTO-HEALED]", subject, ...detail },
  });
  publishEvent("scan.healed", { deviceId, subject, action, detail, at: new Date().toISOString() });
  res.json({ ok: true });
});

router.get("/scan-metrics", requireStaff, async (_req: Request, res: Response): Promise<void> => {
  const now = Date.now();
  const out = Array.from(devices.entries()).map(([deviceId, entry]) => {
    const last = entry.trend[entry.trend.length - 1] ?? null;
    return {
      ...last,
      deviceId,
      updatedAt: new Date(entry.updatedAt).toISOString(),
      // A device that stopped reporting >90s ago is no longer "live".
      live: now - entry.updatedAt < 90_000,
      trend: entry.trend.map((p) => ({ at: p.at, fps: p.fps, p95Ms: p.p95Ms })),
    };
  });
  res.json({ devices: out, serverTime: new Date().toISOString() });
});

export default router;
