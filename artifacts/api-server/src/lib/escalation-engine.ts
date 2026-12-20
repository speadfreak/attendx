import { and, gte, sql } from "drizzle-orm";
import { db, studentsTable, attendanceLogsTable, attendanceEscalationsTable, classroomsTable } from "@workspace/db";
import { logger } from "./logger";
import { writeAudit } from "./audit";
import { enqueueJob } from "./jobs";
import { publishEvent } from "./events";
import { getSystemSettings, settingValue, setSystemSetting } from "./system-settings";
import { getSmsTemplates, renderEscalationTemplate, DEFAULT_SMS_TEMPLATES } from "./sms-templates";
import { loadSchoolCalendar, isSchoolDayForClassroom, type SchoolCalendar, dayKeyInTimezone } from "./school-calendar";

/**
 * Phase 8 — CHRONIC ATTENDANCE ESCALATION ENGINE.
 *
 * A daily sweep (extended from the absence-sweep cron family) that turns
 * rolling-window attendance counts into a humane, escalating parent
 * conversation instead of fire-and-forget alerts:
 *
 *   TIER 1 — Notice : factual, calm. Crossed a warning threshold.
 *   TIER 2 — Concern: repeat notice. Still above threshold after tier 1.
 *   TIER 3 — Urgent : crossed the admin's second, higher urgent threshold.
 *
 * Guarantees:
 *   - counts are ROLLING WINDOW (rolling_window_days), never lifetime totals;
 *   - the SAME tier never re-fires for the same student inside
 *     escalation_cooldown_days (no daily badgering);
 *   - tier TRANSITIONS are spaced by escalation_cooldown_days too: a "repeat
 *     notice" is only repeat after the previous notice had a full cooldown
 *     window to land — tier 1 never escalates to tier 2 overnight;
 *   - a positive improvement recognition buys the family a full cooldown
 *     window of quiet (no tier conversation while the good-news SMS is fresh);
 *   - paused students (documented medical absence etc.) are never touched;
 *   - every fire is recorded in attendance_escalations (audit trail + the
 *     Escalation Dashboard's data source) and sent through the honest-status
 *     SMS pipeline (send_sms job → sms_logs → webhooks → reconcile);
 *   - runs at most once per school day (system_settings day-key guard).
 *
 * Built-on features (Section 2):
 *   - improvement recognition: ONE positive message when a previously
 *     escalated student sustains a healthy streak (improvement_streak_days);
 *   - weekly digest: opt-in per-student summary SMS on weekly_digest_day.
 */

const ESCALATION_LAST_RUN_KEY = "escalation_sweep_last_run";
const DIGEST_LAST_RUN_KEY = "weekly_digest_last_run";

export interface RollingCounts {
  absenceCount: number;
  lateCount: number;
  markedCount: number;
  /** 0-100 integer; null when no marked days in the window */
  attendanceRate: number | null;
}

export interface EscalationSweepResult {
  evaluated: number;
  tier1Fired: number;
  tier2Fired: number;
  tier3Fired: number;
  improvementSent: number;
  digestSent: number;
  skippedPaused: number;
  skippedCooldown: number;
  skippedReason?: "already-ran-today" | "before-digest-day";
}

interface EscalationSettings {
  lateWarningThreshold: number;
  absenceWarningThreshold: number;
  absenceUrgentThreshold: number;
  rollingWindowDays: number;
  escalationCooldownDays: number;
  improvementStreakDays: number;
}

interface LatestEscalation {
  tier: number;
  triggerDate: Date;
  lastFireByTier: Map<number, Date>;
  improvementSmsSentAt: Date | null;
  status: string;
}

const COOLDOWN_MS = (days: number) => days * 24 * 60 * 60 * 1000;

/**
 * Phase 10 — collapse per-(student, local-day) rows into ONE status per day
 * (worst wins: absent > late > present), and DROP every day the school
 * calendar says wasn't a school day for that student's classroom.
 *
 * This is the phantom-absence fix: a student in a non-Saturday classroom can
 * no longer accumulate Sunday/Saturday absences in their rolling window —
 * those days never happened as far as escalation is concerned. It also
 * purges the HISTORICAL bad data (pre-calendar Sunday records) from the
 * counts without touching the rows themselves.
 */
