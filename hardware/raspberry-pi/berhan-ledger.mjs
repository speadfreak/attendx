// AttendX Berhan Gate — offline Proof-of-Crossing ledger (Raspberry Pi).
//
// The Pi is the Berhan "brain": the Arduino Uno reports physical crossings
// over USB serial, and this module turns each one into an append-only,
// hash-chained record that survives power cuts, internet loss and reboots,
// then syncs to AttendX exactly once (the server deduplicates on eventId).
//
// No dependencies — Node 22 built-ins only, so it runs on the Pi as-is and
// is unit-testable anywhere with `node --test berhan-ledger.test.mjs`.
//
// Canonical hash input (MUST stay byte-identical with
// artifacts/api-server/src/lib/berhan.ts):
//   v1|eventId|gateId|deviceId|bootId|unoSeq|direction|verdict|confidence|
//   sensorOrder|dwellMs|occurredAt|unoUptimeMs|prevHash
// eventHash = SHA-256 hex of that UTF-8 string.
// signature = HMAC-SHA256 hex of eventHash, when a device secret is set.

import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const BERHAN_DIRECTIONS = ["entry", "exit", "unknown"];
export const BERHAN_VERDICTS = [
  "confirmed",
  "suspect",
  "tailgate",
  "loiter",
  "guard_override",
];

export function berhanGenesisHash(gateId, deviceId) {
  return createHash("sha256")
    .update(`attendx-berhan-genesis:${gateId}:${deviceId}`, "utf8")
    .digest("hex");
}

