import { db, smsLogsTable, type SmsLog } from "@workspace/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { sendSms, SmsDeliveryError } from "./sms";
import { logger } from "./logger";

/**
 * SMS retry engine — re-sends failed log rows through the ACTIVE provider.
 *
 * Design (honest-history model):
 *  - A retry NEVER rewrites the original failed row. It creates a NEW
 *    sms_logs row with retry_of_id pointing at the original, so the failure
 *    history stays intact and the new attempt runs its own honest lifecycle
 *    (queued → sent/delivered/failed via the webhook + reconcile sweep).
 *  - "Retry failed" (bulk) skips rows that already have a newer attempt
 *    (NOT EXISTS on retry_of_id) so parents never get duplicate spam when
 *    the button is hit twice.
 *  - An in-process in-flight guard makes double-clicks a no-op.
 */

/** Only these statuses may be retried — in-flight or finished messages must not. */
export const RETRYABLE_STATUSES = ["failed", "undelivered"] as const;

/** Hard cap for one bulk retry call — keeps the endpoint well inside
 *  serverless timeouts (each send is a ≤12s gateway call, concurrency 8). */
export const RETRY_ALL_MAX = 40;

export interface SmsRetryOutcome {
  /** id of the NEW attempt row (null when no row could be written) */
  retryLogId: number | null;
  /** status the new attempt row was created with (queued/sent/failed/simulated) */
  status: string | null;
  /** human-readable failure, when the attempt did not reach the gateway */
  error: string | null;
}

export interface SmsRetryAllResult {
  /** rows a retry was attempted for */
  attempted: number;
  /** attempts the gateway accepted (row created as queued/sent) */
  accepted: number;
  /** attempts that failed before the gateway accepted (row created as failed) */
  failed: number;
  /** rows skipped (concurrent retry in flight) */
  skipped: number;
  results: Array<{ originalLogId: number } & SmsRetryOutcome>;
}

// ── in-process double-click guard ──────────────────────────────────────
const inFlight = new Map<number, number>();
const IN_FLIGHT_TTL_MS = 30_000;

function notRetryableError(row: SmsLog): SmsDeliveryError {
  return new SmsDeliveryError(
    `Log #${row.id} is "${row.status}" — only failed/undelivered messages can be retried.`,
    { provider: "retry", code: "retry-not-retryable" },
  );
}

/** Core attempt: re-send a fetched row. Does NOT re-check status/guards. */
async function attemptRetry(row: SmsLog): Promise<SmsRetryOutcome> {
  try {
    const result = await sendSms({
      studentId: row.studentId,
      parentPhone: row.parentPhone,
      message: row.message,
      retryOfId: row.id,
    });
    logger.info(
      { originalLogId: row.id, retryLogId: result.logId, status: result.initialStatus, provider: result.provider },
      "SMS retry accepted by gateway",
    );
    return { retryLogId: result.logId, status: result.initialStatus, error: null };
  } catch (err) {
    if (err instanceof SmsDeliveryError) {
      logger.warn({ originalLogId: row.id, retryLogId: err.logId, err: err.message }, "SMS retry failed");
      // A failed attempt row was persisted (err.logId) — surface it so the
      // UI can jump to it; status "failed" when the row exists.
      return { retryLogId: err.logId ?? null, status: err.logId != null ? "failed" : null, error: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ originalLogId: row.id, err: message }, "SMS retry crashed");
    return { retryLogId: null, status: null, error: message };
  }
}

/**
 * Retry ONE sms_logs row (double-click guarded, status-validated).
 * Throws SmsDeliveryError with codes:
 *   retry-not-found       — no such row
 *   retry-not-retryable   — row is queued/sent/delivered/canceled/simulated
 *   retry-in-flight       — a retry for this row started <30s ago
 */
