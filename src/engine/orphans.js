import { orphanArchivePolicy, skipBelowPolicy } from '../config.js';
import { insertRecordArchives, insertRecordFlagChanges, markMissingByIds, recordArchivesOfRun, recordFlagChangesOfRun, setStagedProperty, stagedPropertyValues, stagedRecordInfo } from '../db/store.js';
import { compareIds, isBlank, plainNumber } from '../util.js';
import { overrideReason, pairOf } from './health.js';
import { ownedState, ownedUsable } from './ownedProperties.js';

const MAX_ROWS = 50_000;
const MS_PER_HOUR = 3_600_000;
// How many of the archives a run logged are also written to the service log, one line each, as read back from the database.
const MAX_LOGGED_LINES = 100;

function newTargetStats(target, mapping, policy) {
  const fromObj = mapping.objects[target.rule.from];
  const toObj = mapping.objects[target.rule.to];
  return {
    id: target.id,
    objectKey: target.objectKey,
    label: fromObj.label || target.objectKey,
    parentLabel: toObj.label || target.rule.to,
    rule: target.rule.id,
    mode: target.mode,
    graceHours: policy.graceHours,
    archiveWhen: target.archiveWhen,
    flagMissing: target.flagMissing,
    cutoff: null,
    // Records with a quote number that matches no quote, and no quote associated.
    withoutParent: 0,
    candidates: 0,
    // The candidates by their flag: said to be not quoted, or blank (lines only).
    flagFalse: 0,
    flagBlank: 0,
    inGrace: 0,
    proposed: 0,
    planned: 0,
    archived: 0,
    // Rows the database holds for this run in record_archives, read back after they were written.
    logged: 0,
    failed: 0,
    notAttempted: 0,
    noLongerOrphan: 0,
    // sample: how many records the sample names (ORPHAN_LINE_ARCHIVE_ONLY_IDS, ORPHAN_TASK_ARCHIVE_ONLY_IDS), or null when
    // every record is in scope. outsideSample: records that would be archived and are not named.
    sample: target.mode === 'apply' && target.only ? target.only.size : null,
    outsideSample: 0,
    kept: { flagNotFalse: 0, flagNotRead: 0, belowCutoff: 0, keyNotANumber: 0, blankQuoteNumber: 0 },
    // The flag that takes the place of archiving (null when the target has none, or archives): see flagOrphans.
    flag: target.flag && target.mode !== 'apply'
      ? {
        property: target.flag.property,
        label: target.flag.label,
        // exists, created, missing (a dry run would create it), unusable or failed: the property in HubSpot in this run.
        state: null,
        usable: false,
        // Orphans past the grace period that carried the flag already, and ones inside it that carry it (records created again).
        alreadySet: 0,
        carried: 0,
        set: 0,
        wouldSet: 0,
        failed: 0,
        // Not flagged because the record carries a value that makes any write to it reach Epicor (neverFlagWhenKnown).
        held: 0,
        notAttempted: 0,
        // Records that carry the flag and are no longer orphans: linked to their quote, or no longer one that qualifies.
        cleared: 0,
        wouldClear: 0,
        clearFailed: 0,
        clearHeld: 0,
        // Rows the database holds for this run in record_flag_changes, read back after they were written.
        logged: { set: 0, cleared: 0 },
      }
      : null,
    // What became of the records archived earlier (restore.js); null until that step has looked.
    restore: null,
    items: [],
    itemsTruncated: false,
    failures: [],
  };
}

export function newOrphanStats(mapping, settings) {
  const policy = orphanArchivePolicy(mapping, settings);
  if (!policy) return null;
  return { graceHours: policy.graceHours, maxPerRun: policy.maxPerRun, restoreAfterMinutes: policy.restore?.afterMinutes ?? null, targets: policy.targets.map((target) => newTargetStats(target, mapping, policy)) };
}

