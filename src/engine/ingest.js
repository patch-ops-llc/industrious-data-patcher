import { enabledRules, mergedPolicy, propertiesFor } from '../config.js';
import { getCursor, getDisplayProperties, markMissing, saveCursor, saveMergedLookups, upsertRecords } from '../db/store.js';
import { displayPropertyNames, resolveDisplay } from './display.js';

/** Objects that have to be in the staging database: both sides of every enabled rule, plus the deal amount and deal quote number objects. */
export function objectsToIngest(mapping, { extraRules = [] } = {}) {
  const used = new Set();
  for (const rule of [...enabledRules(mapping), ...extraRules]) {
    used.add(rule.from);
    used.add(rule.to);
  }
  if (mapping.dealAmount.enabled) {
    used.add(mapping.dealAmount.header);
    used.add(mapping.dealAmount.deal);
  }
  if (mapping.dealQuoteNumber?.enabled) {
    used.add(mapping.dealQuoteNumber.header);
    used.add(mapping.dealQuoteNumber.deal);
  }
  return Object.keys(mapping.objects).filter((key) => used.has(key));
}

/**
 * The optional properties of an object (objects.<key>.optional) that the
 * portal does not have: they are left out of the read, so a property name
 * that turns out not to exist does not stop the run. When HubSpot cannot be
 * asked, the ones the last full read did not carry are left out.
 */
async function missingOptionalProperties(api, obj, cursor, logger) {
  const optional = [...new Set((obj.optional || []).map((key) => obj.properties[key]).filter(Boolean))];
  if (optional.length === 0) return [];
  try {
    const existing = new Set((await api.properties(obj.objectType)).map((p) => p.name));
    return optional.filter((name) => !existing.has(name));
  } catch (err) {
    logger?.warn('could not check the optional properties in HubSpot; the ones read before are used', { objectType: obj.objectType, error: err?.message || String(err) });
    return optional.filter((name) => !(cursor.propertiesRead || []).includes(name));
  }
}

/** The HubSpot properties read for an object: the mapped ones without the optional ones the portal lacks, plus the display ones. */
async function propertiesToRead(ctx, objectKey, cursor) {
  const { api, db, mapping } = ctx;
  const obj = mapping.objects[objectKey];
  let display = await resolveDisplay(api, obj, ctx.logger);
  if (display === false) display = await getDisplayProperties(db, objectKey);
  const leftOut = await missingOptionalProperties(api, obj, cursor, ctx.logger);
  if (leftOut.length) ctx.logger?.warn('optional properties are not in HubSpot and were left out of the read', { object: objectKey, properties: leftOut });
  const properties = [...new Set([...propertiesFor(mapping, objectKey).filter((name) => !leftOut.includes(name)), ...displayPropertyNames(display)])];
  return { properties, display, leftOut };
}

/**
 * Copies one object's records from HubSpot into the staging database.
 *
 * - The first time (or when full is asked for, or when the last full ingest
 *   is older than FULL_REFRESH_HOURS) every record is read, and staging rows
 *   HubSpot no longer returns are marked as missing. Every record is also
 *   read when the mapping asks for a property the last full ingest did not
 *   read, so that records staged earlier carry it too.
 * - After that only records created or modified since the previous ingest
 *   started are read, with a small overlap because HubSpot's search index
 *   can lag behind.
 *
 * This only reads from HubSpot. It runs in dry runs too: the staging copy is
 * the middleware's own database, not HubSpot.
 */
export async function ingestObject(ctx, objectKey, { full = false, runId, startedAt }) {
  const { api, db, mapping, settings } = ctx;
  const obj = mapping.objects[objectKey];
  const cursor = await getCursor(db, objectKey);
  const { properties, display, leftOut } = await propertiesToRead(ctx, objectKey, cursor);
  const refreshMs = settings.fullRefreshHours > 0 ? settings.fullRefreshHours * 3_600_000 : null;
  const stale = refreshMs !== null && cursor.fullIngestAt && new Date(startedAt).getTime() - new Date(cursor.fullIngestAt).getTime() >= refreshMs;
  const newProperties = !cursor.propertiesRead || properties.some((name) => !cursor.propertiesRead.includes(name));
  const doFull = full || !cursor.fullIngestAt || !cursor.changesSince || Boolean(stale) || newProperties;

  let filterGroups = [];
  let since = null;
  if (!doFull) {
    since = new Date(new Date(cursor.changesSince).getTime() - settings.changeOverlapMinutes * 60_000);
    const value = String(since.getTime());
    filterGroups = [
      { filters: [{ propertyName: obj.createdProperty, operator: 'GTE', value }] },
      { filters: [{ propertyName: obj.modifiedProperty, operator: 'GTE', value }] },
    ];
  }

  // On a full ingest everything is read, but only records created or modified
  // since the previous ingest count as changed.
  const changedFloor = doFull && cursor.changesSince
    ? new Date(cursor.changesSince).getTime() - settings.changeOverlapMinutes * 60_000
    : null;
  const isChanged = (record) => {
    if (!doFull) return true;
    if (changedFloor === null) return false;
    const stamps = [record.properties?.[obj.modifiedProperty], record.properties?.[obj.createdProperty], record.updatedAt, record.createdAt];
    return stamps.some((value) => value && Date.parse(value) >= changedFloor);
  };

  const changed = new Map();
  let read = 0;
  for await (const page of api.searchPages(obj.objectType, { filterGroups, properties })) {
    await upsertRecords(db, { objectKey, objectType: obj.objectType, records: page, runId, now: startedAt });
    read += page.length;
    for (const record of page) if (isChanged(record)) changed.set(String(record.id), record);
  }

  let markedMissing = 0;
  if (doFull) markedMissing = await markMissing(db, { objectKey, runId, now: startedAt });
  await saveCursor(db, objectKey, { changesSince: startedAt, fullIngestAt: doFull ? startedAt : null, propertiesRead: doFull ? properties : null, display });

  return {
    objectKey,
    mode: doFull ? 'full' : 'changes',
    since: since ? since.toISOString() : null,
    records: read,
    changedRecords: changed.size,
    markedMissing,
    ...(leftOut.length ? { missingOptional: leftOut } : {}),
    changed,
  };
}

