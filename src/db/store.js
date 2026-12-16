import { chunk } from '../util.js';

// Bulk writes pass their rows as one JSON parameter and unpack it in SQL with
// jsonb_to_recordset. That keeps statements short and behaves the same on
// every Postgres driver.
const BULK = 1000;
const iso = (value) => (value instanceof Date ? value.toISOString() : value);
const idList = (ids) => JSON.stringify([...ids].map(String));
const ID_ARRAY = (n) => `ARRAY(SELECT jsonb_array_elements_text($${n}::jsonb))`;

/** JSON with object keys in a fixed order, so a value read back from a JSONB column compares equal to the one written. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// ---- staging records -------------------------------------------------------

export async function upsertRecords(db, { objectKey, objectType, records, runId, now }) {
  for (const group of chunk(records, BULK)) {
    const rows = group.map((record) => ({
      hubspot_id: String(record.id),
      properties: { ...(record.properties || {}), hs_object_id: String(record.id) },
      created: record.createdAt || null,
      modified: record.updatedAt || null,
    }));
    await db.query(
      `INSERT INTO staging_records
         (object_key, hubspot_object_type, hubspot_id, source, properties, hs_created_at, hs_modified_at, first_ingested_at, last_ingested_at, last_ingest_run)
       SELECT $1, $2, x.hubspot_id, 'hubspot', x.properties, x.created, x.modified, $4::timestamptz, $4::timestamptz, $5
       FROM jsonb_to_recordset($3::jsonb) AS x(hubspot_id text, properties jsonb, created timestamptz, modified timestamptz)
       ON CONFLICT (object_key, hubspot_id) DO UPDATE SET
         hubspot_object_type = EXCLUDED.hubspot_object_type,
         properties = EXCLUDED.properties,
         hs_created_at = COALESCE(EXCLUDED.hs_created_at, staging_records.hs_created_at),
         hs_modified_at = COALESCE(EXCLUDED.hs_modified_at, staging_records.hs_modified_at),
         last_ingested_at = EXCLUDED.last_ingested_at,
         last_ingest_run = EXCLUDED.last_ingest_run,
         missing_since = NULL`,
      [objectKey, objectType, JSON.stringify(rows), iso(now), runId],
    );
  }
}

/** After a full ingest: rows of this object that HubSpot no longer returned. */
export async function markMissing(db, { objectKey, runId, now }) {
  const result = await db.query(
    `UPDATE staging_records SET missing_since = $3::timestamptz
     WHERE object_key = $1 AND source = 'hubspot' AND missing_since IS NULL AND last_ingest_run IS DISTINCT FROM $2`,
    [objectKey, runId, iso(now)],
  );
  return result.rowCount;
}

/** Marks specific records as gone (HubSpot answered "not found" for them). */
export async function markMissingByIds(db, { objectKey, ids, now }) {
  if (ids.length === 0) return;
  await db.query(
    `UPDATE staging_records SET missing_since = $3::timestamptz
     WHERE object_key = $1 AND missing_since IS NULL AND hubspot_id = ANY(${ID_ARRAY(2)})`,
    [objectKey, idList(ids), iso(now)],
  );
}

export async function countRecords(db, objectKey) {
  const { rows } = await db.query(
    'SELECT count(*)::int AS n FROM staging_records WHERE object_key = $1 AND hubspot_id IS NOT NULL AND missing_since IS NULL',
    [objectKey],
  );
  return rows[0].n;
}

/** Pages through an object's staging rows in a stable order. */
export async function* recordPages(db, objectKey, pageSize = BULK) {
  let after = '0';
  for (;;) {
    const { rows } = await db.query(
      `SELECT id::text AS row_id, hubspot_id AS id, properties FROM staging_records
       WHERE object_key = $1 AND hubspot_id IS NOT NULL AND missing_since IS NULL AND id > $2::bigint
       ORDER BY id LIMIT $3`,
      [objectKey, after, pageSize],
    );
    if (rows.length === 0) return;
    yield rows.map((row) => ({ id: row.id, properties: row.properties }));
    if (rows.length < pageSize) return;
    after = rows[rows.length - 1].row_id;
  }
}

/**
 * Remembers the IDs of an object that HubSpot did not return when they were
 * read by ID (ingest.js, resolveMergedTargets), and forgets the ones it did.
 */
export async function saveMergedLookups(db, { objectKey, notFound = [], found = [], now }) {
  for (const part of chunk(notFound, 500)) {
    await db.query(
      `INSERT INTO merged_lookups (object_key, hubspot_id, looked_up_at)
       SELECT $1, id, $3 FROM unnest($2::text[]) AS t(id)
       ON CONFLICT (object_key, hubspot_id) DO UPDATE SET looked_up_at = EXCLUDED.looked_up_at`,
      [objectKey, part, now],
    );
  }
  for (const part of chunk(found, 500)) {
    await db.query('DELETE FROM merged_lookups WHERE object_key = $1 AND hubspot_id = ANY($2::text[])', [objectKey, part]);
  }
}

export async function getCursor(db, objectKey) {
  const { rows } = await db.query('SELECT changes_since, full_ingest_at, properties_read FROM ingest_cursors WHERE object_key = $1', [objectKey]);
  return rows[0]
    ? { changesSince: rows[0].changes_since, fullIngestAt: rows[0].full_ingest_at, propertiesRead: Array.isArray(rows[0].properties_read) ? rows[0].properties_read : null }
    : { changesSince: null, fullIngestAt: null, propertiesRead: null };
}

/**
 * propertiesRead is given after a full ingest: the properties every staged
 * record of the object now carries. display says which of them name a record
 * for people, and is replaced on every ingest.
 */
export async function saveCursor(db, objectKey, { changesSince, fullIngestAt = null, propertiesRead = null, display = null }) {
  await db.query(
    `INSERT INTO ingest_cursors (object_key, changes_since, full_ingest_at, properties_read, display_properties)
     VALUES ($1, $2::timestamptz, $3::timestamptz, $4::jsonb, $5::jsonb)
     ON CONFLICT (object_key) DO UPDATE SET
       changes_since = EXCLUDED.changes_since,
       full_ingest_at = COALESCE(EXCLUDED.full_ingest_at, ingest_cursors.full_ingest_at),
       properties_read = COALESCE(EXCLUDED.properties_read, ingest_cursors.properties_read),
       display_properties = EXCLUDED.display_properties`,
    [objectKey, iso(changesSince), iso(fullIngestAt), propertiesRead ? JSON.stringify(propertiesRead) : null, display ? JSON.stringify(display) : null],
  );
}