export async function retrySmsLogRow(logId: number): Promise<SmsRetryOutcome> {
  const now = Date.now();
  const startedAt = inFlight.get(logId);
  if (startedAt && now - startedAt < IN_FLIGHT_TTL_MS) {
    throw new SmsDeliveryError("A retry for this message is already in flight — give it a few seconds.", {
      provider: "retry",
      code: "retry-in-flight",
    });
  }
  inFlight.set(logId, now);
  try {
    const [row] = await db.select().from(smsLogsTable).where(eq(smsLogsTable.id, logId)).limit(1);
    if (!row) {
      throw new SmsDeliveryError(`SMS log #${logId} not found.`, { provider: "retry", code: "retry-not-found" });
    }
    if (!(RETRYABLE_STATUSES as readonly string[]).includes(row.status)) {
      throw notRetryableError(row);
    }
    return await attemptRetry(row);
  } finally {
    inFlight.delete(logId);
  }
}

/**
 * Retry every failed/undelivered row that has NO newer retry attempt yet,
 * newest failures first, bounded concurrency. Rows the admin already
 * retried (their message may already be on a parent's phone) are skipped
 * automatically by the retry_of_id lineage.
 */
export async function retryFailedSmsRows(max = RETRY_ALL_MAX): Promise<SmsRetryAllResult> {
  const cap = Math.max(1, Math.min(max, RETRY_ALL_MAX));
  const rows = await db
    .select()
    .from(smsLogsTable)
    .where(and(
      inArray(smsLogsTable.status, [...RETRYABLE_STATUSES]),
      // Skip rows that already have a newer retry attempt — no duplicates.
      sql`NOT EXISTS (SELECT 1 FROM sms_logs r2 WHERE r2.retry_of_id = ${smsLogsTable.id})`,
    ))
    .orderBy(desc(smsLogsTable.sentAt))
    .limit(cap);

  const result: SmsRetryAllResult = { attempted: 0, accepted: 0, failed: 0, skipped: 0, results: [] };
  if (!rows.length) return result;

  // Bounded concurrency: waves of 8 gateway calls.
  const CONCURRENCY = 8;
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const wave = rows.slice(i, i + CONCURRENCY);
    const outcomes = await Promise.all(wave.map(async (row) => {
      const now = Date.now();
      const startedAt = inFlight.get(row.id);
      if (startedAt && now - startedAt < IN_FLIGHT_TTL_MS) return null; // skip, already retrying
      inFlight.set(row.id, now);
      try {
        return { originalLogId: row.id, ...(await attemptRetry(row)) };
      } finally {
        inFlight.delete(row.id);
      }
    }));
    for (const outcome of outcomes) {
      if (!outcome) {
        result.skipped += 1;
        continue;
      }
      result.attempted += 1;
      if (outcome.error == null && outcome.status != null && outcome.status !== "failed") {
        result.accepted += 1;
      } else {
        result.failed += 1;
      }
      result.results.push(outcome);
    }
  }
  logger.info(
    { attempted: result.attempted, accepted: result.accepted, failed: result.failed, skipped: result.skipped },
    "Bulk SMS retry finished",
  );
  return result;
}

/** How many failed/undelivered rows are waiting for a first retry (UI badge). */
export async function retryableFailedCount(): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .where(and(
      inArray(smsLogsTable.status, [...RETRYABLE_STATUSES]),
      sql`NOT EXISTS (SELECT 1 FROM sms_logs r2 WHERE r2.retry_of_id = ${smsLogsTable.id})`,
    ));
  return Number(row?.total ?? 0);
}

// ── Recovery engine: stuck-queue rescue + cancellation ────────────────
// A row stuck in `queued` means the gateway accepted the message but no
// verdict ever arrived (phone offline, webhook lost, plan limit, crash).
// Those messages are LOST unless someone acts — the rescue path re-sends
// them through the normal retry lineage so the honest history is kept.

/** Rows queued for longer than this without a status upgrade are "stuck". */
export const STUCK_QUEUED_MINUTES = 10;

function stuckQueuedWhere() {
  return and(
    eq(smsLogsTable.status, "queued"),
    sql`${smsLogsTable.sentAt} < now() - (${STUCK_QUEUED_MINUTES} * INTERVAL '1 minute')`,
    sql`NOT EXISTS (SELECT 1 FROM sms_logs r2 WHERE r2.retry_of_id = ${smsLogsTable.id})`,
  );
}

