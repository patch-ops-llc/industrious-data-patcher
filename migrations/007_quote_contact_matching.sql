-- Epicor Quote to Epicor Contact matching (Item B2, add-only).
--
-- The quotes, the Epicor Contacts and the associations between them are kept
-- in the tables that already exist (staging_records, staging_associations):
-- an object's staged properties are the ones the mapping file names, so no
-- table of their own is needed. This migration adds what was missing around
-- them. Every statement can be run again without effect.
--
-- review_items.context
--   What the Review page and its CSV show for a quote that is held or
--   unmatched: the values the match used (quote number, customer number,
--   ship to, contact number, quote date), the reason, and the candidate
--   Epicor Contacts with their role (customer level, ship to, other ship to)
--   and a label to read. Empty for every other rule.
--
-- ingest_cursors.properties_read
--   The HubSpot properties that were read at the object's last full ingest.
--   When the mapping asks for a property that is not in this list (for
--   example ship_to on quotes that were staged before this change), the next
--   run reads every record of that object again instead of only the changed
--   ones, so every staged record carries the new property. Empty on a
--   database from before this migration, which has the same effect once.
--
-- ingest_cursors.display_properties
--   The properties that give a record a name to read (worked out from the
--   object's schema in HubSpot and the mapping's display section at ingest).

ALTER TABLE review_items ADD COLUMN IF NOT EXISTS context JSONB;
ALTER TABLE ingest_cursors ADD COLUMN IF NOT EXISTS properties_read JSONB;
ALTER TABLE ingest_cursors ADD COLUMN IF NOT EXISTS display_properties JSONB;

COMMENT ON COLUMN review_items.context IS 'Epicor Quote to Epicor Contact only: the values the match used, the reason code, and the candidate Epicor Contacts (ID, role, ship to, label). Empty for other rules.';
COMMENT ON COLUMN ingest_cursors.properties_read IS 'HubSpot properties read at the last full ingest of the object. A mapped property missing from this list makes the next ingest a full one.';
COMMENT ON COLUMN ingest_cursors.display_properties IS 'Which staged properties name a record of this object for people (schema display properties and the mapping display section), as resolved at the last ingest.';
