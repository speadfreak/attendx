import { pgTable, text, serial, timestamp, date } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Phase 10 — School holidays: admin-defined exception days that are NOT
 * school days regardless of the weekly pattern (a declared holiday falling
 * on a normal weekday, an exam-free day, etc.). One row per date — the
 * school calendar always has exceptions beyond weekly recurrence.
 */
export const schoolHolidaysTable = pgTable("school_holidays", {
  id: serial("id").primaryKey(),
  /** Calendar date (YYYY-MM-DD) in the school's attendance timezone. */
  date: date("date").notNull().unique(),
  label: text("label").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertSchoolHolidaySchema = createInsertSchema(schoolHolidaysTable).omit({ id: true, createdAt: true });
export type InsertSchoolHoliday = z.infer<typeof insertSchoolHolidaySchema>;
export type SchoolHoliday = typeof schoolHolidaysTable.$inferSelect;
