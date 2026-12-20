import { Router } from "express";
import { db, attendanceLogsTable, studentsTable, classroomsTable, faceEncodingsTable, matchReviewsTable, jobsTable } from "@workspace/db";
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import { requireAuth } from "../lib/auth";
import { loadSchoolCalendar, isSchoolDayForClassroom, type SchoolCalendar } from "../lib/school-calendar";

/**
 * Reports & analytics endpoints powering the heatmap sub-page, PDF export
 * summaries and drill-downs.
 */
const router = Router();

/**
 * Phase 10 — heatmap grid shows only REAL school days. Sunday (and any
 * declared holiday) never appears; a Saturday appears only when at least
 * one classroom runs Saturday classes. Per-student day cells for a
 * classroom WITHOUT Saturday classes drop Saturdays entirely — not absent,
 * not present, just not a column.
 */
function filterHeatmapToSchoolDays(
  calendar: SchoolCalendar,
  daysGrid: string[],
  rows: Array<{ classroomId: number | null; days: Record<string, unknown> }>,
): { days: string[]; rows: Array<{ classroomId: number | null; days: Record<string, unknown> }> } {
  const anySaturday = calendar.saturdayClassroomIds.size > 0;
  const keptDays = daysGrid.filter((day) => {
    const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
    return !calendar.holidays.has(day) && dow !== 0 && (dow !== 6 || anySaturday);
  });
  const filtered = rows.map((row) => {
    const days: Record<string, unknown> = {};
    for (const [day, value] of Object.entries(row.days)) {
      if (isSchoolDayForClassroom(calendar, day, row.classroomId)) days[day] = value;
    }
    return { classroomId: row.classroomId, days };
  });
  return { days: keptDays, rows: filtered };
}

function dayBounds(dateStr: string): { start: Date; end: Date } {
  const start = new Date(dateStr);
  start.setHours(0, 0, 0, 0);
  const end = new Date(dateStr);
  end.setHours(23, 59, 59, 999);
  return { start, end };
}

