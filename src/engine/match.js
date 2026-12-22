import { linkedWithoutKeyPolicy, listedQuoteNumberProperty, mergedPolicy, QUOTE_CONTACT_MATCHER, skipBelowPolicy } from '../config.js';
import { matchQuoteContacts } from './quoteContact.js';

/**
 * Matching on the Epicor IDs, done in the staging database.
 *
 * For one rule this returns a row per source record with:
 *   id          HubSpot ID of the source record
 *   raw         the raw key values on the source (for reports)
 *   missingKey  true when any part of the key is blank
 *   targetIds   HubSpot IDs of the records whose key equals the source's key
 *   knownIds    records of the target type the source is associated to,
 *               as last read from HubSpot (staging_associations)
 *   skipValue   the raw value the rule's skipBelow option looks at (Key1 on
 *               Epicor Tasks); only for a rule with that option
 *   quoteNumber the source record's quote number; only for a rule that
 *               lists it with the records it could not link (listQuoteNumber)
 *   viaMerge    true when the key is the ID of a record that was merged into
 *               the target; only for a rule that follows merges (resolveMerged)
 *   otherTargetIds  HubSpot IDs of the records the source's second key leads
 *               to (Key1 of an Epicor Task onto the quote number); only for a
 *               rule with linkedWithoutKey. Never used to create a link
 *
 * A rule with resolveMerged matches a source key that is the ID of a merged
 * record to the surviving record, which lists the IDs merged into it. An ID
 * that still belongs to a record in staging is matched to that record only.
 *
 * Keys are compared after trimming and, by default, ignoring case. Values
 * listed under keyNormalization.treatAsBlank count as blank.
 */
