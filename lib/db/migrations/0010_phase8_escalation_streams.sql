-- ============================================================================
-- 0010_phase8_escalation_streams.sql
-- AttendX Phase 8 — chronic attendance escalation + grade/section/stream model
-- Date: 2026-02
--
--   1. classrooms       — grade (9..12), section (A..Q minus F), stream
--                         ('natural'|'social', grades 11/12 only)
--   2. students         — stream (mirrors classroom stream for 11/12),
--                         escalation pause override (+ reason/audit columns),
--                         weekly digest opt-in
--   3. attendance_escalations — NEW table: tier audit trail + dashboard source
--
-- Fully idempotent: ADD COLUMN IF NOT EXISTS + CREATE TABLE/INDEX IF NOT
-- EXISTS are safe to re-run.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. classrooms (ALTER) — structured secondary sections
-- ----------------------------------------------------------------------------
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS grade   INTEGER;
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS section TEXT;
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS stream  TEXT;

-- ----------------------------------------------------------------------------
-- 2. students (ALTER) — stream + escalation pause + weekly digest
-- ----------------------------------------------------------------------------
ALTER TABLE students ADD COLUMN IF NOT EXISTS stream                      TEXT;
ALTER TABLE students ADD COLUMN IF NOT EXISTS escalation_paused           BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE students ADD COLUMN IF NOT EXISTS escalation_pause_reason     TEXT;
ALTER TABLE students ADD COLUMN IF NOT EXISTS escalation_paused_at        TIMESTAMP WITH TIME ZONE;
ALTER TABLE students ADD COLUMN IF NOT EXISTS escalation_paused_by_admin_id INTEGER;
ALTER TABLE students ADD COLUMN IF NOT EXISTS weekly_digest               BOOLEAN NOT NULL DEFAULT FALSE;

-- ----------------------------------------------------------------------------
-- 3. attendance_escalations (NEW TABLE)
--    Mirror of lib/db/src/schema/attendance_escalations.ts
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS attendance_escalations (
  id                      SERIAL PRIMARY KEY,
  student_id              INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  tier                    INTEGER NOT NULL,
  trigger_date            TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  counts_at_trigger       JSONB NOT NULL DEFAULT '{}'::jsonb,
  sms_log_id              INTEGER REFERENCES sms_logs(id) ON DELETE SET NULL,
  status                  TEXT NOT NULL DEFAULT 'active',
  resolved_by_admin_id    INTEGER REFERENCES admins(id) ON DELETE SET NULL,
  resolved_at             TIMESTAMP WITH TIME ZONE,
  resolve_note            TEXT,
  improvement_sms_sent_at TIMESTAMP WITH TIME ZONE,
  parent_reply            TEXT,
  parent_replied_at       TIMESTAMP WITH TIME ZONE,
  created_at              TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_escalations_student_date ON attendance_escalations (student_id, trigger_date);
CREATE INDEX IF NOT EXISTS idx_escalations_status_tier  ON attendance_escalations (status, tier);
