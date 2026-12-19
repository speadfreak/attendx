import { settingValue } from "./system-settings";
import { formatLocalClock } from "./attendance-rules";

/**
 * Editable SMS message templates stored in system_settings.
 *
 * Status templates  : {student_name} {time} {classroom} {status} {school} {date}
 * Phase 8 templates : {student_name} {absence_count} {late_count}
 *                     {window_days} {attendance_rate} {school} {date}
 *
 * The escalation tiers (notice/concern/urgent), the improvement recognition
 * message and the weekly digest are wired into the escalation engine
 * (lib/escalation-engine.ts). All are editable in the SMS Template Manager,
 * which also carries the four multilingual presets (Amharic, Afaan Oromoo,
 * Tigrinya, English) that fill every template at once.
 */

export const SMS_TEMPLATE_KEYS = {
  present: "sms_template_present",
  late: "sms_template_late",
  absent: "sms_template_absent",
  escalation_t1: "sms_template_escalation_t1",
  escalation_t2: "sms_template_escalation_t2",
  escalation_t3: "sms_template_escalation_t3",
  improvement: "sms_template_improvement",
  weekly_digest: "sms_template_weekly_digest",
} as const;

export type SmsTemplateKey = keyof typeof SMS_TEMPLATE_KEYS;

export const DEFAULT_SMS_TEMPLATES: Record<SmsTemplateKey, string> = {
  present: "AttendX: {student_name} arrived in class at {time}. All is well.",
  late: "AttendX: {student_name} arrived late to class at {time}.",
  absent: "AttendX alert: {student_name} has not arrived in class. Please check immediately.",
  escalation_t1:
    "AttendX notice: your child {student_name} has been absent {absence_count} times in the last {window_days} days. Please follow up.",
  escalation_t2:
    "AttendX: this is a repeat notice — {student_name} has now missed {absence_count} days. Please contact the school office to discuss.",
  escalation_t3:
    "AttendX URGENT: {student_name}'s attendance requires immediate parent follow-up — {absence_count} absences in {window_days} days. Please contact the school today.",
  improvement:
    "AttendX: good news — {student_name}'s attendance has improved over the last {window_days} days. Thank you for your support.",
  weekly_digest:
    "AttendX weekly summary: {student_name} — {absence_count} absences and {late_count} late arrivals in the last {window_days} days ({attendance_rate}% attendance).",
};

export type EscalationVars = {
  studentName: string;
  absenceCount: number;
  lateCount: number;
  windowDays: number;
  /** 0-100 integer */
  attendanceRate: number;
};

/** Render {…} placeholders shared by all templates. Unknown keys → "". */
function renderVars(template: string, map: Record<string, string>): string {
  return template.replace(/\{([a-z_]+)\}/g, (match, key: string) => map[key] ?? "");
}

export async function getSmsTemplates(): Promise<Record<SmsTemplateKey, string>> {
  const keys = Object.keys(SMS_TEMPLATE_KEYS) as SmsTemplateKey[];
  const entries = await Promise.all(
    keys.map(async (key) => [key, await settingValue<string>(SMS_TEMPLATE_KEYS[key], DEFAULT_SMS_TEMPLATES[key])] as const),
  );
  return Object.fromEntries(entries) as Record<SmsTemplateKey, string>;
}

export function renderTemplate(
  template: string,
  vars: { studentName: string; time: string; classroom?: string | null; status?: string; school?: string },
): string {
  const map: Record<string, string> = {
    student_name: vars.studentName,
    time: vars.time,
    classroom: vars.classroom || "school",
    status: vars.status || "attendance",
    school: vars.school || "AttendX",
    date: new Date().toISOString().slice(0, 10),
  };
  return renderVars(template, map);
}

/** Phase 8 escalation-family rendering ({absence_count} etc.). */
export function renderEscalationTemplate(template: string, vars: EscalationVars): string {
  return renderVars(template, {
    student_name: vars.studentName,
    absence_count: String(vars.absenceCount),
    late_count: String(vars.lateCount),
    window_days: String(vars.windowDays),
    attendance_rate: String(vars.attendanceRate),
    school: "AttendX",
    date: new Date().toISOString().slice(0, 10),
    time: "",
    classroom: "school",
    status: "attendance",
  });
}

export async function buildStatusMessage(
  status: "present" | "late" | "absent",
  studentName: string,
  classroom?: string | null,
  at?: Date,
  timezone = "Africa/Addis_Ababa",
): Promise<string> {
  const templates = await getSmsTemplates();
  const time = formatLocalClock(at ?? new Date(), timezone);
  return renderTemplate(templates[status], { studentName, time, classroom, status });
}