/** Which staged properties name a record of this object for people, or null when none were resolved. */
export async function getDisplayProperties(db, objectKey) {
  const { rows } = await db.query('SELECT display_properties FROM ingest_cursors WHERE object_key = $1', [objectKey]);
  return rows[0]?.display_properties ?? null;
}

// ---- staging associations --------------------------------------------------

/**
 * Stores what HubSpot returned for the associations of fromIds to records of
 * toType, replacing whatever was stored for those records.
 * map: Map(fromId -> [{ id, types }]).
 */
export async function replaceAssociations(db, { fromType, toType, fromIds, map, now }) {
  for (const group of chunk([...fromIds].map(String), BULK)) {
    const rows = [];
    for (const fromId of group) {
      const seen = new Set();
      for (const to of map.get(fromId) || []) {
        if (seen.has(to.id)) continue;
        seen.add(to.id);
        rows.push({ from_id: fromId, to_id: String(to.id), types: to.types || [] });
      }
    }
    await db.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM staging_associations WHERE from_object_type = $1 AND to_object_type = $2 AND from_id = ANY(${ID_ARRAY(3)})`,
        [fromType, toType, idList(group)],
      );
      for (const part of chunk(rows, BULK * 5)) {
        await tx.query(
          `INSERT INTO staging_associations (from_object_type, to_object_type, from_id, to_id, types, read_at)
           SELECT $1, $2, x.from_id, x.to_id, x.types, $4::timestamptz
           FROM jsonb_to_recordset($3::jsonb) AS x(from_id text, to_id text, types jsonb)`,
          [fromType, toType, JSON.stringify(part), iso(now)],
        );
      }
    });
  }
}

/** Every association from records of one type to records of another, as last read from HubSpot: [{ fromId, toId }]. */
export async function stagedAssociationPairs(db, { fromType, toType }) {
  const { rows } = await db.query(
    'SELECT from_id, to_id FROM staging_associations WHERE from_object_type = $1 AND to_object_type = $2',
    [fromType, toType],
  );
  return rows.map((row) => ({ fromId: row.from_id, toId: row.to_id }));
}

/** One property of every record of an object that is in HubSpot, as a Map of record ID to value (null when empty). */
export async function stagedPropertyValues(db, { objectKey, property }) {
  const { rows } = await db.query(
    `SELECT hubspot_id, properties->>$2 AS value FROM staging_records
     WHERE object_key = $1 AND hubspot_id IS NOT NULL AND missing_since IS NULL`,
    [objectKey, property],
  );
  return new Map(rows.map((row) => [row.hubspot_id, row.value]));
}

/** Brings the staging copy in line with a property the service has just written in HubSpot. values: [{ id, value }]. */
export async function setStagedProperty(db, { objectKey, property, values }) {
  for (const group of chunk(values, BULK)) {
    await db.query(
      `UPDATE staging_records AS r SET properties = jsonb_set(r.properties, ARRAY[$2::text], to_jsonb(x.value))
       FROM jsonb_to_recordset($3::jsonb) AS x(id text, value text)
       WHERE r.object_key = $1 AND r.hubspot_id = x.id`,
      [objectKey, property, JSON.stringify(group.map((v) => ({ id: String(v.id), value: String(v.value) })))],
    );
  }
}

// ---- deal quote numbers ----------------------------------------------------

/** Keeps every quote number a live run wrote onto a deal: which deal, from which quote, which value, by which run. */
export async function insertDealQuoteNumberWrites(db, { runId, property, writes, now }) {
  for (const group of chunk(writes, BULK)) {
    const rows = group.map((w) => ({ deal_id: String(w.dealId), header_id: String(w.headerId), quote_number: String(w.quoteNumber) }));
    await db.query(
      `INSERT INTO deal_quote_number_writes (run_id, deal_id, header_id, property, quote_number, written_at)
       SELECT $1, x.deal_id, x.header_id, $2, x.quote_number, $4::timestamptz
       FROM jsonb_to_recordset($3::jsonb) AS x(deal_id text, header_id text, quote_number text)`,
      [runId, property, JSON.stringify(rows), iso(now)],
    );
  }
}

export async function dealQuoteNumberWriteCount(db) {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM deal_quote_number_writes');
  return rows[0].n;
}

/** The quote numbers the service wrote onto deals, newest first. */
export async function dealQuoteNumberWrites(db, { limit = 100_000 } = {}) {
  const { rows } = await db.query(
    `SELECT run_id, deal_id, header_id, property, quote_number, written_at FROM deal_quote_number_writes
     ORDER BY written_at DESC, length(deal_id), deal_id LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({ runId: row.run_id, dealId: row.deal_id, headerId: row.header_id, property: row.property, quoteNumber: row.quote_number, writtenAt: iso(row.written_at) }));
}

// ---- runs ------------------------------------------------------------------

export async function insertRun(db, summary) {
  await db.query(
    'INSERT INTO runs (id, mode, dry_run, limit_n, started_at, status) VALUES ($1, $2, $3, $4, $5::timestamptz, $6)',
    [summary.runId, summary.mode, summary.dryRun, summary.limit ?? null, summary.startedAt, 'running'],
  );
}

export async function finishRun(db, summary, { compact, reportMarkdown = null }) {
  await db.query(
    `UPDATE runs SET finished_at = $2::timestamptz, status = $3, error = $4, state_saved = $5, summary = $6::jsonb, report_markdown = $7 WHERE id = $1`,
    [summary.runId, summary.finishedAt, summary.status, summary.error || null, Boolean(summary.stateSaved), JSON.stringify(compact), reportMarkdown],
  );
}

