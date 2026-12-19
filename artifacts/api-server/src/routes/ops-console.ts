import { Router } from "express";
import type { Request } from "express";
import { z } from "zod/v4";
import { db, smsLogsTable, studentsTable, classroomsTable, adminsTable, attendanceLogsTable, jobsTable, matchReviewsTable, auditLogsTable } from "@workspace/db";
import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { requireSuperAdmin, requireAdminLevel } from "../lib/auth";
import { writeAudit } from "../lib/audit";
import {
  activeSmsProviderAsync,
  afroMessageEnabled,
  afroIdentifierId,
  getTextbeeConfig,
  invalidateTextbeeConfigCache,
  invalidateSmsSettingsCache,
  textbeeEnabledAsync,
  textbeeListDevices,
  textbeeSend,
  textbeeWebhookUrl,
  ensureTextbeeWebhook,
  getTextbeeSigningSecret,
  twilioEnabled,
  TWILIO_WHATSAPP_FROM,
  PUBLIC_BASE_URL,
  normalizePhone,
} from "../lib/sms";
import { getSystemSettings, setSettings, setSystemSetting } from "../lib/system-settings";
import { getSmsTemplates, DEFAULT_SMS_TEMPLATES } from "../lib/sms-templates";
import { reconcilePendingSms, pendingDeliveryCount } from "../lib/sms-reconcile";
import {
  retrySmsLogRow,
  retryFailedSmsRows,
  rescueStuckQueuedRows,
  cancelQueuedRow,
  retryableFailedCount,
  stuckQueuedCount,
  STUCK_QUEUED_MINUTES,
} from "../lib/sms-retry";

const router = Router();
const adminId = (req: Request) => (req as Request & { admin?: { adminId: number; email: string; role: string } }).admin;

/* eslint-disable @typescript-eslint/no-explicit-any */
function maskSecret(value: string | null): string | null {
  if (!value) return null;
  if (value.length <= 10) return `${value.slice(0, 2)}••••`;
  return `${value.slice(0, 5)}••••••••${value.slice(-4)}`;
}

// ─────────────────────────────────────────────────────────────────────
// 1. GATEWAY MANAGER — manage every parent-notification gateway in one
//    place: TextBee (DB-editable API key/device/SIM/base URL), provider
//    preference, AfroMessage/Twilio status, live device telemetry.
// ─────────────────────────────────────────────────────────────────────

router.get("/ops-console/gateways", requireAdminLevel, async (_req, res): Promise<void> => {
  const cfg = await getTextbeeConfig();
  const settings = await getSystemSettings();
  const devices = cfg.apiKey ? await textbeeListDevices(cfg).catch(() => null) : null;
  const preferred = await (async () => {
    try {
      const { settingValue } = await import("../lib/system-settings");
      return await settingValue<string | null>("smsPreferredProvider", null);
    } catch {
      return null;
    }
  })();

  res.json({
    activeProvider: await activeSmsProviderAsync(),
    preferredProvider: preferred,
    envProviderLock: (process.env.SMS_PROVIDER ?? "") || null,
    textbee: {
      enabled: await textbeeEnabledAsync(),
      source: cfg.source,
      apiKeyMasked: maskSecret(cfg.apiKey),
      deviceId: cfg.deviceId,
      simSubscriptionId: cfg.simSubscriptionId,
      baseUrl: cfg.baseUrl,
      webhookUrl: textbeeWebhookUrl(),
      webhookSecretConfigured: !!(await getTextbeeSigningSecret()),
      callbackConfigured: !!PUBLIC_BASE_URL,
      devices: (devices ?? []).map((d) => ({
        id: d._id,
        name: d.name,
        model: d.model,
        brand: d.brand,
        enabled: d.enabled,
        isDefault: d.isDefault,
        lastHeartbeat: d.lastHeartbeat,
        battery: d.batteryInfo?.percentage ?? null,
        charging: d.batteryInfo?.isCharging ?? null,
        networkType: d.networkInfo?.networkType ?? null,
        simCarriers: (d.simInfo?.sims ?? []).map((s) => s.carrierName ?? null),
        simStates: (d.simInfo?.sims ?? []).map((s) => s.serviceState ?? null),
        sentCount: d.sentSMSCount ?? null,
      })),
      devicesError: devices === null && cfg.apiKey ? "TextBee API did not answer — check the API key / base URL." : null,
    },
    afro: {
      enabled: afroMessageEnabled(),
      identifierMasked: (() => {
        const id = afroIdentifierId();
        return id ? maskSecret(id) : null;
      })(),
      senderName: settings.smsAfroSenderName,
    },
    twilio: {
      enabled: twilioEnabled(),
      whatsappOptIn: !!TWILIO_WHATSAPP_FROM,
      channelMode: settings.smsChannelMode,
      hasMessagingService: !!settings.smsMessagingServiceSid,
      hasFromNumber: !!settings.smsFromNumber,
    },
    simulation: (await activeSmsProviderAsync()) === "simulation",
  });
});

const textbeeInput = z.object({
  apiKey: z.union([z.literal(""), z.string().trim().min(8, "API key looks too short").max(200)]).optional(),
  deviceId: z.union([z.literal(""), z.string().trim().min(6, "Device id looks too short").max(80)]).optional(),
  simSubscriptionId: z.union([z.literal(""), z.coerce.number().int().min(0).max(999)]).optional(),
  baseUrl: z.union([z.literal(""), z.string().trim().regex(/^https?:\/\/.+/, "Must be an http(s) URL").max(200)]).optional(),
});