export function berhanCanonical(record) {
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

export function berhanEventHash(record) {
  return createHash("sha256").update(berhanCanonical(record), "utf8").digest("hex");
}

export function berhanSignature(eventHash, secret) {
  if (!secret) return null;
  return createHmac("sha256", secret).update(eventHash, "utf8").digest("hex");
}

export function verifyBerhanSignature(eventHash, signature, secret) {
  if (!secret) return true; // signing is opt-in; the Pi token still authenticates
  if (!signature || typeof signature !== "string") return false;
  const expected = Buffer.from(berhanSignature(eventHash, secret), "hex");
  let actual;
  try {
    actual = Buffer.from(signature, "hex");
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sanitizeIdPart(value) {
  return String(value ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 48) || "unknown";
}

export class BerhanLedger {
  /**
   * @param {{file:string, gateId:string, deviceId:string, secret?:string|null}} opts
   *   file     — JSONL ledger path (e.g. /var/lib/attendx/berhan-ledger.jsonl)
   *   gateId   — physical gate, e.g. "gate-1"
   *   deviceId — Pi identity, e.g. "attendx-pi"
   *   secret   — optional HMAC secret shared with the server
   *              (ATTENDX_BERHAN_SECRET on the Pi, BERHAN_LEDGER_SECRET on API)
   */
  constructor({ file, gateId, deviceId, secret = null }) {
    if (!file || !gateId || !deviceId) {
      throw new Error("BerhanLedger requires file, gateId and deviceId");
    }
    this.file = file;
    this.ackFile = `${file}.acks.json`;
    this.gateId = gateId;
    this.deviceId = deviceId;
    this.secret = secret || null;
    this.records = [];
    this.acked = new Set();
    this.load();
  }

  load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.file)) {
      const lines = fs.readFileSync(this.file, "utf8").split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          this.records.push(JSON.parse(line));
        } catch {
          // A torn final line is exactly what a power cut mid-append looks
          // like. Keep every intact record before it; the chain check in
          // verify() will surface the damage instead of hiding it.
          break;
        }
      }
    }
    if (fs.existsSync(this.ackFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.ackFile, "utf8"));
        if (Array.isArray(parsed)) this.acked = new Set(parsed.filter((x) => typeof x === "string"));
      } catch {
        this.acked = new Set();
      }
    }
    return this;
  }

  get headHash() {
    const last = this.records[this.records.length - 1];
    return last ? last.eventHash : berhanGenesisHash(this.gateId, this.deviceId);
  }

  get size() {
    return this.records.length;
  }

  /**
   * Append one Uno crossing. `occurredAt` is the Pi wall-clock (ISO string);
   * the Uno only knows millis() uptime, which is preserved for ordering.
   * Returns the stored record. Appending the same bootId+unoSeq twice is a
   * no-op that returns the existing record (serial replays after a Pi
   * restart must never double-count a student).
   */
  append(input) {
    const bootId = Number(input.bootId ?? 0);
    const unoSeq = Number(input.unoSeq ?? input.seq ?? 0);
    const eventId =
      input.eventId ??
      `${sanitizeIdPart(this.gateId)}-${sanitizeIdPart(this.deviceId)}-${bootId}-${unoSeq}`;
    const existing = this.records.find((r) => r.eventId === eventId);
    if (existing) return existing;

    const record = {
      v: 1,
      eventId,
      gateId: this.gateId,
      deviceId: this.deviceId,
      bootId,
      unoSeq,
      direction: BERHAN_DIRECTIONS.includes(input.direction) ? input.direction : "unknown",
      verdict: BERHAN_VERDICTS.includes(input.verdict) ? input.verdict : "suspect",
      confidence: Math.max(0, Math.min(100, Math.round(Number(input.confidence ?? 50)))),
      sensorOrder: String(input.sensorOrder ?? input.order ?? "none").slice(0, 32),
      dwellMs: Math.max(0, Math.round(Number(input.dwellMs ?? 0))),
      occurredAt: input.occurredAt ?? new Date().toISOString(),
      unoUptimeMs: Math.max(0, Math.round(Number(input.unoUptimeMs ?? input.ts ?? 0))),
      prevHash: this.headHash,
    };
    record.eventHash = berhanEventHash(record);
    record.signature = berhanSignature(record.eventHash, this.secret);

    const fd = fs.openSync(this.file, "a", 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(record)}\n`);
      fs.fsyncSync(fd); // a crossing is not recorded until it survives a power cut
    } finally {
      fs.closeSync(fd);
    }
    try { fs.chmodSync(this.file, 0o600); } catch {}
    this.records.push(record);
    return record;
  }

  /** Records not yet acknowledged by the server, oldest first. */
  pending(limit = 200) {
    return this.records.filter((r) => !this.acked.has(r.eventId)).slice(0, limit);
  }

  pendingCount() {
    return this.records.reduce((n, r) => n + (this.acked.has(r.eventId) ? 0 : 1), 0);
  }

  /** Mark records the server accepted (or already had) as synced. */
  ack(eventIds) {
    let changed = false;
    for (const id of eventIds ?? []) {
      if (typeof id === "string" && !this.acked.has(id)) {
        this.acked.add(id);
        changed = true;
      }
    }
    if (changed) {
      const temp = `${this.ackFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify([...this.acked]), { mode: 0o600 });
      fs.renameSync(temp, this.ackFile);
      try { fs.chmodSync(this.ackFile, 0o600); } catch {}
    }
    return this.pendingCount();
  }

  /**
   * Recompute the whole chain. Returns { ok, checked, brokenAt } where
   * brokenAt is the eventId of the first record whose hash, prevHash link
   * or signature does not verify (edited, deleted or reordered history).
   */
  verify() {
    let prevHash = berhanGenesisHash(this.gateId, this.deviceId);
    for (const record of this.records) {
      if (record.prevHash !== prevHash) {
        return { ok: false, checked: this.records.length, brokenAt: record.eventId, reason: "prev-hash-mismatch" };
      }
      if (berhanEventHash(record) !== record.eventHash) {
        return { ok: false, checked: this.records.length, brokenAt: record.eventId, reason: "hash-mismatch" };
      }
      if (!verifyBerhanSignature(record.eventHash, record.signature, this.secret)) {
        return { ok: false, checked: this.records.length, brokenAt: record.eventId, reason: "signature-mismatch" };
      }
      prevHash = record.eventHash;
    }
    return { ok: true, checked: this.records.length, brokenAt: null, reason: null };
  }
}