function collapseSchoolDays(
  rows: Array<{ studentId: number; markedAt: Date; status: string; classroomId: number | null }>,
  calendar: SchoolCalendar,
): { perStudent: Map<number, { absenceDays: number; lateDays: number; markedDays: number }>; dayStatuses: Map<number, Array<{ day: string; status: string }>> } {
  const byStudentDay = new Map<number, Map<string, string>>();
  for (const row of rows) {
    const day = dayKeyInTimezone(row.markedAt, calendar.timezone);
    if (!isSchoolDayForClassroom(calendar, day, row.classroomId)) continue; // phantom day → dropped
    const days = byStudentDay.get(row.studentId) ?? new Map<string, string>();
    const prev = days.get(day);
    const worst =
      prev === "absent" || row.status === "absent" ? "absent"
        : prev === "late" || row.status === "late" ? "late"
          : row.status || "present";
    days.set(day, worst);
    byStudentDay.set(row.studentId, days);
  }
  const perStudent = new Map<number, { absenceDays: number; lateDays: number; markedDays: number }>();
  const dayStatuses = new Map<number, Array<{ day: string; status: string }>>();
  for (const [studentId, days] of byStudentDay) {
    const collapsed = Array.from(days.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([day, status]) => ({ day, status }));
    dayStatuses.set(studentId, collapsed);
    let absenceDays = 0;
    let lateDays = 0;
    for (const d of collapsed) {
      if (d.status === "absent") absenceDays++;
      else if (d.status === "late") lateDays++;
    }
    perStudent.set(studentId, { absenceDays, lateDays, markedDays: collapsed.length });
  }
  return { perStudent, dayStatuses };
}

// ────────────────────────────────────────────────────────────────────
// Rolling-window counts (one grouped query for the whole school)
// ────────────────────────────────────────────────────────────────────

async function loadRollingCounts(windowStart: Date, calendar: SchoolCalendar): Promise<Map<number, RollingCounts>> {
  const rows = await db
    .select({
      studentId: attendanceLogsTable.studentId,
      markedAt: attendanceLogsTable.markedAt,
      status: attendanceLogsTable.status,
      classroomId: attendanceLogsTable.classroomId,
    })
    .from(attendanceLogsTable)
    .where(gte(attendanceLogsTable.markedAt, windowStart));

  const { perStudent } = collapseSchoolDays(
    rows.map((r) => ({ studentId: r.studentId, markedAt: r.markedAt, status: r.status, classroomId: r.classroomId ?? null })),
    calendar,
  );

  const map = new Map<number, RollingCounts>();
  for (const [studentId, c] of perStudent) {
    map.set(studentId, {
      absenceCount: c.absenceDays,
      lateCount: c.lateDays,
      markedCount: c.markedDays,
      attendanceRate: c.markedDays > 0 ? Math.round(((c.markedDays - c.absenceDays) / c.markedDays) * 100) : null,
    });
  }
  return map;
}

async function loadLatestEscalations(): Promise<Map<number, LatestEscalation>> {
  // Bounded lookback — escalation history only matters for cooldown/progression,
  // which never reach further back than the longest realistic cooldown.
  const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
  const rows = await db
    .select({
      studentId: attendanceEscalationsTable.studentId,
      tier: attendanceEscalationsTable.tier,
      triggerDate: attendanceEscalationsTable.triggerDate,
      improvementSmsSentAt: attendanceEscalationsTable.improvementSmsSentAt,
      status: attendanceEscalationsTable.status,
    })
    .from(attendanceEscalationsTable)
    .where(gte(attendanceEscalationsTable.triggerDate, since))
    .orderBy(attendanceEscalationsTable.studentId, attendanceEscalationsTable.triggerDate);

  const map = new Map<number, LatestEscalation>();
  for (const row of rows) {
    const existing = map.get(row.studentId);
    const lastFireByTier = existing?.lastFireByTier ?? new Map<number, Date>();
    const prevFire = lastFireByTier.get(row.tier);
    if (!prevFire || row.triggerDate > prevFire) lastFireByTier.set(row.tier, row.triggerDate);
    map.set(row.studentId, {
      tier: row.tier,
      triggerDate: row.triggerDate,
      lastFireByTier,
      // latest row wins; null on rows that never sent one
      improvementSmsSentAt: row.improvementSmsSentAt ?? existing?.improvementSmsSentAt ?? null,
      status: row.status,
    });
  }
  return map;
}