/**
 * Orphan lines and tasks.
 *
 * Epicor sends lines and tasks as soon as they exist, and a quote header only
 * once the quote is quoted. A line or task whose quote number matches no
 * Epicor Quote, and that has no Epicor Quote associated, is an orphan. An
 * orphan is archived in HubSpot when:
 *
 *   - line: its Quoted flag is false or blank (blank counts as not quoted;
 *     the two are counted separately),
 *   - task: its Key1 is a number at or above the cutoff of the task rule,
 *
 * and it was created longer ago than the grace period, so a header that
 * arrives in the same sync is not raced. Jitterbit sends the record again
 * later; that creates a new record, which is linked once its header exists.
 *
 * A record with a blank quote number is never archived here: no header can be
 * expected for it, and the association rule already reports it.
 *
 * Archiving was stopped on 2026-12-16 (Zach's decision): an orphan is
 * flagged instead. A target that names a flag (flagProperty, a checkbox the
 * service owns, "Waiting for quote header") and is not in mode "apply" sets
 * the flag on every orphan past the grace period and clears it as soon as the
 * record is linked to its quote, or is no longer an orphan that qualifies.
 * Flagging has no mode of its own: it follows DRY_RUN, like the association
 * rules. A flagged record counts as expected in Link Health. The flag is
 * neither set nor cleared on a record that carries one of neverFlagWhenKnown
 * (a line with a percent confidence): any write to such a line puts it on the
 * list Jitterbit reads to update Epicor. Every flag set or cleared is logged
 * in record_flag_changes.
 *
 * Mode "report" (the default) archives nothing, whatever DRY_RUN says: it
 * flags, or without a flag only lists. Mode "apply" archives on a live run
 * and does not flag. Before a record is
 * archived it is read from HubSpot again, with its associations, and HubSpot
 * is searched for a quote with its number; only a record that is still an
 * orphan is archived. Every archive is logged in record_archives with the
 * values the record had; the rows are read back from the database and
 * counted (logged).
 *
 * A sample (ORPHAN_LINE_ARCHIVE_ONLY_IDS, ORPHAN_TASK_ARCHIVE_ONLY_IDS)
 * narrows what mode "apply" archives to the records it names; the others
 * that qualify are reported as in report mode.
 *
 * What the step decides for a record becomes its Link Health reason
 * (run.overrides), and a record that was archived leaves Link Health.
 */
export async function archiveOrphans(ctx, run, stats) {
  const { mapping, settings } = ctx;
  const policy = orphanArchivePolicy(mapping, settings);
  if (!policy || !stats) return stats;
  let budget = policy.maxPerRun ?? Infinity;
  if (run.limit) budget = Math.min(budget, run.limit);
  for (const target of policy.targets) {
    const targetStats = stats.targets.find((t) => t.id === target.id);
    budget -= await archiveTarget(ctx, run, policy, target, targetStats, budget);
  }
  return stats;
}

