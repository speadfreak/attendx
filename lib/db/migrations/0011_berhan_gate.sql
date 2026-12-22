-- ============================================================================
-- 0011_berhan_gate.sql
-- AttendX Phase 11 — Berhan Gate Proof-of-Crossing ledger (server mirror)
-- Date: 2026-12-22
--
-- One row per physical gate crossing synced from the Uno+Pi Berhan node.
-- event_id is the idempotency key: offline batches replayed after a
-- blackout insert exactly once. prev_hash/event_hash preserve the Pi's
-- hash chain for server-side verification.
--
-- Fully idempotent. The API server also self-applies this at boot
-- (artifacts/api-server/src/lib/schema-bootstrap.ts), so no manual psql
-- step is required on Vercel.
-- ============================================================================

CREATE TABLE IF NOT EXISTS berhan_crossings (
  id            SERIAL PRIMARY KEY,
  event_id      TEXT NOT NULL,
  gate_id       TEXT NOT NULL DEFAULT 'gate-1',
  device_id     TEXT NOT NULL,
  boot_id       INTEGER NOT NULL DEFAULT 0,
  uno_seq       BIGINT NOT NULL DEFAULT 0,
  direction     TEXT NOT NULL,
  verdict       TEXT NOT NULL,
  confidence    INTEGER NOT NULL DEFAULT 50,
  sensor_order  TEXT NOT NULL DEFAULT 'none',
  dwell_ms      INTEGER NOT NULL DEFAULT 0,
  occurred_at   TIMESTAMP WITH TIME ZONE NOT NULL,
  uno_uptime_ms BIGINT NOT NULL DEFAULT 0,
  prev_hash     TEXT NOT NULL,
  event_hash    TEXT NOT NULL,
  signature     TEXT,
  payload       JSONB,
  created_at    TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS berhan_crossings_event_uidx
  ON berhan_crossings (event_id);
CREATE UNIQUE INDEX IF NOT EXISTS berhan_crossings_hash_uidx
  ON berhan_crossings (event_hash);
CREATE INDEX IF NOT EXISTS berhan_crossings_gate_time_idx
  ON berhan_crossings (gate_id, occurred_at);
CREATE INDEX IF NOT EXISTS berhan_crossings_verdict_time_idx
  ON berhan_crossings (verdict, occurred_at);
