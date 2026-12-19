import { Router } from "express";
import { and, desc, eq, sql, count } from "drizzle-orm";
import { z } from "zod/v4";
import {
  db,
  attendanceEscalationsTable,
  studentsTable,
  classroomsTable,
  smsLogsTable,
  adminsTable,
} from "@workspace/db";
import { requireAuth, requireAdminLevel } from "../lib/auth";
import { writeAudit } from "../lib/audit";
import { publishEvent } from "../lib/events";
import { runEscalationSweep } from "../lib/escalation-engine";

/**
 * Phase 8 — Escalation Dashboard + intervention workflow endpoints.
 *
 * Turns the escalation engine from "fire and forget SMS" into a trackable
 * workflow a school can actually run:
 *   GET  /escalations            — sortable case list (tier/status filters)
 *   GET  /escalations/summary    — per-tier counts for the header cards
 *   POST /escalations/:id/resolve — "parent followed up" (who + when + note)
 *   POST /students/:id/escalation-pause  — admin override (reason required, audited)
 *   POST /students/:id/escalation-resume — clear the pause
 *   POST /escalations/run        — manual sweep trigger (force option)
 */
const router = Router();

const adminId = (req: Parameters<typeof requireAdminLevel>[0]) =>
  (req as unknown as { admin?: { adminId?: number } }).admin?.adminId ?? null;

// ── Case list ──────────────────────────────────────────────────────
// Latest escalation per student, joined to the student + classroom + the
// linked SMS row's honest delivery status. Paused students stay visible so
// the dashboard can show the override state.

router.get("/escalations", requireAuth, async (req, res): Promise<void> => {
  const tierParam = Number(req.query.tier);
  const tier = [1, 2, 3].includes(tierParam) ? tierParam : null;
  const status = typeof req.query.status === "string" && ["active", "resolved", "suppressed"].includes(req.query.status)
    ? req.query.status
    : "active";
  const sort = typeof req.query.sort === "string" ? req.query.sort : "tier_desc";

  // Latest escalation row per student (DISTINCT ON), then rank by tier.
  const latestPerStudent = db
    .select({
      studentId: attendanceEscalationsTable.studentId,
      latestId: sql<number>`MAX(${attendanceEscalationsTable.id})`.as("latest_id"),
    })
    .from(attendanceEscalationsTable)
    .where(eq(attendanceEscalationsTable.status, status))
    .groupBy(attendanceEscalationsTable.studentId)
    .as("latest");

  const rows = await db
    .select({
      id: attendanceEscalationsTable.id,
      studentId: studentsTable.id,
      studentName: studentsTable.name,
      studentRef: studentsTable.studentId,
      escalationPaused: studentsTable.escalationPaused,
      escalationPauseReason: studentsTable.escalationPauseReason,
      weeklyDigest: studentsTable.weeklyDigest,
      classroomId: studentsTable.classroomId,
      classroomName: classroomsTable.name,
      classroomGrade: classroomsTable.grade,
      classroomStream: classroomsTable.stream,
      studentStream: studentsTable.stream,
      parentPhone: studentsTable.parentPhone,
      tier: attendanceEscalationsTable.tier,
      triggerDate: attendanceEscalationsTable.triggerDate,
      countsAtTrigger: attendanceEscalationsTable.countsAtTrigger,
      status: attendanceEscalationsTable.status,
      parentReply: attendanceEscalationsTable.parentReply,
      parentRepliedAt: attendanceEscalationsTable.parentRepliedAt,
      smsStatus: smsLogsTable.status,
      smsSentAt: smsLogsTable.sentAt,
      resolvedByName: adminsTable.name,
      resolvedAt: attendanceEscalationsTable.resolvedAt,
    })
    .from(latestPerStudent)
    .innerJoin(attendanceEscalationsTable, eq(attendanceEscalationsTable.id, latestPerStudent.latestId))
    .innerJoin(studentsTable, eq(studentsTable.id, attendanceEscalationsTable.studentId))
    .leftJoin(classroomsTable, eq(classroomsTable.id, studentsTable.classroomId))
    .leftJoin(smsLogsTable, eq(smsLogsTable.id, attendanceEscalationsTable.smsLogId))
    .leftJoin(adminsTable, eq(adminsTable.id, attendanceEscalationsTable.resolvedByAdminId))
    .where(tier ? eq(attendanceEscalationsTable.tier, tier) : undefined)
    .orderBy(desc(attendanceEscalationsTable.tier), desc(attendanceEscalationsTable.triggerDate));

  const cases = rows.map((r) => ({
    id: r.id,
    studentId: r.studentId,
    studentName: r.studentName,
    studentRef: r.studentRef,
    parentPhone: r.parentPhone,
    classroomId: r.classroomId ?? null,
    classroomName: r.classroomName ?? null,
    grade: r.classroomGrade ?? null,
    stream: r.studentStream ?? r.classroomStream ?? null,
    escalationPaused: r.escalationPaused,
    escalationPauseReason: r.escalationPauseReason ?? null,
    weeklyDigest: r.weeklyDigest,
    tier: r.tier,
    triggerDate: r.triggerDate.toISOString(),
    daysOpen: Math.max(0, Math.floor((Date.now() - r.triggerDate.getTime()) / 86_400_000)),
    countsAtTrigger: r.countsAtTrigger,
    status: r.status,
    parentReply: r.parentReply ?? null,
    parentRepliedAt: r.parentRepliedAt?.toISOString() ?? null,
    smsStatus: r.smsStatus ?? null,
    smsSentAt: r.smsSentAt?.toISOString() ?? null,
    resolvedByName: r.resolvedByName ?? null,
    resolvedAt: r.resolvedAt?.toISOString() ?? null,
  }));

  // sort: tier_desc (default) | tier_asc | recent | oldest | name
  if (sort === "tier_asc") cases.sort((a, b) => a.tier - b.tier || a.studentName.localeCompare(b.studentName));
  else if (sort === "recent") cases.sort((a, b) => b.triggerDate.localeCompare(a.triggerDate));
  else if (sort === "oldest") cases.sort((a, b) => a.triggerDate.localeCompare(b.triggerDate));
  else if (sort === "name") cases.sort((a, b) => a.studentName.localeCompare(b.studentName));

  res.json(cases);
});

