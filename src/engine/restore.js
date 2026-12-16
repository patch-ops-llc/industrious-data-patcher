import { orphanArchivePolicy } from '../config.js';
import { insertRecordFlagChanges, openRecordArchives, recordArchiveOutcomes, recordRestoresOfRun, settleRecordArchives } from '../db/store.js';
import { isBlank } from '../util.js';
import { ownedUsable } from './ownedProperties.js';

const MAX_ROWS = 50_000;
const MS_PER_MINUTE = 60_000;
const MAX_LOGGED_LINES = 100;

/**
 * What became of the records the service archived.
 *
 * Archiving orphan lines and tasks was live for a few hours on 2026-12-16
 * and was then stopped (Zach's decision): an orphan is flagged instead. Most
 * of the archived records came back by themselves, because Jitterbit sends
 * every line and task again on its next cycle and HubSpot then creates a new
 * record with the same unique Epicor key (line_item_id, task_id). Some do
 * not come back: Jitterbit's line query only covers lines changed in Epicor
 * on or after 2026-11-01.
 *
 * For every archive in record_archives that is not settled yet, and that is
 * older than restore.afterMinutes (one full Jitterbit cycle and some room),
 * HubSpot is searched for a record that carries its unique key:
 *
 *   - there is one: Jitterbit sent the record again (outcome "returned").
 *     The archived copy stays in the recycling bin.
 *   - there is none: the record is created again with the values it had
 *     (outcome "restored"), with the same unique key and the flag "Waiting
 *     for quote header" set. HubSpot has no API that takes a record out of
 *     the recycling bin, so the new record has a new ID. The values are read
 *     from the archived record in HubSpot (every property that can be
 *     written); when HubSpot no longer has it, the values kept in
 *     record_archives are used.
 *
 * A record is never created twice: HubSpot refuses a second record with the
 * same unique key, the create is never sent again after a timeout, and a
 * settled row is not looked at again. A record whose archived copy carried a
 * value of restoreHoldWhenKnown is not created (a line with a percent
 * confidence would be put on the list Jitterbit reads to update Epicor).
 *
 * A dry run searches and reads, creates nothing and settles nothing. A
 * target in mode "apply" archives, so nothing is created again for it.
 */
export async function restoreArchived(ctx, run, stats) {
  const { mapping, settings } = ctx;
  const policy = orphanArchivePolicy(mapping, settings);
  if (!policy?.restore || !stats) return stats;
  let budget = policy.restore.maxPerRun ?? Infinity;
  if (run.limit) budget = Math.min(budget, run.limit);
  for (const target of policy.targets) {
    const targetStats = stats.targets.find((t) => t.id === target.id);
    if (!targetStats || target.mode === 'apply' || !target.keyProperty) continue;
    budget -= await restoreTarget(ctx, run, policy, target, targetStats, budget);
  }
  return stats;
}