export async function matchRule(db, mapping, rule, settings = null) {
  const fromObj = mapping.objects[rule.from];
  const toObj = mapping.objects[rule.to];
  const norm = mapping.keyNormalization;
  const params = [];
  const p = (value) => {
    params.push(value);
    return `$${params.length}`;
  };

  const blank = p(JSON.stringify(norm.treatAsBlank || []));
  const keyExpr = (propertyName) => {
    const raw = `btrim(properties->>${p(propertyName)}, E' \\t\\r\\n\\u00a0')`;
    const value = norm.caseInsensitive === false ? raw : `lower(${raw})`;
    return `CASE WHEN ${raw} IS NULL OR ${raw} = '' OR lower(${raw}) IN (SELECT jsonb_array_elements_text(${blank}::jsonb)) THEN NULL ELSE ${value} END`;
  };

  const n = rule.match.length;
  const fromProps = rule.match.map((m) => fromObj.properties[m.from]);
  const toProps = rule.match.map((m) => toObj.properties[m.to]);
  const cols = (props) => props.map((name, i) => `${keyExpr(name)} AS k${i}`).join(', ');
  const rawCols = fromProps.map((name) => `properties->>${p(name)}`).join(', ');
  // Values carried along for the caller; they take no part in the match.
  const skip = skipBelowPolicy(mapping, rule, settings);
  const quoteNumberProperty = listedQuoteNumberProperty(mapping, rule);
  const carried = [
    skip ? ['skip_value', skip.property] : null,
    quoteNumberProperty ? ['quote_number', quoteNumberProperty] : null,
  ].filter(Boolean);
  const carriedCols = carried.map(([alias, name]) => `, properties->>${p(name)} AS ${alias}`).join('');
  const carriedOut = carried.map(([alias]) => `, s.${alias}`).join('');
  const live = 'hubspot_id IS NOT NULL AND missing_since IS NULL';
  const merged = mergedPolicy(mapping, rule);
  const mergedRows = merged
    ? `
      UNION ALL
      SELECT t.hubspot_id, m.id AS k0, true AS via_merge
      FROM staging_records t
      CROSS JOIN LATERAL regexp_split_to_table(coalesce(t.properties->>${p(merged.property)}, ''), '[^0-9]+') AS m(id)
      WHERE t.object_key = ${p(rule.to)} AND t.hubspot_id IS NOT NULL AND t.missing_since IS NULL
        AND m.id <> '' AND m.id <> t.hubspot_id
        AND NOT EXISTS (SELECT 1 FROM staging_records x WHERE x.object_key = ${p(rule.to)} AND x.hubspot_id = m.id AND x.missing_since IS NULL)`
    : '';
  const other = linkedWithoutKeyPolicy(mapping, rule);
  const otherCte = other
    ? `,
    other AS (
      SELECT s.hubspot_id, array_agg(t.hubspot_id ORDER BY length(t.hubspot_id), t.hubspot_id) AS target_ids
      FROM (SELECT hubspot_id, ${keyExpr(other.from)} AS o FROM staging_records WHERE object_key = ${p(rule.from)} AND ${live}) s
      JOIN (SELECT hubspot_id, ${keyExpr(other.to)} AS o FROM staging_records WHERE object_key = ${p(rule.to)} AND ${live}) t ON s.o = t.o
      GROUP BY s.hubspot_id
    )`
    : '';
  const join = Array.from({ length: n }, (_, i) => `s.k${i} = t.k${i}`).join(' AND ');
  const anyBlank = Array.from({ length: n }, (_, i) => `s.k${i} IS NULL`).join(' OR ');

  const sql = `
    WITH src AS MATERIALIZED (
      SELECT hubspot_id, ARRAY[${rawCols}] AS raw, ${cols(fromProps)}${carriedCols}
      FROM staging_records WHERE object_key = ${p(rule.from)} AND ${live}
    ),
    tgt AS MATERIALIZED (
      SELECT hubspot_id, ${cols(toProps)}, false AS via_merge
      FROM staging_records WHERE object_key = ${p(rule.to)} AND ${live}${mergedRows}
    ),
    matched AS (
      SELECT s.hubspot_id, array_agg(t.hubspot_id ORDER BY length(t.hubspot_id), t.hubspot_id) AS target_ids, bool_or(t.via_merge) AS via_merge
      FROM src s JOIN tgt t ON ${join}
      GROUP BY s.hubspot_id
    ),
    known AS (
      SELECT from_id, array_agg(to_id) AS to_ids
      FROM staging_associations
      WHERE from_object_type = ${p(fromObj.objectType)} AND to_object_type = ${p(toObj.objectType)}
      GROUP BY from_id
    )${otherCte}
    SELECT s.hubspot_id AS id, s.raw, (${anyBlank}) AS missing_key,
           COALESCE(m.target_ids, ARRAY[]::text[]) AS target_ids,
           COALESCE(m.via_merge, false) AS via_merge,
           COALESCE(k.to_ids, ARRAY[]::text[]) AS known_ids${other ? ', COALESCE(o.target_ids, ARRAY[]::text[]) AS other_target_ids' : ''}${carriedOut}
    FROM src s
    LEFT JOIN matched m ON m.hubspot_id = s.hubspot_id
    LEFT JOIN known k ON k.from_id = s.hubspot_id${other ? '\n    LEFT JOIN other o ON o.hubspot_id = s.hubspot_id' : ''}
    ORDER BY length(s.hubspot_id), s.hubspot_id`;

  const { rows } = await db.query(sql, params);
  return rows.map((row) => ({
    id: row.id,
    raw: row.raw,
    missingKey: row.missing_key,
    targetIds: merged ? [...new Set(row.target_ids)] : row.target_ids,
    knownIds: row.known_ids,
    ...(merged ? { viaMerge: row.via_merge === true } : {}),
    ...(skip ? { skipValue: row.skip_value } : {}),
    ...(other ? { otherTargetIds: row.other_target_ids } : {}),
    ...(quoteNumberProperty ? { quoteNumber: row.quote_number } : {}),
  }));
}

export function describeRawKey(propertyNames, raw) {
  return propertyNames.map((name, i) => `${name}=${raw?.[i] ?? ''}`).join(', ');
}

/**
 * The rows for a rule: the Epicor ID match above, or the rule's own matcher
 * (Epicor Quote to Epicor Contact, quoteContact.js). Both return the same row
 * shape.
 */
export async function matchRows(db, mapping, rule, settings) {
  if (rule.matcher === QUOTE_CONTACT_MATCHER) return matchQuoteContacts(db, mapping, rule, settings);
  return matchRule(db, mapping, rule, settings);
}

