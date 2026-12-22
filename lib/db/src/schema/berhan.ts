import { pgTable, text, serial, timestamp, integer, bigint, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Phase 11 — Berhan Gate Proof-of-Crossing ledger (server mirror).
 *
 * One row per physical crossing recorded by the Uno+Pi gate node, synced
 * from the Pi's offline hash-chained ledger. `event_id` is the idempotency
 * key (gate+device+Uno boot+Uno sequence): replaying a sync batch after a
 * blackout can never double-count a student. `prev_hash`/`event_hash` keep
 * the chain verifiable on the server exactly as it was on the Pi.
 */
export const berhanCrossingsTable = pgTable(
  "berhan_crossings",
  {
    id: serial("id").primaryKey(),
    eventId: text("event_id").notNull(),
    gateId: text("gate_id").notNull().default("gate-1"),
    deviceId: text("device_id").notNull(),
    bootId: integer("boot_id").notNull().default(0),
    unoSeq: bigint("uno_seq", { mode: "number" }).notNull().default(0),
    direction: text("direction").notNull(), // entry | exit | unknown
    verdict: text("verdict").notNull(), // confirmed | suspect | tailgate | loiter | guard_override
    confidence: integer("confidence").notNull().default(50),
    sensorOrder: text("sensor_order").notNull().default("none"),
    dwellMs: integer("dwell_ms").notNull().default(0),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    unoUptimeMs: bigint("uno_uptime_ms", { mode: "number" }).notNull().default(0),
    prevHash: text("prev_hash").notNull(),
    eventHash: text("event_hash").notNull(),
    signature: text("signature"),
    payload: jsonb("payload"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("berhan_crossings_event_uidx").on(t.eventId),
    uniqueIndex("berhan_crossings_hash_uidx").on(t.eventHash),
    index("berhan_crossings_gate_time_idx").on(t.gateId, t.occurredAt),
    index("berhan_crossings_verdict_time_idx").on(t.verdict, t.occurredAt),
  ],
);

export type BerhanCrossing = typeof berhanCrossingsTable.$inferSelect;
