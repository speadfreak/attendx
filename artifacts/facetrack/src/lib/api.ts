/**
 * AttendX Phase 3 API layer — hand-typed endpoints for the new feature
 * surfaces (QR system, reviews, notifications, reports, seats, live events).
 * Uses the same auth token as the generated client.
 */

const BASE = import.meta.env.BASE_URL ?? "/";

export function apiFetch(path: string, opts?: RequestInit): Promise<Response> {
  const token = localStorage.getItem("ft_token");
  return fetch(`${BASE}api${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token ?? ""}`,
      ...(opts?.headers ?? {}),
    },
  });
}

async function j<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await apiFetch(path, opts);
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let body: unknown = null;
    try {
      body = await res.json();
      if ((body as { error?: string } | null)?.error) message = (body as { error: string }).error;
    } catch {
      /* ignore */
    }
    // Attach the parsed body + status so callers can recover server verdicts
    // from non-2xx scan responses (e.g. geofence-violation carries its own
    // result + distance message in the body, not in `error`).
    throw Object.assign(new Error(message), { status: res.status, body });
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export function post<T>(path: string, body?: unknown): Promise<T> {
  return j<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
}
export function put<T>(path: string, body?: unknown): Promise<T> {
  return j<T>(path, { method: "PUT", body: body === undefined ? undefined : JSON.stringify(body) });
}
export function patch<T>(path: string, body?: unknown): Promise<T> {
  return j<T>(path, { method: "PATCH", body: body === undefined ? undefined : JSON.stringify(body) });
}
export function get<T>(path: string): Promise<T> {
  return j<T>(path, { method: "GET" });
}
export function del<T>(path: string, body?: unknown): Promise<T> {
  return j<T>(path, { method: "DELETE", body: body === undefined ? undefined : JSON.stringify(body) });
}

// ── Types ───────────────────────────────────────────────────────

export interface StudentSummary {
  student: {
    id: number;
    name: string;
    studentId: string;
    parentPhone: string;
    classroomId: number | null;
    photoUrl: string | null;
    hasFaceEncoding: boolean;
    stream?: string | null;
    escalationPaused?: boolean;
    escalationPauseReason?: string | null;
    weeklyDigest?: boolean;
  };
  heatmap: Array<{ day: string; status: string; method: string; confidence: number | null }>;
  streaks: { current: number; longest: number };
  stats: { present: number; late: number; absent: number; marked: number; rate: number | null };
  confidenceTrend: Array<{ at: string; confidence: number; source: string }>;
  sms: Array<{ id: number; message: string; status: string; provider: string; sentAt: string }>;
  escalation: {
    id: number;
    tier: number;
    status: string;
    triggerDate: string;
    countsAtTrigger: Record<string, number>;
    parentReply: string | null;
    parentRepliedAt: string | null;
    totalEscalations: number;
  } | null;
  qr: { active: boolean; serial?: string; expiresAt?: string | null; version?: number; lastScanAt?: string | null; scans?: number };
  seat: { seatLabel: string; rowIdx: number; colIdx: number } | null;
}

// ── Phase 8: escalation workflow types ─────────────────────────

export interface EscalationCase {
  id: number;
  studentId: number;
  studentName: string;
  studentRef: string;
  parentPhone: string;
  classroomId: number | null;
  classroomName: string | null;
  grade: number | null;
  stream: string | null;
  escalationPaused: boolean;
  escalationPauseReason: string | null;
  weeklyDigest: boolean;
  tier: 1 | 2 | 3;
  triggerDate: string;
  daysOpen: number;
  countsAtTrigger: { absenceCount?: number; lateCount?: number; windowDays?: number; attendanceRate?: number };
  status: "active" | "resolved" | "suppressed";
  parentReply: string | null;
  parentRepliedAt: string | null;
  smsStatus: string | null;
  smsSentAt: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
}

export interface EscalationSummary {
  tier1: number;
  tier2: number;
  tier3: number;
  parentReplied: number;
  paused: number;
  resolvedThisWeek: number;
}

export interface EscalationRunResult {
  evaluated: number;
  tier1Fired: number;
  tier2Fired: number;
  tier3Fired: number;
  improvementSent: number;
  digestSent: number;
  skippedPaused: number;
  skippedCooldown: number;
  skippedReason?: string | null;
}

export interface ScanQualityDevice {
  deviceId: string;
  batches: number;
  frames: number;
  detected: number;
  committed: number;
  reviewQueued: number;
  skipped: number;
  overlapSuppressed: number;
  avgBrightness: number | null;
  lowLightShare: number | null;
  commitRate: number | null;
  lastBatchAt: string | null;
}

export interface ScanQualityReport {
  days: number;
  devices: ScanQualityDevice[];
  totalBatches: number;
}

export interface QrIssueRow {
  id: number;
  studentId: number;
  studentName: string | null;
  studentRef: string | null;
  classroomId: number | null;
  classroomName: string | null;
  version: number;
  serial: string;
  label: string;
  expiresAt: string | null;
  revoked: boolean;
  revokedAt: string | null;
  revokeReason: string | null;
  scans: number;
  lastScanAt: string | null;
  createdAt: string;
  state: "active" | "expired" | "revoked";
}