function runRow(row) {
  if (!row) return null;
  return {
    runId: row.id,
    mode: row.mode,
    dryRun: row.dry_run,
    limit: row.limit_n,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    error: row.error,
    stateSaved: row.state_saved,
    summary: row.summary,
    reportMarkdown: row.report_markdown,
  };
}

/** The most recent run, optionally of given modes. Runs still in progress are included. */
export async function lastRun(db, { modes = null } = {}) {
  const { rows } = modes
    ? await db.query(`SELECT * FROM runs WHERE mode = ANY(${ID_ARRAY(1)}) ORDER BY started_at DESC, finished_at DESC NULLS FIRST LIMIT 1`, [JSON.stringify(modes)])
    : await db.query('SELECT * FROM runs ORDER BY started_at DESC, finished_at DESC NULLS FIRST LIMIT 1');
  return runRow(rows[0]);
}

/**
 * Link health as the most recent finished run found it (engine/health.js), or
 * null before the first such run. A run in progress or one that failed before
 * the associations were checked has none, so an earlier run's is returned.
 */
export async function lastLinkHealth(db) {
  const { rows } = await db.query(
    `SELECT id, mode, dry_run, limit_n, finished_at, summary->'health' AS health,
            summary->'orphanArchive' AS orphan_archive, summary->'partsDeal' AS parts_deal,
            summary->'confidenceCheck' AS confidence_check, summary->'dealAmount' AS deal_amount
     FROM runs
     WHERE mode IN ('incremental', 'full') AND finished_at IS NOT NULL AND jsonb_typeof(summary->'health') = 'array'
     ORDER BY started_at DESC, finished_at DESC LIMIT 1`,
  );
  const row = rows[0];
  if (!row) return null;
  const steps = { orphanArchive: row.orphan_archive ?? null, partsDeal: row.parts_deal ?? null, confidenceCheck: row.confidence_check ?? null, dealAmount: row.deal_amount ?? null };
  return { runId: row.id, mode: row.mode, dryRun: row.dry_run, limit: row.limit_n, finishedAt: row.finished_at, groups: row.health, steps };
}

export async function getRun(db, id) {
  const { rows } = await db.query('SELECT * FROM runs WHERE id = $1', [id]);
  return runRow(rows[0]);
}

export async function pruneRuns(db, before) {
  const result = await db.query(`DELETE FROM runs WHERE started_at < $1::timestamptz AND mode IN ('incremental', 'full')`, [iso(before)]);
  return result.rowCount;
}

/**
 * Runs left in "running" by a process that died. A live run that holds the
 * run lock knows every other live run is dead; dry runs are closed by age.
 */
export async function closeAbandonedRuns(db, { holdsLock, dryRunsBefore, now }) {
  const reason = 'the process stopped before the run finished';
  if (holdsLock) {
    await db.query(
      `UPDATE runs SET status = 'failed', error = $1, finished_at = $2::timestamptz WHERE status = 'running' AND NOT dry_run`,
      [reason, iso(now)],
    );
  }
  await db.query(
    `UPDATE runs SET status = 'failed', error = $1, finished_at = $2::timestamptz WHERE status = 'running' AND started_at < $3::timestamptz`,
    [reason, iso(now), iso(dryRunsBefore)],
  );
}

export async function insertActions(db, { runId, ruleId, fromType, toType, links, now }) {
  for (const group of chunk(links, BULK * 5)) {
    const rows = group.map((link) => ({ from_id: link.fromId, to_id: link.toId, result: link.planned ? 'planned' : 'created' }));
    await db.query(
      `INSERT INTO association_actions (run_id, rule_id, from_object_type, from_id, to_object_type, to_id, result, created_at)
       SELECT $1, $2, $3, x.from_id, $4, x.to_id, x.result, $6::timestamptz
       FROM jsonb_to_recordset($5::jsonb) AS x(from_id text, to_id text, result text)`,
      [runId, ruleId, fromType, toType, JSON.stringify(rows), iso(now)],
    );
  }
}

// ---- review items ----------------------------------------------------------

/**
 * Brings the open review list of one rule in line with what this run found.
 * Only differences are written: new items are added, items whose reason
 * changed are updated, and items that no longer apply are closed.
 * An item is { id, status, key, detail, context, reason, vars }; reason is the
 * Link Health reason code and vars the values its action sentence uses.
 */
export async function saveReviewItems(db, { ruleId, items, now }) {
  const { rows } = await db.query(
    'SELECT hubspot_id, status, match_key, detail, context, reason, vars FROM review_items WHERE rule_id = $1 AND resolved_at IS NULL',
    [ruleId],
  );
  const open = new Map(rows.map((row) => [row.hubspot_id, row]));
  const current = new Set();
  const changed = [];
  for (const item of items) {
    current.add(item.id);
    const before = open.get(item.id);
    const key = item.key || '';
    const detail = item.detail || '';
    const context = item.context ?? null;
    const reason = item.reason ?? null;
    const vars = item.vars ?? null;
    if (!before || before.status !== item.status || before.match_key !== key || before.detail !== detail
      || (before.reason ?? null) !== reason
      || canonicalJson(before.context ?? null) !== canonicalJson(context)
      || canonicalJson(before.vars ?? null) !== canonicalJson(vars)) {
      changed.push({ id: item.id, status: item.status, key, detail, context, reason, vars });
    }
  }
  const resolved = [...open.keys()].filter((id) => !current.has(id));

  for (const group of chunk(changed, BULK * 2)) {
    await db.query(
      `INSERT INTO review_items (rule_id, hubspot_id, status, match_key, detail, context, reason, vars, first_seen_at, updated_at)
       SELECT $1, x.id, x.status, x.key, x.detail, NULLIF(x.context, 'null'::jsonb), x.reason, NULLIF(x.vars, 'null'::jsonb), $3::timestamptz, $3::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(id text, status text, key text, detail text, context jsonb, reason text, vars jsonb)
       ON CONFLICT (rule_id, hubspot_id) DO UPDATE SET
         status = EXCLUDED.status,
         match_key = EXCLUDED.match_key,
         detail = EXCLUDED.detail,
         context = EXCLUDED.context,
         reason = EXCLUDED.reason,
         vars = EXCLUDED.vars,
         first_seen_at = CASE WHEN review_items.resolved_at IS NULL THEN review_items.first_seen_at ELSE EXCLUDED.first_seen_at END,
         updated_at = EXCLUDED.updated_at,
         resolved_at = NULL`,
      [ruleId, JSON.stringify(group), iso(now)],
    );
  }
  for (const group of chunk(resolved, BULK * 5)) {
    await db.query(
      `UPDATE review_items SET resolved_at = $3::timestamptz, updated_at = $3::timestamptz
       WHERE rule_id = $1 AND resolved_at IS NULL AND hubspot_id = ANY(${ID_ARRAY(2)})`,
      [ruleId, idList(group), iso(now)],
    );
  }
  return { added: changed.length, resolved: resolved.length };
}