async function archiveTarget(ctx, run, policy, target, stats, budget) {
  const { api, db, mapping, settings } = ctx;
  const rule = target.rule;
  const fromObj = mapping.objects[rule.from];
  const toObj = mapping.objects[rule.to];
  const pair = pairOf(rule);
  const found = run.outcomes.get(pair) || new Map();
  // The records that carry the flag now, by the staging copy (read at the start of this run).
  const flagging = Boolean(stats.flag);
  const carrying = new Set();
  if (flagging) {
    stats.flag.state = ownedState(run.owned, rule.from, target.flag.property)?.status ?? null;
    stats.flag.usable = ownedUsable(run.owned, rule.from, target.flag.property);
    for (const [id, value] of await stagedPropertyValues(db, { objectKey: rule.from, property: target.flag.property })) {
      if (String(value ?? '').trim().toLowerCase() === 'true') carrying.add(id);
    }
  }
  const skip = skipBelowPolicy(mapping, rule, settings);
  stats.cutoff = skip?.cutoff ?? null;
  const quoteProp = fromObj.properties[rule.match[0].from];
  const parentProp = toObj.properties[rule.match[0].to];
  const treatAsBlank = mapping.keyNormalization?.treatAsBlank || [];
  const norm = (value) => String(value ?? '').trim().toLowerCase();
  const noNumber = (value) => isBlank(value) || treatAsBlank.includes(norm(value));

  const unmatched = [];
  const skipped = [];
  for (const [id, entry] of found) {
    if (entry.hasParent) continue;
    if (entry.outcome === 'noMatch') unmatched.push(id);
    else if (entry.outcome === 'noKey') stats.kept.blankQuoteNumber += 1;
    else if (entry.outcome === 'skipped') skipped.push(id);
  }
  stats.withoutParent = unmatched.length;

  // Tasks the rule leaves out are never archived; how many of them have no header is reported.
  if (skipped.length) {
    const parents = new Set([...(await stagedPropertyValues(db, { objectKey: rule.to, property: parentProp })).values()].filter((v) => !noNumber(v)).map(norm));
    const info = await stagedRecordInfo(db, { objectKey: rule.from, ids: skipped });
    for (const id of skipped) {
      const number = info.get(id)?.properties?.[quoteProp];
      if (!noNumber(number) && !parents.has(norm(number))) stats.kept.belowCutoff += 1;
    }
  }
  if (unmatched.length === 0) return flagging ? flagOrphans(ctx, run, { target, stats, carrying, due: [], inGrace: [], info: new Map(), item: null, budget }) : 0;

  const info = await stagedRecordInfo(db, { objectKey: rule.from, ids: unmatched });
  const graceEnds = run.startedAt.getTime() - policy.graceHours * MS_PER_HOUR;
  const qualifies = (properties) => {
    if (target.flagMissing) return 'flagNotRead';
    if (target.archiveWhen) {
      // A flag the portal does not have was not read at all; that is not the same as a blank flag.
      if (!(target.archiveWhen.property in properties)) return 'flagNotRead';
      const flag = norm(properties[target.archiveWhen.property]);
      if (flag === '' ? !target.archiveWhen.includeBlank : !target.archiveWhen.values.includes(flag)) return 'flagNotFalse';
    }
    if (skip) {
      const key = plainNumber(properties[skip.property]);
      if (key === null) return 'keyNotANumber';
      if (key < skip.cutoff) return 'belowCutoff';
    }
    return null;
  };

  const item = (id, record, result, error = null) => {
    const properties = record?.properties || {};
    const row = {
      id,
      target: target.id,
      result,
      recordKey: target.keyProperty ? String(properties[target.keyProperty] ?? '').trim() : '',
      quoteNumber: String(properties[quoteProp] ?? '').trim(),
      flag: target.archiveWhen ? String(properties[target.archiveWhen.property] ?? '').trim() : '',
      key1: skip ? String(properties[skip.property] ?? '').trim() : '',
      createdAt: record?.createdAt ?? null,
      ...(error ? { error } : {}),
    };
    if (stats.items.length < MAX_ROWS) stats.items.push(row);
    else stats.itemsTruncated = true;
    if (result !== 'archived') overrideReason(run.overrides, pair, id, policy.reasons[result]);
    return row;
  };

  const due = [];
  const inGrace = [];
  for (const id of unmatched.sort(compareIds)) {
    const record = info.get(id);
    if (!record) continue;
    const why = qualifies(record.properties);
    if (why) {
      stats.kept[why] += 1;
      continue;
    }
    stats.candidates += 1;
    if (target.archiveWhen) {
      if (norm(record.properties[target.archiveWhen.property]) === '') stats.flagBlank += 1;
      else stats.flagFalse += 1;
    }
    // A record whose creation time is unknown is treated as new.
    const created = record.createdAt ? Date.parse(record.createdAt) : NaN;
    if (!(created <= graceEnds)) {
      stats.inGrace += 1;
      inGrace.push(id);
      // A record that carries the flag inside the grace period is one the service created again: it keeps the flag.
      if (flagging && carrying.has(id)) {
        stats.flag.carried += 1;
        item(id, record, 'flagged');
      } else {
        item(id, record, 'in_grace');
      }
    } else {
      due.push(id);
    }
  }

  if (target.mode !== 'apply') {
    stats.proposed = due.length;
    if (flagging) return flagOrphans(ctx, run, { target, stats, carrying, due, inGrace, info, item, budget });
    for (const id of due) item(id, info.get(id), 'proposed');
    return 0;
  }
  // With a sample in force, only the records it names are archived; the rest are reported.
  const inScope = target.only ? due.filter((id) => target.only.has(id)) : due;
  for (const id of target.only ? due.filter((id) => !target.only.has(id)) : []) {
    stats.outsideSample += 1;
    stats.proposed += 1;
    item(id, info.get(id), 'proposed');
  }
  if (api.dryRun) {
    stats.planned = inScope.length;
    for (const id of inScope) item(id, info.get(id), 'pending');
    return 0;
  }

  const selected = inScope.slice(0, Math.max(0, budget));
  for (const id of inScope.slice(selected.length)) {
    stats.notAttempted += 1;
    item(id, info.get(id), 'pending');
  }
  if (selected.length === 0) return 0;

  // HubSpot is the authority: the record, its associations and the quote it names are read again before anything is archived.
  // The properties staging holds for these records are the ones the portal has.
  const properties = [...new Set([quoteProp, ...Object.keys(info.get(selected[0])?.properties || {})])].filter((name) => name !== 'hs_object_id');
  const fresh = new Map((await api.batchRead(fromObj.objectType, selected, properties)).map((record) => [String(record.id), record]));
  const linked = await api.readAssociations(fromObj.objectType, toObj.objectType, selected);
  const numbers = [...new Set(selected.map((id) => fresh.get(id)?.properties?.[quoteProp]).filter((v) => !noNumber(v)).map((v) => String(v).trim()))];
  const parents = new Set((await api.findByPropertyIn(toObj.objectType, parentProp, numbers, [parentProp])).map((record) => norm(record.properties?.[parentProp])));

  const toArchive = [];
  const gone = [];
  for (const id of selected) {
    const record = fresh.get(id);
    if (!record) {
      gone.push(id);
      continue;
    }
    const number = record.properties?.[quoteProp];
    const stillOrphan = (linked.get(id) || []).length === 0 && !noNumber(number) && !parents.has(norm(number)) && qualifies(record.properties || {}) === null;
    if (stillOrphan) toArchive.push(id);
    else stats.noLongerOrphan += 1;
  }
  if (gone.length) {
    await markMissingByIds(db, { objectKey: rule.from, ids: gone, now: run.startedAt });
    for (const id of gone) if (found.has(id)) found.get(id).outcome = 'gone';
  }
  if (toArchive.length === 0) return selected.length;

  const failed = new Map((await api.archiveObjects(fromObj.objectType, toArchive)).map((f) => [String(f.id), f.error]));
  const done = [];
  for (const id of toArchive) {
    const record = { properties: fresh.get(id).properties || {}, createdAt: fresh.get(id).createdAt ?? info.get(id)?.createdAt ?? null };
    if (failed.has(id)) {
      stats.failed += 1;
      const row = item(id, record, 'failed', failed.get(id));
      if (stats.failures.length < MAX_ROWS) stats.failures.push(row);
      continue;
    }
    stats.archived += 1;
    const row = item(id, record, 'archived');
    done.push({
      objectKey: rule.from,
      objectType: fromObj.objectType,
      id,
      recordKey: row.recordKey,
      quoteNumber: row.quoteNumber,
      reason: `orphan_${target.id}`,
      properties: record.properties,
      createdAt: record.createdAt,
    });
    // An archived record is no longer a record of the line.
    if (found.has(id)) found.get(id).outcome = 'gone';
  }
  if (done.length) {
    await insertRecordArchives(db, { runId: run.runId, rows: done, now: run.startedAt });
    await markMissingByIds(db, { objectKey: rule.from, ids: done.map((row) => row.id), now: run.startedAt });
    // What the database now holds for this run, read back: the count goes into the run summary, and the rows into the service log.
    const logged = await recordArchivesOfRun(db, { runId: run.runId, objectKey: rule.from });
    stats.logged = logged.length;
    for (const row of logged.slice(0, MAX_LOGGED_LINES)) {
      ctx.logger?.info('archive logged', { runId: run.runId, kind: target.id, recordId: row.id, recordKey: row.recordKey, quoteNumber: row.quoteNumber, why: row.reason, valuesKept: Object.keys(row.properties).length });
    }
    if (logged.length > MAX_LOGGED_LINES) ctx.logger?.info('archives logged', { runId: run.runId, kind: target.id, logged: logged.length, linesWritten: MAX_LOGGED_LINES });
  }
  return selected.length;
}

