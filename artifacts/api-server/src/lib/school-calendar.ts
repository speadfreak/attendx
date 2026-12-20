/**
 * Phase 10 — SCHOOL CALENDAR: the single source of truth for
 * "does this date count as a school day for this classroom?"
 *
 * Everything that touches attendance semantics calls THIS — the marking
 * routes, the absent sweep, the escalation engine's rolling counts, and the
 * reports layer. No duplicated weekday logic anywhere else, ever.
 *
 * Rules (in order):
 *   1. Admin-declared holiday (school_holidays table)  → NOT a school day.
 *   2. Weekly operating pattern (schoolOperatingDays setting):
 *      sunday is globally off for everyone;
 *      saturday is "conditional" — a school day ONLY for classrooms with
 *      has_saturday_class = true (a classroom property, like grade/stream);
 *      every other weekday defaults on.
 *
 * loadSchoolCalendar() preloads settings + holidays + the classroom
 * Saturday flags in two tiny queries, so per-date checks in hot loops
 * (rolling-window recalculation over 30 days × hundreds of students) are
 * pure in-memory lookups — zero extra round-trips per day.
 */

import { db, schoolHolidaysTable, classroomsTable } from "@workspace/db";
import { getSystemSettings, type OperatingDays } from "./system-settings";

export interface SchoolCalendar {
  /** Weekly pattern — sunday off, saturday conditional by default. */
  operatingDays: OperatingDays;
  /** Admin-declared exception dates (YYYY-MM-DD), always non-school days. */
  holidays: Set<string>;
  /** Human labels for declared holidays (banner text). */
  holidayLabels: Map<string, string>;
  /** Classrooms enrolled in Saturday classes. */
  saturdayClassroomIds: Set<number>;
  /** The school timezone the calendar runs on. */
  timezone: string;
}

/** YYYY-MM-DD of `at` in the school's timezone. */
export function dayKeyInTimezone(at: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

export async function loadSchoolCalendar(): Promise<SchoolCalendar> {
  const [settings, holidays, classrooms] = await Promise.all([
    getSystemSettings(),
    db.select({ date: schoolHolidaysTable.date, label: schoolHolidaysTable.label }).from(schoolHolidaysTable),
    db.select({ id: classroomsTable.id, hasSaturdayClass: classroomsTable.hasSaturdayClass }).from(classroomsTable),
  ]);
  return {
    operatingDays: settings.schoolOperatingDays,
    holidays: new Set(holidays.map((h) => String(h.date))),
    holidayLabels: new Map(holidays.map((h) => [String(h.date), h.label])),
    saturdayClassroomIds: new Set(classrooms.filter((c) => c.hasSaturdayClass).map((c) => c.id)),
    timezone: settings.attendanceTimezone,
  };
}

const WEEKDAY_INDEX = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/**
 * THE check. `date` accepts a Date (normalized to the school timezone) or a
 * ready YYYY-MM-DD day key. `classroomId` may be null (unknown context) —
 * then conditional Saturdays count as OFF (fail-closed: a missing classroom
 * must never manufacture a school day).
 */
export function isSchoolDayForClassroom(
  calendar: SchoolCalendar,
  date: Date | string,
  classroomId: number | null,
): boolean {
  const key = typeof date === "string" ? date.slice(0, 10) : dayKeyInTimezone(date, calendar.timezone);
  // 1. Declared holiday beats the weekly pattern.
  if (calendar.holidays.has(key)) return false;
  // 2. Weekly pattern.
  const weekday = WEEKDAY_INDEX[new Date(`${key}T12:00:00Z`).getUTCDay()];
  const setting = calendar.operatingDays[weekday];
  if (weekday === "saturday") {
    if (setting === "conditional") {
      return classroomId !== null && calendar.saturdayClassroomIds.has(classroomId);
    }
    return setting === true;
  }
  return setting === true;
}

/** Convenience wrapper for one-off checks (routes) — one extra load, cached by the caller when hot. */
export async function isSchoolDay(date: Date | string, classroomId: number | null | undefined): Promise<boolean> {
  const calendar = await loadSchoolCalendar();
  return isSchoolDayForClassroom(calendar, date, classroomId ?? null);
}

/** Compact calendar context for device-facing payloads (camera-node banner). */
export function calendarSummary(calendar: SchoolCalendar, at: Date): {
  dayKey: string;
  weekday: string;
  isHoliday: boolean;
  holidayLabel: string | null;
  sundayOff: boolean;
  saturdayMode: "off" | "on" | "conditional";
} {
  const dayKey = dayKeyInTimezone(at, calendar.timezone);
  const weekday = WEEKDAY_INDEX[new Date(`${dayKey}T12:00:00Z`).getUTCDay()];
  const isHoliday = calendar.holidays.has(dayKey);
  return {
    dayKey,
    weekday,
    isHoliday,
    holidayLabel: isHoliday ? calendar.holidayLabels.get(dayKey) ?? "School holiday" : null,
    sundayOff: !calendar.operatingDays.sunday,
    saturdayMode: calendar.operatingDays.saturday === true ? "on" : calendar.operatingDays.saturday === false ? "off" : "conditional",
  };
}
