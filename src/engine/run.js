import crypto from 'node:crypto';
import { enabledRules, isPlaceholder, propertiesFor } from '../config.js';
import {
  acquireRunLock,
  closeAbandonedRuns,
  countRecords,
  finishRun,
  flagHeaders,
  hasCompletedLiveRun,
  headerAmountCandidates,
  headersToRecheck,
  lapseDealAmountReleases,
  getArrivalsSince,
  insertRun,
  markNewLines,
  openDealAmountHolds,
  recordsArrivedSince,
  saveArrivalsSince,
  pruneRuns,
  releaseRunLock,
  saveBaselines,
  saveDealAmountHolds,
  saveReviewItems,
  stagedProperties,
  touchRunLock,
  upsertRecords,
} from '../db/store.js';
import { BUCKETS, describeReason, extraColumns } from '../linkReasons.js';
import { compactSummary, renderRunMarkdown } from '../report.js';
import { newRuleStats, processRule } from './associate.js';
import { newDealAmountStats, projectLinkedLineAmounts, sameAmount, syncDealAmounts } from './dealAmount.js';
import { newDealQuoteNumberStats, syncDealQuoteNumbers } from './dealQuoteNumber.js';
import { classifyLinks } from './health.js';
import { ingestAll, objectsToIngest, resolveMergedTargets } from './ingest.js';

const MAX_LINK_ROWS = 200_000;
const MS_PER_DAY = 86_400_000;
const ABANDONED_DRY_RUN_MS = 6 * 3_600_000;
const LOCK_HEARTBEAT_MS = 60_000;

/** Keeps the run lock fresh while the run is going, so a lock only goes stale when its process has died. */
export function startLockHeartbeat(db, holder, now) {
  const timer = setInterval(() => {
    touchRunLock(db, holder, now()).catch(() => {});
  }, LOCK_HEARTBEAT_MS);
  timer.unref?.();
  return timer;
}

function isDealLinkRule(mapping, rule) {
  return rule.from === mapping.dealAmount.header && rule.to === mapping.dealAmount.deal;
}

/** The dry-run projection needs the line amount, which the mapping may not name. */
function canProject(mapping) {
  const cfg = mapping.dealAmount;
  if (!cfg.projection.enabled || !cfg.amountDependsOnRule) return false;
  const rule = mapping.rules.find((r) => r.id === cfg.amountDependsOnRule);
  const name = mapping.objects[rule?.from]?.properties?.[cfg.projection.lineAmount];
  return Boolean(name) && !isPlaceholder(name);
}

function backlogSettleUntil(cfg, startedAt) {
  return new Date(startedAt.getTime() + (cfg.backlogSettleMinutes || 0) * 60_000).toISOString();
}

/** How long after a header gained a line an amount change still counts as caused by it. */
function newLinesUntil(cfg, startedAt) {
  return new Date(startedAt.getTime() + (cfg.newLinesWindowMinutes || 0) * 60_000).toISOString();
}

function summarizeStatus(summary) {
  const ruleFailures = summary.rules.reduce((n, r) => n + r.failed, 0);
  const dealFailures = summary.dealAmount ? summary.dealAmount.failed : 0;
  const quoteNumberFailures = summary.dealQuoteNumber ? summary.dealQuoteNumber.failed : 0;
  return ruleFailures + dealFailures + quoteNumberFailures > 0 ? 'completed_with_errors' : 'ok';
}

/**
 * Item B3 for one run. Headers are compared with the amount recorded for them
 * in the staging database, so a change is found no matter which run (dry or
 * live) first copied it into staging.
 */