export interface QrIssueResult {
  studentId: number;
  name: string;
  token: string;
  serial: string;
  expiresAt: string | null;
  version: number;
}

/**
 * Extra terminal-scan fields (Phase 6 offline kiosk + geofence).
 * Field names mirror the server `scanInput` zod schema in
 * artifacts/api-server/src/routes/qr.ts — note the server field is
 * `accuracy` (GPS accuracy in meters).
 */
export interface QrScanExtras {
  /** Client idempotency key — one nonce = one outcome ever (replays are safe). */
  nonce?: string;
  /** ISO timestamp of the scan moment (offline spool replays count at door time). */
  scannedAt?: string;
  latitude?: number | null;
  longitude?: number | null;
  accuracy?: number | null;
}

/** One item of the offline spool flush body (`{ scans: [...] }`). */
export interface QrScanBatchItem extends QrScanExtras {
  token: string;
  terminalId?: string;
  classroomId?: number;
}

/** Per-scan outcome inside a batch response (`ok === httpCode < 400`). */
export interface QrScanBatchResultItem {
  nonce: string | null;
  ok: boolean;
  result: string | null;
  httpCode: number;
  message: string | null;
  studentName?: string | null;
  attendanceId?: number | null;
}

export interface QrScanBatchResponse {
  ok: boolean;
  accepted: number;
  total: number;
  rejected: number;
  results: QrScanBatchResultItem[];
}

export interface QrScanResponse {
  ok: boolean;
  result:
    | "valid"
    | "duplicate"
    | "expired"
    | "revoked"
    | "unknown-badge"
    | "stale-version"
    | "bad-signature"
    | "not-attendx-qr"
    | "malformed"
    | "student-gone"
    | "geofence-violation"
    | "too-old"
    | "clock-skew"
    | "server-error"
    | string;
  alreadyMarked?: boolean;
  /** True when the nonce was already processed — the original result is returned. */
  replayed?: boolean;
  /** Proxy-fraud AI score (0 = clean; > 0 = flagged for review). */
  fraudScore?: number;
  /** Anomaly kinds behind the fraud score. */
  fraudSignals?: string[];
  /** True when the scan was committed from the offline spool flush. */
  spooled?: boolean;
  student?: { id: number; name: string; studentId: string; classroomId: number | null };
  attendance?: { id: number; status: string; markedAt?: string; checkedOutAt?: string | null };
  message: string;
}