/**
 * Sets the flag on the orphans past the grace period that do not carry it,
 * and clears it on the records that carry it and are orphans no longer.
 * Returns how many records were written to.
 */
async function flagOrphans(ctx, run, { target, stats, carrying, due, inGrace, info, item, budget }) {
  const { api, db, mapping } = ctx;
  const rule = target.rule;
  const fromObj = mapping.objects[rule.from];
  const found = run.outcomes.get(pairOf(rule)) || new Map();
  const flag = stats.flag;
  const property = target.flag.property;
  const quoteProp = fromObj.properties[rule.match[0].from];
  const neverWrite = (properties) => target.flag.neverWhenKnown.some((name) => !isBlank(properties?.[name]));
  const keyOf = (properties) => (target.keyProperty ? String(properties?.[target.keyProperty] ?? '').trim() : '');

  const toSet = [];
  for (const id of due) {
    const record = info.get(id);
    if (carrying.has(id)) {
      flag.alreadySet += 1;
      item(id, record, 'flagged');
    } else if (neverWrite(record.properties)) {
      flag.held += 1;
      item(id, record, 'flag_held');
    } else {
      toSet.push(id);
    }
  }

  // Carries the flag and is not an orphan that qualifies: linked to its quote by now, or no longer one of the candidates.
  const candidates = new Set([...due, ...inGrace]);
  const stale = [...carrying].filter((id) => !candidates.has(id) && found.has(id) && found.get(id).outcome !== 'gone').sort(compareIds);
  const staleInfo = stale.length ? await stagedRecordInfo(db, { objectKey: rule.from, ids: stale }) : new Map();
  const clearRow = (id, result, error = null) => {
    const properties = staleInfo.get(id)?.properties || {};
    const row = { id, target: target.id, result, recordKey: keyOf(properties), quoteNumber: String(properties[quoteProp] ?? '').trim(), flag: '', key1: '', createdAt: staleInfo.get(id)?.createdAt ?? null, ...(error ? { error } : {}) };
    if (stats.items.length < MAX_ROWS) stats.items.push(row);
    else stats.itemsTruncated = true;
    return row;
  };
  const toClear = [];
  for (const id of stale) {
    if (!staleInfo.has(id)) continue;
    if (neverWrite(staleInfo.get(id).properties)) {
      flag.clearHeld += 1;
      clearRow(id, 'flag_clear_held');
    } else {
      toClear.push(id);
    }
  }

  // Without the property (a dry run does not create it, or HubSpot refused it) and in a dry run nothing is written.
  if (!flag.usable || api.dryRun) {
    for (const id of toSet) {
      flag.wouldSet += 1;
      item(id, info.get(id), 'flag_pending');
    }
    for (const id of toClear) {
      flag.wouldClear += 1;
      clearRow(id, 'flag_clear_pending');
    }
    return 0;
  }

  const selected = toSet.slice(0, Math.max(0, budget));
  for (const id of toSet.slice(selected.length)) {
    flag.notAttempted += 1;
    item(id, info.get(id), 'flag_pending');
  }
  const clearing = toClear.slice(0, Math.max(0, budget - selected.length));
  for (const id of toClear.slice(clearing.length)) {
    flag.notAttempted += 1;
    clearRow(id, 'flag_clear_pending');
  }

  const log = [];
  const logRow = (id, properties, value, reason) => log.push({ objectKey: rule.from, objectType: fromObj.objectType, id, recordKey: keyOf(properties), quoteNumber: String(properties?.[quoteProp] ?? '').trim(), property, value, reason });
  if (selected.length) {
    const failed = new Map((await api.updateObjects(fromObj.objectType, selected.map((id) => ({ id, properties: { [property]: 'true' } })))).map((f) => [String(f.id), f.error]));
    for (const id of selected) {
      const record = info.get(id);
      if (failed.has(id)) {
        flag.failed += 1;
        const row = item(id, record, 'flag_failed', failed.get(id));
        if (stats.failures.length < MAX_ROWS) stats.failures.push(row);
        continue;
      }
      flag.set += 1;
      item(id, record, 'flagged');
      logRow(id, record.properties, 'true', `orphan_${target.id}`);
    }
  }
  if (clearing.length) {
    const failed = new Map((await api.updateObjects(fromObj.objectType, clearing.map((id) => ({ id, properties: { [property]: '' } })))).map((f) => [String(f.id), f.error]));
    for (const id of clearing) {
      if (failed.has(id)) {
        flag.clearFailed += 1;
        const row = clearRow(id, 'flag_clear_failed', failed.get(id));
        if (stats.failures.length < MAX_ROWS) stats.failures.push(row);
        continue;
      }
      flag.cleared += 1;
      clearRow(id, 'flag_cleared');
      logRow(id, staleInfo.get(id).properties, '', found.get(id)?.primary === 'linked' ? 'linked_to_quote' : 'no_longer_an_orphan');
    }
  }
  if (log.length) {
    // The staging copy is brought in line with what was written, and every change is logged and read back.
    for (const value of ['true', '']) {
      const values = log.filter((row) => row.value === value).map((row) => ({ id: row.id, value }));
      if (values.length) await setStagedProperty(db, { objectKey: rule.from, property, values });
    }
    await insertRecordFlagChanges(db, { runId: run.runId, rows: log, now: run.startedAt });
    flag.logged = await recordFlagChangesOfRun(db, { runId: run.runId, objectKey: rule.from });
    for (const row of log.slice(0, MAX_LOGGED_LINES)) {
      ctx.logger?.info(row.value === '' ? 'flag cleared' : 'flag set', { runId: run.runId, kind: target.id, recordId: row.id, recordKey: row.recordKey, quoteNumber: row.quoteNumber, property, why: row.reason });
    }
    if (log.length > MAX_LOGGED_LINES) ctx.logger?.info('flags logged', { runId: run.runId, kind: target.id, ...flag.logged, linesWritten: MAX_LOGGED_LINES });
  }
  return selected.length + clearing.length;
}