// ────────────────────────────────────────────────────────────────────
// Tier decision
// ────────────────────────────────────────────────────────────────────

function decideTier(
  counts: RollingCounts,
  latest: LatestEscalation | undefined,
  cfg: EscalationSettings,
  now: Date,
): { tier: 1 | 2 | 3 | null; reason: "urgent" | "warning" | "progression" | null } {
  // Post-improvement grace: the good-news SMS buys the family a full cooldown
  // window of quiet — no tier conversation while that recognition is fresh.
  if (
    latest?.improvementSmsSentAt &&
    now.getTime() - latest.improvementSmsSentAt.getTime() < COOLDOWN_MS(cfg.escalationCooldownDays)
  ) {
    return { tier: null, reason: null };
  }
  const aboveUrgent = counts.absenceCount >= cfg.absenceUrgentThreshold;
  const aboveWarning = counts.absenceCount >= cfg.absenceWarningThreshold || counts.lateCount >= cfg.lateWarningThreshold;
  if (!aboveUrgent && !aboveWarning) return { tier: null, reason: null };

  if (aboveUrgent) {
    // Cooldown applies per tier: a tier-3 reminder can't spam inside the window.
    const lastT3 = latest?.lastFireByTier.get(3);
    if (lastT3 && now.getTime() - lastT3.getTime() < COOLDOWN_MS(cfg.escalationCooldownDays)) {
      return { tier: null, reason: null };
    }
    return { tier: 3, reason: "urgent" };
  }

  // Above warning, below urgent. First ever → tier 1; repeat → next rung —
  // but only after the previous notice had a full cooldown window to land.
  // A tier-1 notice sent yesterday is not a "repeat" today; escalating
  // overnight would be badgering, not escalation.
  if (!latest) return { tier: 1, reason: "warning" };
  if (now.getTime() - latest.triggerDate.getTime() < COOLDOWN_MS(cfg.escalationCooldownDays)) {
    return { tier: null, reason: null };
  }
  const nextTier = Math.min(2, latest.tier + 1) as 1 | 2;
  const lastOfNext = latest.lastFireByTier.get(nextTier);
  if (lastOfNext && now.getTime() - lastOfNext.getTime() < COOLDOWN_MS(cfg.escalationCooldownDays)) {
    return { tier: null, reason: null };
  }
  return { tier: nextTier, reason: latest.tier >= nextTier ? "warning" : "progression" };
}

// ────────────────────────────────────────────────────────────────────
// SMS dispatch (honest pipeline — send_sms job, pre-rendered message)
// ────────────────────────────────────────────────────────────────────

async function dispatchEscalationSms(opts: {
  studentId: number;
  message: string;
  escalationId: number;
  tier: number;
}): Promise<void> {
  await enqueueJob({
    type: "send_sms",
    worker: "api",
    payload: {
      studentId: opts.studentId,
      message: opts.message,
      escalationId: opts.escalationId,
      tier: opts.tier,
      // keep the base status so downstream consumers can still bucket it
      status: "absent",
      markedAt: new Date().toISOString(),
    },
  });
  publishEvent("escalation.fired", { studentId: opts.studentId, escalationId: opts.escalationId, tier: opts.tier });
}

// ────────────────────────────────────────────────────────────────────
// Improvement recognition (Section 2.2)
// ────────────────────────────────────────────────────────────────────

/**
 * A student "improved" when the most recent `streakDays` days WITH records
 * are all present/late — judged on real records only, never fabricated.
 */
function hasHealthyStreak(dayStatuses: Array<{ day: string; status: string }>, streakDays: number): boolean {
  if (dayStatuses.length < streakDays) return false;
  const recent = dayStatuses.slice(-streakDays);
  return recent.every((d) => d.status === "present" || d.status === "late");
}