export async function openReviewCounts(db) {
  const { rows } = await db.query(
    'SELECT rule_id, status, count(*)::int AS n FROM review_items WHERE resolved_at IS NULL GROUP BY rule_id, status ORDER BY rule_id, status',
  );
  return rows.map((row) => ({ ruleId: row.rule_id, status: row.status, count: row.n }));
}

/** Open review items counted by rule and Link Health reason code. reason is '' for an item that has none yet. */
export async function openReviewReasonCounts(db) {
  const { rows } = await db.query(
    `SELECT rule_id, COALESCE(reason, '') AS reason, count(*)::int AS n FROM review_items
     WHERE resolved_at IS NULL GROUP BY rule_id, COALESCE(reason, '') ORDER BY rule_id, 2`,
  );
  return rows.map((row) => ({ ruleId: row.rule_id, reason: row.reason, count: row.n }));
}

const REVIEW_COLUMNS = 'rule_id, hubspot_id, status, match_key, detail, context, reason, vars, first_seen_at';

const reviewItemRow = (row) => ({
  id: row.hubspot_id,
  ruleId: row.rule_id,
  status: row.status,
  key: row.match_key,
  detail: row.detail,
  context: row.context ?? null,
  reason: row.reason ?? null,
  vars: row.vars ?? null,
  firstSeenAt: iso(row.first_seen_at),
});

export async function openReviewItems(db, ruleId) {
  const { rows } = await db.query(
    `SELECT ${REVIEW_COLUMNS} FROM review_items
     WHERE rule_id = $1 AND resolved_at IS NULL ORDER BY length(hubspot_id), hubspot_id`,
    [ruleId],
  );
  return rows.map((row) => ({ ...reviewItemRow(row), firstSeenAt: row.first_seen_at }));
}

/**
 * Open review items of one rule and one status, newest first (admin page).
 * limit null returns them all, up to max.
 */
export async function reviewItemsList(db, { ruleId, status, limit = null, offset = 0, max = 100_000 }) {
  const { rows } = await db.query(
    `SELECT ${REVIEW_COLUMNS} FROM review_items
     WHERE rule_id = $1 AND status = $2 AND resolved_at IS NULL
     ORDER BY first_seen_at DESC, length(hubspot_id), hubspot_id LIMIT $3 OFFSET $4`,
    [ruleId, status, limit ?? max, offset],
  );
  return rows.map(reviewItemRow);
}

/**
 * Open review items of one line (the rules that link the same two record
 * types), newest first. reasons null lists every reason; otherwise only the
 * given reason codes, where '' stands for an item without one.
 */
export async function reviewItemsOfLine(db, { ruleIds, reasons = null, limit = null, offset = 0, max = 100_000 }) {
  const { rows } = await db.query(
    `SELECT ${REVIEW_COLUMNS} FROM review_items
     WHERE rule_id = ANY(${ID_ARRAY(1)}) AND resolved_at IS NULL
       AND ($2::jsonb IS NULL OR COALESCE(reason, '') = ANY(${ID_ARRAY(2)}))
     ORDER BY first_seen_at DESC, length(hubspot_id), hubspot_id LIMIT $3 OFFSET $4`,
    [JSON.stringify(ruleIds), reasons ? JSON.stringify(reasons) : null, limit ?? max, offset],
  );
  return rows.map(reviewItemRow);
}

/** Open review items of one list whatever the reason, newest first (the deals held by the deal quote number step). */
export async function reviewItemsOfRule(db, { ruleId, limit = null, offset = 0, max = 100_000 }) {
  const { rows } = await db.query(
    `SELECT ${REVIEW_COLUMNS} FROM review_items
     WHERE rule_id = $1 AND resolved_at IS NULL
     ORDER BY first_seen_at DESC, length(hubspot_id), hubspot_id LIMIT $2 OFFSET $3`,
    [ruleId, limit ?? max, offset],
  );
  return rows.map(reviewItemRow);
}

/** The mapped values of staged records, by record ID: Map(id -> properties). Records that are gone are left out. */
export async function stagedProperties(db, { objectKey, ids }) {
  const out = new Map();
  for (const group of chunk([...ids], BULK * 5)) {
    const { rows } = await db.query(
      `SELECT hubspot_id, properties FROM staging_records
       WHERE object_key = $1 AND hubspot_id = ANY(${ID_ARRAY(2)})`,
      [objectKey, idList(group)],
    );
    for (const row of rows) out.set(row.hubspot_id, row.properties || {});
  }
  return out;
}

/** When the review lists were last brought up to date: when the latest live run that saved its findings finished. */
export async function reviewListsAsOf(db) {
  const { rows } = await db.query(
    `SELECT started_at, finished_at FROM runs
     WHERE state_saved AND NOT dry_run AND mode IN ('incremental', 'full') AND finished_at IS NOT NULL
     ORDER BY started_at DESC LIMIT 1`,
  );
  return rows.length ? iso(rows[0].finished_at) : null;
}

// ---- the steps that archive, create or change records ----------------------

