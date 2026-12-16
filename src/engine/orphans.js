import { orphanArchivePolicy, skipBelowPolicy } from '../config.js';
import { insertRecordArchives, markMissingByIds, recordArchivesOfRun, stagedPropertyValues, stagedRecordInfo } from '../db/store.js';
import { compareIds, isBlank, plainNumber } from '../util.js';
import { overrideReason, pairOf } from './health.js';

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
    items: [],
    itemsTruncated: false,
    failures: [],
  };
}

export function newOrphanStats(mapping, settings) {
  const policy = orphanArchivePolicy(mapping, settings);
  if (!policy) return null;
  return { graceHours: policy.graceHours, maxPerRun: policy.maxPerRun, targets: policy.targets.map((target) => newTargetStats(target, mapping, policy)) };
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
 * Mode "report" (the default) only lists what would be archived, whatever
 * DRY_RUN says. Mode "apply" archives on a live run. Before a record is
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
  if (unmatched.length === 0) return 0;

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
      item(id, record, 'in_grace');
    } else {
      due.push(id);
    }
  }

  if (target.mode !== 'apply') {
    stats.proposed = due.length;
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