async function restoreTarget(ctx, run, policy, target, stats, budget) {
  const { api, db, mapping } = ctx;
  const objectKey = target.objectKey;
  const obj = mapping.objects[objectKey];
  const keyProp = target.keyProperty;
  const norm = (value) => String(value ?? '').trim().toLowerCase();

  const before = await recordArchiveOutcomes(db, { objectKey });
  const total = before.returned + before.restored + before.superseded + before.open;
  if (total === 0) return 0;
  const r = {
    afterMinutes: policy.restore.afterMinutes,
    // Every archive the log holds, and what was settled before this run.
    archived: total,
    returnedBefore: before.returned,
    restoredBefore: before.restored,
    open: before.open,
    // Of the open ones, in this run:
    waiting: 0,
    returned: 0,
    restored: 0,
    wouldRestore: 0,
    held: 0,
    // HubSpot refused the create because a record with the key exists by now: Jitterbit sent it in the meantime.
    raced: 0,
    failed: 0,
    notAttempted: 0,
    noKey: 0,
    // Rows the database holds as restored by this run, read back after they were written.
    logged: 0,
    items: [],
    failures: [],
  };
  stats.restore = r;
  if (before.open === 0) return 0;

  const item = (row, result, extra = {}) => {
    const out = { archivedId: row.id, recordKey: row.recordKey, quoteNumber: row.quoteNumber, archivedAt: row.archivedAt, result, ...extra };
    if (r.items.length < MAX_ROWS) r.items.push(out);
    return out;
  };

  // Newest first: when a key was archived more than once, the newest archive stands for the record.
  const settle = [];
  const newest = new Map();
  for (const row of await openRecordArchives(db, { objectKey })) {
    const key = norm(row.recordKey);
    if (key === '') {
      r.noKey += 1;
      item(row, 'no_key');
    } else if (newest.has(key)) {
      settle.push({ rowId: row.rowId, outcome: 'superseded', liveId: null });
    } else {
      newest.set(key, row);
    }
  }
  const cutoff = run.startedAt.getTime() - policy.restore.afterMinutes * MS_PER_MINUTE;
  const due = [];
  for (const row of newest.values()) {
    if (Date.parse(row.archivedAt) <= cutoff) {
      due.push(row);
    } else {
      r.waiting += 1;
      item(row, 'waiting');
    }
  }

  const missing = [];
  if (due.length) {
    const live = new Map((await api.findByPropertyIn(obj.objectType, keyProp, due.map((row) => row.recordKey), [keyProp])).map((record) => [norm(record.properties?.[keyProp]), String(record.id)]));
    for (const row of due) {
      const liveId = live.get(norm(row.recordKey));
      if (liveId) {
        r.returned += 1;
        settle.push({ rowId: row.rowId, outcome: 'returned', liveId });
        item(row, 'returned', { liveId });
      } else {
        missing.push(row);
      }
    }
  }

  let attempted = 0;
  const inputs = [];
  if (missing.length) {
    // Every property of the object that can be written: HubSpot's own (hs_...), calculated and read-only ones are left out.
    const writable = (await api.properties(obj.objectType))
      .filter((p) => !String(p.name).startsWith('hs_') && p.calculated !== true && p.modificationMetadata?.readOnlyValue !== true)
      .map((p) => p.name);
    const flagUsable = Boolean(target.flag) && ownedUsable(run.owned, objectKey, target.flag.property);
    // "With the flag set": without the flag property (a dry run does not create it) nothing is created on a live run.
    const canCreate = !target.flag || flagUsable;
    const selected = missing.slice(0, Math.max(0, budget));
    for (const row of missing.slice(selected.length)) {
      r.notAttempted += 1;
      item(row, 'pending');
    }
    for (const row of selected) {
      const archived = await api.readArchived(obj.objectType, row.id, writable);
      const values = archived?.properties ?? row.properties ?? {};
      const source = archived ? 'recycling_bin' : 'log';
      if (norm(values[keyProp]) !== norm(row.recordKey)) {
        r.failed += 1;
        const failure = item(row, 'failed', { source, error: `the archived record carries ${keyProp} "${String(values[keyProp] ?? '').slice(0, 60)}", not the key in the log` });
        r.failures.push(failure);
        continue;
      }
      const heldFor = target.restoreHoldWhenKnown.filter((name) => !isBlank(values[name]));
      if (heldFor.length) {
        r.held += 1;
        item(row, 'held', { source, detail: `carries ${heldFor.join(', ')}` });
        continue;
      }
      const properties = {};
      for (const name of writable) {
        if (!isBlank(values[name])) properties[name] = String(values[name]);
      }
      if (target.flag) properties[target.flag.property] = 'true';
      if (api.dryRun || !canCreate) {
        if (api.dryRun) r.wouldRestore += 1;
        else r.notAttempted += 1;
        item(row, 'pending', { source, values: Object.keys(properties).length });
        continue;
      }
      inputs.push({ ref: row.id, properties, row, source });
    }
  }

  const flagLog = [];
  if (inputs.length) {
    attempted = inputs.length;
    const byRef = new Map(inputs.map((input) => [String(input.ref), input]));
    const outcome = await api.createObjects(obj.objectType, inputs.map(({ ref, properties }) => ({ ref, properties })), { matchProperty: keyProp });
    for (const made of outcome.created) {
      const input = byRef.get(String(made.ref));
      r.restored += 1;
      settle.push({ rowId: input.row.rowId, outcome: 'restored', liveId: made.id, properties: input.properties });
      item(input.row, 'restored', { liveId: made.id, source: input.source, values: Object.keys(input.properties).length });
      if (target.flag) flagLog.push({ objectKey, objectType: obj.objectType, id: made.id, recordKey: input.row.recordKey, quoteNumber: input.row.quoteNumber, property: target.flag.property, value: 'true', reason: 'restored' });
    }
    for (const failure of outcome.failed) {
      const input = byRef.get(String(failure.ref));
      // A record with this unique key exists by now: Jitterbit sent it between the search and the create. The next run settles the row.
      if (/^409\b/.test(String(failure.error))) {
        r.raced += 1;
        item(input.row, 'raced', { source: input.source });
        continue;
      }
      r.failed += 1;
      const row = item(input.row, 'failed', { source: input.source, error: failure.error });
      if (r.failures.length < MAX_ROWS) r.failures.push(row);
    }
    // A record HubSpot reports without saying which input it was: it exists, and the next run finds it by its key.
    for (const made of outcome.unmatched) ctx.logger?.warn('a record was created again and could not be told apart', { runId: run.runId, kind: target.id, recordId: made.id });
  }

  if (!api.dryRun && settle.length) {
    await settleRecordArchives(db, { runId: run.runId, rows: settle, now: run.startedAt });
    if (flagLog.length) await insertRecordFlagChanges(db, { runId: run.runId, rows: flagLog, now: run.startedAt });
    // What the database now holds as restored by this run, read back: the count goes into the run summary, the rows into the service log.
    const logged = await recordRestoresOfRun(db, { runId: run.runId, objectKey });
    r.logged = logged.length;
    for (const row of logged.slice(0, MAX_LOGGED_LINES)) {
      ctx.logger?.info('record restored', { runId: run.runId, kind: target.id, archivedId: row.id, recordId: row.liveId, recordKey: row.recordKey, quoteNumber: row.quoteNumber, valuesWritten: Object.keys(row.properties).length });
    }
    ctx.logger?.info('archives settled', { runId: run.runId, kind: target.id, returned: r.returned, restored: r.restored, superseded: settle.filter((row) => row.outcome === 'superseded').length });
  }
  return attempted;
}
