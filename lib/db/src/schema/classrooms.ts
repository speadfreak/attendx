import { pgTable, text, serial, timestamp, integer, boolean } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Phase 8 — Grade/Section/Stream model.
 *
 * A classroom is either a legacy free-form room (grade = null) or a structured
 * secondary-school section:
 *   grade   — 9..12 (Ethiopian secondary grades)
 *   section — letter A..Q EXCLUDING F (16 sections per grade), per school spec
 *   stream  — 'natural' | 'social', ONLY for grades 11 and 12. Natural and
 *             social classes are genuinely different student populations, so
 *             sections are distinct rows ("11-Natural-A", "11-Social-A")
 *             rather than a flag bolted onto a shared section.
 *
 * Phase 10 — School calendar: has_saturday_class is a CLASSROOM property
 * (not per-student), consistent with how grade/stream works. When false,
 * Saturdays are non-school days for this classroom — attendance marking is
 * rejected and absence/escalation counts exclude Saturdays entirely.
 */
export const GRADE_VALUES = [9, 10, 11, 12] as const;
/** A,B,C,D,E,G,H,I,J,K,L,M,N,O,P,Q — F is skipped by design. */
export const SECTION_LETTERS = ["A", "B", "C", "D", "E", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q"] as const;
export const STREAM_VALUES = ["natural", "social"] as const;

export const classroomsTable = pgTable("classrooms", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  teacherName: text("teacher_name"),
  grade: integer("grade"),
  section: text("section"),
  stream: text("stream"),
  hasSaturdayClass: boolean("has_saturday_class").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertClassroomSchema = createInsertSchema(classroomsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertClassroom = z.infer<typeof insertClassroomSchema>;
export type Classroom = typeof classroomsTable.$inferSelect;
