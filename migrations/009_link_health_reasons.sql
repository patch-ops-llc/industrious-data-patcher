-- Link Health reasons (linkHealth in the mapping).
--
-- Every record that is not linked is on the review list exactly once per
-- line (a pair of record types, such as Epicor Quote to Deal), under the one
-- rule that gives its primary reason. Two columns say why and for whom:
--
-- review_items.reason
--   The reason code of the item (linkHealth.reasons in the mapping), for
--   example quote_without_deal or deal_id_not_found. The bucket, the owner
--   and the action sentence are looked up in the mapping when the item is
--   shown, so moving a reason to another bucket needs no run. Empty on items
--   written before this migration until the next live run fills it.
--
-- review_items.vars
--   The values the action sentence is filled in with: the record's mapped
--   properties (quote number, customer number, parts inquiry and so on), the
--   record IDs its ID matches (targets) and the ones it is associated with
--   (parents).
--
-- review_items.status gains two values: pending (not linked yet, the service
-- links it on its next live run) and skipped (left out by the rule, such as
-- an Epicor Task with Key1 below the cutoff).
--
-- merged_lookups
--   The record IDs on Epicor Quotes (hubspot_deal_id) that staging could not
--   place and that HubSpot did not return when they were read by ID: the
--   deal was deleted, or the ID never was a deal. A row keeps the service
--   from reading the same ID at every run; it is read again once a day
--   (FULL_REFRESH_HOURS), and the row goes when the ID is found.
--
-- Every statement can be run again without effect.

ALTER TABLE review_items ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE review_items ADD COLUMN IF NOT EXISTS vars JSONB;

CREATE INDEX IF NOT EXISTS review_items_reason_idx ON review_items (rule_id, reason) WHERE resolved_at IS NULL;

COMMENT ON COLUMN review_items.reason IS 'Link Health reason code (linkHealth.reasons in the mapping). Bucket, owner and action are looked up in the mapping when the item is shown.';
COMMENT ON COLUMN review_items.vars IS 'Values the action sentence of the reason is filled in with: the record''s mapped properties, targets and parents.';

COMMENT ON TABLE review_items IS 'Records that are not linked, one row per record and line (pair of record types), under the rule that gives its primary reason. status: no_target, missing_key, multiple_targets (held for review), associated_elsewhere (held for review), failed, pending (linked by the next live run), skipped (left out by the rule). reason is the Link Health reason code. Also, under rule_id deal_quote_number, the deals whose quote number was not written: multiple_quotes, different_value, not_a_number. Open items have resolved_at empty; an item is closed when the reason no longer applies. Written by live runs only.';

CREATE TABLE IF NOT EXISTS merged_lookups (
  object_key TEXT NOT NULL,
  hubspot_id TEXT NOT NULL,
  looked_up_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (object_key, hubspot_id)
);

COMMENT ON TABLE merged_lookups IS 'Record IDs that were read from HubSpot by ID to follow a merge (rules[].resolveMerged) and were not found. Read again after FULL_REFRESH_HOURS. Local bookkeeping only.';
