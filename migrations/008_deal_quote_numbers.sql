-- Quote number written onto the deal an Epicor Quote is associated with
-- (dealQuoteNumber in the mapping).
--
-- deal_quote_number_writes
--   One row for every quote number a live run wrote onto a deal: which deal,
--   from which Epicor Quote, into which deal property, which value and by
--   which run. The property was blank before every one of these writes (a
--   value that is already on a deal is never overwritten), so this table is
--   the full list of what to clear if the writes ever have to be undone. Dry
--   runs write nothing here. Rows are kept when old runs are pruned.
--
-- The deals the step holds for review are kept in review_items, under the
-- rule_id 'deal_quote_number': hubspot_id is the deal, status the reason
-- (multiple_quotes, different_value, not_a_number), match_key the value the
-- deal carries now, and context the deal's Epicor Quotes with their quote
-- numbers. No new table is needed for them.
--
-- Every statement can be run again without effect.

CREATE TABLE IF NOT EXISTS deal_quote_number_writes (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id       TEXT        NOT NULL,
  deal_id      TEXT        NOT NULL,
  header_id    TEXT        NOT NULL,
  property     TEXT        NOT NULL,
  quote_number TEXT        NOT NULL,
  written_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS deal_quote_number_writes_deal_idx ON deal_quote_number_writes (deal_id);
CREATE INDEX IF NOT EXISTS deal_quote_number_writes_run_idx ON deal_quote_number_writes (run_id);

COMMENT ON TABLE deal_quote_number_writes IS 'Every quote number a live run wrote onto a deal (dealQuoteNumber in the mapping): deal_id, the Epicor Quote it came from (header_id), the deal property written, the value, the run and when. The property was blank before each write.';

COMMENT ON TABLE review_items IS 'Records a rule could not associate, with the reason: no_target (no record with that Epicor ID yet), missing_key, multiple_targets (held for review), associated_elsewhere (held for review), failed. Also, under rule_id deal_quote_number, the deals whose quote number was not written: multiple_quotes, different_value, not_a_number. Open items have resolved_at empty; an item is closed when the reason no longer applies. Written by live runs only.';
