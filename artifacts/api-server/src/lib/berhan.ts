/**
 * AttendX Berhan Gate (Phase 11) — server side of Proof-of-Crossing.
 *
 * The Raspberry Pi keeps an append-only, hash-chained ledger of physical
 * gate crossings (hardware/raspberry-pi/berhan-ledger.mjs). When power or
 * internet return, it syncs batches here. This module is the exact mirror
 * of the Pi's canonical hash so the server can verify that offline history
 * was not edited, deleted or reordered before it arrived.
 *
 * Canonical hash input (frozen v1 wire format — keep byte-identical with
 * berhan-ledger.mjs):
 *   v1|eventId|gateId|deviceId|bootId|unoSeq|direction|verdict|confidence|
 *   sensorOrder|dwellMs|occurredAt|unoUptimeMs|prevHash
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const BERHAN_DIRECTIONS = ["entry", "exit", "unknown"] as const;
export const BERHAN_VERDICTS = [
  "confirmed",
  "suspect",
  "tailgate",
  "loiter",
  "guard_override",
] as const;

export type BerhanDirection = (typeof BERHAN_DIRECTIONS)[number];
export type BerhanVerdict = (typeof BERHAN_VERDICTS)[number];

export interface BerhanRecord {
  eventId: string;
  gateId: string;
  deviceId: string;
  bootId: number;
  unoSeq: number;
  direction: BerhanDirection;
  verdict: BerhanVerdict;
  confidence: number;
  sensorOrder: string;
  dwellMs: number;
  occurredAt: string;
  unoUptimeMs: number;
  prevHash: string;
  eventHash: string;
  signature?: string | null;
}

export function berhanGenesisHash(gateId: string, deviceId: string): string {
  return createHash("sha256")
    .update(`attendx-berhan-genesis:${gateId}:${deviceId}`, "utf8")
    .digest("hex");
}

export function berhanCanonical(record: Omit<BerhanRecord, "eventHash" | "signature">): string {
  return [
    "v1",
    record.eventId,
    record.gateId,
    record.deviceId,
    String(record.bootId),
    String(record.unoSeq),
    record.direction,
    record.verdict,
    String(record.confidence),
    record.sensorOrder,
    String(record.dwellMs),
    record.occurredAt,
    String(record.unoUptimeMs),
    record.prevHash,
  ].join("|");
}

export function berhanEventHash(record: Omit<BerhanRecord, "eventHash" | "signature">): string {
  return createHash("sha256").update(berhanCanonical(record), "utf8").digest("hex");
}

/**
 * Verify one record's hash and, when BERHAN_LEDGER_SECRET is configured on
 * the server, its HMAC signature. Signing is opt-in so existing Pi installs
 * keep working; the Pi device token still authenticates the sync itself.
 */
export function verifyBerhanRecord(
  record: BerhanRecord,
  secret: string | undefined = process.env.BERHAN_LEDGER_SECRET,
): { ok: true } | { ok: false; reason: string } {
  if (berhanEventHash(record) !== record.eventHash) {
    return { ok: false, reason: "hash-mismatch" };
  }
  if (secret) {
    if (!record.signature) return { ok: false, reason: "signature-missing" };
    const expected = createHmac("sha256", secret).update(record.eventHash, "utf8").digest();
    let actual: Buffer;
    try {
      actual = Buffer.from(record.signature, "hex");
    } catch {
      return { ok: false, reason: "signature-mismatch" };
    }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return { ok: false, reason: "signature-mismatch" };
    }
  }
  return { ok: true };
}
