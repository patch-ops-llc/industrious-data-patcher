import { linkedWithoutKeyPolicy, matchesRecordId, QUOTE_CONTACT_MATCHER, skipBelowPolicy } from '../config.js';
import { insertActions, markMissingByIds, replaceAssociations } from '../db/store.js';
import { attachReviewItems, outcomeRecorder } from './health.js';
import { describeRawKey, matchRows } from './match.js';
import { newQuoteContactStats } from './quoteContact.js';
import { isBlank, plainNumber, RECORD_ID } from '../util.js';

const MAX_UNRESOLVED_ROWS = 100_000;

export function newRuleStats(rule) {
  return {
    id: rule.id,
    item: rule.item || '',
    label: rule.label,
    sources: 0,
    missingKey: 0,
    noTarget: 0,
    noMatchButAssociated: 0,
    multipleTargets: 0,
    multipleTargetKeys: 0,
    multipleTargetsAlreadyAssociated: 0,
    alreadyAssociated: 0,
    associatedElsewhere: 0,
    addedAlongsideOther: 0,
    created: 0,
    createdUnverified: 0,
    planned: 0,
    failed: 0,
    gone: 0,
    notAttempted: 0,
    associationsCreated: 0,
    associationsPlanned: 0,
    associationsFailed: 0,
    associationsRead: 0,
    unresolved: [],
    unresolvedTruncated: false,
    links: [],
  };
}

function noteUnresolved(stats, id, status, key, detail, context = null) {
  if (stats.unresolved.length >= MAX_UNRESOLVED_ROWS) {
    stats.unresolvedTruncated = true;
    return;
  }
  const item = { id, status, key, detail: detail || '' };
  if (context) item.context = context;
  stats.unresolved.push(item);
}

/** The quote number of a record on a review list, for a rule that lists it (listQuoteNumber). */
const quoteContext = (row) => (isBlank(row.quoteNumber) ? null : { quote: { quoteNumber: String(row.quoteNumber).trim() } });

/** True for a record the rule's skipBelow option leaves out: the value is a plain number below the cutoff. Blank values and text are not. */
export function isBelowCutoff(value, cutoff) {
  const number = plainNumber(value);
  return number !== null && number < cutoff;
}

const multiKey = (row) => (row.raw || []).map((v) => String(v ?? '').trim().toLowerCase()).join('\u0000');

const pairKey = (fromType, toType) => `${fromType}>${toType}`;

function setFor(map, key) {
  if (!map.has(key)) map.set(key, new Set());
  return map.get(key);
}

/**
 * Applies one association rule.
 *
 * 1. The staging database matches every source record to its target by the
 *    Epicor IDs (match.js) and says which associations it already knows of.
 *    A rule with its own matcher (Epicor Quote to Epicor Contact,
 *    quoteContact.js) decides each record there: link one target, hold, leave
 *    unmatched or skip. From here on it is treated like any other rule.
 *    A rule with skipBelow (Epicor Task to Epicor Quote, Key1 below 6000)
 *    first sets aside the records that option names. They are counted as
 *    skipped and nothing else happens to them: they are not matched, not
 *    read, and their associations are left alone.
 *    A rule with resolveMerged (an Epicor Quote's hubspot_deal_id) matches
 *    the ID of a merged record to the record it was merged into.
 *    A rule with linkedWithoutKey (Epicor Task to Epicor Quote, Key1 onto
 *    the quote number) counts a record whose ID is blank as linked when
 *    HubSpot already has it associated with the record its second key names.
 *    Nothing is created by the second key: a record that is not associated
 *    that way stays a record without an ID.
 * 2. For every record that looks unassociated, was just created or modified,
 *    or (on a refresh run) for every matched record, the associations are
 *    read from HubSpot again. HubSpot is the authority; the staging copy is
 *    only used to avoid re-reading what cannot have changed.
 * 3. Only what is missing is created. Nothing existing is changed or removed.
 * 4. On a live run the result is read back from HubSpot to confirm it.
 *
 * run: { runId, startedAt, refresh, changed, arrived, limit, persist, planned, refreshed, outcomes }
 * run.outcomes, when given, collects what was found for every record
 * (health.js). The run works the Link Health reasons and the review list out
 * from it once every rule has run, so that a record matched in two ways is
 * listed once.
 * Returns { links, touchedTargets, newLinkTargets, arrivedTargets }. arrivedTargets
 * are the targets matched by a source record that arrived since the previous
 * run (run.arrived), whether or not HubSpot had already associated the two.
 */