// ── Attendance confidence heatmap: per-day × per-student matrix ─
router.get("/reports/heatmap", requireAuth, async (req, res): Promise<void> => {
  const classroomId = req.query.classroomId ? Number(req.query.classroomId) : null;
  const days = Math.min(120, Math.max(14, Number(req.query.days ?? 42)));

  const start = new Date();
  start.setDate(start.getDate() - days);
  start.setHours(0, 0, 0, 0);
  const end = new Date();
  end.setHours(23, 59, 59, 999);

  const conditions = [gte(attendanceLogsTable.markedAt, start), lte(attendanceLogsTable.markedAt, end)];
  if (classroomId) conditions.push(eq(attendanceLogsTable.classroomId, classroomId));

  const logs = await db
    .select({
      studentId: attendanceLogsTable.studentId,
      studentName: studentsTable.name,
      classroomId: attendanceLogsTable.classroomId,
      classroomName: classroomsTable.name,
      status: attendanceLogsTable.status,
      method: attendanceLogsTable.method,
      source: attendanceLogsTable.source,
      confidence: attendanceLogsTable.confidence,
      markedAt: attendanceLogsTable.markedAt,
    })
    .from(attendanceLogsTable)
    .leftJoin(studentsTable, eq(attendanceLogsTable.studentId, studentsTable.id))
    .leftJoin(classroomsTable, eq(attendanceLogsTable.classroomId, classroomsTable.id))
    .where(and(...conditions))
    .orderBy(asc(attendanceLogsTable.markedAt));

  // also include students with zero records for coverage completeness
  const studentConditions = classroomId ? [eq(studentsTable.classroomId, classroomId)] : [];
  const allStudents = await db
    .select({ id: studentsTable.id, name: studentsTable.name, classroomId: studentsTable.classroomId })
    .from(studentsTable)
    .where(studentConditions.length ? and(...studentConditions) : undefined)
    .orderBy(asc(studentsTable.name));

  const days_grid: string[] = [];
  for (let i = days; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    days_grid.push(d.toISOString().slice(0, 10));
  }
  // map: studentId -> { day -> {status, confidence} }
  const byStudent = new Map<number, { name: string; classroomId: number | null; days: Record<string, { status: string; confidence: number | null; method: string }> }>();
  for (const s of allStudents) {
    byStudent.set(s.id, { name: s.name, classroomId: s.classroomId, days: {} });
  }
  const confidenceTally = new Map<number, { sum: number; n: number }>();
  for (const log of logs) {
    const entry = byStudent.get(log.studentId);
    if (!entry) continue;
    const day = log.markedAt.toISOString().slice(0, 10);
    if (!entry.days[day]) {
      entry.days[day] = { status: log.status, confidence: log.confidence, method: log.method };
    }
    if (log.confidence != null) {
      const t = confidenceTally.get(log.studentId) ?? { sum: 0, n: 0 };
      t.sum += log.confidence;
      t.n += 1;
      confidenceTally.set(log.studentId, t);
    }
  }

  const rows = Array.from(byStudent.entries()).map(([studentId, entry]) => {
    const conf = confidenceTally.get(studentId);
    const presentCount = Object.values(entry.days).filter((d) => d.status === "present").length;
    const lateCount = Object.values(entry.days).filter((d) => d.status === "late").length;
    const absentCount = Object.values(entry.days).filter((d) => d.status === "absent").length;
    const marked = presentCount + lateCount;
    return {
      studentId,
      studentName: entry.name,
      classroomId: entry.classroomId,
      presentCount,
      lateCount,
      absentCount,
      markedDays: presentCount + lateCount + absentCount,
      attendanceRate: marked > 0 ? presentCount / marked : null,
      avgConfidence: conf && conf.n > 0 ? conf.sum / conf.n : null,
      days: entry.days,
    };
  });

  // Phase 10 — strip non-school days from the grid AND from each student's
  // day cells (counts recomputed AFTER the strip, so phantom days never
  // inflate absence tallies in the heatmap either).
  const calendar = await loadSchoolCalendar();
  const stripped = filterHeatmapToSchoolDays(calendar, days_grid, rows.map((r) => ({ classroomId: r.classroomId, days: r.days as Record<string, unknown> })));
  const dayByKey = new Map(stripped.rows.map((r) => [r.classroomId, r.days]));
  const finalRows = rows.map((r) => {
    const days = dayByKey.get(r.classroomId) as Record<string, { status: string; confidence: number | null; method: string }> | undefined;
    const values = Object.values(days ?? {});
    const presentCount = values.filter((d) => d.status === "present").length;
    const lateCount = values.filter((d) => d.status === "late").length;
    const absentCount = values.filter((d) => d.status === "absent").length;
    const marked = presentCount + lateCount;
    return { ...r, presentCount, lateCount, absentCount, markedDays: presentCount + lateCount + absentCount, attendanceRate: marked > 0 ? presentCount / marked : null, days: days ?? {} };
  });

  res.json({ days: stripped.days, rows: finalRows });
});