/** Staged records by ID, with when HubSpot says each was created: Map(id -> { properties, createdAt }). Records that are gone are left out. */
export async function stagedRecordInfo(db, { objectKey, ids }) {
  const out = new Map();
  for (const group of chunk([...ids], BULK * 5)) {
    const { rows } = await db.query(
      `SELECT hubspot_id, properties, hs_created_at FROM staging_records
       WHERE object_key = $1 AND missing_since IS NULL AND hubspot_id = ANY(${ID_ARRAY(2)})`,
      [objectKey, idList(group)],
    );
    for (const row of rows) out.set(row.hubspot_id, { properties: row.properties || {}, createdAt: row.hs_created_at ? iso(row.hs_created_at) : null });
  }
  return out;
}

/**
 * The distinct values of one property (trimmed, lower case) among the staged
 * records of an object whose other property holds one of the given values
 * (compared trimmed, without regard to case). Blank values are left out.
 */
export async function stagedValuesWhere(db, { objectKey, property, whereProperty, whereValues }) {
  const { rows } = await db.query(
    `SELECT DISTINCT lower(btrim(properties->>$2)) AS value FROM staging_records
     WHERE object_key = $1 AND hubspot_id IS NOT NULL AND missing_since IS NULL
       AND coalesce(btrim(properties->>$2), '') <> ''
       AND lower(btrim(properties->>$3)) = ANY(${ID_ARRAY(4)})`,
    [objectKey, property, whereProperty, idList(whereValues.map((v) => String(v).trim().toLowerCase()))],
  );
  return new Set(rows.map((row) => row.value));
}

/**
 * Every staged quote that is on a deal, with the confidence each carries and
 * the quote's lines: one row per quote, deal and line (line_id is null for a
 * quote without lines), from the staged associations. Used by the confidence
 * check; reads nothing from HubSpot. A property that is not mapped is passed
 * as null and read as blank.
 */
export async function confidenceRows(db, { lineKey, lineType, headerKey, headerType, dealKey, dealType, lineProperty, quoteProperty = null, dealProperty, dealFallbackProperty = null, quoteNumberProperty = null, closedProperty = null }) {
  // Single-table reads, joined here. One statement that joins records to associations to records
  // takes minutes on a portal of this size: associations are keyed by their from side only.
  const records = async (objectKey, properties) => {
    const names = properties.map((name) => name ?? '');
    const { rows } = await db.query(
      `SELECT hubspot_id, ${names.map((_, i) => `properties->>$${i + 2} AS p${i}`).join(', ')}
       FROM staging_records WHERE object_key = $1 AND hubspot_id IS NOT NULL AND missing_since IS NULL`,
      [objectKey, ...names],
    );
    return new Map(rows.map((row) => [row.hubspot_id, names.map((_, i) => row[`p${i}`])]));
  };
  const byId = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  const headers = await records(headerKey, [quoteNumberProperty, quoteProperty]);
  const deals = await records(dealKey, [dealProperty, dealFallbackProperty, closedProperty]);
  const lines = await records(lineKey, [lineProperty]);

  const linesOf = new Map();
  for (const { fromId, toId } of await stagedAssociationPairs(db, { fromType: lineType, toType: headerType })) {
    if (!lines.has(fromId)) continue;
    if (!linesOf.has(toId)) linesOf.set(toId, []);
    linesOf.get(toId).push(fromId);
  }
  for (const list of linesOf.values()) list.sort(byId);

  const pairs = (await stagedAssociationPairs(db, { fromType: headerType, toType: dealType }))
    .filter(({ fromId, toId }) => headers.has(fromId) && deals.has(toId))
    .sort((a, b) => byId(a.fromId, b.fromId) || byId(a.toId, b.toId));
  const rows = [];
  for (const { fromId, toId } of pairs) {
    const [quoteNumber, quoteValue] = headers.get(fromId);
    const [dealValue, dealFallback, dealClosed] = deals.get(toId);
    const base = { headerId: fromId, quoteNumber, quoteValue, dealId: toId, dealValue, dealFallback, dealClosed: String(dealClosed).toLowerCase() === 'true' };
    const own = linesOf.get(fromId);
    if (!own) rows.push({ ...base, lineId: null, lineValue: null });
    else for (const lineId of own) rows.push({ ...base, lineId, lineValue: lines.get(lineId)[0] });
  }
  return rows;
}

/** Keeps every record a live run archived: which record, its key values as they were, why, by which run. rows: [{ objectKey, objectType, id, recordKey, quoteNumber, reason, properties, createdAt }]. */
export async function insertRecordArchives(db, { runId, rows, now }) {
  for (const group of chunk(rows, BULK)) {
    const data = group.map((r) => ({ object_key: r.objectKey, object_type: r.objectType, hubspot_id: String(r.id), record_key: String(r.recordKey ?? ''), quote_number: String(r.quoteNumber ?? ''), reason: r.reason, properties: r.properties || {}, created: r.createdAt || null }));
    await db.query(
      `INSERT INTO record_archives (run_id, object_key, object_type, hubspot_id, record_key, quote_number, reason, properties, hs_created_at, archived_at)
       SELECT $1, x.object_key, x.object_type, x.hubspot_id, x.record_key, x.quote_number, x.reason, x.properties, x.created, $3::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(object_key text, object_type text, hubspot_id text, record_key text, quote_number text, reason text, properties jsonb, created timestamptz)`,
      [runId, JSON.stringify(data), iso(now)],
    );
  }
}

/** How many records the service archived, by object: { objectKey: count }. */
export async function recordArchiveCounts(db) {
  const { rows } = await db.query('SELECT object_key, count(*)::int AS n FROM record_archives GROUP BY object_key');
  return Object.fromEntries(rows.map((row) => [row.object_key, row.n]));
}

