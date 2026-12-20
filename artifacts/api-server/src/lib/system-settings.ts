import { db, systemSettingsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";

export const DEFAULT_SYSTEM_SETTINGS = {
  confidenceThreshold: 0.72,
  reviewRetentionDays: 30,
  fanMode: "auto" as const,
  // ── Phase 4: attendance time rules (admin-controlled) ──────────
  // Arrivals at/before entranceTime (local) → "present".
  // After entranceTime → "late"; parent SMS is queued for every arrival.
  // Students with NO record once local time passes absenceCutoffTime
  // are marked absent by the sweep.
  entranceTime: "08:00",
  lateCutoffTime: "08:20",
  absenceCutoffTime: "09:30",
  attendanceTimezone: "Africa/Addis_Ababa",
  // ── Phase 4: gate integrity engine ─────────────────────────────
  gateDiscrepancyPct: 10,
  gateWindowSeconds: 60,
  gateActiveFrom: "06:00",
  gateActiveTo: "10:00",
  // ── Phase 5: notification delivery (SMS Health) ─────────────────
  // 'auto' = SMS first, WhatsApp fallback on channel-capable failures
  // (e.g. Twilio 21612 international To/From rejection).
  smsChannelMode: "auto" as const,
  // Preferred sender: a Twilio Messaging Service SID (MG…) beats a raw
  // From number — US long codes direct-dialing Ethiopia get 21612.
  smsMessagingServiceSid: null as string | null,
  smsFromNumber: null as string | null,
  smsDefaultCountry: "+251",
  // AfroMessage Sender Name shown as FROM to parents (verified in the
  // AfroMessage dashboard); empty → the identifier's default short code.
  smsAfroSenderName: null as string | null,
  // ── Phase 8: chronic attendance escalation engine ─────────────────
  // Rolling-window counts (NOT lifetime totals): absences/lates measured
  // over `rollingWindowDays` calendar days. Tier 1 fires when either count
  // crosses its warning threshold; tier 3 only past the higher urgent
  // threshold. Same tier can't re-fire for the same student within
  // `escalationCooldownDays` (no daily badgering).
  lateWarningThreshold: 3,
  absenceWarningThreshold: 3,
  absenceUrgentThreshold: 6,
  rollingWindowDays: 30,
  escalationCooldownDays: 7,
  // Section 2.2: healthy-streak length (school days) before ONE positive
  // improvement SMS closes the loop on a previously escalated student.
  improvementStreakDays: 5,
  // Section 2.4: weekly digest master switch (per-student opt-in is the
  // students.weekly_digest flag). 0=Sun..6=Sat; default Friday.
  weeklyDigestEnabled: false,
  weeklyDigestDay: 5,
  // ── Phase 8: bulk face-scan accuracy hardening ─────────────────────
  // Consecutive frames the SAME student must match above threshold before
  // auto-commit (multi-frame consensus — cuts single-frame false positives).
  bulkMinConsecutiveFrames: 2,
  // Two detected faces whose boxes overlap with IoU above this are treated
  // as contested (occlusion/crowding) → routed to review, never guessed.
  bulkOverlapIouLimit: 0.55,
  // ── Phase 10: school calendar (weekly operating pattern) ──────────
  // Sunday is globally OFF for everyone. Saturday is "conditional": it is a
  // school day ONLY for classrooms with has_saturday_class = true. All other
  // weekdays default on. Stored as JSON under key schoolOperatingDays.
  schoolOperatingDays: {
    sunday: false,
    monday: true,
    tuesday: true,
    wednesday: true,
    thursday: true,
    friday: true,
    saturday: "conditional" as boolean | "conditional",
  },
};

export type FanMode = "auto" | "on" | "off";

/** Weekly operating-days pattern — Phase 10 school calendar. */
export interface OperatingDays {
  sunday: boolean;
  monday: boolean;
  tuesday: boolean;
  wednesday: boolean;
  thursday: boolean;
  friday: boolean;
  /** boolean, or "conditional" (school day only for has_saturday_class rooms). */
  saturday: boolean | "conditional";
}

const WEEKDAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

function normalizedOperatingDays(raw: string | undefined): OperatingDays {
  const days: OperatingDays = { ...DEFAULT_SYSTEM_SETTINGS.schoolOperatingDays };
  if (!raw) return days;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<(typeof WEEKDAY_KEYS)[number], unknown>>;
    for (const key of WEEKDAY_KEYS) {
      const value = parsed[key];
      if (key === "saturday") {
        days.saturday = value === "conditional" ? "conditional" : value === true;
      } else {
        days[key] = value === true;
      }
    }
  } catch {
    /* corrupt JSON → defaults */
  }
  return days;
}