router.patch("/ops-console/gateways/textbee", requireAdminLevel, async (req, res): Promise<void> => {
  const parsed = textbeeInput.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    return;
  }
  const updates: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(parsed.data)) {
    if (value === undefined) continue;
    const key = field === "apiKey" ? "textbeeApiKey"
      : field === "deviceId" ? "textbeeDeviceId"
      : field === "simSubscriptionId" ? "textbeeSimSubscriptionId"
      : "textbeeBaseUrl";
    // Empty string clears the stored override (falls back to env).
    updates[key] = value === "" ? "" : value;
  }
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "Nothing to update" });
    return;
  }
  await setSettings(updates);
  invalidateTextbeeConfigCache();
  invalidateSmsSettingsCache();
  await writeAudit({
    actorAdminId: adminId(req)?.adminId,
    action: "ops.textbee_config_updated",
    targetType: "sms_gateway",
    targetId: null,
    payload: { fields: Object.keys(updates) },
  });
  // Kick webhook registration so delivery verdicts start flowing to this
  // deployment as soon as a fresh key is saved.
  void ensureTextbeeWebhook().catch(() => {});
  const cfg = await getTextbeeConfig(true);
  res.json({
    ok: true,
    textbee: {
      enabled: await textbeeEnabledAsync(),
      source: cfg.source,
      apiKeyMasked: maskSecret(cfg.apiKey),
      deviceId: cfg.deviceId,
      simSubscriptionId: cfg.simSubscriptionId,
      baseUrl: cfg.baseUrl,
    },
  });
});

const providerInput = z.object({
  preferredProvider: z.enum(["auto", "textbee", "afromessage", "twilio", "simulation"]),
});

router.patch("/ops-console/gateways/provider", requireAdminLevel, async (req, res): Promise<void> => {
  const parsed = providerInput.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    return;
  }
  const { preferredProvider } = parsed.data;
  await setSettings({ smsPreferredProvider: preferredProvider === "auto" ? "" : preferredProvider });
  invalidateTextbeeConfigCache();
  invalidateSmsSettingsCache();
  await writeAudit({
    actorAdminId: adminId(req)?.adminId,
    action: "ops.preferred_provider_set",
    targetType: "sms_gateway",
    targetId: null,
    payload: { preferredProvider },
  });
  res.json({ ok: true, activeProvider: await activeSmsProviderAsync(), preferredProvider });
});

/** Live TextBee connection probe: lists devices + battery/SIM telemetry. */
router.post("/ops-console/gateways/textbee/test-connection", requireAdminLevel, async (req, res): Promise<void> => {
  const cfg = await getTextbeeConfig(true);
  if (!cfg.apiKey) {
    res.status(400).json({
      ok: false,
      error: "No TextBee API key stored. Save one below (textbee.dev → Dashboard → API Keys).",
      configSource: cfg.source,
    });
    return;
  }
  const started = Date.now();
  try {
    const devices = await textbeeListDevices(cfg);
    const latencyMs = Date.now() - started;
    await writeAudit({
      actorAdminId: adminId(req)?.adminId,
      action: "ops.textbee_test_connection",
      targetType: "sms_gateway",
      targetId: null,
      payload: { ok: devices !== null, latencyMs, devices: devices?.length ?? 0, source: cfg.source },
    });
    if (devices === null) {
      res.status(502).json({
        ok: false,
        error: "TextBee rejected the request or did not answer — verify the API key, base URL, and that textbee.dev is reachable.",
        configSource: cfg.source,
        latencyMs,
      });
      return;
    }
    res.json({
      ok: true,
      configSource: cfg.source,
      latencyMs,
      deviceCount: devices.length,
      enabledCount: devices.filter((d) => d.enabled).length,
      devices: devices.map((d) => ({
        id: d._id,
        name: d.name,
        model: d.model,
        enabled: d.enabled,
        lastHeartbeat: d.lastHeartbeat,
        battery: d.batteryInfo?.percentage ?? null,
        networkType: d.networkInfo?.networkType ?? null,
      })),
    });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      configSource: cfg.source,
    });
  }
});

// ─────────────────────────────────────────────────────────────────────
// 2. RECOVERY CENTER — queue health, dead letters, one-click rescue.
// ─────────────────────────────────────────────────────────────────────