async function runDealAmounts(ctx, run, { touchedHeaderIds, headersWithNewLinks, gainedLines, plannedDealLinks, backfill, backlog }, stats) {
  const { api, db, mapping } = ctx;
  const cfg = mapping.dealAmount;
  const headerObj = mapping.objects[cfg.header];
  const amountProperty = headerObj.properties.amount;

  // Changes the guard held on earlier runs are looked at again on every run,
  // whether or not the header amount moved since, so a held change is either
  // still held, applied (guard released) or closed as no longer applying.
  const openHolds = await openDealAmountHolds(db);
  const forced = new Set(openHolds.map((hold) => hold.headerId));
  // Held changes someone released on the admin page: let through for the approved amount only.
  const released = new Map(openHolds.filter((hold) => hold.releasedAt).map((hold) => [hold.dealId, { headerId: hold.headerId, amount: hold.releasedAmount }]));

  // The header amount can be a rollup that HubSpot recalculates after lines
  // change, so headers whose lines changed, and headers flagged by the
  // previous run, are read again instead of trusting the staging copy.
  const reread = [...new Set([...(await headersToRecheck(db, run.startedAt)), ...touchedHeaderIds, ...forced])];
  if (reread.length) {
    const records = await api.batchRead(headerObj.objectType, reread, propertiesFor(mapping, cfg.header));
    await upsertRecords(db, { objectKey: cfg.header, objectType: headerObj.objectType, records, runId: run.runId, now: run.startedAt });
  }

  const candidates = await headerAmountCandidates(db, {
    objectKey: cfg.header,
    amountProperty,
    includeIds: [...headersWithNewLinks, ...gainedLines, ...forced],
    all: backfill || cfg.trigger === 'any_difference',
  });
  const baseline = {};
  const recordOnly = new Set(backlog ? headersWithNewLinks : []);
  // Headers that gained a line in this run, or in an earlier run recently
  // enough that HubSpot may only now have recalculated their amount.
  const newLines = new Set(gainedLines);
  const stillMarked = (row) => Boolean(row.new_lines_until) && new Date(row.new_lines_until) > run.startedAt;
  for (const row of candidates) {
    if (row.known) baseline[row.id] = row.baseline;
    if (row.recheck === 'record_only') recordOnly.add(row.id);
    if (stillMarked(row)) newLines.add(row.id);
  }

  const outcome = await syncDealAmounts(
    ctx,
    candidates.map((row) => ({ id: row.id, properties: row.properties })),
    { baseline, recordOnly, newLines, forced, released, backfill, plannedLinks: plannedDealLinks, limit: run.limit },
    stats,
  );
  stats.headersChecked = await countRecords(db, cfg.header);
  stats.headersCompared = candidates.length;

  const pairKey = (change) => `${change.headerId}:${change.dealId}`;
  const heldBefore = new Map(openHolds.map((hold) => [pairKey(hold), hold]));
  const heldNow = new Set(stats.held.map(pairKey));
  for (const change of stats.held) change.heldSince = heldBefore.get(pairKey(change))?.firstHeldAt ?? null;
  // An update that failed or was held back by the limit is tried again next
  // run; its hold stays open until the deal is really updated.
  const pending = new Set(outcome.recheck);
  const appliedAmount = new Map(stats.changes.map((change) => [change.dealId, change.to]));
  const resolved = [];
  // Releases made on the admin page that this run did not use: the release is
  // for one amount, and it is dropped when the hold ends or goes on without it.
  const unusedReleases = [];
  for (const hold of openHolds) {
    if (heldNow.has(pairKey(hold))) {
      // Released, and held all the same: the quote amount is no longer the one that was approved.
      if (hold.releasedAt) {
        stats.releasesLapsed.push(hold);
        unusedReleases.push(hold.id);
      }
      continue;
    }
    if (outcome.applied.has(hold.dealId)) {
      const releasedOnPage = Boolean(hold.releasedAt)
        && (!appliedAmount.has(hold.dealId) || sameAmount(appliedAmount.get(hold.dealId), hold.releasedAmount));
      if (hold.releasedAt && !releasedOnPage) unusedReleases.push(hold.id);
      resolved.push({ id: hold.id, resolution: 'applied' });
      stats.holdsReleased.push({ ...hold, releasedOnPage });
    } else if (!pending.has(hold.headerId)) {
      if (hold.releasedAt) unusedReleases.push(hold.id);
      resolved.push({ id: hold.id, resolution: 'no_longer_applies' });
      stats.holdsNoLongerApply.push(hold);
    }
  }

  if (run.persist) {
    await lapseDealAmountReleases(db, unusedReleases);
    await saveDealAmountHolds(db, { held: stats.held, resolved, runId: run.runId, now: run.startedAt });
    const again = new Set(outcome.recheck);
    const settleUntil = backlogSettleUntil(cfg, run.startedAt);
    const markUntil = newLinesUntil(cfg, run.startedAt);
    // The mark "gained a new line". A header that gained a line in this run
    // keeps it for the whole window, because HubSpot may not have
    // recalculated its amount yet. A mark from an earlier run ends once the
    // amount change it explains has been looked at, or when its time runs
    // out. It is renewed for an update that has to be retried.
    const markFor = (row) => {
      if (again.has(row.id) || gainedLines.has(row.id)) return markUntil;
      if (outcome.evaluated.has(row.id)) return null;
      return stillMarked(row) ? new Date(row.new_lines_until).toISOString() : null;
    };
    const entries = candidates.map((row) => {
      let recheck = null;
      let until = null;
      // The header amount is a rollup that HubSpot recalculates some time after
      // lines are linked. A header whose backlog lines were just linked stays
      // "record only" until the settle time has passed, so the recalculated
      // amount is recorded without reaching the deal whichever run sees it.
      const held = row.recheck === 'record_only' && row.recheck_until && new Date(row.recheck_until) > run.startedAt;
      if (again.has(row.id)) {
        recheck = 'check';
      } else if (backlog && headersWithNewLinks.has(row.id)) {
        recheck = 'record_only';
        until = settleUntil;
      } else if (held) {
        recheck = 'record_only';
        until = new Date(row.recheck_until).toISOString();
      } else if (headersWithNewLinks.has(row.id)) {
        recheck = 'check';
      }
      return { id: row.id, amount: outcome.baseline[row.id] ?? '', recheck, until, newLinesUntil: markFor(row) };
    });
    await saveBaselines(db, { entries, now: run.startedAt });
  }
}