async function runImprovementPass(opts: {
  candidates: Map<number, LatestEscalation>;
  streakDays: number;
  cooldownDays: number;
  templates: Awaited<ReturnType<typeof getSmsTemplates>>;
  now: Date;
  calendar: SchoolCalendar;
}): Promise<number> {
  const studentIds = Array.from(opts.candidates.keys());
  if (!studentIds.length) return 0;

  const since = new Date(opts.now.getTime() - (opts.streakDays * 3 + 7) * 24 * 60 * 60 * 1000);
  const rows = await db
    .select({
      studentId: attendanceLogsTable.studentId,
      status: attendanceLogsTable.status,
      markedAt: attendanceLogsTable.markedAt,
      classroomId: attendanceLogsTable.classroomId,
    })
    .from(attendanceLogsTable)
    .where(and(gte(attendanceLogsTable.markedAt, since), sql`${attendanceLogsTable.status} IN ('present','late','absent')`));

  // Phase 10: streaks are judged on SCHOOL days only — a healthy streak can
  // never be broken or completed by a Sunday/Saturday phantom record.
  const { dayStatuses } = collapseSchoolDays(
    rows.filter((r) => opts.candidates.has(r.studentId)).map((r) => ({
      studentId: r.studentId,
      markedAt: r.markedAt,
      status: r.status,
      classroomId: r.classroomId ?? null,
    })),
    opts.calendar,
  );

  let sent = 0;
  for (const [studentId, latest] of opts.candidates) {
    if (latest.improvementSmsSentAt) continue; // ONE per episode
    // The recognition must land well after the escalation it responds to —
    // never a "good news" text the day after the notice went out. The
    // previous escalation needs a full cooldown window of age first.
    if (opts.now.getTime() - latest.triggerDate.getTime() < COOLDOWN_MS(opts.cooldownDays)) continue;
    const collapsed = dayStatuses.get(studentId) ?? [];
    if (!hasHealthyStreak(collapsed, opts.streakDays)) continue;

    const [student] = await db
      .select({ id: studentsTable.id, name: studentsTable.name })
      .from(studentsTable)
      .where(sql`${studentsTable.id} = ${studentId}`)
      .limit(1);
    if (!student) continue;

    const counts = await loadRollingCountsForStudent(studentId, 14);
    const message = renderEscalationTemplate(opts.templates.improvement, {
      studentName: student.name,
      absenceCount: counts.absenceCount,
      lateCount: counts.lateCount,
      windowDays: 14,
      attendanceRate: counts.attendanceRate ?? 100,
    });
    await enqueueJob({
      type: "send_sms",
      worker: "api",
      payload: { studentId, message, status: "present", markedAt: new Date().toISOString(), kind: "improvement" },
    });
    await db
      .update(attendanceEscalationsTable)
      .set({ improvementSmsSentAt: new Date() })
      .where(sql`${attendanceEscalationsTable.studentId} = ${studentId} AND ${attendanceEscalationsTable.improvementSmsSentAt} IS NULL`);
    sent++;
    publishEvent("escalation.improvement", { studentId, studentName: student.name });
    await writeAudit({
      action: "escalation.improvement_sent",
      targetType: "student",
      targetId: studentId,
      payload: { streakDays: opts.streakDays },
    });
    logger.info({ studentId }, "Improvement recognition SMS queued");
  }
  return sent;
}

async function loadRollingCountsForStudent(studentId: number, windowDays: number): Promise<RollingCounts> {
  const start = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const rows = await db
    .select({
      markedAt: attendanceLogsTable.markedAt,
      status: attendanceLogsTable.status,
      classroomId: attendanceLogsTable.classroomId,
    })
    .from(attendanceLogsTable)
    .where(and(sql`${attendanceLogsTable.studentId} = ${studentId}`, gte(attendanceLogsTable.markedAt, start)));
  const calendar = await loadSchoolCalendar();
  const { perStudent } = collapseSchoolDays(
    rows.map((r) => ({ studentId, markedAt: r.markedAt, status: r.status, classroomId: r.classroomId ?? null })),
    calendar,
  );
  const c = perStudent.get(studentId) ?? { absenceDays: 0, lateDays: 0, markedDays: 0 };
  return {
    absenceCount: c.absenceDays,
    lateCount: c.lateDays,
    markedCount: c.markedDays,
    attendanceRate: c.markedDays > 0 ? Math.round(((c.markedDays - c.absenceDays) / c.markedDays) * 100) : null,
  };
}