router.get("/ops-console/recovery", requireAdminLevel, async (_req, res): Promise<void> => {
  const since24h = new Date(Date.now() - 24 * 3600 * 1000);
  const since7d = new Date(Date.now() - 7 * 24 * 3600 * 1000);

  const byStatus = await db
    .select({ status: smsLogsTable.status, total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .groupBy(smsLogsTable.status);
  const statusCounts: Record<string, number> = {};
  for (const r of byStatus) statusCounts[r.status] = Number(r.total);

  const byProvider = await db
    .select({ provider: smsLogsTable.provider, total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .where(gte(smsLogsTable.createdAt, since7d))
    .groupBy(smsLogsTable.provider);

  const [failedRecent] = await db
    .select({ total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .where(and(eq(smsLogsTable.status, "failed"), gte(smsLogsTable.createdAt, since24h)));

  // Dead letters: failed/undelivered rows that ALREADY have a newer retry
  // attempt which also failed (or the retry itself failed) — human attention
  // required, automation has done its part.
  const deadLetters = await db
    .select({
      id: smsLogsTable.id,
      studentId: smsLogsTable.studentId,
      studentName: studentsTable.name,
      parentPhone: smsLogsTable.parentPhone,
      message: smsLogsTable.message,
      status: smsLogsTable.status,
      provider: smsLogsTable.provider,
      errorCode: smsLogsTable.errorCode,
      errorMessage: smsLogsTable.errorMessage,
      attempts: sql<number>`1 + (SELECT count(*) FROM sms_logs r2 WHERE r2.retry_of_id = ${smsLogsTable.id})`,
      lastAttemptId: sql<number>`(SELECT max(r3.id) FROM sms_logs r3 WHERE r3.retry_of_id = ${smsLogsTable.id} OR r3.id = ${smsLogsTable.id})`,
      sentAt: smsLogsTable.sentAt,
    })
    .from(smsLogsTable)
    .leftJoin(studentsTable, eq(smsLogsTable.studentId, studentsTable.id))
    .where(and(
      inArray(smsLogsTable.status, ["failed", "undelivered"]),
      sql`EXISTS (
        SELECT 1 FROM sms_logs r2
        WHERE r2.retry_of_id = ${smsLogsTable.id} AND r2.status IN ('failed','undelivered')
      )`,
    ))
    .orderBy(desc(smsLogsTable.sentAt))
    .limit(50);

  // Delivery truth for the last 7 days.
  const [delivered7d] = await db
    .select({ total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .where(and(eq(smsLogsTable.status, "delivered"), gte(smsLogsTable.createdAt, since7d)));
  const [finished7d] = await db
    .select({ total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .where(and(inArray(smsLogsTable.status, ["delivered", "undelivered", "failed"]), gte(smsLogsTable.createdAt, since7d)));

  // Average time-to-deliver (delivered rows with a status update timestamp).
  const [avgDeliver] = await db
    .select({
      seconds: sql<number | null>`avg(extract(epoch from (${smsLogsTable.statusUpdatedAt} - ${smsLogsTable.sentAt})))`,
    })
    .from(smsLogsTable)
    .where(and(eq(smsLogsTable.status, "delivered"), isNotNull(smsLogsTable.statusUpdatedAt), gte(smsLogsTable.createdAt, since7d)));

  const retryable = await retryableFailedCount();
  const stuck = await stuckQueuedCount();
  const pending = await pendingDeliveryCount();

  // The actual stuck rows (oldest first, capped) — powers the cancel action.
  const stuckRows = await db
    .select({
      id: smsLogsTable.id,
      studentName: studentsTable.name,
      parentPhone: smsLogsTable.parentPhone,
      message: smsLogsTable.message,
      provider: smsLogsTable.provider,
      sentAt: smsLogsTable.sentAt,
    })
    .from(smsLogsTable)
    .leftJoin(studentsTable, eq(smsLogsTable.studentId, studentsTable.id))
    .where(and(
      eq(smsLogsTable.status, "queued"),
      sql`${smsLogsTable.sentAt} < now() - (${STUCK_QUEUED_MINUTES} * INTERVAL '1 minute')`,
      sql`NOT EXISTS (SELECT 1 FROM sms_logs r2 WHERE r2.retry_of_id = ${smsLogsTable.id})`,
    ))
    .orderBy(smsLogsTable.sentAt)
    .limit(20);

  // Top failure codes over 7d — feeds the "what broke" panel.
  const errorCodes = await db
    .select({ code: smsLogsTable.errorCode, total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .where(and(inArray(smsLogsTable.status, ["failed", "undelivered"]), gte(smsLogsTable.createdAt, since7d), isNotNull(smsLogsTable.errorCode)))
    .groupBy(smsLogsTable.errorCode)
    .orderBy(desc(sql`count(*)`))
    .limit(8);

  res.json({
    statusCounts,
    providerBreakdown7d: byProvider.map((r) => ({ provider: r.provider, total: Number(r.total) })),
    failed24h: Number(failedRecent?.total ?? 0),
    retryable,
    stuck,
    stuckMinutes: STUCK_QUEUED_MINUTES,
    stuckRows: stuckRows.map((r) => ({ ...r, sentAt: r.sentAt.toISOString() })),
    pending,
    deadLetters,
    delivered7d: Number(delivered7d?.total ?? 0),
    finished7d: Number(finished7d?.total ?? 0),
    deliveryRate7d: Number(finished7d?.total ?? 0) > 0
      ? Number(delivered7d?.total ?? 0) / Number(finished7d?.total ?? 0)
      : null,
    avgDeliverySeconds: avgDeliver?.seconds != null ? Number(avgDeliver.seconds) : null,
    errorCodes: errorCodes.map((r) => ({ code: r.code, total: Number(r.total) })),
  });
});

/** One-click recovery: reconcile → rescue stuck → retry failed. */
router.post("/ops-console/recovery/rescue", requireAdminLevel, async (req, res): Promise<void> => {
  const body = z.object({ mode: z.enum(["full", "reconcile", "stuck", "failed"]).default("full") }).safeParse(req.body ?? {});
  const mode = body.success ? body.data.mode : "full";

  const log: Array<{ step: string; detail: string }> = [];
  let reconcileSummary: Awaited<ReturnType<typeof reconcilePendingSms>> | null = null;
  let stuckResult: Awaited<ReturnType<typeof rescueStuckQueuedRows>> | null = null;
  let failedResult: Awaited<ReturnType<typeof retryFailedSmsRows>> | null = null;

  if (mode === "full" || mode === "reconcile") {
    reconcileSummary = await reconcilePendingSms();
    log.push({ step: "reconcile", detail: `Checked ${reconcileSummary.checked} pending messages with the gateways — ${reconcileSummary.upgraded} statuses upgraded, ${reconcileSummary.errors} errors.` });
  }
  if (mode === "full" || mode === "stuck") {
    stuckResult = await rescueStuckQueuedRows();
    log.push({ step: "rescue-stuck", detail: stuckResult.rescued > 0
      ? `Rescued ${stuckResult.rescued} stuck messages (${stuckResult.accepted} re-accepted by the gateway, ${stuckResult.failed} failed again).`
      : "No messages were stuck in the queue." });
  }
  if (mode === "full" || mode === "failed") {
    failedResult = await retryFailedSmsRows();
    log.push({ step: "retry-failed", detail: failedResult.attempted > 0
      ? `Retried ${failedResult.attempted} failed messages (${failedResult.accepted} accepted, ${failedResult.failed} failed again, ${failedResult.skipped} skipped).`
      : "No failed messages were waiting for a first retry." });
  }

  await writeAudit({
    actorAdminId: adminId(req)?.adminId,
    action: "ops.recovery_rescue",
    targetType: "sms",
    targetId: null,
    payload: { mode, ...{ rescued: stuckResult?.rescued ?? 0, retried: failedResult?.attempted ?? 0 } },
  });

  res.json({
    ok: true,
    mode,
    log,
    reconcile: reconcileSummary,
    stuck: stuckResult ? { rescued: stuckResult.rescued, accepted: stuckResult.accepted, failed: stuckResult.failed } : null,
    failed: failedResult ? { attempted: failedResult.attempted, accepted: failedResult.accepted, failed: failedResult.failed, skipped: failedResult.skipped } : null,
    remaining: {
      retryable: await retryableFailedCount(),
      stuck: await stuckQueuedCount(),
    },
  });
});

/** Cancel a stuck-queued message so it can never spam a parent. */
router.post("/ops-console/recovery/cancel/:id", requireAdminLevel, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "Invalid log id" });
    return;
  }
  try {
    await cancelQueuedRow(id);
    await writeAudit({
      actorAdminId: adminId(req)?.adminId,
      action: "ops.sms_canceled",
      targetType: "sms",
      targetId: id,
      payload: { reason: "operator cancel from Recovery Center" },
    });
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(409).json({ error: message });
  }
});

// ─────────────────────────────────────────────────────────────────────
// 3. PARENT REACH — data quality + delivery analytics for the parent
//    notification system (Ethiopia focus: unreachable parents are the
//    silent failure mode of school messaging).
// ─────────────────────────────────────────────────────────────────────

router.get("/ops-console/reach", requireAdminLevel, async (_req, res): Promise<void> => {
  const settings = await getSystemSettings();
  const students = await db
    .select({ id: studentsTable.id, name: studentsTable.name, studentId: studentsTable.studentId, parentPhone: studentsTable.parentPhone, classroomId: studentsTable.classroomId, classroomName: classroomsTable.name })
    .from(studentsTable)
    .leftJoin(classroomsTable, eq(studentsTable.classroomId, classroomsTable.id));

  const unreachable = students
    .filter((s) => normalizePhone(s.parentPhone, settings.smsDefaultCountry) === null)
    .slice(0, 100);

  // 14-day send volume by day (all providers).
  const volume = await db
    .select({
      day: sql<string>`to_char(date_trunc('day', ${smsLogsTable.sentAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      total: sql<number>`count(*)`,
      delivered: sql<number>`count(*) filter (where ${smsLogsTable.status} = 'delivered')`,
      failed: sql<number>`count(*) filter (where ${smsLogsTable.status} in ('failed','undelivered'))`,
    })
    .from(smsLogsTable)
    .where(gte(smsLogsTable.sentAt, new Date(Date.now() - 14 * 24 * 3600 * 1000)))
    .groupBy(sql`date_trunc('day', ${smsLogsTable.sentAt} AT TIME ZONE 'UTC')`)
    .orderBy(sql`date_trunc('day', ${smsLogsTable.sentAt} AT TIME ZONE 'UTC')`);

  res.json({
    totalStudents: students.length,
    reachableStudents: students.length - students.filter((s) => normalizePhone(s.parentPhone, settings.smsDefaultCountry) === null).length,
    unreachableCount: students.filter((s) => normalizePhone(s.parentPhone, settings.smsDefaultCountry) === null).length,
    unreachable: unreachable.map((s) => ({
      id: s.id,
      name: s.name,
      studentId: s.studentId,
      parentPhone: s.parentPhone,
      classroomName: s.classroomName,
    })),
    volume14d: volume.map((v) => ({ day: v.day, total: Number(v.total), delivered: Number(v.delivered), failed: Number(v.failed) })),
    defaultCountry: settings.smsDefaultCountry,
  });
});

// ─────────────────────────────────────────────────────────────────────
// 4. SCHOOL READINESS SCORE — one number a director (or a judge) can
//    read: is this school's attendance + parent-alert pipeline healthy?
// ─────────────────────────────────────────────────────────────────────

router.get("/ops-console/readiness", requireAdminLevel, async (_req, res): Promise<void> => {
  const since24h = new Date(Date.now() - 24 * 3600 * 1000);
  const checks: Array<{ key: string; label: string; weight: number; score: number; detail: string }> = [];

  // 1. Gateway configured (25)
  const provider = await activeSmsProviderAsync();
  const gatewayLive = provider !== "simulation";
  checks.push({
    key: "gateway",
    label: gatewayLive ? `Live SMS gateway (${provider})` : "No live SMS gateway",
    weight: 25,
    score: gatewayLive ? 25 : 0,
    detail: gatewayLive
      ? `Parent alerts are carried by ${provider}.`
      : "Simulation mode only — configure TextBee / AfroMessage / Twilio in the Gateway Manager.",
  });

  // 2. Gateway device online (15) — TextBee heartbeat freshness
  let deviceScore = 0;
  let deviceDetail = "No TextBee device telemetry (gateway not TextBee).";
  if (provider === "textbee") {
    const devices = await textbeeListDevices().catch(() => null);
    const online = (devices ?? []).filter((d) => d.enabled && d.lastHeartbeat && Date.now() - new Date(d.lastHeartbeat).getTime() < 5 * 60 * 1000);
    deviceScore = online.length > 0 ? 15 : 0;
    deviceDetail = online.length > 0
      ? `${online.length} gateway phone(s) reporting fresh heartbeats.`
      : (devices ?? []).length > 0
        ? "TextBee devices exist but none reports a fresh heartbeat (offline/disabled)."
        : "TextBee account has no registered gateway phone.";
  }
  checks.push({ key: "device", label: "Gateway device online", weight: 15, score: deviceScore, detail: deviceDetail });

  // 3. Delivery rate 7d (20)
  const [delivered7d] = await db.select({ total: sql<number>`count(*)` }).from(smsLogsTable).where(and(eq(smsLogsTable.status, "delivered"), gte(smsLogsTable.createdAt, new Date(Date.now() - 7 * 24 * 3600 * 1000))));
  const [finished7d] = await db.select({ total: sql<number>`count(*)` }).from(smsLogsTable).where(and(inArray(smsLogsTable.status, ["delivered", "undelivered", "failed"]), gte(smsLogsTable.createdAt, new Date(Date.now() - 7 * 24 * 3600 * 1000))));
  const finished = Number(finished7d?.total ?? 0);
  const rate = finished > 0 ? Number(delivered7d?.total ?? 0) / finished : null;
  const rateScore = rate == null ? 10 : Math.round(Math.min(1, rate / 0.9) * 20);
  checks.push({
    key: "delivery",
    label: rate == null ? "No delivery history yet (7d)" : `7-day delivery rate ${(rate * 100).toFixed(0)}%`,
    weight: 20,
    score: rateScore,
    detail: rate == null ? "Score neutral until real messages flow." : "Target: ≥90% delivered.",
  });

  // 4. Queue health (15) — no stuck / retryable backlog
  const stuck = await stuckQueuedCount();
  const retryable = await retryableFailedCount();
  const queueScore = Math.max(0, 15 - stuck * 2 - Math.min(10, retryable));
  checks.push({
    key: "queue",
    label: stuck + retryable === 0 ? "Notification queue clean" : `Queue backlog: ${stuck} stuck · ${retryable} retryable`,
    weight: 15,
    score: queueScore,
    detail: "Stuck and failed messages drag the score down — run Recovery.",
  });

  // 5. Parent phone data quality (10)
  const students = await db.select({ parentPhone: studentsTable.parentPhone }).from(studentsTable);
  const settings = await getSystemSettings();
  const bad = students.filter((s) => normalizePhone(s.parentPhone, settings.smsDefaultCountry) === null).length;
  const good = students.length - bad;
  const phoneScore = students.length === 0 ? 0 : Math.round((good / students.length) * 10);
  checks.push({
    key: "phones",
    label: students.length === 0 ? "No students enrolled" : `Parent phone data ${(students.length ? (good / students.length) * 100 : 0).toFixed(0)}% valid`,
    weight: 10,
    score: phoneScore,
    detail: bad > 0 ? `${bad} student record(s) have phone numbers that cannot be dialed.` : "Every parent phone parses to a dialable E.164 number.",
  });

  // 6. Review backlog (10)
  const [pendingReviews] = await db.select({ total: sql<number>`count(*)` }).from(matchReviewsTable).where(eq(matchReviewsTable.status, "pending"));
  const backlog = Number(pendingReviews?.total ?? 0);
  checks.push({
    key: "reviews",
    label: backlog === 0 ? "Review queue clear" : `${backlog} match review(s) pending`,
    weight: 10,
    score: Math.max(0, 10 - Math.floor(backlog / 2)),
    detail: "Uncertain face matches waiting for a human decision.",
  });

  // 7. Jobs healthy (5)
  const [failedJobs] = await db.select({ total: sql<number>`count(*)` }).from(jobsTable).where(and(eq(jobsTable.status, "failed"), gte(jobsTable.createdAt, since24h)));
  const failedJobCount = Number(failedJobs?.total ?? 0);
  checks.push({
    key: "jobs",
    label: failedJobCount === 0 ? "No failed jobs (24h)" : `${failedJobCount} failed job(s) (24h)`,
    weight: 5,
    score: Math.max(0, 5 - failedJobCount),
    detail: "Background pipeline errors in the last 24 hours.",
  });

  const total = checks.reduce((sum, c) => sum + c.score, 0);
  const max = checks.reduce((sum, c) => sum + c.weight, 0);
  res.json({ score: total, max, grade: total >= max * 0.9 ? "A" : total >= max * 0.75 ? "B" : total >= max * 0.55 ? "C" : "D", checks });
});

// ─────────────────────────────────────────────────────────────────────
// 5. OPS TERMINAL — a real operator shell over HTTP. Allowlisted command
//    interpreter, super_admin only, every command audit-logged.
// ─────────────────────────────────────────────────────────────────────

export interface TermLine {
  text: string;
  tone: "ok" | "warn" | "err" | "dim" | "acc" | "plain";
}

function line(text: string, tone: TermLine["tone"] = "plain"): TermLine {
  return { text, tone };
}

const TERMINAL_COMMANDS = [
  "help", "banner", "whoami", "status", "provider", "gateways", "devices",
  "queue", "failed", "stuck", "dead", "retry", "retry-all", "rescue",
  "reconcile", "send", "logs", "settings", "templates", "students",
  "today", "audit", "staff", "reach", "score", "uptime", "date", "clear", "echo",
] as const;

async function runTerminalCommand(
  raw: string,
  ctx: { adminId: number | undefined; email: string; role: string },
): Promise<{ lines: TermLine[]; data?: unknown }> {
  const out: TermLine[] = [];
  const parts = raw.trim().split(/\s+/);
  const cmd = (parts[0] ?? "").toLowerCase();
  const args = parts.slice(1);

  switch (cmd) {
    case "": {
      return { lines: [] };
    }
    case "help": {
      const topics: Array<[string, string]> = [
        ["status", "full system snapshot: provider, queue, devices, readiness"],
        ["provider", "which SMS gateway is active + how it was picked"],
        ["gateways", "TextBee / AfroMessage / Twilio configuration summary"],
        ["devices", "live TextBee gateway phones (battery, SIM, heartbeat)"],
        ["queue", "sms_logs status histogram"],
        ["failed [n]", "latest failed notifications (default 10)"],
        ["stuck", "messages stuck in queued with no verdict"],
        ["dead", "dead letters — failed even after a retry"],
        ["retry <id>", "re-send one failed/undelivered message"],
        ["retry-all [n]", "retry every failed message (cap 40)"],
        ["rescue", "full recovery sweep: reconcile + rescue + retry"],
        ["reconcile", "force a delivery-status reconciliation now"],
        ["send <phone> <msg>", "fire a real test SMS through the active gateway"],
        ["logs [n]", "latest notification log rows"],
        ["settings [get|set <key> <value>]", "inspect or edit system settings"],
        ["templates", "SMS templates currently in effect"],
        ["students [query]", "search students (name / id)"],
        ["today", "today's attendance summary"],
        ["audit [n]", "latest audit trail entries"],
        ["staff", "staff directory with activity counts"],
        ["reach", "parent reach + unreachable parent count"],
        ["score", "school readiness score breakdown"],
        ["uptime", "process uptime"],
        ["clear", "wipe the terminal screen"],
      ];
      out.push(line("ATTENDX OPS SHELL — available commands", "acc"));
      for (const [name, desc] of topics) {
        out.push(line(`  ${name.padEnd(34)} ${desc}`, "dim"));
      }
      return { lines: out };
    }
    case "banner": {
      out.push(line("  ╔══════════════════════════════════════════════════════════╗", "acc"));
      out.push(line("  ║   A T T E N D X   ·   O P S   T E R M I N A L   v2.0     ║", "acc"));
      out.push(line("  ║   Parent-alert pipeline · Gateways · Recovery · Reach    ║", "acc"));
      out.push(line("  ╚══════════════════════════════════════════════════════════╝", "acc"));
      out.push(line(`  operator: ${ctx.email} (${ctx.role}) · ${new Date().toISOString()}`, "dim"));
      out.push(line("  type `help` for the command list", "dim"));
      return { lines: out };
    }
    case "whoami": {
      out.push(line(`${ctx.email} — role ${ctx.role}, adminId ${ctx.adminId ?? "?"}`));
      return { lines: out };
    }
    case "status": {
      const settings = await getSystemSettings();
      const provider = await activeSmsProviderAsync();
      out.push(line(`active gateway    ${provider}`, provider === "simulation" ? "warn" : "ok"));
      out.push(line(`channel mode      ${settings.smsChannelMode}`));
      out.push(line(`timezone          ${settings.attendanceTimezone} · entrance ${settings.entranceTime} · late ${settings.lateCutoffTime} · absence ${settings.absenceCutoffTime}`));
      const counts = await db.select({ status: smsLogsTable.status, total: sql<number>`count(*)` }).from(smsLogsTable).groupBy(smsLogsTable.status);
      for (const c of counts) out.push(line(`queue.${c.status.padEnd(11)} ${c.total}`, c.status === "failed" ? "err" : c.status === "stuck" ? "warn" : "plain"));
      out.push(line(`retryable         ${await retryableFailedCount()}  stuck ${await stuckQueuedCount()}  pending ${await pendingDeliveryCount()}`));
      return { lines: out };
    }
    case "provider": {
      const preferred = await (async () => {
        try {
          const { settingValue } = await import("../lib/system-settings");
          return await settingValue<string | null>("smsPreferredProvider", null);
        } catch { return null; }
      })();
      out.push(line(`active provider   ${await activeSmsProviderAsync()}`, "ok"));
      out.push(line(`db preference     ${preferred || "auto"}`));
      out.push(line(`env lock          ${(process.env.SMS_PROVIDER ?? "") || "none"}`));
      out.push(line(`textbee db-key    ${(await getTextbeeConfig()).source}`));
      return { lines: out };
    }
    case "gateways": {
      const cfg = await getTextbeeConfig();
      out.push(line(`textbee     ${cfg.apiKey ? `configured (${cfg.source}) key ${maskSecret(cfg.apiKey)}` : "NOT configured"}`, cfg.apiKey ? "ok" : "err"));
      out.push(line(`afromessage ${afroMessageEnabled() ? `configured, identifier ${maskSecret(afroIdentifierId())}` : "NOT configured"}`, afroMessageEnabled() ? "ok" : "err"));
      out.push(line(`twilio      ${twilioEnabled() ? "configured" : "NOT configured"}${TWILIO_WHATSAPP_FROM ? " + whatsapp sender" : ""}`, twilioEnabled() ? "ok" : "err"));
      out.push(line(`webhook     ${textbeeWebhookUrl() ?? "PUBLIC_BASE_URL not set — delivery verdicts will not arrive"}`, PUBLIC_BASE_URL ? "ok" : "warn"));
      return { lines: out };
    }
    case "devices": {
      const devices = await textbeeListDevices().catch(() => null);
      if (!devices) {
        out.push(line("no TextBee devices (gateway not configured or API unreachable)", "warn"));
        return { lines: out };
      }
      for (const d of devices) {
        const hb = d.lastHeartbeat ? `${Math.round((Date.now() - new Date(d.lastHeartbeat).getTime()) / 60000)}m ago` : "never";
        out.push(line(`${d.name ?? d._id}  ${d.enabled ? "enabled" : "DISABLED"}  battery ${d.batteryInfo?.percentage ?? "?"}%  ${d.networkInfo?.networkType ?? "?"}  heartbeat ${hb}`, d.enabled ? "ok" : "warn"));
      }
      return { lines: out };
    }
    case "queue": {
      const counts = await db.select({ status: smsLogsTable.status, total: sql<number>`count(*)` }).from(smsLogsTable).groupBy(smsLogsTable.status);
      for (const c of counts) out.push(line(`${c.status.padEnd(12)} ${c.total}`, c.status === "failed" ? "err" : "plain"));
      return { lines: out };
    }
    case "failed": {
      const n = Math.min(50, Math.max(1, Number(args[0] ?? 10) || 10));
      const rows = await db
        .select({ id: smsLogsTable.id, studentName: studentsTable.name, phone: smsLogsTable.parentPhone, code: smsLogsTable.errorCode, error: smsLogsTable.errorMessage, at: smsLogsTable.sentAt })
        .from(smsLogsTable)
        .leftJoin(studentsTable, eq(smsLogsTable.studentId, studentsTable.id))
        .where(inArray(smsLogsTable.status, ["failed", "undelivered"]))
        .orderBy(desc(smsLogsTable.sentAt))
        .limit(n);
      if (!rows.length) { out.push(line("no failed messages", "ok")); return { lines: out }; }
      for (const r of rows) out.push(line(`#${r.id} ${r.studentName ?? "?"} → ${r.phone} [${r.code ?? "-"}] ${(r.error ?? "").slice(0, 90)}`, "err"));
      return { lines: out };
    }
    case "stuck": {
      const stuck = await stuckQueuedCount();
      out.push(line(stuck === 0 ? "no stuck messages" : `${stuck} message(s) stuck in queued >${STUCK_QUEUED_MINUTES} min — run \`rescue\``, stuck ? "warn" : "ok"));
      return { lines: out };
    }
    case "dead": {
      const rows = await db
        .select({ id: smsLogsTable.id, phone: smsLogsTable.parentPhone, error: smsLogsTable.errorMessage })
        .from(smsLogsTable)
        .where(and(
          inArray(smsLogsTable.status, ["failed", "undelivered"]),
          sql`EXISTS (SELECT 1 FROM sms_logs r2 WHERE r2.retry_of_id = ${smsLogsTable.id} AND r2.status IN ('failed','undelivered'))`,
        ))
        .orderBy(desc(smsLogsTable.sentAt))
        .limit(20);
      if (!rows.length) { out.push(line("no dead letters", "ok")); return { lines: out }; }
      for (const r of rows) out.push(line(`#${r.id} → ${r.phone} — ${(r.error ?? "").slice(0, 100)}`, "err"));
      return { lines: out };
    }
    case "retry": {
      const id = Number(args[0]);
      if (!Number.isFinite(id)) { out.push(line("usage: retry <logId>", "err")); return { lines: out }; }
      try {
        const outcome = await retrySmsLogRow(id);
        out.push(line(`retry accepted: new log #${outcome.retryLogId ?? "?"} status ${outcome.status ?? "?"}`, "ok"));
      } catch (err) {
        out.push(line(`retry refused: ${err instanceof Error ? err.message : String(err)}`, "err"));
      }
      return { lines: out };
    }
    case "retry-all": {
      const n = Math.min(40, Math.max(1, Number(args[0] ?? 40) || 40));
      const result = await retryFailedSmsRows(n);
      out.push(line(`attempted ${result.attempted} · accepted ${result.accepted} · failed ${result.failed} · skipped ${result.skipped}`, result.failed ? "warn" : "ok"));
      return { lines: out };
    }
    case "rescue": {
      const reconcileSummary = await reconcilePendingSms();
      out.push(line(`reconcile: checked ${reconcileSummary.checked}, upgraded ${reconcileSummary.upgraded}, errors ${reconcileSummary.errors}`));
      const stuckResult = await rescueStuckQueuedRows();
      out.push(line(`rescued stuck: ${stuckResult.rescued} (accepted ${stuckResult.accepted}, failed ${stuckResult.failed})`, stuckResult.rescued ? "ok" : "dim"));
      const failedResult = await retryFailedSmsRows();
      out.push(line(`retried failed: ${failedResult.attempted} (accepted ${failedResult.accepted}, failed ${failedResult.failed})`, failedResult.attempted ? "ok" : "dim"));
      return { lines: out };
    }
    case "reconcile": {
      const summary = await reconcilePendingSms();
      out.push(line(`checked ${summary.checked} · upgraded ${summary.upgraded} · errors ${summary.errors}`, "ok"));
      return { lines: out };
    }
    case "send": {
      if (args.length < 2) { out.push(line("usage: send <phone> <message…>", "err")); return { lines: out }; }
      const rawTo = args[0];
      const body = args.slice(1).join(" ").slice(0, 320);
      const settings = await getSystemSettings();
      const to = normalizePhone(rawTo, settings.smsDefaultCountry);
      if (!to) { out.push(line(`"${rawTo}" is not a valid phone number (default country ${settings.smsDefaultCountry})`, "err")); return { lines: out }; }
      const provider = await activeSmsProviderAsync();
      try {
        if (provider === "simulation") {
          out.push(line("gateway is simulation — nothing was actually sent", "warn"));
        } else if (provider === "textbee") {
          await textbeeSend({ to, body });
          out.push(line(`accepted by TextBee → ${to}`, "ok"));
          void ensureTextbeeWebhook().catch(() => {});
        } else {
          out.push(line(`provider ${provider} test-send: use Operations → SMS Health test-send for full channel parity`, "warn"));
        }
        await writeAudit({ actorAdminId: ctx.adminId, action: "ops.terminal_send", targetType: "sms", targetId: null, payload: { to, provider } });
      } catch (err) {
        out.push(line(`send failed: ${err instanceof Error ? err.message : String(err)}`, "err"));
      }
      return { lines: out };
    }
    case "logs": {
      const n = Math.min(50, Math.max(1, Number(args[0] ?? 10) || 10));
      const rows = await db
        .select({ id: smsLogsTable.id, status: smsLogsTable.status, provider: smsLogsTable.provider, phone: smsLogsTable.parentPhone, at: smsLogsTable.sentAt })
        .from(smsLogsTable)
        .orderBy(desc(smsLogsTable.id))
        .limit(n);
      for (const r of rows) out.push(line(`#${r.id} ${r.status.padEnd(10)} ${r.provider.padEnd(16)} ${r.phone} ${r.at.toISOString().slice(0, 16).replace("T", " ")}`, r.status === "failed" ? "err" : r.status === "delivered" ? "ok" : "plain"));
      return { lines: out };
    }
    case "settings": {
      const sub = args[0]?.toLowerCase();
      if (!sub || sub === "get") {
        const settings = await getSystemSettings();
        for (const [k, v] of Object.entries(settings)) out.push(line(`${k.padEnd(28)} ${String(v)}`));
        return { lines: out };
      }
      if (sub === "set") {
        const key = args[1];
        const value = args.slice(2).join(" ");
        if (!key || value === "") { out.push(line("usage: settings set <key> <value>", "err")); return { lines: out }; }
        const allowed = new Set(["confidenceThreshold", "reviewRetentionDays", "entranceTime", "lateCutoffTime", "absenceCutoffTime", "attendanceTimezone", "gateDiscrepancyPct", "gateWindowSeconds", "gateActiveFrom", "gateActiveTo", "smsChannelMode", "smsDefaultCountry", "smsAfroSenderName", "fanMode"]);
        if (!allowed.has(key)) { out.push(line(`key "${key}" is not editable from the terminal`, "err")); return { lines: out }; }
        await setSystemSetting(key, value);
        invalidateSmsSettingsCache();
        await writeAudit({ actorAdminId: ctx.adminId, action: "ops.terminal_settings_set", targetType: "settings", targetId: null, payload: { key, value } });
        out.push(line(`saved ${key} = ${value}`, "ok"));
        return { lines: out };
      }
      out.push(line("usage: settings [get | set <key> <value>]", "err"));
      return { lines: out };
    }
    case "templates": {
      const templates = await getSmsTemplates();
      for (const [k, v] of Object.entries(templates)) out.push(line(`${k.padEnd(8)} ${v}`));
      out.push(line(`defaults live in lib/sms-templates.ts: ${Object.entries(DEFAULT_SMS_TEMPLATES).map(([k]) => k).join(", ")}`, "dim"));
      return { lines: out };
    }
    case "students": {
      const q = args.join(" ").trim();
      const rows = q
        ? await db.select({ id: studentsTable.id, name: studentsTable.name, sid: studentsTable.studentId, phone: studentsTable.parentPhone }).from(studentsTable).where(sql`${studentsTable.name} ILIKE ${"%" + q + "%"} OR ${studentsTable.studentId} ILIKE ${"%" + q + "%"}`).limit(15)
        : await db.select({ id: studentsTable.id, name: studentsTable.name, sid: studentsTable.studentId, phone: studentsTable.parentPhone }).from(studentsTable).limit(15);
      out.push(line(`${rows.length} student(s)${q ? ` matching "${q}"` : ""}`, "dim"));
      for (const r of rows) out.push(line(`#${r.id} ${r.name.padEnd(24)} ${r.sid.padEnd(12)} ${r.phone}`));
      return { lines: out };
    }
    case "today": {
      const { localDayBounds } = await import("../lib/attendance-rules");
      const settings = await getSystemSettings();
      const { startUtc, endUtc } = localDayBounds(new Date(), settings.attendanceTimezone);
      const rows = await db
        .select({ status: attendanceLogsTable.status, total: sql<number>`count(*)` })
        .from(attendanceLogsTable)
        .where(and(gte(attendanceLogsTable.markedAt, startUtc), sql`${attendanceLogsTable.markedAt} <= ${endUtc}`))
        .groupBy(attendanceLogsTable.status);
      if (!rows.length) { out.push(line("no attendance records for today yet", "warn")); return { lines: out }; }
      for (const r of rows) out.push(line(`${r.status.padEnd(10)} ${r.total}`, r.status === "absent" ? "err" : r.status === "late" ? "warn" : "ok"));
      return { lines: out };
    }
    case "audit": {
      const n = Math.min(50, Math.max(1, Number(args[0] ?? 10) || 10));
      const rows = await db
        .select({ id: auditLogsTable.id, action: auditLogsTable.action, actor: adminsTable.name, at: auditLogsTable.createdAt })
        .from(auditLogsTable)
        .leftJoin(adminsTable, eq(auditLogsTable.actorAdminId, adminsTable.id))
        .orderBy(desc(auditLogsTable.id))
        .limit(n);
      for (const r of rows) out.push(line(`#${r.id} ${r.at.toISOString().slice(0, 16).replace("T", " ")}  ${(r.actor ?? "system").padEnd(16)} ${r.action}`, "dim"));
      return { lines: out };
    }
    case "staff": {
      const rows = await db
        .select({
          id: adminsTable.id,
          name: adminsTable.name,
          email: adminsTable.email,
          role: adminsTable.role,
          actions: sql<number>`(SELECT count(*) FROM audit_logs a WHERE a.actor_admin_id = ${adminsTable.id} AND a.created_at > now() - interval '30 days')`,
        })
        .from(adminsTable)
        .orderBy(adminsTable.id);
      for (const r of rows) out.push(line(`#${r.id} ${r.name.padEnd(20)} ${r.role.padEnd(12)} ${r.email.padEnd(30)} ${r.actions} actions/30d`, r.role === "super_admin" ? "acc" : "plain"));
      return { lines: out };
    }
    case "reach": {
      const settings = await getSystemSettings();
      const students = await db.select({ parentPhone: studentsTable.parentPhone }).from(studentsTable);
      const bad = students.filter((s) => normalizePhone(s.parentPhone, settings.smsDefaultCountry) === null).length;
      out.push(line(`students ${students.length} · reachable ${students.length - bad} · UNREACHABLE ${bad}`, bad ? "warn" : "ok"));
      return { lines: out };
    }
    case "score": {
      out.push(line("run GET /api/ops-console/readiness from the Readiness card — or open Operations → School Readiness", "dim"));
      return { lines: out };
    }
    case "uptime": {
      const up = process.uptime();
      out.push(line(`process up ${Math.floor(up / 3600)}h ${Math.floor((up % 3600) / 60)}m ${Math.floor(up % 60)}s · node ${process.version}`));
      return { lines: out };
    }
    case "date": {
      out.push(line(new Date().toISOString()));
      return { lines: out };
    }
    case "echo": {
      out.push(line(args.join(" ")));
      return { lines: out };
    }
    case "clear": {
      return { lines: [{ text: "__CLEAR__", tone: "dim" }] };
    }
    default: {
      out.push(line(`command not found: ${cmd} — type \`help\``, "err"));
      return { lines: out };
    }
  }
}

router.post("/ops-console/terminal", requireSuperAdmin, async (req, res): Promise<void> => {
  const parsed = z.object({ command: z.string().trim().min(1).max(500) }).safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "command is required (max 500 chars)" });
    return;
  }
  const ctx = adminId(req);
  if (!ctx) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  try {
    const result = await runTerminalCommand(parsed.data.command, { adminId: ctx.adminId, email: ctx.email, role: ctx.role });
    await writeAudit({
      actorAdminId: ctx.adminId,
      action: "ops.terminal_exec",
      targetType: "terminal",
      targetId: null,
      payload: { command: parsed.data.command.slice(0, 200) },
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({
      lines: [line(`command crashed: ${err instanceof Error ? err.message : String(err)}`, "err")],
    });
  }
});

/** Command catalog for the frontend autocomplete bar. */
router.get("/ops-console/terminal/commands", requireSuperAdmin, async (_req, res): Promise<void> => {
  res.json({ commands: TERMINAL_COMMANDS });
});

export default router;