const MAX_VALUE_CHARS = 200;

/**
 * Link Health for the run: every record under its one reason (health.js),
 * the gaps with the values their action sentences use, and, on a live run,
 * the review list brought in line with them. Called once the rules have run,
 * and again when the deal quote number step changed what a reason is.
 */
async function recordLinkHealth(ctx, run, summary, { stamped = null, values }) {
  const { db, mapping, settings } = ctx;
  const rules = enabledRules(mapping);
  const { groups, gaps } = classifyLinks(mapping, rules, run.outcomes, { settings, stamped });

  // The mapped values of each record with a gap, read from staging once per run.
  const wanted = new Map();
  for (const gap of gaps) {
    const object = gap.line.object;
    if (!values.has(object)) values.set(object, new Map());
    if (values.get(object).has(gap.id)) continue;
    if (!wanted.has(object)) wanted.set(object, []);
    wanted.get(object).push(gap.id);
  }
  for (const [object, ids] of wanted) {
    const names = Object.entries(mapping.objects[object].properties).filter(([, name]) => name && !isPlaceholder(name));
    const staged = await stagedProperties(db, { objectKey: object, ids });
    for (const id of ids) {
      const properties = staged.get(id) || {};
      const out = {};
      for (const [key, name] of names) {
        const text = String(properties[name] ?? '').trim();
        if (text !== '') out[key] = text.slice(0, MAX_VALUE_CHARS);
      }
      values.get(object).set(id, out);
    }
  }
  for (const gap of gaps) {
    gap.vars = { ...values.get(gap.line.object).get(gap.id) };
    if (gap.targets) gap.vars.targets = gap.targets;
    if (gap.parents) gap.vars.parents = gap.parents;
    delete gap.targets;
    delete gap.parents;
    gap.object = gap.line.object;
    gap.line = gap.line.id;
  }

  summary.health = groups;
  summary.gaps = gaps;
  // The reasons in words, as the mapping has them now, for the report of this run.
  const codes = new Set(groups.flatMap((group) => Object.keys(group.reasons)));
  summary.linkHealth = {
    buckets: Object.fromEntries(BUCKETS.map((name) => [name, mapping.linkHealth.buckets[name].label])),
    columns: Object.fromEntries([...new Set(groups.map((group) => group.from))].map((object) => [object, extraColumns(mapping.linkHealth, object)]).filter(([, list]) => list.length)),
    reasons: Object.fromEntries([...codes].sort().map((code) => {
      const { title, bucket, owner } = describeReason(mapping.linkHealth, code, null);
      return [code, { title, bucket, owner, action: String(mapping.linkHealth.reasons[code]?.action ?? mapping.linkHealth.reasons.unclassified.action) }];
    })),
  };
  if (run.persist) {
    const byRule = new Map(rules.map((rule) => [rule.id, []]));
    for (const gap of gaps) {
      byRule.get(gap.ruleId)?.push({ id: gap.id, status: gap.status, key: gap.key, detail: gap.detail, context: gap.context, reason: gap.reason, vars: gap.vars });
    }
    for (const [ruleId, items] of byRule) await saveReviewItems(db, { ruleId, items, now: run.startedAt });
  }
}