/** The records the service archived, newest first, each with what became of it (outcome, liveId). */
export async function recordArchives(db, { limit = 100_000 } = {}) {
  const { rows } = await db.query(
    `SELECT run_id, object_key, object_type, hubspot_id, record_key, quote_number, reason, properties, hs_created_at, archived_at, outcome, outcome_at, live_hubspot_id FROM record_archives
     ORDER BY archived_at DESC, length(hubspot_id), hubspot_id LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({ runId: row.run_id, objectKey: row.object_key, objectType: row.object_type, id: row.hubspot_id, recordKey: row.record_key, quoteNumber: row.quote_number, reason: row.reason, properties: row.properties || {}, createdAt: row.hs_created_at ? iso(row.hs_created_at) : null, archivedAt: iso(row.archived_at), outcome: row.outcome ?? null, outcomeAt: row.outcome_at ? iso(row.outcome_at) : null, liveId: row.live_hubspot_id ?? null }));
}

/** How many archived records of one object are settled, by outcome: { returned, restored, superseded, open }. */
export async function recordArchiveOutcomes(db, { objectKey }) {
  const { rows } = await db.query(
    "SELECT coalesce(outcome, 'open') AS outcome, count(*)::int AS n FROM record_archives WHERE object_key = $1 GROUP BY 1",
    [objectKey],
  );
  return { returned: 0, restored: 0, superseded: 0, open: 0, ...Object.fromEntries(rows.map((row) => [row.outcome, row.n])) };
}

/** The archived records of one object that are not settled yet, newest first: [{ rowId, id, recordKey, quoteNumber, properties, archivedAt }]. */
export async function openRecordArchives(db, { objectKey }) {
  const { rows } = await db.query(
    `SELECT id, hubspot_id, record_key, quote_number, properties, archived_at FROM record_archives
     WHERE object_key = $1 AND outcome IS NULL ORDER BY archived_at DESC, id DESC`,
    [objectKey],
  );
  return rows.map((row) => ({ rowId: String(row.id), id: row.hubspot_id, recordKey: row.record_key, quoteNumber: row.quote_number, properties: row.properties || {}, archivedAt: iso(row.archived_at) }));
}

/** Records what became of archived records. rows: [{ rowId, outcome, liveId, properties }]; a row that is settled already is left as it is. */
export async function settleRecordArchives(db, { runId, rows, now }) {
  for (const group of chunk(rows, BULK)) {
    const data = group.map((r) => ({ id: String(r.rowId), outcome: r.outcome, live: r.liveId === null || r.liveId === undefined ? null : String(r.liveId), properties: r.properties ?? null }));
    await db.query(
      `UPDATE record_archives AS a SET outcome = x.outcome, outcome_at = $3::timestamptz, outcome_run_id = $1, live_hubspot_id = x.live, restored_properties = x.properties
       FROM jsonb_to_recordset($2::jsonb) AS x(id text, outcome text, live text, properties jsonb)
       WHERE a.id = x.id::bigint AND a.outcome IS NULL`,
      [runId, JSON.stringify(data), iso(now)],
    );
  }
}

/** The archived records one run created again, of one object, as the database holds them. */
export async function recordRestoresOfRun(db, { runId, objectKey }) {
  const { rows } = await db.query(
    `SELECT hubspot_id, live_hubspot_id, record_key, quote_number, restored_properties FROM record_archives
     WHERE outcome_run_id = $1 AND object_key = $2 AND outcome = 'restored' ORDER BY length(hubspot_id), hubspot_id`,
    [runId, objectKey],
  );
  return rows.map((row) => ({ id: row.hubspot_id, liveId: row.live_hubspot_id, recordKey: row.record_key, quoteNumber: row.quote_number, properties: row.restored_properties || {} }));
}

/** Keeps every flag a live run set or cleared. rows: [{ objectKey, objectType, id, recordKey, quoteNumber, property, value, reason }]. */
export async function insertRecordFlagChanges(db, { runId, rows, now }) {
  for (const group of chunk(rows, BULK)) {
    const data = group.map((r) => ({ object_key: r.objectKey, object_type: r.objectType, hubspot_id: String(r.id), record_key: String(r.recordKey ?? ''), quote_number: String(r.quoteNumber ?? ''), property: r.property, value: String(r.value ?? ''), reason: r.reason }));
    await db.query(
      `INSERT INTO record_flag_changes (run_id, object_key, object_type, hubspot_id, record_key, quote_number, property, value, reason, changed_at)
       SELECT $1, x.object_key, x.object_type, x.hubspot_id, x.record_key, x.quote_number, x.property, x.value, x.reason, $3::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(object_key text, object_type text, hubspot_id text, record_key text, quote_number text, property text, value text, reason text)`,
      [runId, JSON.stringify(data), iso(now)],
    );
  }
}

/** How many flags one run set and cleared on the records of one object, as the database holds them: { set, cleared }. */
export async function recordFlagChangesOfRun(db, { runId, objectKey }) {
  const { rows } = await db.query(
    "SELECT (value <> '') AS is_set, count(*)::int AS n FROM record_flag_changes WHERE run_id = $1 AND object_key = $2 GROUP BY 1",
    [runId, objectKey],
  );
  const out = { set: 0, cleared: 0 };
  for (const row of rows) out[row.is_set ? 'set' : 'cleared'] = row.n;
  return out;
}

/** The records one run archived of one object, as the database holds them. */
export async function recordArchivesOfRun(db, { runId, objectKey }) {
  const { rows } = await db.query(
    `SELECT hubspot_id, record_key, quote_number, reason, properties, archived_at FROM record_archives
     WHERE run_id = $1 AND object_key = $2 ORDER BY length(hubspot_id), hubspot_id`,
    [runId, objectKey],
  );
  return rows.map((row) => ({ id: row.hubspot_id, recordKey: row.record_key, quoteNumber: row.quote_number, reason: row.reason, properties: row.properties || {}, archivedAt: iso(row.archived_at) }));
}

/** Keeps every deal a live run created: which deal, for which quote, with which values and associations. rows: [{ dealId, headerId, quoteNumber, partsClass, properties, associations }]. */
export async function insertPartsDealsCreated(db, { runId, rows, now }) {
  for (const group of chunk(rows, BULK)) {
    const data = group.map((r) => ({ deal_id: String(r.dealId), header_id: String(r.headerId ?? ''), quote_number: String(r.quoteNumber ?? ''), parts_class: r.partsClass ?? '', properties: r.properties || {}, associations: r.associations || [] }));
    await db.query(
      `INSERT INTO parts_deals_created (run_id, deal_id, header_id, quote_number, parts_class, properties, associations, created_at)
       SELECT $1, x.deal_id, x.header_id, x.quote_number, x.parts_class, x.properties, x.associations, $3::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(deal_id text, header_id text, quote_number text, parts_class text, properties jsonb, associations jsonb)`,
      [runId, JSON.stringify(data), iso(now)],
    );
  }
}

export async function partsDealsCreatedCount(db) {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM parts_deals_created');
  return rows[0].n;
}

/** The deals the service created, newest first. */
export async function partsDealsCreated(db, { limit = 100_000 } = {}) {
  const { rows } = await db.query(
    `SELECT run_id, deal_id, header_id, quote_number, parts_class, properties, associations, created_at FROM parts_deals_created
     ORDER BY created_at DESC, length(deal_id), deal_id LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({ runId: row.run_id, dealId: row.deal_id, headerId: row.header_id, quoteNumber: row.quote_number, partsClass: row.parts_class, properties: row.properties || {}, associations: row.associations || [], createdAt: iso(row.created_at) }));
}