// ────────────────────────────────────────────────────────────────────
// Weekly digest (Section 2.4)
// ────────────────────────────────────────────────────────────────────

async function runWeeklyDigest(opts: {
  settings: Awaited<ReturnType<typeof getSystemSettings>>;
  counts: Map<number, RollingCounts>;
  windowStart: Date;
  templates: Awaited<ReturnType<typeof getSmsTemplates>>;
  now: Date;
  force?: boolean;
}): Promise<{ sent: number; skippedReason?: "before-digest-day" }> {
  const { settings } = opts;
  if (!settings.weeklyDigestEnabled && !opts.force) return { sent: 0, skippedReason: "before-digest-day" };
  const dayKey = opts.now.toISOString().slice(0, 10);
  const lastRun = await settingValue<string | null>(DIGEST_LAST_RUN_KEY, null);
  if (!opts.force && lastRun === dayKey) return { sent: 0 };

  if (!opts.force && opts.now.getDay() !== settings.weeklyDigestDay) {
    return { sent: 0, skippedReason: "before-digest-day" };
  }

  const digestStudents = await db
    .select({ id: studentsTable.id, name: studentsTable.name })
    .from(studentsTable)
    .where(and(sql`${studentsTable.weeklyDigest} = TRUE`, sql`${studentsTable.escalationPaused} = FALSE`));

  let sent = 0;
  for (const student of digestStudents) {
    const counts = opts.counts.get(student.id) ?? { absenceCount: 0, lateCount: 0, markedCount: 0, attendanceRate: null };
    if (counts.markedCount === 0) continue; // nothing to summarize
    const message = renderEscalationTemplate(opts.templates.weekly_digest, {
      studentName: student.name,
      absenceCount: counts.absenceCount,
      lateCount: counts.lateCount,
      windowDays: settings.rollingWindowDays,
      attendanceRate: counts.attendanceRate ?? 100,
    });
    await enqueueJob({
      type: "send_sms",
      worker: "api",
      payload: { studentId: student.id, message, status: "absent", markedAt: opts.now.toISOString(), kind: "weekly_digest" },
    });
    sent++;
  }
  if (!opts.force) {
    await setSystemSetting(DIGEST_LAST_RUN_KEY, dayKey).catch((err) =>
      logger.warn({ err }, "weekly digest last-run stamp failed"),
    );
  }
  if (sent > 0) publishEvent("escalation.digest", { sent, day: dayKey });
  return { sent };
}

// ────────────────────────────────────────────────────────────────────
// Main sweep
// ────────────────────────────────────────────────────────────────────

