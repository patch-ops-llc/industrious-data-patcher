-- Four steps added on 2026-12-15: orphan lines and tasks are archived, parts
-- deals are created for quotes with no deal, line confidence is compared with
-- deal confidence, and the deal amount follows the quote amount. The three
-- that write keep a log of every write here. A step only writes when its own
-- mode is "apply" and the run is live, so these tables stay empty until then.
--
-- record_archives
--   One row for every record a live run archived in HubSpot: which record,
--   its unique Epicor key and quote number, why, the values the record had
--   when it was archived, and the run. An archived record is in HubSpot's
--   recycling bin for 90 days and can be restored there by its record ID.
--
-- parts_deals_created
--   One row for every deal a live run created: the deal, the Epicor Quote it
--   was created for, how the quote was classed (parts_flag, parts_line or
--   neither), and the properties and associations that were sent.
--
-- deal_amount_changes
--   One row for every deal amount a live run changed: the amount before and
--   after, whether the deal was closed, the Epicor Quote the amount came
--   from, and the run. amount_before is what to set to undo a change.
--
-- The lists these steps show on the Review page are kept in review_items
-- under the rule_ids parts_deal, line_confidence, quote_confidence and
-- deal_amount. Orphan lines and tasks are listed under their association
-- rule, by reason.
--
-- The deal amount step no longer holds changes, records baselines or takes
-- releases. deal_amount_baselines and deal_amount_holds are kept as they
-- were and are no longer read or written; holds that were still open are
-- closed as superseded.
--
-- Every statement can be run again without effect.

CREATE TABLE IF NOT EXISTS record_archives (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id        TEXT        NOT NULL,
  object_key    TEXT        NOT NULL,
  object_type   TEXT        NOT NULL,
  hubspot_id    TEXT        NOT NULL,
  record_key    TEXT        NOT NULL DEFAULT '',
  quote_number  TEXT        NOT NULL DEFAULT '',
  reason        TEXT        NOT NULL,
  properties    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  hs_created_at TIMESTAMPTZ,
  archived_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS record_archives_record_idx ON record_archives (hubspot_id);
CREATE INDEX IF NOT EXISTS record_archives_run_idx ON record_archives (run_id);
CREATE INDEX IF NOT EXISTS record_archives_key_idx ON record_archives (object_key, record_key);

CREATE TABLE IF NOT EXISTS parts_deals_created (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id       TEXT        NOT NULL,
  deal_id      TEXT        NOT NULL,
  header_id    TEXT        NOT NULL DEFAULT '',
  quote_number TEXT        NOT NULL DEFAULT '',
  parts_class  TEXT        NOT NULL DEFAULT '',
  properties   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  associations JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS parts_deals_created_deal_idx ON parts_deals_created (deal_id);
CREATE INDEX IF NOT EXISTS parts_deals_created_header_idx ON parts_deals_created (header_id);
CREATE INDEX IF NOT EXISTS parts_deals_created_run_idx ON parts_deals_created (run_id);

CREATE TABLE IF NOT EXISTS deal_amount_changes (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id        TEXT        NOT NULL,
  deal_id       TEXT        NOT NULL,
  header_id     TEXT        NOT NULL,
  quote_number  TEXT        NOT NULL DEFAULT '',
  amount_before TEXT        NOT NULL DEFAULT '',
  amount_after  TEXT        NOT NULL DEFAULT '',
  deal_closed   BOOLEAN     NOT NULL DEFAULT false,
  changed_at    TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS deal_amount_changes_deal_idx ON deal_amount_changes (deal_id);
CREATE INDEX IF NOT EXISTS deal_amount_changes_run_idx ON deal_amount_changes (run_id);

UPDATE deal_amount_holds SET resolved_at = now(), resolution = 'superseded' WHERE resolved_at IS NULL;

COMMENT ON TABLE record_archives IS 'Every record a live run archived in HubSpot (orphanArchive in the mapping): the record, its unique Epicor key (record_key), its quote number, the reason, the values it had (properties), when HubSpot created it and the run. Written only when the step is in apply mode.';
COMMENT ON TABLE parts_deals_created IS 'Every deal a live run created for an Epicor Quote that had no deal (partsDeal in the mapping): deal_id, the quote (header_id, quote_number), how the quote was classed (parts_class), and the properties and associations sent. Written only when the step is in apply mode.';
COMMENT ON TABLE deal_amount_changes IS 'Every deal amount a live run set to its quote amount (dealAmount in the mapping): amount_before and amount_after, whether the deal was closed, the Epicor Quote (header_id, quote_number) and the run. amount_before is the value to put back to undo a change. Written only when the step is in apply mode.';
COMMENT ON TABLE deal_amount_holds IS 'No longer used since 2026-12-15: the deal amount step no longer holds changes. Kept for its history; rows that were still open then were closed with resolution superseded.';
COMMENT ON TABLE deal_amount_baselines IS 'No longer used since 2026-12-15: the deal amount step compares every quote with its deal on every run and keeps no baseline. Kept for its history.';