export function hhmmToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

const MESSAGING_SERVICE_SID_RE = /^MG[0-9a-fA-F]{32}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;
const COUNTRY_CODE_RE = /^\+[1-9]\d{0,2}$/;
// Alphanumeric Sender ID rules (Ethio Telecom / AfroMessage): letters,
// digits, underscore, hyphen — 2 to 11 characters.
const AFRO_SENDER_RE = /^[A-Za-z0-9_-]{2,11}$/;

function normalizedTime(value: string | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const minutes = hhmmToMinutes(value);
  if (minutes === null) return fallback;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function normalizedPct(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function normalizedInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export async function getSystemSettings() {
  const rows = await db.select().from(systemSettingsTable);
  const values = new Map(rows.map((row) => [row.key, String(row.value)]));
  const confidenceThreshold = Number(values.get("confidenceThreshold") ?? DEFAULT_SYSTEM_SETTINGS.confidenceThreshold);
  const reviewRetentionDays = Number(values.get("reviewRetentionDays") ?? DEFAULT_SYSTEM_SETTINGS.reviewRetentionDays);
  const rawFanMode = values.get("fanMode");
  const fanMode: FanMode = rawFanMode === "on" || rawFanMode === "off" ? rawFanMode : "auto";
  const rawTimezone = values.get("attendanceTimezone") ?? DEFAULT_SYSTEM_SETTINGS.attendanceTimezone;
  const attendanceTimezone = isValidTimezone(rawTimezone) ? rawTimezone : DEFAULT_SYSTEM_SETTINGS.attendanceTimezone;
  // ── SMS delivery settings (Phase 5) ──
  const rawChannelMode = values.get("smsChannelMode");
  const smsChannelMode = rawChannelMode === "whatsapp" || rawChannelMode === "sms" ? rawChannelMode : "auto";
  const rawServiceSid = values.get("smsMessagingServiceSid");
  const smsMessagingServiceSid = rawServiceSid && MESSAGING_SERVICE_SID_RE.test(rawServiceSid) ? rawServiceSid : null;
  const rawFrom = values.get("smsFromNumber");
  const smsFromNumber = rawFrom && E164_RE.test(rawFrom) ? rawFrom : null;
  const rawDefaultCountry = values.get("smsDefaultCountry");
  const smsDefaultCountry = rawDefaultCountry && COUNTRY_CODE_RE.test(rawDefaultCountry) ? rawDefaultCountry : DEFAULT_SYSTEM_SETTINGS.smsDefaultCountry;
  const rawAfroSender = values.get("smsAfroSenderName");
  const smsAfroSenderName = rawAfroSender && AFRO_SENDER_RE.test(rawAfroSender) ? rawAfroSender : null;
  // ── Phase 8 escalation + bulk-scan settings ──
  const lateWarningThreshold = normalizedInt(values.get("lateWarningThreshold"), DEFAULT_SYSTEM_SETTINGS.lateWarningThreshold, 1, 60);
  const absenceWarningThreshold = normalizedInt(values.get("absenceWarningThreshold"), DEFAULT_SYSTEM_SETTINGS.absenceWarningThreshold, 1, 60);
  // Urgent must sit strictly above the warning threshold to mean anything.
  const absenceUrgentThreshold = Math.max(
    normalizedInt(values.get("absenceUrgentThreshold"), DEFAULT_SYSTEM_SETTINGS.absenceUrgentThreshold, 2, 90),
    absenceWarningThreshold + 1,
  );
  const rollingWindowDays = normalizedInt(values.get("rollingWindowDays"), DEFAULT_SYSTEM_SETTINGS.rollingWindowDays, 7, 120);
  const escalationCooldownDays = normalizedInt(values.get("escalationCooldownDays"), DEFAULT_SYSTEM_SETTINGS.escalationCooldownDays, 1, 60);
  const improvementStreakDays = normalizedInt(values.get("improvementStreakDays"), DEFAULT_SYSTEM_SETTINGS.improvementStreakDays, 2, 30);
  const weeklyDigestEnabled = values.get("weeklyDigestEnabled") === "true";
  const weeklyDigestDay = normalizedInt(values.get("weeklyDigestDay"), DEFAULT_SYSTEM_SETTINGS.weeklyDigestDay, 0, 6);
  const bulkMinConsecutiveFrames = normalizedInt(values.get("bulkMinConsecutiveFrames"), DEFAULT_SYSTEM_SETTINGS.bulkMinConsecutiveFrames, 1, 5);
  const bulkOverlapIouLimit = normalizedPct(values.get("bulkOverlapIouLimit"), DEFAULT_SYSTEM_SETTINGS.bulkOverlapIouLimit, 0.3, 0.95);
  const schoolOperatingDays = normalizedOperatingDays(values.get("schoolOperatingDays"));
  const latestUpdate = rows.reduce<Date | null>(
    (latest, row) => (!latest || row.updatedAt > latest ? row.updatedAt : latest),
    null,
  );

  return {
    confidenceThreshold: Number.isFinite(confidenceThreshold) ? confidenceThreshold : DEFAULT_SYSTEM_SETTINGS.confidenceThreshold,
    reviewRetentionDays: Number.isFinite(reviewRetentionDays) ? reviewRetentionDays : DEFAULT_SYSTEM_SETTINGS.reviewRetentionDays,
    fanMode,
    entranceTime: normalizedTime(values.get("entranceTime"), DEFAULT_SYSTEM_SETTINGS.entranceTime),
    lateCutoffTime: normalizedTime(values.get("lateCutoffTime"), DEFAULT_SYSTEM_SETTINGS.lateCutoffTime),
    absenceCutoffTime: normalizedTime(values.get("absenceCutoffTime"), DEFAULT_SYSTEM_SETTINGS.absenceCutoffTime),
    attendanceTimezone,
    gateDiscrepancyPct: normalizedPct(values.get("gateDiscrepancyPct"), DEFAULT_SYSTEM_SETTINGS.gateDiscrepancyPct, 1, 100),
    gateWindowSeconds: normalizedPct(values.get("gateWindowSeconds"), DEFAULT_SYSTEM_SETTINGS.gateWindowSeconds, 15, 300),
    gateActiveFrom: normalizedTime(values.get("gateActiveFrom"), DEFAULT_SYSTEM_SETTINGS.gateActiveFrom),
    gateActiveTo: normalizedTime(values.get("gateActiveTo"), DEFAULT_SYSTEM_SETTINGS.gateActiveTo),
    smsChannelMode,
    smsMessagingServiceSid,
    smsFromNumber,
    smsDefaultCountry,
    smsAfroSenderName,
    lateWarningThreshold,
    absenceWarningThreshold,
    absenceUrgentThreshold,
    rollingWindowDays,
    escalationCooldownDays,
    improvementStreakDays,
    weeklyDigestEnabled,
    weeklyDigestDay,
    bulkMinConsecutiveFrames,
    bulkOverlapIouLimit,
    schoolOperatingDays,
    updatedAt: latestUpdate?.toISOString() ?? null,
  };
}

export type SystemSettings = Awaited<ReturnType<typeof getSystemSettings>>;

export async function setSystemSetting(key: string, value: unknown): Promise<void> {
  await db
    .insert(systemSettingsTable)
    .values({ key, value })
    .onConflictDoUpdate({
      target: systemSettingsTable.key,
      set: { value, updatedAt: new Date() },
    });
}

export async function setSettings(values: Record<string, unknown>): Promise<void> {
  for (const [key, value] of Object.entries(values)) {
    await setSystemSetting(key, value);
  }

  if (values.reviewRetentionDays !== undefined) {
    const days = Number(values.reviewRetentionDays);
    await db.execute(
      sql`
        UPDATE match_reviews
        SET purge_at = reviewed_at + (${days} * INTERVAL '1 day')
        WHERE status = 'rejected' AND reviewed_at IS NOT NULL
      `,
    );
  }
}

export async function settingValue<T>(key: string, fallback: T): Promise<T> {
  const [row] = await db.select({ value: systemSettingsTable.value }).from(systemSettingsTable).where(eq(systemSettingsTable.key, key)).limit(1);
  return (row?.value as T | undefined) ?? fallback;
}