export async function runEscalationSweep(opts: {
  force?: boolean;
  respectOncePerDay?: boolean;
  skipDigest?: boolean;
  actorAdminId?: number | null;
} = {}): Promise<EscalationSweepResult> {
  const { force = false, respectOncePerDay = false, skipDigest = false, actorAdminId = null } = opts;
  const now = new Date();
  const dayKey = now.toISOString().slice(0, 10);
  const result: EscalationSweepResult = {
    evaluated: 0,
    tier1Fired: 0,
    tier2Fired: 0,
    tier3Fired: 0,
    improvementSent: 0,
    digestSent: 0,
    skippedPaused: 0,
    skippedCooldown: 0,
  };

  if (respectOncePerDay && !force) {
    const lastRun = await settingValue<string | null>(ESCALATION_LAST_RUN_KEY, null);
    if (lastRun === dayKey) {
      result.skippedReason = "already-ran-today";
      return result;
    }
  }

  const settings = await getSystemSettings();
  const cfg: EscalationSettings = {
    lateWarningThreshold: settings.lateWarningThreshold,
    absenceWarningThreshold: settings.absenceWarningThreshold,
    absenceUrgentThreshold: settings.absenceUrgentThreshold,
    rollingWindowDays: settings.rollingWindowDays,
    escalationCooldownDays: settings.escalationCooldownDays,
    improvementStreakDays: settings.improvementStreakDays,
  };
  const templates = await getSmsTemplates();
  const windowStart = new Date(now.getTime() - cfg.rollingWindowDays * 24 * 60 * 60 * 1000);
  // Phase 10 — one calendar load drives every school-day decision below.
  const calendar = await loadSchoolCalendar();

  const students = await db
    .select({
      id: studentsTable.id,
      name: studentsTable.name,
      classroomId: studentsTable.classroomId,
      escalationPaused: studentsTable.escalationPaused,
    })
    .from(studentsTable);

  const [counts, latestMap] = await Promise.all([loadRollingCounts(windowStart, calendar), loadLatestEscalations()]);

  const improvementCandidates = new Map<number, LatestEscalation>();
  const firedIds: Array<{ id: number; tier: number }> = [];

  for (const student of students) {
    const counts0 = counts.get(student.id);
    if (!counts0 || counts0.markedCount === 0) continue; // never evaluated without real records
    result.evaluated++;

    if (student.escalationPaused) {
      result.skippedPaused++;
      continue;
    }

    const latest = latestMap.get(student.id);
    const decision = decideTier(counts0, latest, cfg, now);
    if (decision.tier == null) {
      if (latest) improvementCandidates.set(student.id, latest);
      continue;
    }

    // Fire: render tier template → escalation row → honest SMS job.
    const templateKey = decision.tier === 3 ? "escalation_t3" : decision.tier === 2 ? "escalation_t2" : "escalation_t1";
    const message = renderEscalationTemplate(templates[templateKey] ?? DEFAULT_SMS_TEMPLATES[templateKey], {
      studentName: student.name,
      absenceCount: counts0.absenceCount,
      lateCount: counts0.lateCount,
      windowDays: cfg.rollingWindowDays,
      attendanceRate: counts0.attendanceRate ?? 0,
    });

    const [escalation] = await db
      .insert(attendanceEscalationsTable)
      .values({
        studentId: student.id,
        tier: decision.tier,
        countsAtTrigger: {
          absenceCount: counts0.absenceCount,
          lateCount: counts0.lateCount,
          windowDays: cfg.rollingWindowDays,
          attendanceRate: counts0.attendanceRate ?? 0,
        },
        status: "active",
      })
      .returning();

    await dispatchEscalationSms({ studentId: student.id, message, escalationId: escalation.id, tier: decision.tier });
    firedIds.push({ id: student.id, tier: decision.tier });
    if (decision.tier === 1) result.tier1Fired++;
    else if (decision.tier === 2) result.tier2Fired++;
    else result.tier3Fired++;

    await writeAudit({
      actorAdminId,
      action: "escalation.tier_fired",
      targetType: "student",
      targetId: student.id,
      payload: {
        escalationId: escalation.id,
        tier: decision.tier,
        reason: decision.reason,
        counts: escalation.countsAtTrigger,
        auto: !force,
      },
    });
  }

  // Section 2.2 — improvement recognition for previously escalated students.
  if (cfg.improvementStreakDays > 0) {
    result.improvementSent = await runImprovementPass({
      candidates: improvementCandidates,
      streakDays: cfg.improvementStreakDays,
      cooldownDays: cfg.escalationCooldownDays,
      templates,
      now,
      calendar,
    });
  }

  // Section 2.4 — opt-in weekly digest.
  if (!skipDigest) {
    const digest = await runWeeklyDigest({ settings, counts, windowStart, templates, now, force });
    result.digestSent = digest.sent;
    if (digest.skippedReason) result.skippedReason = digest.skippedReason;
  }

  if (respectOncePerDay && !force) {
    await setSystemSetting(ESCALATION_LAST_RUN_KEY, dayKey).catch((err) =>
      logger.warn({ err }, "escalation sweep last-run stamp failed"),
    );
  }

  if (firedIds.length > 0 || result.improvementSent > 0) {
    publishEvent("escalation.sweep", {
      tier1: result.tier1Fired,
      tier2: result.tier2Fired,
      tier3: result.tier3Fired,
      improvement: result.improvementSent,
      auto: !force,
    });
    logger.info({ ...result }, "Escalation sweep completed");
  }

  return result;
}