// ── Summary counts ─────────────────────────────────────────────────
router.get("/escalations/summary", requireAuth, async (_req, res): Promise<void> => {
  const rows = await db
    .select({ tier: attendanceEscalationsTable.tier, status: attendanceEscalationsTable.status, n: count() })
    .from(attendanceEscalationsTable)
    .groupBy(attendanceEscalationsTable.tier, attendanceEscalationsTable.status);

  const active = (t: number) => Number(rows.find((r) => r.tier === t && r.status === "active")?.n ?? 0);
  const replied = await db
    .select({ n: count() })
    .from(attendanceEscalationsTable)
    .where(and(eq(attendanceEscalationsTable.status, "active"), sql`${attendanceEscalationsTable.parentRepliedAt} IS NOT NULL`));
  const [pausedRow] = await db
    .select({ n: count() })
    .from(studentsTable)
    .where(eq(studentsTable.escalationPaused, true));
  const resolvedThisWeek = await db
    .select({ n: count() })
    .from(attendanceEscalationsTable)
    .where(
      and(
        eq(attendanceEscalationsTable.status, "resolved"),
        sql`${attendanceEscalationsTable.resolvedAt} > now() - interval '7 days'`,
      ),
    );

  res.json({
    tier1: active(1),
    tier2: active(2),
    tier3: active(3),
    parentReplied: Number(replied[0]?.n ?? 0),
    paused: Number(pausedRow?.n ?? 0),
    resolvedThisWeek: Number(resolvedThisWeek[0]?.n ?? 0),
  });
});

// ── Resolve ("parent followed up") ─────────────────────────────────
router.post("/escalations/:id/resolve", requireAdminLevel, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const parsed = z.object({ note: z.string().trim().max(500).optional() }).safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const [case_] = await db
    .update(attendanceEscalationsTable)
    .set({
      status: "resolved",
      resolvedByAdminId: adminId(req),
      resolvedAt: new Date(),
      resolveNote: parsed.data.note ?? null,
    })
    .where(and(eq(attendanceEscalationsTable.id, id), eq(attendanceEscalationsTable.status, "active")))
    .returning();

  if (!case_) {
    res.status(404).json({ error: "Active escalation not found (already resolved?)" });
    return;
  }

  await writeAudit({
    actorAdminId: adminId(req),
    action: "escalation.resolved",
    targetType: "escalation",
    targetId: id,
    payload: { studentId: case_.studentId, tier: case_.tier, note: parsed.data.note ?? null },
  });
  publishEvent("escalation.resolved", { escalationId: id, studentId: case_.studentId, tier: case_.tier });
  res.json({ ok: true, id, status: "resolved" });
});

// ── Pause / resume escalation for a student ────────────────────────
router.post("/students/:id/escalation-pause", requireAdminLevel, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const parsed = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "A reason is required to pause escalation (audited)" });
    return;
  }

  const [student] = await db
    .update(studentsTable)
    .set({
      escalationPaused: true,
      escalationPauseReason: parsed.data.reason,
      escalationPausedAt: new Date(),
      escalationPausedByAdminId: adminId(req),
    })
    .where(eq(studentsTable.id, id))
    .returning({ id: studentsTable.id, name: studentsTable.name, escalationPaused: studentsTable.escalationPaused });

  if (!student) { res.status(404).json({ error: "Student not found" }); return; }

  await writeAudit({
    actorAdminId: adminId(req),
    action: "escalation.paused",
    targetType: "student",
    targetId: id,
    payload: { reason: parsed.data.reason },
  });
  publishEvent("escalation.paused", { studentId: id, studentName: student.name, reason: parsed.data.reason });
  res.json({ ok: true, studentId: id, escalationPaused: true, reason: parsed.data.reason });
});

router.post("/students/:id/escalation-resume", requireAdminLevel, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const [student] = await db
    .update(studentsTable)
    .set({
      escalationPaused: false,
      escalationPauseReason: null,
      escalationPausedAt: null,
      escalationPausedByAdminId: null,
    })
    .where(eq(studentsTable.id, id))
    .returning({ id: studentsTable.id, name: studentsTable.name });

  if (!student) { res.status(404).json({ error: "Student not found" }); return; }

  await writeAudit({
    actorAdminId: adminId(req),
    action: "escalation.resumed",
    targetType: "student",
    targetId: id,
  });
  publishEvent("escalation.resumed", { studentId: id, studentName: student.name });
  res.json({ ok: true, studentId: id, escalationPaused: false });
});

// ── Manual sweep trigger (Operations button) ───────────────────────
router.post("/escalations/run", requireAdminLevel, async (req, res): Promise<void> => {
  const parsed = z.object({ force: z.boolean().optional() }).safeParse(req.body ?? {});
  const force = parsed.success ? Boolean(parsed.data.force) : false;
  const result = await runEscalationSweep({ force, actorAdminId: adminId(req) });
  await writeAudit({
    actorAdminId: adminId(req),
    action: "escalation.sweep_manual",
    targetType: "system",
    payload: { ...result },
  });
  res.json(result);
});

export default router;