/**
 * One middleware run.
 *
 * 1. Ingest: copy the records of every object the enabled rules use from
 *    HubSpot into the staging database (everything the first time and once
 *    every FULL_REFRESH_HOURS, otherwise what was created or modified since
 *    the previous ingest). For a rule that follows merged records (an
 *    Epicor Quote's hubspot_deal_id), the IDs staging cannot place are then
 *    read from HubSpot by ID, so the surviving record of a merge is staged.
 * 2. Association rules, in the order listed in the mapping file (lines to
 *    header, tasks to header, header to deal, header to company, IC codes to
 *    company, quote to Epicor Contact). Matching happens in the staging database.
 * 3. Deal amounts (Item B3).
 * 4. Deal quote numbers: the quote number of an Epicor Quote is written onto
 *    the deal it is associated with, when the deal has exactly one quote and
 *    no quote number yet (dealQuoteNumber.js).
 *
 * After step 2 every record is put under one Link Health reason per line
 * (health.js), and a live run brings the review list in line with it.
 *
 * mode "incremental" is the scheduled run. mode "full" (the reconcile
 * command) forces a full ingest and re-reads every association from HubSpot.
 * Both look at every record in staging, so a record that could not be
 * associated earlier is picked up as soon as its counterpart arrives.
 *
 * limit: create at most this many records' associations per rule, update at
 * most this many deal amounts and write at most this many deal quote numbers.
 *
 * dealAmounts: true makes the run set every deal amount that differs from its
 * header amount (a one-off catch-up). Without it, deals are only updated when
 * a header amount has changed since the middleware last recorded it.
 *
 * A dry run sends nothing to HubSpot. It still refreshes the staging copy and
 * stores the run and what it would have done, with the Link Health reasons;
 * it does not touch the review list or the recorded header amounts.
 */