export interface QrScanLogRow {
  id: number;
  studentId: number | null;
  studentName: string | null;
  terminalId: string;
  result: string;
  status: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface QrStats {
  activeBadges: number;
  revokedBadges: number;
  validScansToday: number;
  anomaliesToday: number;
  studentsWithoutActiveBadge: number;
}

export interface ReviewRow {
  id: number;
  studentId: number | null;
  studentName: string | null;
  studentRef?: string | null;
  classroomId: number | null;
  classroomName: string | null;
  confidence: number;
  source: string;
  status: string;
  createdAt: string;
  expectedSeat?: string | null;
  hasFaceData?: boolean;
}

export interface ReviewCandidates {
  reviewId: number;
  expectedSeat: string | null;
  hasDescriptor: boolean;
  candidates: Array<{ studentId: number; name: string; studentRef: string; distance: number; confidence: number }>;
}

export interface NotificationFeed {
  items: Array<{
    id: string;
    severity: "critical" | "warning" | "info";
    category: "review" | "device" | "job" | "qr" | "system" | "gate";
    title: string;
    detail: string;
    at: string;
    link: string;
  }>;
  counts: { total: number; critical: number; warning: number; pendingReviews: number };
}

export interface Occupancy {
  count: number;
  checkedOut: number;
  capacity: number;
  people: Array<{
    studentId: number;
    studentName: string;
    classroomName: string | null;
    status: string;
    method: string;
    since: string;
  }>;
}

export interface SeatRow {
  id: number;
  seatLabel: string;
  rowIdx: number;
  colIdx: number;
  studentId: number | null;
  studentName: string | null;
  studentRef: string | null;
}

export interface HeatmapReport {
  days: string[];
  rows: Array<{
    studentId: number;
    studentName: string;
    classroomId: number | null;
    presentCount: number;
    lateCount: number;
    absentCount: number;
    markedDays: number;
    attendanceRate: number | null;
    avgConfidence: number | null;
    days: Record<string, { status: string; confidence: number | null; method: string }>;
  }>;
}

export interface ReportSummary {
  from: string;
  to: string;
  generatedAt: string;
  totals: { present: number; late: number; absent: number; marked: number };
  methodBreakdown: Record<string, number>;
  uniqueStudents: number;
  totalStudents: number;
  classrooms: Array<{
    classroomId: number | null;
    classroomName: string;
    present: number;
    late: number;
    absent: number;
    marked: number;
    rate: number;
    methods: Record<string, number>;
  }>;
  daily: Array<{ day: string; present: number; late: number; absent: number }>;
}

export interface AuditRow {
  id: number;
  actorAdminId: number | null;
  actorName: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface SearchResults {
  students: Array<{ id: number; name: string; studentId: string; classroomName: string | null }>;
  classrooms: Array<{ id: number; name: string; teacherName: string | null }>;
}

export interface BulkEnrollResult {
  created: number[];
  updated: number[];
  failed: Array<{ studentId: string; reason: string }>;
  qrIssued: number;
}

// ── Gate integrity (Phase 4) ────────────────────────────────────

export type GateVerdict = "ok" | "missed_detections" | "sensor_conflict";
export type GateSimulateMode = "missed_detections" | "sensor_conflict";

export interface GateIntegrityCurrent {
  gateId: string;
  windowStart: string;
  windowEnd: string;
  partialSecondsLeft: number;
  camera: number;
  ultrasonic: number;
  ir: number;
  verdict: GateVerdict;
  discrepancyPct: number;
  windowSeconds: number;
  withinGateHours: boolean;
  timezone: string;
  gateActiveFrom: string;
  gateActiveTo: string;
}

export interface GateWindowPoint {
  windowStart: string;
  windowEnd: string;
  camera: number;
  ultrasonic: number;
  ir: number;
  alerts: string[];
}

export interface GateWindowSeries {
  windowSeconds: number;
  discrepancyPct: number;
  series: GateWindowPoint[];
}

export interface GateAlertRow {
  id: number;
  gateId: string;
  windowStart: string;
  windowEnd: string;
  cameraCount: number;
  ultrasonicCount: number;
  irCount: number;
  alertType: GateSimulateMode;
  resolved: boolean;
  resolvedAt: string | null;
  resolveNote: string | null;
  simulated: boolean;
  createdAt: string;
}

export interface GateSensorEvent {
  id: number;
  sensor: "ultrasonic" | "ir_beam";
  occurredAt: string;
  simulated: boolean;
  piDeviceId: string | null;
}

export interface GateAlertDetail extends GateAlertRow {
  detail: Record<string, unknown>;
  sensorEvents: GateSensorEvent[];
}

export interface GateValidationResult {
  ran: boolean;
  windowsEvaluated: number;
  alertsCreated: Array<{ id: number; alertType: string; windowStart: string; simulated: boolean }>;
}


// ── Berhan Gate (Phase 11) ──────────────────────────────────────

export interface BerhanRecentCrossing {
  eventId: string;
  gateId: string;
  deviceId: string;
  direction: "entry" | "exit" | "unknown";
  verdict: "confirmed" | "suspect" | "tailgate" | "loiter" | "guard_override";
  confidence: number;
  sensorOrder: string;
  dwellMs: number;
  occurredAt: string;
  eventHash: string;
}

export interface BerhanSummary {
  windowHours: number;
  total: number;
  byVerdict: Record<string, number>;
  byDirection: Record<string, number>;
  recent: BerhanRecentCrossing[];
}

// ── System settings (attendance time rules + gate integrity) ────

export interface SystemSettingsExtended {
  confidenceThreshold: number;
  reviewRetentionDays: number;
  fanMode: "auto" | "on" | "off";
  entranceTime: string;
  lateCutoffTime: string;
  absenceCutoffTime: string;
  attendanceTimezone: string;
  gateDiscrepancyPct: number;
  gateWindowSeconds: number;
  gateActiveFrom: string;
  gateActiveTo: string;
  smsChannelMode: "sms" | "whatsapp" | "auto";
  smsMessagingServiceSid: string | null;
  smsFromNumber: string | null;
  smsDefaultCountry: string;
  /** AfroMessage Sender Name shown as FROM (null → default short code) */
  smsAfroSenderName: string | null;
  // ── Phase 8: escalation engine ──
  lateWarningThreshold: number;
  absenceWarningThreshold: number;
  absenceUrgentThreshold: number;
  rollingWindowDays: number;
  escalationCooldownDays: number;
  improvementStreakDays: number;
  weeklyDigestEnabled: boolean;
  weeklyDigestDay: number;
  // ── Phase 8: bulk scan accuracy ──
  bulkMinConsecutiveFrames: number;
  bulkOverlapIouLimit: number;
  updatedAt: string | null;
}

export interface SystemSettingsPatch {
  confidenceThreshold?: number;
  reviewRetentionDays?: number;
  entranceTime?: string;
  lateCutoffTime?: string;
  absenceCutoffTime?: string;
  attendanceTimezone?: string;
  gateDiscrepancyPct?: number;
  gateWindowSeconds?: number;
  gateActiveFrom?: string;
  gateActiveTo?: string;
  smsChannelMode?: "sms" | "whatsapp" | "auto";
  /** Twilio Messaging Service SID (MG…) — empty string clears */
  smsMessagingServiceSid?: string;
  /** E.164 sender — empty string clears */
  smsFromNumber?: string;
  smsDefaultCountry?: string;
  /** AfroMessage Sender Name (2-11 letters/digits) — empty string clears */
  smsAfroSenderName?: string;
  lateWarningThreshold?: number;
  absenceWarningThreshold?: number;
  absenceUrgentThreshold?: number;
  rollingWindowDays?: number;
  escalationCooldownDays?: number;
  improvementStreakDays?: number;
  weeklyDigestEnabled?: boolean;
  weeklyDigestDay?: number;
  bulkMinConsecutiveFrames?: number;
  bulkOverlapIouLimit?: number;
}

// ── Absence Risk Radar (Phase 5) ─────────────────────────────────

export type RiskLevel = "low" | "watch" | "elevated" | "critical";

export interface StudentRisk {
  studentId: number;
  name: string;
  studentCode: string;
  classroomId: number | null;
  classroomName: string | null;
  score: number;
  level: RiskLevel;
  windowDays: number;
  schoolDays: number;
  absentDays: number;
  lateDays: number;
  absenceRate: number;
  lateRate: number;
  consecutiveAbsences: number;
  trend: number;
  lastPresentAt: string | null;
  reasons: string[];
}

export interface AbsenceRiskSummary {
  windowDays: number;
  levelCounts: Record<RiskLevel, number>;
  top: StudentRisk[];
}

// ── SMS Delivery Health (Phase 5) ─────────────────────────────

export interface SmsConfigStatus {
  /** Phase 6.4: the gateway that actually carries outbound SMS. */
  provider?: "textbee" | "afromessage" | "twilio" | "simulation";
  twilioEnabled: boolean;
  /** Phase 6.3: AfroMessage (Ethiopia-native) gateway facts — additive. */
  afro?: AfroMessageStatus;
  afroEnabled?: boolean;
  /** Phase 6.4: TextBee (Android-SIM gateway) facts — additive. */
  textbee?: TextbeeStatus;
  textbeeEnabled?: boolean;
  channelMode: "sms" | "whatsapp" | "auto";
  hasMessagingService: boolean;
  hasFromNumber: boolean;
  messagingServiceSid: string | null;
  fromNumber: string | null;
  /** T4: true only when TWILIO_WHATSAPP_FROM is configured (WhatsApp is opt-in). */
  whatsappOptIn?: boolean;
  /** T4: carrier account facts (trial detection) — additive, may be absent on older API. */
  carrier?: TwilioCarrierStatus;
}

/** T4: live account facts from Twilio (`GET /Accounts/{sid}.json`, 5-min server cache). */
export interface TwilioCarrierStatus {
  /** "trial" | "paid" — null when Twilio couldn't be reached */
  accountType: "trial" | "paid" | null;
  /** true ONLY when Twilio confirms a trial account */
  trial: boolean;
  /** Whether a Messaging Service SID is configured for sending */
  messagingServiceConfigured: boolean;
  fromNumber: string | null;
}

/** Phase 6.3: AfroMessage (afromessage.com) gateway facts — additive, may be absent on older API. */
export interface AfroMessageStatus {
  enabled: boolean;
  /** Masked identifier ID (system short-code) decoded from the token JWT */
  identifierId: string | null;
  /** Custom Sender Name shown as FROM to parents (null → default short code) */
  senderName: string | null;
  /** True when PUBLIC_BASE_URL is set, so DLR callbacks can upgrade statuses */
  callbackConfigured: boolean;
}

/** Phase 6.4: TextBee (textbee.dev) Android-SIM gateway facts — additive. */
export interface TextbeeStatus {
  enabled: boolean;
  webhookUrl: string | null;
  webhookSecretConfigured: boolean;
}

export interface TextbeeDiagnostics {
  enabled: boolean;
  error: string | null;
  device: {
    id: string | null;
    name: string | null;
    model: string | null;
    enabled: boolean | null;
    lastHeartbeat: string | null;
    heartbeatAgeSeconds: number | null;
    batteryPct: number | null;
    batteryCharging: boolean | null;
    networkType: string | null;
    sentCount: number | null;
    sims: Array<{ subscriptionId: number | null; carrier: string | null; serviceState: string | null }>;
  } | null;
  webhook: {
    url: string | null;
    secretConfigured: boolean;
    registration: string | null;
  };
}

export interface SmsDiagnostics {
  checkedAt: string;
  /** Phase 6.3: which gateway actually carries outbound SMS. */
  provider?: string;
  twilio: {
    enabled: boolean;
    error: string | null;
    accountStatus: string | null;
    balance: string | null;
    currency: string | null;
  };
  /** Phase 6.3: AfroMessage gateway facts — additive, may be absent on older API. */
  afro?: AfroMessageStatus;
  /** Phase 6.4: TextBee gateway facts — additive, may be absent on older API. */
  textbee?: TextbeeDiagnostics;
  sender: {
    messagingServiceSid: string | null;
    messagingServiceName: string | null;
    fromNumber: string | null;
    channelMode: string;
    defaultCountry: string;
    numberInServicePool: boolean | null;
    alphaSender: string | null;
  };
  numbers: Array<{ phone: string; friendlyName: string; sms: boolean }>;
  messagingServices: Array<{ sid: string; friendlyName: string; usecase: string | null; poolSize: number }>;
  destinations: Array<{ prefix: string; country: string; reachable: boolean; pricePerSms: string | null; parents: number }>;
  recommendations: Array<{ severity: "critical" | "warning" | "info"; title: string; detail: string }>;
  /** Phase 6: sends still awaiting a carrier verdict (additive, may be absent on older API). */
  pendingDelivery?: number;
  /** T4: carrier account facts (trial detection) — additive, may be absent on older API. */
  carrier?: TwilioCarrierStatus;
}

/** POST /sms/reconcile — summary of an on-demand "check with carrier now" sweep. */
export interface SmsReconcileSummary {
  /** rows that still needed a verdict and were fetched */
  checked: number;
  /** rows whose status changed */
  upgraded: number;
  /** new status → count of upgrades */
  byStatus: Record<string, number>;
  /** Twilio fetch failures during the sweep */
  errors: number;
  /** upgrades that were 21612 geo-blocks */
  geoBlocked: number;
}

/** GET /sms-logs/health — cheap local delivery stats powering the SMS Health card. */
export interface SmsDeliveryHealth {
  pendingDelivery: number;
  byStatus: Record<string, number>;
}

export interface SmsTestSendResult {
  ok: boolean;
  /** Phase 6.4: which gateway carried this test send. */
  provider?: "textbee" | "afromessage" | "twilio" | "simulation";
  normalizedTo: string;
  sender: {
    via: "textbee" | "messaging-service" | "from-number" | "afromessage" | "simulation";
    messagingServiceSid: string | null;
    fromNumber: string | null;
    /** AfroMessage sender facts — additive */
    afroSenderName?: string | null;
    identifierId?: string | null;
    /** TextBee device facts — additive */
    device?: { id: string; name: string | null; model: string | null; enabled: boolean } | null;
  };
  attempts: Array<{ channel: string; ok: boolean; error: { message: string; code: string | null; fix: string | null } | null }>;
  error: { message: string; code: string | null; fix: string | null } | null;
}

// ── Fraud Radar (Phase 6 proxy-fraud signals) ────────────────────

export type FraudSignalKind =
  | "impossible_travel"
  | "burst_scan"
  | "badge_sharing"
  | "proxy_farm"
  | "geofence_violation";
export type FraudSignalSeverity = "low" | "medium" | "high" | "critical";
export type FraudSignalStatus = "open" | "acknowledged" | "resolved" | "dismissed";

/**
 * One row of GET /fraud-signals — mirrors `serializeSignal` in
 * artifacts/api-server/src/routes/fraud.ts (spread SignalRow + ISO dates).
 */
export interface FraudSignal {
  id: number;
  kind: string;
  severity: string;
  /** 0-100 confidence from the inline fraud engine. */
  score: number;
  studentId: number | null;
  studentName: string | null;
  terminalId: string | null;
  gateId: string | null;
  primaryScanId: number | null;
  relatedScanIds: number[];
  detail: string | null;
  /** Structured evidence JSON string: speedKmh, distanceKm, count, windowSec… */
  evidence: string | null;
  status: string;
  dedupeKey: string | null;
  resolvedByAdminId: number | null;
  resolvedAt: string | null;
  resolveNote: string | null;
  createdAt: string;
}

/** GET /fraud-signals/summary — radar header tiles. */
export interface FraudSummary {
  byStatus: Record<FraudSignalStatus, number>;
  byKind: Record<string, number>;
  openCritical: number;
}

/** One row of GET /gates — mirrors `serializeGate` in routes/gates.ts. */
export interface GateRecord {
  gateId: string;
  name: string;
  /** null = geofence disabled for this gate */
  latitude: number | null;
  longitude: number | null;
  geofenceRadiusM: number;
  terminalIds: string[];
  createdAt: string;
  updatedAt: string;
}

/** PUT /gates/:gateId body (zod `gateInput`); null lat/lng clears the geofence. */
export interface GateUpsertInput {
  name: string;
  latitude?: number | null;
  longitude?: number | null;
  geofenceRadiusM?: number;
  terminalIds?: string[];
}

// ── Campus command center (dashboard) ────────────────────────────

/** One GET /dashboard/command-center snapshot — the whole command wall. */
export interface CommandCenterSnapshot {
  stats: {
    totalStudents: number;
    totalClassrooms: number;
    presentToday: number;
    absentToday: number;
    lateToday: number;
    attendanceRate: number;
    smsSentToday: number;
  };
  occupancy: { inside: number; checkedOut: number };
  arrivals: Array<{ hour: string; present: number; late: number }>;
  devices: {
    total: number;
    online: number;
    phones: number;
    phonesOnline: number;
    pi: number;
    degraded: number;
  };
  reviewsPending: number;
  sms: { sentToday: number; failedToday: number; queued: number };
  classrooms: Array<{
    classroomId: number;
    classroomName: string;
    totalStudents: number;
    presentCount: number;
    absentCount: number;
    lateCount: number;
    attendanceRate: number;
  }>;
  lastAbsentMark: string | null;
  timezone: string;
  serverTime: string;
}

// ── Camera network devices (Phase 7) ─────────────────────────────
/**
 * One row of GET /devices — mirrors the camera-device serializer.
 * `online` = heartbeat ≤30s; status: discovered/connected/running_task/degraded/offline;
 * healthStatus: ok/obstructed/frozen/unknown; thumbnail = JPEG data URL or null.
 */
export interface GateDeviceRow {
  id: string;
  name: string;
  deviceType: "pi" | "phone";
  mode: "face" | "qr";
  status: string;
  online: boolean;
  healthStatus: string;
  assignedGateId: string | null;
  gateName: string | null;
  resolution: string | null;
  fps: number | null;
  batteryLevel: number | null;
  connection: string | null;
  dataSaver: boolean;
  targetQuality: string | null;
  cpuTempC: number | null;
  queueDepth: number;
  fanState: string;
  uptimeSeconds: number | null;
  thumbnail: string | null;
  thumbnailAt: string | null;
  lastSeenAt: string | null;
  paired: boolean;
}

/** One row of GET /devices/uptime?days=N — per-day online seconds from heartbeats. */
export interface DeviceUptimeReport {
  deviceId: string;
  deviceName: string;
  deviceType: string;
  assignedGateId: string | null;
  days: Array<{ day: string; onlineSeconds: number; heartbeats: number }>;
  onlinePct: number;
}

/** Pairing credential — the raw token is shown ONCE and expires in 15 minutes. */
export interface DevicePairing {
  deviceId: string;
  token: string;
  expiresAt: string;
  gateId: string | null;
}

// ── Endpoint wrappers ───────────────────────────────────────────

/**
 * Offline kiosk spool flush — POST /qr/scan/batch with `{ scans: [...] }`
 * (server zod: `batchInput = z.object({ scans: z.array(scanInput).min(1).max(200) })`).
 * Per-item outcomes arrive in `results[]` with `ok === httpCode < 400`.
 */
export function qrScanBatch(items: QrScanBatchItem[]): Promise<QrScanBatchResponse> {
  return post<QrScanBatchResponse>("/qr/scan/batch", { scans: items });
}

// ── Phase 10: school calendar ────────────────────────────────────────

export interface SchoolCalendarResponse {
  operatingDays: {
    sunday: boolean; monday: boolean; tuesday: boolean; wednesday: boolean;
    thursday: boolean; friday: boolean; saturday: boolean | "conditional";
  };
  timezone: string;
  holidays: Array<{ date: string; label: string }>;
  saturdayClassroomIds: number[];
}

export interface SaturdayAttendanceResponse {
  saturdays: string[];
  classrooms: Array<{
    classroomId: number;
    classroomName: string;
    grade: number | null;
    section: string | null;
    stream: string | null;
    present: number;
    late: number;
    absent: number;
    marked: number;
    attendanceRate: number | null;
    avgConfidence: number | null;
  }>;
  totals: { present: number; late: number; absent: number; attendanceRate: number | null; weeksCovered: number };
}

export const api = {
  studentSummary: (id: number) => get<StudentSummary>(`/students/${id}/summary`),
  bulkEnroll: (rows: unknown, issueQr: boolean) =>
    post<BulkEnrollResult>("/students/bulk", { rows, issueQr }),
  checkOut: (studentId: number) => post<{ ok: boolean }>("/students/check-out", { studentId }),

  occupancy: () => get<Occupancy>("/dashboard/occupancy"),
  trend: (range: "today" | "week" | "month") =>
    get<Array<{ date: string; present: number; absent: number; late: number }>>(`/dashboard/attendance-trend?range=${range}`),
  commandCenter: () => get<CommandCenterSnapshot>("/dashboard/command-center"),
  scanMetrics: () => get<import("@/lib/scan/metrics").ScanMetricsResponse>("/scan-metrics"),
  // Phase 10 — school calendar + Saturday report
  schoolCalendar: () => get<SchoolCalendarResponse>("/calendar"),
  addHoliday: (date: string, label: string) => post<{ ok: true }>("/calendar/holidays", { date, label }),
  removeHoliday: (date: string) => del<{ ok: true }>(`/calendar/holidays/${date}`),
  saturdayAttendance: (weeks = 8) => get<SaturdayAttendanceResponse>(`/reports/saturday-attendance?weeks=${weeks}`),
  setClassroomSaturday: (id: number, hasSaturdayClass: boolean) => patch<{ id: number }>(`/classrooms/${id}`, { hasSaturdayClass }),

  seats: (classroomId: number) => get<SeatRow[]>(`/classrooms/${classroomId}/seats`),
  saveSeats: (classroomId: number, seats: Array<{ seatLabel: string; rowIdx: number; colIdx: number; studentId: number | null }>) =>
    put<SeatRow[]>(`/classrooms/${classroomId}/seats`, { seats }),

  qrIssue: (studentIds: number[], expiresInDays: number | null, label: string = "id-card") =>
    post<{ issued: QrIssueResult[]; skipped: Array<{ studentId: number; reason: string }> }>("/qr/issue", { studentIds, expiresInDays, label }),
  qrIssueAll: (classroomId: number, expiresInDays: number | null) =>
    post<{ issued: QrIssueResult[]; skipped: Array<{ studentId: number; reason: string }> }>(`/qr/classrooms/${classroomId}/issue-all`, { expiresInDays }),
  qrRotate: (studentId: number) =>
    post<QrIssueResult>(`/qr/students/${studentId}/rotate`, {}),
  qrRevoke: (issueId: number, reason?: string) =>
    post<{ ok: boolean }>(`/qr/issues/${issueId}/revoke`, { reason: reason ?? "revoked-by-admin" }),
  qrIssues: (params?: { studentId?: number; classroomId?: number }) => {
    const q = new URLSearchParams();
    if (params?.studentId) q.set("studentId", String(params.studentId));
    if (params?.classroomId) q.set("classroomId", String(params.classroomId));
    const qs = q.toString();
    return get<QrIssueRow[]>(`/qr/issues${qs ? `?${qs}` : ""}`);
  },
  qrScanLogs: (limit = 60) => get<QrScanLogRow[]>(`/qr/scan-logs?limit=${limit}`),
  qrStats: () => get<QrStats>("/qr/stats"),
  qrScan: (token: string, terminalId: string, classroomId?: number, extra?: QrScanExtras) =>
    post<QrScanResponse>("/qr/scan", { token, terminalId, classroomId, ...extra }),
  /** Offline kiosk spool flush (same endpoint as the standalone qrScanBatch). */
  qrScanBatch: (items: QrScanBatchItem[]) => qrScanBatch(items),
  qrTerminalStats: (terminalId: string) => get<{ valid: number; duplicate: number; anomalies: number }>(`/qr/terminal-stats?terminalId=${encodeURIComponent(terminalId)}`),

  reviews: () => get<ReviewRow[]>("/reviews"),
  reviewCandidates: (id: number) => get<ReviewCandidates>(`/reviews/${id}/candidates`),
  reviewDecision: (id: number, decision: "approve" | "reject" | "reassign", studentId?: number | null, note?: string | null) =>
    post<{ review: ReviewRow; attendance: Record<string, unknown> | null }>(`/reviews/${id}/decision`, { decision, studentId: studentId ?? null, note: note ?? null }),

  notifications: () => get<NotificationFeed>("/notifications"),

  heatmapReport: (classroomId: number | null, days = 42) =>
    get<HeatmapReport>(`/reports/heatmap?days=${days}${classroomId ? `&classroomId=${classroomId}` : ""}`),
  reportSummary: (from: string, to: string) =>
    get<ReportSummary>(`/reports/summary?from=${from}&to=${to}`),

  auditLogs: (limit = 150) => get<AuditRow[]>(`/audit-logs?limit=${limit}`),
  search: (q: string) => get<SearchResults>(`/search?q=${encodeURIComponent(q)}`),

  smsTemplates: () =>
    get<{
      present: string; late: string; absent: string;
      escalation_t1: string; escalation_t2: string; escalation_t3: string;
      improvement: string; weekly_digest: string;
    }>("/sms-templates"),
  saveSmsTemplates: (templates: {
    present?: string; late?: string; absent?: string;
    escalation_t1?: string; escalation_t2?: string; escalation_t3?: string;
    improvement?: string; weekly_digest?: string;
  }) =>
    put<{
      present: string; late: string; absent: string;
      escalation_t1: string; escalation_t2: string; escalation_t3: string;
      improvement: string; weekly_digest: string;
    }>("/sms-templates", templates),

  // ── Phase 8: escalation workflow ──
  escalations: (params?: { tier?: number; status?: string; sort?: string }) => {
    const q = new URLSearchParams();
    if (params?.tier) q.set("tier", String(params.tier));
    if (params?.status) q.set("status", params.status);
    if (params?.sort) q.set("sort", params.sort);
    const qs = q.toString();
    return get<EscalationCase[]>(`/escalations${qs ? `?${qs}` : ""}`);
  },
  escalationSummary: () => get<EscalationSummary>("/escalations/summary"),
  resolveEscalation: (id: number, note?: string) =>
    post<{ ok: boolean; id: number; status: string }>(`/escalations/${id}/resolve`, { note: note?.trim() || undefined }),
  runEscalationSweep: (force = false) =>
    post<EscalationRunResult>("/escalations/run", { force }),
  pauseStudentEscalation: (studentId: number, reason: string) =>
    post<{ ok: boolean; studentId: number; escalationPaused: boolean }>(`/students/${studentId}/escalation-pause`, { reason }),
  resumeStudentEscalation: (studentId: number) =>
    post<{ ok: boolean; studentId: number; escalationPaused: boolean }>(`/students/${studentId}/escalation-resume`, {}),

  // ── Phase 8: bulk scan quality report ──
  scanQuality: (days = 14) => get<ScanQualityReport>(`/reports/scan-quality?days=${days}`),

  absentSweep: () => post<{ markedAbsent: number; smsQueued: number }>("/attendance/absent-sweep"),

  // Gate integrity
  gateCurrent: () => get<GateIntegrityCurrent>("/gate/integrity/current"),
  gateWindows: (minutes = 60) => get<GateWindowSeries>(`/gate/integrity/windows?minutes=${minutes}`),
  gateAlerts: (resolved?: boolean) =>
    get<GateAlertRow[]>(`/gate/integrity/alerts${resolved === undefined ? "" : `?resolved=${resolved}`}`),
  gateAlertDetail: (id: number) => get<GateAlertDetail>(`/gate/integrity/alerts/${id}`),
  gateResolveAlert: (id: number, note?: string) =>
    post<{ ok: boolean }>(`/gate/integrity/alerts/${id}/resolve`, { note: note?.trim() || undefined }),
  gateRunValidation: () => post<GateValidationResult>("/gate/integrity/run", {}),
  berhanSummary: () => get<BerhanSummary>("/gate/berhan/summary"),

  // System settings (attendance time rules + gate integrity)
  systemSettings: () => get<SystemSettingsExtended>("/system/settings"),
  updateSystemSettings: (changes: SystemSettingsPatch) => patch<SystemSettingsExtended>("/system/settings", changes),

  // ── Absence Risk Radar ──
  absenceRisk: (params?: { classroomId?: number; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.classroomId) q.set("classroomId", String(params.classroomId));
    if (params?.limit) q.set("limit", String(params.limit));
    const qs = q.toString();
    return get<AbsenceRiskSummary>(`/analytics/absence-risk${qs ? `?${qs}` : ""}`);
  },

  // ── SMS Delivery Health ──
  smsConfigStatus: () => get<SmsConfigStatus>("/sms/config-status"),
  smsDiagnostics: () => get<SmsDiagnostics>("/sms/diagnostics"),
  /** Phase 6: lightweight delivery stats (no Twilio calls) — same auth as the sms-logs list. */
  smsHealth: () => get<SmsDeliveryHealth>("/sms-logs/health"),
  smsTestSend: (to: string, body?: string, channel?: "sms" | "whatsapp") =>
    post<SmsTestSendResult>("/sms/test-send", { to, body, channel }),
  /** T4: on-demand "check with carrier now" — upgrades queued/sent rows via Twilio. */
  smsReconcile: () => post<SmsReconcileSummary>("/sms/reconcile"),

  // ── Fraud Radar (proxy-fraud signals) ──
  listFraudSignals: (params?: {
    status?: FraudSignalStatus;
    kind?: string;
    severity?: FraudSignalSeverity;
    studentId?: number;
    limit?: number;
    offset?: number;
  }) => {
    const q = new URLSearchParams();
    if (params?.status) q.set("status", params.status);
    if (params?.kind) q.set("kind", params.kind);
    if (params?.severity) q.set("severity", params.severity);
    if (params?.studentId) q.set("studentId", String(params.studentId));
    if (params?.limit) q.set("limit", String(params.limit));
    if (params?.offset) q.set("offset", String(params.offset));
    const qs = q.toString();
    return get<FraudSignal[]>(`/fraud-signals${qs ? `?${qs}` : ""}`);
  },
  fraudSummary: () => get<FraudSummary>("/fraud-signals/summary"),
  /** Triage decision — mirrors POST /reviews/:id/decision conventions. */
  decideFraudSignal: (
    id: number,
    body: { status: "acknowledged" | "resolved" | "dismissed"; note?: string },
  ) => post<FraudSignal>(`/fraud-signals/${id}/decide`, body),

  // ── Gates & Geofence (geofenced QR registry) ──
  listGates: () => get<GateRecord[]>("/gates"),
  upsertGate: (gateId: string, body: GateUpsertInput) =>
    put<GateRecord>(`/gates/${encodeURIComponent(gateId)}`, body),
  deleteGate: (gateId: string) => del<{ ok: boolean }>(`/gates/${encodeURIComponent(gateId)}`),

  // ── Camera network devices (Phase 7) ──
  devices: () => get<GateDeviceRow[]>("/devices"),
  pairDevice: (body: { name: string; deviceType?: "pi" | "phone"; gateId?: string; mode?: "face" | "qr" }) =>
    post<DevicePairing>("/devices/pair", body),
  /** Re-pair an existing device — revokes the old session and issues a fresh token. */
  repairDevice: (id: string, body: { name: string; deviceType?: "pi" | "phone"; gateId?: string | null; mode?: "face" | "qr" }) =>
    post<DevicePairing>(`/devices/${encodeURIComponent(id)}/pair`, {
      name: body.name,
      deviceType: body.deviceType,
      // null must never travel in the JSON body — the server reads an absent
      // field as "keep the current gate" and an empty string as "unassign".
      gateId: body.gateId === null ? undefined : body.gateId,
      mode: body.mode,
    }),
  /** Live command over SSE + mailbox — delivered on the device's next tick. */
  deviceCommand: (
    id: string,
    command: "switch_mode" | "request_snapshot" | "disconnect" | "flashlight_toggle" | "set_quality" | "set_data_saver",
    value?: string | number | boolean | null,
  ) =>
    post<{ ok: boolean; command: string; value: unknown }>(
      `/devices/${encodeURIComponent(id)}/command`,
      { command, value: value ?? null },
    ),
  /** Revoke the device session entirely (the device must re-pair to return). */
  disconnectDevice: (id: string) =>
    post<{ ok: boolean; revoked: boolean }>(`/devices/${encodeURIComponent(id)}/disconnect`, {}),
  deviceUptime: (days = 7) => get<DeviceUptimeReport[]>(`/devices/uptime?days=${days}`),
};