/** Keeps every deal amount a live run changed, with the amount before, so a change can be put back. rows: [{ dealId, headerId, quoteNumber, from, to, dealClosed }]. */
export async function insertDealAmountChanges(db, { runId, rows, now }) {
  for (const group of chunk(rows, BULK)) {
    const data = group.map((r) => ({ deal_id: String(r.dealId), header_id: String(r.headerId), quote_number: String(r.quoteNumber ?? ''), amount_before: String(r.from ?? ''), amount_after: String(r.to ?? ''), deal_closed: Boolean(r.dealClosed) }));
    await db.query(
      `INSERT INTO deal_amount_changes (run_id, deal_id, header_id, quote_number, amount_before, amount_after, deal_closed, changed_at)
       SELECT $1, x.deal_id, x.header_id, x.quote_number, x.amount_before, x.amount_after, x.deal_closed, $3::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(deal_id text, header_id text, quote_number text, amount_before text, amount_after text, deal_closed boolean)`,
      [runId, JSON.stringify(data), iso(now)],
    );
  }
}

export async function dealAmountChangeCount(db) {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM deal_amount_changes');
  return rows[0].n;
}

/** The deal amounts one run changed, as the database holds them. */
export async function dealAmountChangesOfRun(db, { runId }) {
  const { rows } = await db.query(
    `SELECT deal_id, header_id, quote_number, amount_before, amount_after, deal_closed FROM deal_amount_changes
     WHERE run_id = $1 ORDER BY length(deal_id), deal_id`,
    [runId],
  );
  return rows.map((row) => ({ dealId: row.deal_id, headerId: row.header_id, quoteNumber: row.quote_number, from: row.amount_before, to: row.amount_after, dealClosed: row.deal_closed }));
}