// What Link health says about a quote the quote-to-contact rule skips.
const NO_CONTACT_NAMED = {
  blank_contact_number: 'the quote names no contact: its contact number is blank or 0',
  blank_customer: 'the quote has no customer number, so the contact it names cannot be found',
};

export async function processRule(ctx, rule, run, stats) {
  const { api, db, mapping } = ctx;
  const fromObj = mapping.objects[rule.from];
  const toObj = mapping.objects[rule.to];
  const fromProps = rule.match.map((m) => fromObj.properties[m.from]);
  const toLabel = toObj.label || rule.to;
  const pair = pairKey(fromObj.objectType, toObj.objectType);
  const changedSources = run.changed?.[rule.from] || new Map();
  const arrivedSources = run.arrived?.[rule.from] || new Set();
  const planned = run.planned.get(pair) || new Map();
  const refreshed = setFor(run.refreshed, pair);

  const links = [];
  const touchedTargets = new Set();
  const newLinkTargets = new Set();
  const arrivedTargets = new Set();
  const multiKeys = new Set();
  const found = outcomeRecorder(run.outcomes, rule);
  // With ifNoMatch "ignore_if_associated" (a second way of finding the same
  // parent, such as the quote number on deals) a record without a match is
  // only reported when it has no parent of that type at all.
  const quiet = rule.ifNoMatch === 'ignore_if_associated';
  const undecided = [];
  // Held and unmatched quotes that have candidate contacts: listed with whether the quote already carries each one.
  const withCandidates = [];

  const rows = await matchRows(db, mapping, rule, ctx.settings);
  stats.sources = rows.length;
  // A rule that matches on the target's record ID can tell a value that is no record ID at all from one that matches no record.
  const onRecordId = matchesRecordId(mapping, rule);
  const notARecordId = (row) => onRecordId && !RECORD_ID.test(String(row.raw?.[0] ?? '').trim());
  if (rows.some((row) => row.viaMerge !== undefined)) stats.viaMerge = 0;
  const skip = skipBelowPolicy(mapping, rule, ctx.settings);
  if (skip) {
    stats.skip = skip;
    stats.skipped = 0;
  }
  // Records without an ID that a second key leads somewhere: decided below, once it is known what they are associated with.
  const other = linkedWithoutKeyPolicy(mapping, rule);
  const byOtherKey = [];
  if (other) stats.linkedWithoutKey = { ...other, linked: 0 };
  // Epicor Quote to Epicor Contact: the matcher has already decided each quote (quoteContact.js).
  if (rule.matcher === QUOTE_CONTACT_MATCHER) stats.quoteContact = newQuoteContactStats(rule, ctx.settings);

  const expected = [];
  for (const row of rows) {
    const key = describeRawKey(fromProps, row.raw);
    if (skip && isBelowCutoff(row.skipValue, skip.cutoff)) {
      stats.skipped += 1;
      found(row.id, 'skipped', { key, detail: `${skip.property} is ${String(row.skipValue).trim()}, below ${skip.cutoff}`, parents: row.knownIds });
      continue;
    }
    if (row.viaMerge) stats.viaMerge += 1;
    const resolution = row.resolution || null;
    if (resolution && stats.quoteContact) stats.quoteContact.reasons[resolution.reason] += 1;
    if (row.missingKey && other && row.otherTargetIds?.length) {
      byOtherKey.push({ row, key });
    } else if (row.missingKey) {
      stats.missingKey += 1;
      found(row.id, 'noKey', { key, detail: NO_CONTACT_NAMED[resolution?.reason] ?? '', fact: resolution?.reason, parents: row.knownIds });
      // A quote without a contact number has no contact to link: skipped and counted. Link health lists it with its reason; the rule's own unresolved list does not.
      if (!resolution) noteUnresolved(stats, row.id, 'missing_key', key, '', quoteContext(row));
    } else if (row.targetIds.length === 0) {
      if (quiet) {
        // Recorded below, once it is known whether the source has a record of that type at all.
        undecided.push({ row, key, status: 'no_target' });
      } else {
        stats.noTarget += 1;
        const notId = notARecordId(row);
        const detail = resolution?.detail || (notId ? `"${String(row.raw[0]).trim()}" is not a HubSpot record ID` : `no ${toLabel} found`);
        found(row.id, 'noMatch', { key, detail, fact: resolution?.reason ?? (notId ? 'notARecordId' : null), parents: row.knownIds });
        if (resolution?.context?.candidates.length) withCandidates.push({ row, key, status: 'no_target' });
        else noteUnresolved(stats, row.id, 'no_target', key, detail, resolution?.context ?? quoteContext(row));
      }
    } else if (quiet && row.targetIds.length > 1 && rule.onMultipleTargets === 'skip') {
      // Decided below, once it is known which of the matching records the source already has.
      undecided.push({ row, key, status: 'multiple_targets' });
    } else if (row.held || (row.targetIds.length > 1 && rule.onMultipleTargets === 'skip')) {
      stats.multipleTargets += 1;
      found(row.id, 'held', { key, detail: resolution?.detail || `matches ${toLabel} ${row.targetIds.join(', ')}`, fact: resolution?.reason, targets: row.targetIds, parents: row.knownIds });
      multiKeys.add(multiKey(row));
      if (resolution?.context) withCandidates.push({ row, key, status: 'multiple_targets' });
      else noteUnresolved(stats, row.id, 'multiple_targets', key, `matches ${toLabel} ${row.targetIds.join(', ')}`, quoteContext(row));
    } else {
      expected.push(row);
      if (changedSources.has(row.id)) for (const id of row.targetIds) touchedTargets.add(id);
      if (arrivedSources.has(row.id)) for (const id of row.targetIds) arrivedTargets.add(id);
    }
  }

  const needsLiveRead = (row) => {
    if (run.refresh || changedSources.has(row.id)) return true;
    const known = new Set(row.knownIds);
    return row.targetIds.some((id) => !known.has(id));
  };
  const live = [];
  for (const row of expected) {
    if (needsLiveRead(row)) {
      live.push(row);
    } else {
      stats.alreadyAssociated += 1;
      found(row.id, 'linked');
    }
  }

  const recheck = [...undecided, ...withCandidates].map((entry) => entry.row).filter((row) => run.refresh || changedSources.has(row.id));
  // A record without an ID is read again until the staging copy has it on a record its second key names; after that, like any linked record.
  for (const { row } of byOtherKey) {
    const known = new Set(row.knownIds);
    if (run.refresh || changedSources.has(row.id) || !row.otherTargetIds.some((id) => known.has(id))) recheck.push(row);
  }
  const toRead = [...live, ...recheck].map((row) => row.id).filter((id) => !refreshed.has(id));
  const fresh = toRead.length ? await api.readAssociations(fromObj.objectType, toObj.objectType, toRead) : new Map();
  if (toRead.length) {
    await replaceAssociations(db, { fromType: fromObj.objectType, toType: toObj.objectType, fromIds: toRead, map: fresh, now: run.startedAt });
    for (const id of toRead) refreshed.add(id);
    stats.associationsRead += toRead.length;
  }

  const inHubSpot = (row) => new Set(fresh.has(row.id) ? fresh.get(row.id).map((a) => a.id) : row.knownIds);
  const current = (row) => {
    const have = inHubSpot(row);
    // Associations an earlier rule of this dry run would have created count as existing.
    for (const id of planned.get(row.id) || []) have.add(id);
    return have;
  };

  // No ID on the record, and HubSpot has it on the record its second key names: linked. Otherwise it is a record without an ID, as before.
  for (const { row, key } of byOtherKey) {
    const have = inHubSpot(row);
    if (row.otherTargetIds.some((id) => have.has(id))) {
      stats.alreadyAssociated += 1;
      stats.linkedWithoutKey.linked += 1;
      found(row.id, 'linked');
    } else {
      stats.missingKey += 1;
      found(row.id, 'noKey', { key, parents: [...have] });
      noteUnresolved(stats, row.id, 'missing_key', key, '', quoteContext(row));
    }
  }

  for (const { row, key, status } of undecided) {
    const have = current(row);
    if (status === 'multiple_targets' && row.targetIds.every((id) => have.has(id))) {
      // The source already has every record its key matches, so there is nothing left to choose
      // (a quote on two deals that both carry its quote number). Linked, not held.
      stats.alreadyAssociated += 1;
      const real = planned.has(row.id) ? inHubSpot(row) : have;
      if (row.targetIds.every((id) => real.has(id))) found(row.id, 'linked');
      else found(row.id, 'pending', { key, targets: row.targetIds });
    } else if (status === 'multiple_targets') {
      stats.multipleTargets += 1;
      const detail = `matches ${toLabel} ${row.targetIds.join(', ')}${have.size ? `; already has ${toLabel} ${[...have].join(', ')}` : ''}`;
      found(row.id, 'held', { key, detail, targets: row.targetIds, parents: [...have] });
      multiKeys.add(multiKey(row));
      if (have.size) stats.multipleTargetsAlreadyAssociated += 1;
      noteUnresolved(stats, row.id, 'multiple_targets', key, detail, quoteContext(row));
    } else if (have.size) {
      // Not reported by this rule: the source has a record of that type, only not one this key leads to.
      stats.noMatchButAssociated += 1;
      found(row.id, 'noMatch', { key, detail: `no ${toLabel} found this way; already has ${toLabel} ${[...have].join(', ')}`, parents: [...have] });
    } else {
      stats.noTarget += 1;
      found(row.id, 'noMatch', { key, detail: `no ${toLabel} found` });
      noteUnresolved(stats, row.id, 'no_target', key, `no ${toLabel} found`, quoteContext(row));
    }
  }

  stats.multipleTargetKeys = multiKeys.size;

  // Nothing is linked for these; the list only says which candidates the quote already carries in HubSpot.
  for (const { row, key, status } of withCandidates) {
    const have = inHubSpot(row);
    const context = { ...row.resolution.context, candidates: row.resolution.context.candidates.map((c) => ({ ...c, linked: have.has(c.id) })) };
    if (status === 'multiple_targets' && context.candidates.some((c) => c.linked)) stats.quoteContact.heldWithCandidateLinked += 1;
    noteUnresolved(stats, row.id, status, key, row.resolution.detail, context);
  }

  // A record that is not linked yet and can be. The ID of a merged record leads to the record it was merged into.
  const pending = (row) => ({
    key: describeRawKey(fromProps, row.raw),
    detail: row.viaMerge
      ? `${toLabel} ${String(row.raw[0]).trim()} was merged into ${toLabel} ${row.targetIds.join(', ')}; not linked to it yet`
      : `not linked to ${toLabel} ${row.targetIds.join(', ')} yet`,
    fact: row.viaMerge ? 'mergedPending' : null,
    targets: row.targetIds,
  });

  const withGaps = [];
  const toCreate = [];
  for (const row of live) {
    const have = current(row);
    const missing = row.targetIds.filter((id) => !have.has(id));
    const hasOther = have.size > 0 && missing.length === row.targetIds.length;
    if (missing.length === 0) {
      stats.alreadyAssociated += 1;
      // In a dry run an association that an earlier rule only planned is not in HubSpot yet.
      const real = planned.has(row.id) ? inHubSpot(row) : have;
      if (row.targetIds.every((id) => real.has(id))) found(row.id, 'linked');
      else found(row.id, 'pending', pending(row));
    } else if (hasOther && rule.ifAssociatedElsewhere === 'skip') {
      // Associated to some other record of this type, but not the one its key points to.
      stats.associatedElsewhere += 1;
      const detail = `has ${toLabel} ${[...have].join(', ')}; key matches ${row.targetIds.join(', ')}`;
      found(row.id, 'held', { key: describeRawKey(fromProps, row.raw), detail, fact: 'linkedElsewhere', targets: row.targetIds, parents: [...have] });
      noteUnresolved(stats, row.id, 'associated_elsewhere', describeRawKey(fromProps, row.raw), detail, quoteContext(row));
    } else if (run.limit && withGaps.length >= run.limit) {
      stats.notAttempted += 1;
      found(row.id, 'pending', pending(row));
    } else {
      if (hasOther) stats.addedAlongsideOther += 1;
      withGaps.push({ row, missing });
      for (const toId of missing) toCreate.push({ fromId: row.id, toId });
    }
  }

  if (toCreate.length > 0) {
    const troubled = await api.createAssociations(fromObj.objectType, toObj.objectType, toCreate, rule.association);

    if (api.dryRun) {
      if (!run.planned.has(pair)) run.planned.set(pair, planned);
      for (const { row, missing } of withGaps) {
        stats.planned += 1;
        found(row.id, 'pending', pending(row));
        stats.associationsPlanned += missing.length;
        for (const toId of missing) {
          links.push({ fromId: row.id, toId, planned: true });
          setFor(planned, row.id).add(toId);
        }
      }
    } else {
      await confirmCreated(ctx, rule, run, stats, { withGaps, troubled, links, newLinkTargets, found });
    }
  }

  if (stats.quoteContact) {
    const q = stats.quoteContact;
    q.skipped = stats.missingKey;
    q.evaluated = stats.sources - stats.missingKey;
    q.alreadyLinked = stats.alreadyAssociated;
    q.linked = stats.created + stats.createdUnverified;
    q.wouldLink = stats.planned;
    q.held = stats.multipleTargets;
    q.unmatched = stats.noTarget;
  }

  if (links.length) {
    await insertActions(db, { runId: run.runId, ruleId: rule.id, fromType: fromObj.objectType, toType: toObj.objectType, links, now: run.startedAt });
  }
  // The run saves the review list once every rule has run (run.js); this says which items are this rule's to give.
  attachReviewItems(run.outcomes, rule, stats.unresolved);
  for (const id of newLinkTargets) touchedTargets.add(id);
  for (const id of arrivedTargets) touchedTargets.add(id);
  return { links, touchedTargets, newLinkTargets, arrivedTargets };
}

