import { pgTable, text, serial, timestamp, integer, jsonb, index } from "drizzle-orm/pg-core";
import { studentsTable } from "./students";
import { smsLogsTable } from "./sms_logs";
import { adminsTable } from "./admins";

/**
 * attendance_escalations — Phase 8 chronic-attendance escalation audit trail.
 *
 * One row per fired escalation tier for a student. Doubles as:
 *   1. the audit trail (who was messaged, when, with which counts), and
 *   2. the data source for the Escalation Dashboard (who is currently in
 *      which tier, who responded, who got resolved).
 *
 * Tier ladder:
 *   1 = Notice  (factual, calm — crossed warning threshold)
 *   2 = Concern (repeat notice — still above threshold after tier 1)
 *   3 = Urgent  (crossed the admin's second, higher urgent threshold)
 *
 * The daily sweep never re-fires the SAME tier inside escalation_cooldown_days
 * for the same student (cooldown is checked per tier), and never escalates a
 * student whose escalationPaused flag is set.
 */
export const attendanceEscalationsTable = pgTable(
  "attendance_escalations",
  {
    id: serial("id").primaryKey(),
    studentId: integer("student_id").notNull().references(() => studentsTable.id, { onDelete: "cascade" }),
    /** 1 = notice, 2 = concern, 3 = urgent */
    tier: integer("tier").notNull(),
    triggerDate: timestamp("trigger_date", { withTimezone: true }).notNull().defaultNow(),
    /** { absenceCount, lateCount, windowDays, attendanceRate } at trigger time */
    countsAtTrigger: jsonb("counts_at_trigger").$type<Record<string, number>>().notNull().default({}),
    /** The sms_logs row that carried the tier message (honest pipeline) */
    smsLogId: integer("sms_log_id").references(() => smsLogsTable.id, { onDelete: "set null" }),
    /** active → resolved (parent followed up) | active → suppressed (paused/voided) */
    status: text("status").notNull().default("active"),
    resolvedByAdminId: integer("resolved_by_admin_id").references(() => adminsTable.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolveNote: text("resolve_note"),
    // ── Section 2.2: improvement recognition (one positive message per episode) ──
    improvementSmsSentAt: timestamp("improvement_sms_sent_at", { withTimezone: true }),
    // ── Section 2.3: parent reply tracking (TextBee inbound webhook) ──
    parentReply: text("parent_reply"),
    parentRepliedAt: timestamp("parent_replied_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_escalations_student_date").on(t.studentId, t.triggerDate),
    index("idx_escalations_status_tier").on(t.status, t.tier),
  ],
);

export type AttendanceEscalation = typeof attendanceEscalationsTable.$inferSelect;