// ── Report summary (PDF export data): school-wide + per-classroom ─
router.get("/reports/summary", requireAuth, async (req, res): Promise<void> => {
  const from = String(req.query.from ?? new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10));
  const to = String(req.query.to ?? new Date().toISOString().slice(0, 10));
  const { start, end } = dayBounds(from);
  const endBound = dayBounds(to).end;

  const conditions = [gte(attendanceLogsTable.markedAt, start), lte(attendanceLogsTable.markedAt, endBound)];
  const logs = await db
    .select({
      classroomId: attendanceLogsTable.classroomId,
      classroomName: classroomsTable.name,
      status: attendanceLogsTable.status,
      method: attendanceLogsTable.method,
      studentId: attendanceLogsTable.studentId,
      markedAt: attendanceLogsTable.markedAt,
    })
    .from(attendanceLogsTable)
    .leftJoin(classroomsTable, eq(attendanceLogsTable.classroomId, classroomsTable.id))
    .where(and(...conditions));

  const perClassroom = new Map<number | null, { name: string; present: number; late: number; absent: number; methods: Record<string, number> }>();
  const methodsTotal: Record<string, number> = {};
  let totals = { present: 0, late: 0, absent: 0 };
  const uniqueStudents = new Set<number>();

  for (const log of logs) {
    const key = log.classroomId ?? null;
    const bucket = perClassroom.get(key) ?? {
      name: log.classroomName ?? "Unassigned",
      present: 0, late: 0, absent: 0,
      methods: {} as Record<string, number>,
    };
    if (log.status === "present") { bucket.present++; totals.present++; }
    else if (log.status === "late") { bucket.late++; totals.late++; }
    else if (log.status === "absent") { bucket.absent++; totals.absent++; }
    bucket.methods[log.method] = (bucket.methods[log.method] ?? 0) + 1;
    methodsTotal[log.method] = (methodsTotal[log.method] ?? 0) + 1;
    perClassroom.set(key, bucket);
    uniqueStudents.add(log.studentId);
  }

  const [studentCount] = await db.select({ total: sql<number>`count(*)` }).from(studentsTable);

  const classroomRows = Array.from(perClassroom.entries()).map(([id, b]) => {
    const marked = b.present + b.late + b.absent;
    return {
      classroomId: id,
      classroomName: b.name,
      present: b.present,
      late: b.late,
      absent: b.absent,
      marked,
      rate: marked > 0 ? (b.present + b.late) / marked : 0,
      methods: b.methods,
    };
  }).sort((a, b) => a.classroomName.localeCompare(b.classroomName));

  res.json({
    from,
    to,
    generatedAt: new Date().toISOString(),
    totals: { ...totals, marked: totals.present + totals.late + totals.absent },
    methodBreakdown: methodsTotal,
    uniqueStudents: uniqueStudents.size,
    totalStudents: Number(studentCount.total),
    classrooms: classroomRows,
    daily: await (async () => {
      const byDay = new Map<string, { present: number; late: number; absent: number }>();
      for (const log of logs) {
        const day = log.markedAt.toISOString().slice(0, 10);
        const b = byDay.get(day) ?? { present: 0, late: 0, absent: 0 };
        if (log.status === "present") b.present++;
        else if (log.status === "late") b.late++;
        else if (log.status === "absent") b.absent++;
        byDay.set(day, b);
      }
      return Array.from(byDay.entries()).map(([day, v]) => ({ day, ...v })).sort((a, b) => a.day.localeCompare(b.day));
    })(),
  });
});