/** Reads back what HubSpot now holds rather than trusting the batch response. */
async function confirmCreated(ctx, rule, run, stats, { withGaps, troubled, links, newLinkTargets, found }) {
  const { api, db, mapping } = ctx;
  const fromObj = mapping.objects[rule.from];
  const toObj = mapping.objects[rule.to];
  const fromProps = rule.match.map((m) => fromObj.properties[m.from]);
  const toLabel = toObj.label || rule.to;

  const troubledPairs = new Map();
  for (const group of troubled) {
    for (const p of group.pairs) troubledPairs.set(`${p.fromId}:${p.toId}`, group.error);
  }
  const ids = withGaps.map((entry) => entry.row.id);
  const after = await api.readAssociations(fromObj.objectType, toObj.objectType, ids);
  await replaceAssociations(db, { fromType: fromObj.objectType, toType: toObj.objectType, fromIds: ids, map: after, now: run.startedAt });

  const failedEntries = [];
  for (const entry of withGaps) {
    const have = new Set((after.get(entry.row.id) || []).map((a) => a.id));
    entry.failedTargets = [];
    let unverified = 0;
    for (const toId of entry.missing) {
      if (have.has(toId)) {
        stats.associationsCreated += 1;
        links.push({ fromId: entry.row.id, toId, planned: false });
        newLinkTargets.add(toId);
      } else if (troubledPairs.has(`${entry.row.id}:${toId}`)) {
        entry.failedTargets.push(toId);
        entry.error = troubledPairs.get(`${entry.row.id}:${toId}`);
      } else {
        unverified += 1;
      }
    }
    if (entry.failedTargets.length) {
      failedEntries.push(entry);
      continue;
    }
    if (unverified > 0) stats.createdUnverified += 1;
    else stats.created += 1;
    found(entry.row.id, 'linked');
  }
  if (failedEntries.length === 0) return;

  // A create can fail because a record was deleted or merged in HubSpot after
  // it was copied into the staging database. That is not an error to alert on:
  // the staging row is marked as gone and the record is treated accordingly.
  const sourceIds = failedEntries.map((entry) => entry.row.id);
  const targetIds = [...new Set(failedEntries.flatMap((entry) => entry.failedTargets))];
  const presentSources = new Set((await api.batchRead(fromObj.objectType, sourceIds, [])).map((r) => String(r.id)));
  const presentTargets = new Set((await api.batchRead(toObj.objectType, targetIds, [])).map((r) => String(r.id)));
  await markMissingByIds(db, { objectKey: rule.from, ids: sourceIds.filter((id) => !presentSources.has(id)), now: run.startedAt });
  await markMissingByIds(db, { objectKey: rule.to, ids: targetIds.filter((id) => !presentTargets.has(id)), now: run.startedAt });

  for (const entry of failedEntries) {
    const key = describeRawKey(fromProps, entry.row.raw);
    if (!presentSources.has(entry.row.id)) {
      stats.gone += 1;
      found(entry.row.id, 'gone');
    } else if (entry.failedTargets.every((id) => !presentTargets.has(id))) {
      stats.noTarget += 1;
      found(entry.row.id, 'noMatch', { key, detail: `the matching ${toLabel} no longer exists in HubSpot` });
      noteUnresolved(stats, entry.row.id, 'no_target', key, `the matching ${toLabel} no longer exists in HubSpot`, quoteContext(entry.row));
    } else {
      stats.failed += 1;
      found(entry.row.id, 'failed', { key, detail: entry.error, targets: entry.failedTargets });
      stats.associationsFailed += entry.failedTargets.filter((id) => presentTargets.has(id)).length;
      noteUnresolved(stats, entry.row.id, 'failed', key, entry.error, quoteContext(entry.row));
    }
  }
}