const TRIM = "E' \\t\\r\\n\\u00a0'";

/**
 * Merged records, for a rule with resolveMerged (an Epicor Quote's
 * hubspot_deal_id onto the deal's record ID).
 *
 * When two deals are merged in HubSpot the surviving deal lists the IDs
 * merged into it (hs_merged_object_ids), and a quote may still carry one of
 * those. The surviving deals are in staging with that list, so the match
 * finds them (match.js). This step covers what staging has not seen yet: the
 * IDs on source records that match no staged target and no merged ID are
 * read from HubSpot by ID. HubSpot answers a merged ID with the surviving
 * record, and a record staging was behind on with the record itself; both
 * are copied into staging so the rule that follows can match them. An ID
 * HubSpot does not know stays unmatched.
 *
 * Read-only, so it runs in dry runs too. Returns the counts for the report.
 */
export async function resolveMergedTargets(ctx, rule, { runId, startedAt }) {
  const { api, db, mapping } = ctx;
  const policy = mergedPolicy(mapping, rule);
  if (!policy) return null;
  const fromObj = mapping.objects[rule.from];
  const toObj = mapping.objects[rule.to];
  const keyProperty = fromObj.properties[rule.match[0].from];
  const live = 'hubspot_id IS NOT NULL AND missing_since IS NULL';
  // An ID HubSpot did not return is not read again at every run: once per full refresh period is enough to notice a restored record.
  const retryHours = Number(ctx.settings?.fullRefreshHours) > 0 ? Number(ctx.settings.fullRefreshHours) : 24;
  const { rows } = await db.query(
    `WITH wanted AS (
       SELECT DISTINCT btrim(properties->>$2, ${TRIM}) AS id
       FROM staging_records WHERE object_key = $1 AND ${live}
     ),
     merged AS (
       SELECT m.id FROM staging_records t
       CROSS JOIN LATERAL regexp_split_to_table(coalesce(t.properties->>$4, ''), '[^0-9]+') AS m(id)
       WHERE t.object_key = $3 AND t.hubspot_id IS NOT NULL AND t.missing_since IS NULL AND m.id <> ''
     )
     SELECT w.id FROM wanted w
     WHERE w.id ~ '^[1-9][0-9]{0,18}$'
       AND NOT EXISTS (SELECT 1 FROM staging_records t WHERE t.object_key = $3 AND t.hubspot_id = w.id AND t.missing_since IS NULL)
       AND NOT EXISTS (SELECT 1 FROM merged m WHERE m.id = w.id)
       AND NOT EXISTS (SELECT 1 FROM merged_lookups l WHERE l.object_key = $3 AND l.hubspot_id = w.id AND l.looked_up_at > $5)
     ORDER BY length(w.id), w.id`,
    [rule.from, keyProperty, rule.to, policy.property, new Date(new Date(startedAt).getTime() - retryHours * 3_600_000).toISOString()],
  );
  const unknown = rows.map((row) => row.id);
  const ids = unknown.slice(0, policy.maxLookups);
  const result = { rule: rule.id, property: policy.property, unknownIds: unknown.length, lookedUp: ids.length, notLookedUp: unknown.length - ids.length, survivors: 0, foundAsIs: 0, notFound: 0 };
  if (ids.length === 0) return result;

  // The properties the ingest of this run read for the object, so the record is staged like the others, with no further call to work them out.
  const cursor = await getCursor(db, rule.to);
  const properties = cursor.propertiesRead?.length ? cursor.propertiesRead : (await propertiesToRead(ctx, rule.to, cursor)).properties;
  const records = await api.batchRead(toObj.objectType, ids, properties);
  if (records.length) await upsertRecords(db, { objectKey: rule.to, objectType: toObj.objectType, records, runId, now: startedAt });
  const asked = new Set(ids);
  const explained = new Set();
  for (const record of records) {
    const id = String(record.id);
    if (asked.has(id)) {
      explained.add(id);
      result.foundAsIs += 1;
    }
    for (const old of String(record.properties?.[policy.property] ?? '').split(/[^0-9]+/).filter(Boolean)) {
      if (asked.has(old) && !explained.has(old)) {
        explained.add(old);
        result.survivors += 1;
      }
    }
  }
  result.notFound = ids.length - explained.size;
  await saveMergedLookups(db, { objectKey: rule.to, notFound: ids.filter((id) => !explained.has(id)), found: [...explained], now: startedAt });
  ctx.logger?.info('merged records looked up', result);
  return result;
}

export async function ingestAll(ctx, objectKeys, options) {
  const results = {};
  for (const key of objectKeys) {
    results[key] = await ingestObject(ctx, key, options);
    const { changed, ...counts } = results[key];
    ctx.logger?.info('ingested', counts);
  }
  return results;
}