// ── Phase 8 Section 5.4: bulk-scan quality per camera device ─────
// Aggregates gate_camera_batch job metadata (brightness stats, consensus
// limits, commit/review/skip outcomes) so the Confidence Heatmap report can
// surface patterns like "this gate camera consistently underperforms in
// morning glare" as an actionable per-device row instead of a per-student
// stat. Honest data only: batches that never completed are skipped, and
// devices with no brightness telemetry show null values (never guessed).
router.get("/reports/scan-quality", requireAuth, async (req, res): Promise<void> => {
  const days = Math.min(120, Math.max(7, Number(req.query.days ?? 14)));
  const start = new Date();
  start.setDate(start.getDate() - days);
  start.setHours(0, 0, 0, 0);

  const rows = await db
    .select({
      payload: jobsTable.payload,
      result: jobsTable.result,
      createdAt: jobsTable.createdAt,
    })
    .from(jobsTable)
    .where(and(
      eq(jobsTable.type, "gate_camera_batch"),
      eq(jobsTable.worker, "gate-camera"),
      eq(jobsTable.status, "done"),
      gte(jobsTable.createdAt, start),
    ))
    .orderBy(desc(jobsTable.createdAt))
    .limit(2000);

  const byDevice = new Map<string, {
    deviceId: string;
    batches: number;
    frames: number;
    detected: number;
    committed: number;
    reviewQueued: number;
    skipped: number;
    overlapSuppressed: number;
    brightnessSum: number;
    brightnessN: number;
    lowLightBatches: number;
    lastBatchAt: string | null;
  }>();

  for (const row of rows) {
    const deviceId = typeof row.payload?.deviceId === "string" ? row.payload.deviceId : "unknown";
    const result = (row.result ?? {}) as Record<string, unknown>;
    const brightness = (row.payload?.brightness ?? result.brightness) as { avg?: number; lowLightFrames?: number } | null;
    const detected = Number(result.detectedCount ?? Number(row.payload?.descriptorCount ?? 0));
    const committed = Number(result.committedCount ?? (Array.isArray(result.matched) ? result.matched.length : 0));
    const reviewQueued = Number(result.reviewQueued ?? 0);
    const skipped = Number(result.skipped ?? 0);
    const overlapSuppressed = Number(result.overlapSuppressed ?? 0);
    const frameCount = Number(row.payload?.frameCount ?? 0);

    const agg = byDevice.get(deviceId) ?? {
      deviceId,
      batches: 0,
      frames: 0,
      detected: 0,
      committed: 0,
      reviewQueued: 0,
      skipped: 0,
      overlapSuppressed: 0,
      brightnessSum: 0,
      brightnessN: 0,
      lowLightBatches: 0,
      lastBatchAt: null as string | null,
    };
    agg.batches += 1;
    agg.frames += frameCount;
    agg.detected += detected;
    agg.committed += committed;
    agg.reviewQueued += reviewQueued;
    agg.skipped += skipped;
    agg.overlapSuppressed += overlapSuppressed;
    if (brightness && typeof brightness.avg === "number" && Number.isFinite(brightness.avg)) {
      agg.brightnessSum += brightness.avg;
      agg.brightnessN += 1;
      if ((brightness.lowLightFrames ?? 0) > 0 || brightness.avg < 60) agg.lowLightBatches += 1;
    }
    const at = row.createdAt.toISOString();
    if (!agg.lastBatchAt || at > agg.lastBatchAt) agg.lastBatchAt = at;
    byDevice.set(deviceId, agg);
  }

  const devices = Array.from(byDevice.values()).map((d) => ({
    deviceId: d.deviceId,
    batches: d.batches,
    frames: d.frames,
    detected: d.detected,
    committed: d.committed,
    reviewQueued: d.reviewQueued,
    skipped: d.skipped,
    overlapSuppressed: d.overlapSuppressed,
    avgBrightness: d.brightnessN ? Number((d.brightnessSum / d.brightnessN).toFixed(1)) : null,
    lowLightShare: d.batches ? Number((d.lowLightBatches / d.batches).toFixed(2)) : null,
    commitRate: d.detected ? Number((d.committed / d.detected).toFixed(3)) : null,
    lastBatchAt: d.lastBatchAt,
  })).sort((a, b) => b.batches - a.batches);

  res.json({ days, devices, totalBatches: rows.length });
});

