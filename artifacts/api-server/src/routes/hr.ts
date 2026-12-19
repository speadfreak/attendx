import { Router } from "express";
import type { Request } from "express";
import { z } from "zod/v4";
import { db, adminsTable, auditLogsTable, matchReviewsTable, studentsTable } from "@workspace/db";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { requireAuth, requireSuperAdmin, requireAdminLevel } from "../lib/auth";
import { writeAudit } from "../lib/audit";

const router = Router();
const adminId = (req: Request) => (req as Request & { admin?: { adminId: number } }).admin?.adminId;

/**
 * HR Command Center backend — the staff layer of AttendX.
 * Who runs the school: directory, roles, live activity (30-day audit
 * footprint), review-decision workload, and manual-marking activity.
 * Management (create/update credentials) stays on the /admins endpoints;
 * this route adds the PEOPLE analytics those endpoints lack.
 */

router.get("/hr/overview", requireAdminLevel, async (_req, res): Promise<void> => {
  const since30d = new Date(Date.now() - 30 * 24 * 3600 * 1000);

  const staff = await db
    .select({
      id: adminsTable.id,
      name: adminsTable.name,
      email: adminsTable.email,
      role: adminsTable.role,
      createdAt: adminsTable.createdAt,
      actions30d: sql<number>`(SELECT count(*) FROM audit_logs a WHERE a.actor_admin_id = ${adminsTable.id} AND a.created_at > now() - interval '30 days')`,
      lastActionAt: sql<string | null>`(SELECT max(a.created_at)::text FROM audit_logs a WHERE a.actor_admin_id = ${adminsTable.id})`,
      reviewsDecided: sql<number>`(SELECT count(*) FROM match_reviews m WHERE m.reviewed_by_admin_id = ${adminsTable.id} AND m.status <> 'pending')`,
      approvals: sql<number>`(SELECT count(*) FROM match_reviews m WHERE m.reviewed_by_admin_id = ${adminsTable.id} AND m.status = 'approved')`,
      rejections: sql<number>`(SELECT count(*) FROM match_reviews m WHERE m.reviewed_by_admin_id = ${adminsTable.id} AND m.status = 'rejected')`,
      pendingAssigned: sql<number>`0`,
    })
    .from(adminsTable)
    .orderBy(adminsTable.id);

  const totals = {
    headcount: staff.length,
    superAdmins: staff.filter((s) => s.role === "super_admin").length,
    admins: staff.filter((s) => s.role === "admin").length,
    teachers: staff.filter((s) => s.role === "teacher").length,
    active30d: staff.filter((s) => Number(s.actions30d) > 0).length,
    dormant30d: staff.filter((s) => Number(s.actions30d) === 0).length,
    totalActions30d: staff.reduce((sum, s) => sum + Number(s.actions30d), 0),
    totalReviewsDecided: staff.reduce((sum, s) => sum + Number(s.reviewsDecided), 0),
  };

  // Aggregate audit footprint by action family (30d) — the "what does the
  // team actually do" chart.
  const actionMix = await db
    .select({ action: auditLogsTable.action, total: sql<number>`count(*)` })
    .from(auditLogsTable)
    .where(gte(auditLogsTable.createdAt, since30d))
    .groupBy(auditLogsTable.action)
    .orderBy(desc(sql`count(*)`))
    .limit(12);

  res.json({
    staff: staff.map((s) => ({
      ...s,
      actions30d: Number(s.actions30d),
      reviewsDecided: Number(s.reviewsDecided),
      approvals: Number(s.approvals),
      rejections: Number(s.rejections),
      pendingAssigned: 0,
      createdAt: s.createdAt.toISOString(),
      lastActionAt: s.lastActionAt,
    })),
    totals,
    actionMix: actionMix.map((a) => ({ action: a.action, total: Number(a.total) })),
  });
});

/** Per-staff drilldown: recent audit actions + review decisions. */
router.get("/hr/staff/:id/activity", requireAdminLevel, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "Invalid staff id" });
    return;
  }
  const [staff] = await db.select({ id: adminsTable.id, name: adminsTable.name, email: adminsTable.email, role: adminsTable.role, createdAt: adminsTable.createdAt })
    .from(adminsTable).where(eq(adminsTable.id, id)).limit(1);
  if (!staff) {
    res.status(404).json({ error: "Staff member not found" });
    return;
  }

  const actions = await db
    .select({ id: auditLogsTable.id, action: auditLogsTable.action, targetType: auditLogsTable.targetType, targetId: auditLogsTable.targetId, payload: auditLogsTable.payload, createdAt: auditLogsTable.createdAt })
    .from(auditLogsTable)
    .where(eq(auditLogsTable.actorAdminId, id))
    .orderBy(desc(auditLogsTable.id))
    .limit(40);

  const decisions = await db
    .select({ id: matchReviewsTable.id, status: matchReviewsTable.status, confidence: matchReviewsTable.confidence, studentName: studentsTable.name, reviewedAt: matchReviewsTable.reviewedAt, note: matchReviewsTable.reviewNote })
    .from(matchReviewsTable)
    .leftJoin(studentsTable, eq(matchReviewsTable.studentId, studentsTable.id))
    .where(and(eq(matchReviewsTable.reviewedByAdminId, id), sql`${matchReviewsTable.status} <> 'pending'`))
    .orderBy(desc(matchReviewsTable.reviewedAt))
    .limit(30);

  res.json({
    staff: { ...staff, createdAt: staff.createdAt.toISOString() },
    actions: actions.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })),
    decisions: decisions.map((d) => ({
      ...d,
      reviewedAt: d.reviewedAt ? d.reviewedAt.toISOString() : null,
    })),
  });
});