/** Count of stuck-queued rows (no newer attempt) — recovery badge. */
export async function stuckQueuedCount(): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)` })
    .from(smsLogsTable)
    .where(stuckQueuedWhere());
  return Number(row?.total ?? 0);
}

export interface StuckRescueResult {
  rescued: number;
  accepted: number;
  failed: number;
  results: Array<{ originalLogId: number } & SmsRetryOutcome>;
}

/**
 * Rescue every stuck-queued row: reclassify the original as `failed`
 * ("rescued: stuck queued >N min"), then re-send it through attemptRetry
 * so the new attempt gets its own honest lifecycle. Rows that already have
 * a newer attempt are skipped (no duplicate spam). Cap keeps serverless
 * timeouts safe — same wave concurrency as retryFailedSmsRows.
 */
export async function rescueStuckQueuedRows(max = RETRY_ALL_MAX): Promise<StuckRescueResult> {
  const cap = Math.max(1, Math.min(max, RETRY_ALL_MAX));
  const rows = await db
    .select()
    .from(smsLogsTable)
    .where(stuckQueuedWhere())
    .orderBy(smsLogsTable.sentAt) // oldest stuck first — the most lost ones
    .limit(cap);

  const result: StuckRescueResult = { rescued: 0, accepted: 0, failed: 0, results: [] };
  if (!rows.length) return result;

  const CONCURRENCY = 8;
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const wave = rows.slice(i, i + CONCURRENCY);
    const outcomes = await Promise.all(wave.map(async (row) => {
      // Reclassify the original BEFORE re-sending: the retry guard only
      // accepts failed/undelivered rows, and the honest history keeps the
      // reason ("rescued") attached to the stuck row.
      await db
        .update(smsLogsTable)
        .set({
          status: "failed",
          errorMessage: `Rescued: stuck in queued for >${STUCK_QUEUED_MINUTES} min with no gateway verdict — superseded by a fresh attempt.`,
          errorCode: "stuck-queued",
          statusUpdatedAt: new Date(),
        })
        .where(eq(smsLogsTable.id, row.id));
      try {
        return { originalLogId: row.id, ...(await attemptRetry(row)) };
      } catch (err) {
        return { originalLogId: row.id, retryLogId: null, status: null, error: err instanceof Error ? err.message : String(err) };
      }
    }));
    for (const outcome of outcomes) {
      result.rescued += 1;
      if (outcome.error == null && outcome.status != null && outcome.status !== "failed") {
        result.accepted += 1;
      } else {
        result.failed += 1;
      }
      result.results.push(outcome);
    }
  }
  logger.info(
    { rescued: result.rescued, accepted: result.accepted, failed: result.failed },
    "Stuck-queue rescue finished",
  );
  return result;
}

/**
 * Cancel a single stuck-queued row (admin says "this message must NOT go
 * out again"). Only queued rows may be canceled — failed/sent/delivered
 * rows are history. Status `canceled` is excluded from retryable sets, so
 * a canceled row never comes back as spam.
 */
export async function cancelQueuedRow(logId: number): Promise<void> {
  const [row] = await db.select().from(smsLogsTable).where(eq(smsLogsTable.id, logId)).limit(1);
  if (!row) {
    throw new SmsDeliveryError(`SMS log #${logId} not found.`, { provider: "retry", code: "retry-not-found" });
  }
  if (row.status !== "queued") {
    throw new SmsDeliveryError(
      `Log #${logId} is "${row.status}" — only queued messages can be canceled.`,
      { provider: "retry", code: "retry-not-retryable" },
    );
  }
  await db
    .update(smsLogsTable)
    .set({
      status: "canceled",
      errorMessage: "Canceled by an operator from the Recovery Center before the gateway reported a verdict.",
      statusUpdatedAt: new Date(),
    })
    .where(eq(smsLogsTable.id, logId));
  logger.info({ logId }, "Stuck queued SMS canceled by operator");
}