// ── Phase 10 — Saturday Attendance report ─────────────────────────────
// Scoped AUTOMATICALLY to classrooms with has_saturday_class = true. A
// separate view, not mixed into weekday trends: Saturday sessions involve
// a different student population, and mixing would skew weekday averages.
router.get("/reports/saturday-attendance", requireAuth, async (req, res): Promise<void> => {
  const weeks = Math.min(26, Math.max(2, Number(req.query.weeks ?? 8)));
  const calendar = await loadSchoolCalendar();

  const saturdayClassrooms = await db
    .select({ id: classroomsTable.id, name: classroomsTable.name, grade: classroomsTable.grade, section: classroomsTable.section, stream: classroomsTable.stream })
    .from(classroomsTable)
    .where(eq(classroomsTable.hasSaturdayClass, true));

  // Recent REAL Saturday school days: Saturdays inside the window, minus
  // declared holidays (a holiday Saturday is still not a school day).
  const saturdays: string[] = [];
  for (let i = weeks * 7; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dayKey = d.toISOString().slice(0, 10);
    if (new Date(`${dayKey}T12:00:00Z`).getUTCDay() === 6 && !calendar.holidays.has(dayKey)) saturdays.push(dayKey);
  }

  const windowStart = new Date(`${saturdays[0] ?? new Date().toISOString().slice(0, 10)}T00:00:00`);
  const windowEnd = new Date();
  windowEnd.setHours(23, 59, 59, 999);

  const saturdayStartTimes = saturdays.map((day) => new Date(`${day}T00:00:00`).getTime());
  const saturdayEndTimes = saturdays.map((day) => new Date(`${day}T23:59:59.999`).getTime());

  const logs = await db
    .select({
      studentId: attendanceLogsTable.studentId,
      classroomId: attendanceLogsTable.classroomId,
      status: attendanceLogsTable.status,
      confidence: attendanceLogsTable.confidence,
      markedAt: attendanceLogsTable.markedAt,
    })
    .from(attendanceLogsTable)
    .where(and(gte(attendanceLogsTable.markedAt, windowStart), lte(attendanceLogsTable.markedAt, windowEnd)));

  const isSaturdayRecord = (at: Date): boolean => {
    const t = at.getTime();
    return saturdayStartTimes.some((start, i) => t >= start && t <= saturdayEndTimes[i]);
  };

  const classroomIds = new Set(saturdayClassrooms.map((c) => c.id));
  const perClassroom = new Map<number, { present: number; late: number; absent: number; confidenceSum: number; confidenceN: number }>();
  for (const log of logs) {
    if (log.classroomId === null || !classroomIds.has(log.classroomId)) continue;
    if (!isSaturdayRecord(log.markedAt)) continue;
    const entry = perClassroom.get(log.classroomId) ?? { present: 0, late: 0, absent: 0, confidenceSum: 0, confidenceN: 0 };
    if (log.status === "present") entry.present++;
    else if (log.status === "late") entry.late++;
    else if (log.status === "absent") entry.absent++;
    if (log.confidence != null) {
      entry.confidenceSum += log.confidence;
      entry.confidenceN += 1;
    }
    perClassroom.set(log.classroomId, entry);
  }

  const rows = saturdayClassrooms.map((c) => {
    const e = perClassroom.get(c.id) ?? { present: 0, late: 0, absent: 0, confidenceSum: 0, confidenceN: 0 };
    const marked = e.present + e.late + e.absent;
    return {
      classroomId: c.id,
      classroomName: c.name,
      grade: c.grade,
      section: c.section,
      stream: c.stream,
      present: e.present,
      late: e.late,
      absent: e.absent,
      marked,
      attendanceRate: marked > 0 ? Math.round((e.present / marked) * 100) : null,
      avgConfidence: e.confidenceN > 0 ? Math.round((e.confidenceSum / e.confidenceN) * 1000) / 1000 : null,
    };
  });

  const totals = rows.reduce(
    (acc, r) => ({ present: acc.present + r.present, late: acc.late + r.late, absent: acc.absent + r.absent }),
    { present: 0, late: 0, absent: 0 },
  );
  const totalMarked = totals.present + totals.late + totals.absent;

  res.json({
    saturdays: saturdays.slice(-12).reverse(),
    classrooms: rows,
    totals: {
      ...totals,
      attendanceRate: totalMarked > 0 ? Math.round((totals.present / totalMarked) * 100) : null,
      weeksCovered: weeks,
    },
  });
});

export default router;