export async function executeRun(ctx, { mode = 'incremental', limit = null, dealAmounts } = {}) {
  const { api, db, mapping, settings, logger } = ctx;
  const now = ctx.now || (() => new Date());
  const startedAt = now();
  const summary = {
    runId: crypto.randomUUID(),
    mode,
    dryRun: api.dryRun,
    limit,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    status: 'failed',
    ingest: {},
    rules: [],
    merged: [],
    health: null,
    linkHealth: null,
    gaps: [],
    dealAmount: null,
    dealQuoteNumber: null,
    api: null,
    stateSaved: false,
    error: null,
  };
  const log = logger.child({ runId: summary.runId, mode, dryRun: api.dryRun });
  log.info('run started', { limit });

  const run = {
    runId: summary.runId,
    startedAt,
    limit,
    persist: !api.dryRun,
    planned: new Map(),
    refreshed: new Map(),
    outcomes: new Map(),
    changed: {},
    arrived: {},
  };
  let locked = false;
  let heartbeat = null;
  let recorded = false;

  try {
    // Two live runs must not write associations at the same time (for example
    // a manual reconcile while the scheduled service is running).
    if (!api.dryRun) {
      locked = await acquireRunLock(db, { holder: summary.runId, now: startedAt, staleAfterMs: settings.runLockStaleMinutes * 60_000 });
      if (!locked) {
        summary.status = 'skipped';
        summary.error = 'another live run holds the run lock';
        summary.finishedAt = now().toISOString();
        log.warn('run skipped: another live run is in progress');
        return summary;
      }
    }
    if (locked) heartbeat = startLockHeartbeat(db, summary.runId, now);
    await closeAbandonedRuns(db, { holdsLock: locked, dryRunsBefore: new Date(startedAt.getTime() - ABANDONED_DRY_RUN_MS), now: startedAt });
    await insertRun(db, summary);
    recorded = true;

    const dealCfg = mapping.dealAmount;
    const backlog = dealCfg.enabled && dealCfg.backlogLinkedLines === 'record_only'
      && (mode === 'full' || !(await hasCompletedLiveRun(db)));

    const ingested = await ingestAll(ctx, objectsToIngest(mapping), { full: mode === 'full', runId: summary.runId, startedAt });
    for (const [key, result] of Object.entries(ingested)) {
      const { changed, objectKey, ...counts } = result;
      summary.ingest[key] = counts;
      run.changed[key] = changed;
    }
    for (const rule of enabledRules(mapping)) {
      const looked = await resolveMergedTargets(ctx, rule, { runId: summary.runId, startedAt });
      if (looked) summary.merged.push(looked);
    }

    // Lines that arrived since the last recording run that reached the deal
    // amounts. On a new database nothing counts as arrived.
    const lineRule = dealCfg.enabled && dealCfg.requireNewLines
      ? mapping.rules.find((r) => r.id === dealCfg.amountDependsOnRule && r.enabled)
      : null;
    let arrivalsSince = null;
    if (lineRule) {
      arrivalsSince = await getArrivalsSince(db, lineRule.from);
      run.arrived[lineRule.from] = arrivalsSince ? await recordsArrivedSince(db, { objectKey: lineRule.from, since: arrivalsSince }) : new Set();
    }

    const plannedDealLinks = [];
    const quoteNumberCfg = mapping.dealQuoteNumber;
    const plannedQuoteNumberLinks = [];
    const touchedHeaderIds = new Set();
    const headersWithNewLinks = new Set();
    const headersGainingLines = new Set();
    const headersWithArrivedLines = new Set();
    let lineLinks = [];
    let lineLinksTruncated = false;

    for (const rule of enabledRules(mapping)) {
      const stats = newRuleStats(rule);
      summary.rules.push(stats);
      run.refresh = mode === 'full' || ingested[rule.from]?.mode === 'full' || ingested[rule.to]?.mode === 'full';
      const outcome = await processRule(ctx, rule, run, stats);
      stats.links = outcome.links.slice(0, MAX_LINK_ROWS);
      stats.linksTruncated = outcome.links.length > MAX_LINK_ROWS;
      if (isDealLinkRule(mapping, rule)) {
        plannedDealLinks.push(...outcome.links.filter((link) => link.planned));
      }
      if (quoteNumberCfg.enabled && rule.from === quoteNumberCfg.header && rule.to === quoteNumberCfg.deal) {
        plannedQuoteNumberLinks.push(...outcome.links.filter((link) => link.planned));
      }
      if (dealCfg.enabled && dealCfg.amountDependsOnRule === rule.id) {
        for (const id of outcome.touchedTargets) touchedHeaderIds.add(id);
        for (const id of outcome.newLinkTargets) headersWithNewLinks.add(id);
        for (const link of outcome.links) headersGainingLines.add(link.toId);
        for (const id of outcome.arrivedTargets) headersWithArrivedLines.add(id);
        lineLinks = outcome.links.filter((link) => link.planned);
        lineLinksTruncated = Boolean(limit) && stats.notAttempted > 0;
        if (run.persist && outcome.newLinkTargets.size) {
          await flagHeaders(db, {
            objectKey: dealCfg.header,
            amountProperty: mapping.objects[dealCfg.header].properties.amount,
            ids: outcome.newLinkTargets,
            recheck: backlog ? 'record_only' : 'check',
            until: backlog ? backlogSettleUntil(dealCfg, startedAt) : null,
            now: startedAt,
          });
        }
        const gained = new Set([...outcome.newLinkTargets, ...outcome.arrivedTargets]);
        if (run.persist && gained.size) {
          await markNewLines(db, { ids: gained, until: newLinesUntil(dealCfg, startedAt) });
        }
      }
      const { unresolved, links, quoteContact: q, ...counts } = stats;
      log.info('rule processed', counts);
      if (q) {
        log.info('quote contacts processed', {
          rule: rule.id,
          cutoverDate: q.cutoverDate,
          tiePolicy: q.tiePolicy,
          evaluated: q.evaluated,
          skippedBlankOrZero: q.skipped,
          alreadyLinked: q.alreadyLinked,
          [api.dryRun ? 'wouldLink' : 'linked']: api.dryRun ? q.wouldLink : q.linked,
          heldForReview: q.held,
          unmatched: q.unmatched,
        });
      }
    }
    const values = new Map();
    await recordLinkHealth(ctx, run, summary, { values });

    if (dealCfg.enabled) {
      const stats = newDealAmountStats();
      summary.dealAmount = stats;
      stats.backfill = Boolean(dealAmounts ?? (mode === 'full' && dealCfg.backfillInFullRun));
      stats.backlog = backlog;
      stats.headersWithLinesLinked = headersGainingLines.size;
      stats.headersWithArrivedLines = headersWithArrivedLines.size;
      stats.requireNewLines = dealCfg.requireNewLines;
      stats.arrivalsSince = arrivalsSince ? new Date(arrivalsSince).toISOString() : null;
      stats.skipClosedDeals = dealCfg.skipClosedDeals;
      const gainedLines = new Set([...headersGainingLines, ...headersWithArrivedLines]);
      stats.guard = { ...dealCfg.guard, releaseDealIds: dealCfg.guard.releaseDealIds.map(String) };
      delete stats.guard.notes;
      await runDealAmounts(ctx, run, { touchedHeaderIds, headersWithNewLinks, gainedLines, plannedDealLinks, backfill: stats.backfill, backlog }, stats);
      if (run.persist && lineRule) await saveArrivalsSince(db, lineRule.from, startedAt);
      if (api.dryRun && lineLinks.length && canProject(mapping)) {
        stats.projection = await projectLinkedLineAmounts(ctx, { lineLinks, plannedDealLinks });
        stats.projection.linksTruncated = lineLinksTruncated;
      }
      const { changes, failures, held, closedSkipped, holdsReleased, holdsNoLongerApply, releasesLapsed, projection, ...counts } = stats;
      counts.releasedOnAdminPage = holdsReleased.filter((hold) => hold.releasedOnPage).length;
      counts.releasesLapsed = releasesLapsed.length;
      counts.projected = projection ? { wouldUpdate: projection.wouldUpdate, held: projection.heldCount } : null;
      log.info('deal amounts processed', counts);
    }

    if (quoteNumberCfg.enabled) {
      const stats = newDealQuoteNumberStats(mapping);
      summary.dealQuoteNumber = stats;
      await syncDealQuoteNumbers(ctx, run, { plannedLinks: plannedQuoteNumberLinks }, stats);
      const { changes, held, failures, ...counts } = stats;
      log.info('deal quote numbers processed', counts);
      // A quote whose deal just got its quote number is linked by the next run: say so instead of asking for a decision.
      if (changes.length) {
        const stamped = { pair: `${quoteNumberCfg.header}>${quoteNumberCfg.deal}`, ids: new Set(changes.map((change) => String(change.headerId))) };
        await recordLinkHealth(ctx, run, summary, { stamped, values });
      }
    }
    for (const { rules, keys, reasons, ...counts } of summary.health) log.info('link health', counts);

    summary.status = summarizeStatus(summary);
    summary.stateSaved = run.persist;
  } catch (err) {
    summary.status = 'failed';
    summary.error = err?.message || String(err);
    log.error('run failed', { error: summary.error });
  }

  summary.finishedAt = now().toISOString();
  summary.api = { ...api.client.stats };
  try {
    if (recorded) {
      await finishRun(db, summary, { compact: compactSummary(summary), reportMarkdown: renderRunMarkdown(summary) });
      if (settings.keepRunsDays > 0) await pruneRuns(db, new Date(startedAt.getTime() - settings.keepRunsDays * MS_PER_DAY));
    }
  } catch (err) {
    log.error('could not store the run result in the staging database', { error: err?.message || String(err) });
    if (summary.status !== 'failed') {
      summary.status = 'failed';
      summary.error = `could not store the run result: ${err?.message || err}`;
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (locked) await releaseRunLock(db, summary.runId).catch(() => {});
  }
  log.info('run finished', { status: summary.status, api: summary.api, stateSaved: summary.stateSaved });
  return summary;
}