/** The deal amounts the service changed, newest first. */
export async function dealAmountChanges(db, { limit = 100_000 } = {}) {
  const { rows } = await db.query(
    `SELECT run_id, deal_id, header_id, quote_number, amount_before, amount_after, deal_closed, changed_at FROM deal_amount_changes
     ORDER BY changed_at DESC, id DESC LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({ runId: row.run_id, dealId: row.deal_id, headerId: row.header_id, quoteNumber: row.quote_number, from: row.amount_before, to: row.amount_after, dealClosed: row.deal_closed, changedAt: iso(row.changed_at) }));
}

// ---- run lock --------------------------------------------------------------

/** Takes the single run lock. Returns false when another holder has it and it is not stale. */
export async function acquireRunLock(db, { holder, now, staleAfterMs }) {
  const staleBefore = new Date(new Date(now).getTime() - staleAfterMs).toISOString();
  const { rows } = await db.query(
    `INSERT INTO run_lock (id, holder, taken_at) VALUES (1, $1, $2::timestamptz)
     ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, taken_at = EXCLUDED.taken_at
       WHERE run_lock.taken_at < $3::timestamptz
     RETURNING holder`,
    [holder, iso(now), staleBefore],
  );
  return rows.length === 1;
}

/** Heartbeat: a running holder keeps its lock fresh so only a dead process's lock goes stale. */
export async function touchRunLock(db, holder, now) {
  await db.query('UPDATE run_lock SET taken_at = $2::timestamptz WHERE id = 1 AND holder = $1', [holder, iso(now)]);
}

export async function releaseRunLock(db, holder) {
  await db.query('DELETE FROM run_lock WHERE id = 1 AND holder = $1', [holder]);
}

// ---- alert settings and state ----------------------------------------------

/** Creates the settings row from the service variables the first time only; later edits in the admin page win. */
export async function ensureAlertSettings(db, { emailRecipients = [], repeatMinutes = 60, now }) {
  await db.query(
    `INSERT INTO alert_settings (id, enabled, email_recipients, repeat_minutes, updated_at)
     VALUES (1, true, $1::jsonb, $2, $3::timestamptz) ON CONFLICT (id) DO NOTHING`,
    [JSON.stringify(emailRecipients), repeatMinutes, iso(now)],
  );
  await db.query('INSERT INTO alert_state (id, failing) VALUES (1, false) ON CONFLICT (id) DO NOTHING');
}

export async function getAlertSettings(db) {
  const { rows } = await db.query('SELECT enabled, email_recipients, repeat_minutes, updated_at FROM alert_settings WHERE id = 1');
  const row = rows[0];
  if (!row) return { enabled: true, emailRecipients: [], repeatMinutes: 60, updatedAt: null };
  return { enabled: row.enabled, emailRecipients: row.email_recipients, repeatMinutes: row.repeat_minutes, updatedAt: row.updated_at };
}

export async function saveAlertSettings(db, { enabled, emailRecipients, repeatMinutes, now }) {
  await db.query(
    `INSERT INTO alert_settings (id, enabled, email_recipients, repeat_minutes, updated_at)
     VALUES (1, $1, $2::jsonb, $3, $4::timestamptz)
     ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, email_recipients = EXCLUDED.email_recipients,
       repeat_minutes = EXCLUDED.repeat_minutes, updated_at = EXCLUDED.updated_at`,
    [Boolean(enabled), JSON.stringify(emailRecipients), repeatMinutes, iso(now)],
  );
}

export async function getAlertState(db) {
  const { rows } = await db.query('SELECT failing, last_alert_at, last_sent_at, last_subject, last_result FROM alert_state WHERE id = 1');
  const row = rows[0];
  if (!row) return { failing: false, lastAlertAt: null, lastSentAt: null, lastSubject: null, lastResult: null };
  return { failing: row.failing, lastAlertAt: row.last_alert_at, lastSentAt: row.last_sent_at, lastSubject: row.last_subject, lastResult: row.last_result };
}

/** lastSentAt, lastSubject and lastResult are only overwritten when given. */
export async function saveAlertState(db, { failing, lastAlertAt, lastSentAt = null, lastSubject = null, lastResult = null }) {
  await db.query(
    `INSERT INTO alert_state (id, failing, last_alert_at, last_sent_at, last_subject, last_result)
     VALUES (1, $1, $2::timestamptz, $3::timestamptz, $4, $5::jsonb)
     ON CONFLICT (id) DO UPDATE SET failing = EXCLUDED.failing, last_alert_at = EXCLUDED.last_alert_at,
       last_sent_at = COALESCE(EXCLUDED.last_sent_at, alert_state.last_sent_at),
       last_subject = COALESCE(EXCLUDED.last_subject, alert_state.last_subject),
       last_result = COALESCE(EXCLUDED.last_result, alert_state.last_result)`,
    [Boolean(failing), iso(lastAlertAt), iso(lastSentAt), lastSubject, lastResult === null ? null : JSON.stringify(lastResult)],
  );
}

// ---- run schedule ----------------------------------------------------------

/** The schedule saved on the admin page, or null while the RUN_INTERVAL_MINUTES variable applies. */
export async function getScheduleSettings(db) {
  const { rows } = await db.query('SELECT enabled, interval_minutes, updated_at FROM schedule_settings WHERE id = 1');
  const row = rows[0];
  return row ? { enabled: row.enabled, intervalMinutes: Number(row.interval_minutes), updatedAt: row.updated_at } : null;
}

export async function saveScheduleSettings(db, { enabled, intervalMinutes, now }) {
  await db.query(
    `INSERT INTO schedule_settings (id, enabled, interval_minutes, updated_at)
     VALUES (1, $1, $2, $3::timestamptz)
     ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, interval_minutes = EXCLUDED.interval_minutes,
       updated_at = EXCLUDED.updated_at`,
    [Boolean(enabled), intervalMinutes, iso(now)],
  );
}

// ---- admin page password ---------------------------------------------------

/** The password set on the admin page, as hashes, or null while the ADMIN_PASSWORD variable is the password. */
export async function getAdminPassword(db) {
  const { rows } = await db.query('SELECT password_hash, variable_hash, changed_at FROM admin_password WHERE id = 1');
  const row = rows[0];
  return row ? { passwordHash: row.password_hash, variableHash: row.variable_hash, changedAt: row.changed_at } : null;
}

export async function saveAdminPassword(db, { passwordHash, variableHash, now }) {
  await db.query(
    `INSERT INTO admin_password (id, password_hash, variable_hash, changed_at)
     VALUES (1, $1, $2, $3::timestamptz)
     ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash, variable_hash = EXCLUDED.variable_hash,
       changed_at = EXCLUDED.changed_at`,
    [passwordHash, variableHash, iso(now)],
  );
}

/** Removes the stored password that was set under the given variable hash, and no newer one. */
export async function clearAdminPassword(db, { variableHash }) {
  const { rowCount } = await db.query('DELETE FROM admin_password WHERE id = 1 AND variable_hash = $1', [variableHash]);
  return rowCount > 0;
}

// ---- contact cleanup backup (Item B2) --------------------------------------

/** rows: [{ headerId, headerKey, fromType, toType, toId, types, result }] */
export async function insertRemovals(db, { runId, rows, now }) {
  for (const group of chunk(rows, BULK * 2)) {
    const payload = group.map((r) => ({
      header_id: r.headerId,
      header_key: r.headerKey || '',
      from_type: r.fromType,
      to_type: r.toType,
      to_id: r.toId,
      types: r.types || [],
      result: r.result,
    }));
    await db.query(
      `INSERT INTO contact_cleanup_removals (run_id, header_id, header_key, from_object_type, to_object_type, to_id, types, result, created_at)
       SELECT $1, x.header_id, x.header_key, x.from_type, x.to_type, x.to_id, x.types, x.result, $3::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(header_id text, header_key text, from_type text, to_type text, to_id text, types jsonb, result text)`,
      [runId, JSON.stringify(payload), iso(now)],
    );
  }
}

export async function setRemovalResults(db, { runId, toType, pairs, result }) {
  for (const group of chunk(pairs, BULK * 2)) {
    await db.query(
      `UPDATE contact_cleanup_removals r SET result = $4
       FROM jsonb_to_recordset($2::jsonb) AS x(header_id text, to_id text)
       WHERE r.run_id = $1 AND r.to_object_type = $3 AND r.header_id = x.header_id AND r.to_id = x.to_id`,
      [runId, JSON.stringify(group.map((p) => ({ header_id: p.fromId, to_id: p.toId }))), toType, result],
    );
  }
}

export async function removalsForRun(db, runId) {
  const { rows } = await db.query(
    `SELECT header_id, header_key, from_object_type, to_object_type, to_id, types, result, restored_at
     FROM contact_cleanup_removals WHERE run_id = $1 ORDER BY id`,
    [runId],
  );
  return rows.map((row) => ({
    headerId: row.header_id,
    headerKey: row.header_key,
    fromType: row.from_object_type,
    toType: row.to_object_type,
    toId: row.to_id,
    types: row.types,
    result: row.result,
    restoredAt: row.restored_at,
  }));
}

export async function markRemovalsRestored(db, { runId, pairs, toType, now }) {
  for (const group of chunk(pairs, BULK * 2)) {
    await db.query(
      `UPDATE contact_cleanup_removals r SET restored_at = $4::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(header_id text, to_id text)
       WHERE r.run_id = $1 AND r.to_object_type = $3 AND r.header_id = x.header_id AND r.to_id = x.to_id`,
      [runId, JSON.stringify(group.map((p) => ({ header_id: p.fromId, to_id: p.toId }))), toType, iso(now)],
    );
  }
}
