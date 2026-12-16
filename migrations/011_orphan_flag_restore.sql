-- Orphan lines and tasks are flagged, not archived (Zach's decision of
-- 2026-12-16). Archiving was live for a few hours that day; what it archived
-- is in record_archives. Two things are added here.
--
-- record_archives.outcome
--   What became of a record the service archived:
--     returned    Jitterbit sent the record again, so HubSpot has a new
--                 record with the same unique Epicor key (live_hubspot_id).
--                 The archived copy stays in the recycling bin.
--     restored    Jitterbit did not send it again, and the service created
--                 the record again from the values it had, with the same
--                 unique key and the flag set (live_hubspot_id is the new
--                 record; restored_properties is what was sent).
--     superseded  A later archive row carries the same unique key; that row
--                 says what became of the record.
--   NULL means not settled yet: the service looks at the row on every run.
--   HubSpot has no API that takes a record out of the recycling bin, so a
--   record is restored by creating it again; the new record has a new ID.
--
-- record_flag_changes
--   One row for every "waiting for quote header" flag a live run set or
--   cleared: which record, its unique Epicor key and quote number, the
--   property, the value written ('true' when set, '' when cleared), why, and
--   the run.
--
-- Every statement can be run again without effect.

ALTER TABLE record_archives ADD COLUMN IF NOT EXISTS outcome TEXT;
ALTER TABLE record_archives ADD COLUMN IF NOT EXISTS outcome_at TIMESTAMPTZ;
ALTER TABLE record_archives ADD COLUMN IF NOT EXISTS outcome_run_id TEXT;
ALTER TABLE record_archives ADD COLUMN IF NOT EXISTS live_hubspot_id TEXT;
ALTER TABLE record_archives ADD COLUMN IF NOT EXISTS restored_properties JSONB;

CREATE INDEX IF NOT EXISTS record_archives_open_idx ON record_archives (object_key) WHERE outcome IS NULL;

CREATE TABLE IF NOT EXISTS record_flag_changes (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id       TEXT        NOT NULL,
  object_key   TEXT        NOT NULL,
  object_type  TEXT        NOT NULL,
  hubspot_id   TEXT        NOT NULL,
  record_key   TEXT        NOT NULL DEFAULT '',
  quote_number TEXT        NOT NULL DEFAULT '',
  property     TEXT        NOT NULL,
  value        TEXT        NOT NULL DEFAULT '',
  reason       TEXT        NOT NULL,
  changed_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS record_flag_changes_record_idx ON record_flag_changes (hubspot_id);
CREATE INDEX IF NOT EXISTS record_flag_changes_run_idx ON record_flag_changes (run_id);
