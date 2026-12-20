/**
 * Phase 10 — School Calendar admin surface.
 *
 * GET    /calendar            — weekly pattern summary + holiday list + which
 *                               classrooms run Saturday classes (Operations →
 *                               School Calendar panel).
 * POST   /calendar/holidays   — declare an exception day (admin).
 * DELETE /calendar/holidays/:date — undeclare it (admin).
 *
 * The weekly pattern itself is deliberately read-only here: Sunday is off by
 * design and Saturday is set per-classroom (has_saturday_class), not
 * globally — so there is nothing sensible to hand-edit at school level.
 */

import { Router, type Request } from "express";
import { db, schoolHolidaysTable } from "@workspace/db";
import { asc, eq } from "drizzle-orm";
import { z } from "zod/v4";
import { requireAuth, requireAdminLevel } from "../lib/auth";
import { writeAudit } from "../lib/audit";
import { publishEvent } from "../lib/events";
import { loadSchoolCalendar } from "../lib/school-calendar";

const router = Router();

const holidayInput = z.object({
  /** YYYY-MM-DD in the school timezone. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  label: z.string().trim().min(1).max(120),
});

const adminId = (req: Request) => (req as Request & { admin?: { adminId?: number } }).admin?.adminId ?? null;

router.get("/calendar", requireAuth, async (_req, res): Promise<void> => {
  const calendar = await loadSchoolCalendar();
  const holidays = await db
    .select({ date: schoolHolidaysTable.date, label: schoolHolidaysTable.label })
    .from(schoolHolidaysTable)
    .orderBy(asc(schoolHolidaysTable.date));
  res.json({
    operatingDays: calendar.operatingDays,
    timezone: calendar.timezone,
    holidays: holidays.map((h) => ({ date: String(h.date), label: h.label })),
    saturdayClassroomIds: Array.from(calendar.saturdayClassroomIds),
  });
});

router.post("/calendar/holidays", requireAdminLevel, async (req, res): Promise<void> => {
  const parsed = holidayInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a date (YYYY-MM-DD) and a label" });
    return;
  }
  const [row] = await db
    .insert(schoolHolidaysTable)
    .values({ date: parsed.data.date, label: parsed.data.label })
    .onConflictDoUpdate({ target: schoolHolidaysTable.date, set: { label: parsed.data.label } })
    .returning();
  await writeAudit({
    actorAdminId: adminId(req),
    action: "calendar.holiday_added",
    targetType: "school_holiday",
    targetId: String(row.id),
    payload: { date: parsed.data.date, label: parsed.data.label },
  });
  publishEvent("calendar.updated", { date: parsed.data.date, label: parsed.data.label, action: "added" });
  res.status(201).json({ ok: true, date: String(row.date), label: row.label });
});

router.delete("/calendar/holidays/:date", requireAdminLevel, async (req, res): Promise<void> => {
  const date = String(req.params.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: "Date must be YYYY-MM-DD" });
    return;
  }
  const removed = await db.delete(schoolHolidaysTable).where(eq(schoolHolidaysTable.date, date)).returning({ id: schoolHolidaysTable.id });
  if (removed.length === 0) {
    res.status(404).json({ error: "No holiday declared on that date" });
    return;
  }
  await writeAudit({
    actorAdminId: adminId(req),
    action: "calendar.holiday_removed",
    targetType: "school_holiday",
    targetId: date,
    payload: { date },
  });
  publishEvent("calendar.updated", { date, action: "removed" });
  res.json({ ok: true });
});

export default router;
