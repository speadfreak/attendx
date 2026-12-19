import { pgTable, text, serial, timestamp, integer, boolean } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { classroomsTable } from "./classrooms";

export const studentsTable = pgTable("students", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  studentId: text("student_id").notNull().unique(),
  classroomId: integer("classroom_id").references(() => classroomsTable.id, { onDelete: "set null" }),
  parentPhone: text("parent_phone").notNull(),
  photoUrl: text("photo_url"),
  qrCode: text("qr_code"),
  // ── Phase 8: stream — only meaningful for grades 11/12 (natural/social) ──
  stream: text("stream"),
  // ── Phase 8: escalation pause (admin override, required reason, audited) ──
  // Covers documented cases (e.g. medical absence) where automated
  // "chronic absentee" badgering would be actively wrong.
  escalationPaused: boolean("escalation_paused").notNull().default(false),
  escalationPauseReason: text("escalation_pause_reason"),
  escalationPausedAt: timestamp("escalation_paused_at", { withTimezone: true }),
  escalationPausedByAdminId: integer("escalation_paused_by_admin_id"),
  // ── Phase 8: opt-in weekly digest SMS (per student) ──
  weeklyDigest: boolean("weekly_digest").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertStudentSchema = createInsertSchema(studentsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertStudent = z.infer<typeof insertStudentSchema>;
export type Student = typeof studentsTable.$inferSelect;