/**
 * Attendance-stewardship leaderboard — which staff keep attendance moving
 * (manual marks, corrections, absent sweeps) per the audit trail, since
 * attendance_logs does not record the acting admin.
 */
router.get("/hr/manual-marks", requireAdminLevel, async (_req, res): Promise<void> => {
  const since30d = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const rows = await db
    .select({ actor: adminsTable.name, role: adminsTable.role, total: sql<number>`count(*)` })
    .from(auditLogsTable)
    .leftJoin(adminsTable, sql`${auditLogsTable.actorAdminId} = ${adminsTable.id}`)
    .where(and(sql`${auditLogsTable.action} ILIKE 'attendance%' OR ${auditLogsTable.action} ILIKE '%manual%'`, gte(auditLogsTable.createdAt, since30d)))
    .groupBy(adminsTable.name, adminsTable.role)
    .orderBy(desc(sql`count(*)`))
    .limit(12);
  res.json(rows.map((r) => ({ actor: r.actor ?? "system/sweep", role: r.role ?? null, total: Number(r.total) })));
});

/**
 * Staff onboarding — create an account with a generated temporary password
 * the admin hands over out-of-band. Mirrors POST /admins but returns the
 * one-time temp password ONCE so HR never sets a plaintext password in a
 * form field that could sit in browser autofill.
 */
router.post("/hr/staff/onboard", requireSuperAdmin, async (req, res): Promise<void> => {
  const parsed = z.object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().email().max(200),
    role: z.enum(["super_admin", "admin", "teacher"]).default("teacher"),
  }).safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    return;
  }
  const { name, email, role } = parsed.data;
  const existing = await db.select({ id: adminsTable.id }).from(adminsTable).where(eq(adminsTable.email, email));
  if (existing.length > 0) {
    res.status(409).json({ error: "Email already in use" });
    return;
  }
  // Human-typeable temp password: Word-Digits-Word format.
  const words = ["kolo", "buna", "inkulal", "shiro", "berbere", "teff", "enqutatash", "meskel", "timket", "arbarya"];
  const pick = () => words[Math.floor(Math.random() * words.length)];
  const tempPassword = `${pick()}-${Math.floor(1000 + Math.random() * 9000)}-${pick()}`;
  const passwordHash = await bcrypt.hash(tempPassword, 12);
  const [created] = await db.insert(adminsTable).values({ name, email, passwordHash, role }).returning({
    id: adminsTable.id, name: adminsTable.name, email: adminsTable.email, role: adminsTable.role, createdAt: adminsTable.createdAt,
  });
  await writeAudit({
    actorAdminId: adminId(req),
    action: "hr.staff_onboarded",
    targetType: "admin",
    targetId: created.id,
    payload: { email, role },
  });
  res.status(201).json({
    staff: { ...created, createdAt: created.createdAt.toISOString() },
    // Shown exactly once in the UI; never stored in plaintext.
    temporaryPassword: tempPassword,
  });
});

/** Role change (super admin only) — thinner than PUT /admins/:id. */
router.patch("/hr/staff/:id/role", requireSuperAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const parsed = z.object({ role: z.enum(["super_admin", "admin", "teacher"]) }).safeParse(req.body ?? {});
  if (!Number.isFinite(id) || !parsed.success) {
    res.status(400).json({ error: "Invalid staff id or role" });
    return;
  }
  if (id === adminId(req)) {
    res.status(400).json({ error: "You cannot change your own role" });
    return;
  }
  const [updated] = await db.update(adminsTable).set({ role: parsed.data.role }).where(eq(adminsTable.id, id)).returning({
    id: adminsTable.id, name: adminsTable.name, email: adminsTable.email, role: adminsTable.role,
  });
  if (!updated) {
    res.status(404).json({ error: "Staff member not found" });
    return;
  }
  await writeAudit({
    actorAdminId: adminId(req),
    action: "hr.role_changed",
    targetType: "admin",
    targetId: id,
    payload: { newRole: parsed.data.role },
  });
  res.json({ ok: true, staff: updated });
});

/** Require-auth passthrough so the frontend can gate the page on session. */
router.get("/hr/me", requireAuth, async (req, res): Promise<void> => {
  const ctx = (req as Request & { admin?: { adminId: number; email: string; role: string } }).admin;
  res.json(ctx ? { id: ctx.adminId, email: ctx.email, role: ctx.role, canManage: ctx.role === "super_admin" } : { canManage: false });
});

export default router;
