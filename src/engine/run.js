import crypto from 'node:crypto';
import { enabledRules, isPlaceholder } from '../config.js';
import {
  acquireRunLock,
  closeAbandonedRuns,
  finishRun,
  insertRun,
  pruneRuns,
  releaseRunLock,
  saveReviewItems,
  stagedProperties,
  touchRunLock,
} from '../db/store.js';
import { BUCKETS, describeReason, extraColumns } from '../linkReasons.js';
import { compactSummary, renderRunMarkdown } from '../report.js';
import { newRuleStats, processRule } from './associate.js';
import { checkConfidence, newConfidenceStats } from './confidence.js';
import { newDealAmountStats, syncDealAmounts } from './dealAmount.js';
import { newDealQuoteNumberStats, syncDealQuoteNumbers } from './dealQuoteNumber.js';
import { classifyLinks } from './health.js';
import { ingestAll, objectsToIngest, resolveMergedTargets } from './ingest.js';
import { archiveOrphans, newOrphanStats } from './orphans.js';
import { ensureOwnedProperties } from './ownedProperties.js';
import { newPartsDealStats, syncPartsDeals } from './partsDeals.js';
import { restoreArchived } from './restore.js';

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

function summarizeStatus(summary) {
  const failures = summary.rules.reduce((n, r) => n + r.failed, 0)
    + (summary.ownedProperties || []).filter((p) => p.status === 'failed' || p.status === 'unusable').length
    + (summary.orphanArchive ? summary.orphanArchive.targets.reduce((n, t) => n + t.failed + (t.flag ? t.flag.failed + t.flag.clearFailed : 0) + (t.restore ? t.restore.failed : 0), 0) : 0)
    + (summary.partsDeal ? summary.partsDeal.failed : 0)
    + (summary.dealAmount ? summary.dealAmount.failed : 0)
    + (summary.dealQuoteNumber ? summary.dealQuoteNumber.failed : 0);
  return failures > 0 ? 'completed_with_errors' : 'ok';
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
  const { groups, gaps } = classifyLinks(mapping, rules, run.outcomes, { settings, stamped, overrides: run.overrides });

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
    // In the order the mapping lists them, so a column that is added comes after the ones there were.
    columns: Object.fromEntries(Object.keys(mapping.linkHealth?.columns || {})
      .filter((object) => groups.some((group) => group.from === object))
      .map((object) => [object, extraColumns(mapping.linkHealth, object)])
      .filter(([, list]) => list.length)),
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
 * 3. Orphan lines and tasks (orphans.js): a line that is not quoted, or a
 *    task at or above the Key1 cutoff, whose quote is not in HubSpot is
 *    flagged "Waiting for quote header" once it is older than the grace
 *    period, and the flag is cleared when its quote arrives. (A target in
 *    mode "apply" archives instead; that was stopped on 2026-12-16.) The
 *    records archived before then that Jitterbit did not send again are
 *    created again, flagged (restore.js).
 * 4. Parts deals (partsDeals.js): a quote with no deal gets one.
 * 5. Line confidence against deal confidence (confidence.js): monitoring
 *    only, exceptions are listed.
 * 6. Deal amounts (dealAmount.js): a deal amount that differs from its
 *    quote's amount is set to it.
 * 7. Deal quote numbers: the quote number of an Epicor Quote is written onto
 *    the deal it is associated with, when the deal has exactly one quote and
 *    no quote number yet (dealQuoteNumber.js).
 *
 * Before step 1 the properties the service owns are looked up in HubSpot
 * and, on a live run, created when they are missing (ownedProperties.js).
 *
 * Archiving in step 3 and steps 4 and 6 each have a mode of their own,
 * "report" unless it is set to "apply": in report mode nothing is archived,
 * created or changed, in a live run as well. Flagging in step 3 has no mode:
 * it follows DRY_RUN, like the association rules.
 *
 * After step 4 every record is put under one Link Health reason per line
 * (health.js), and a live run brings the review list in line with it.
 *
 * mode "incremental" is the scheduled run. mode "full" (the reconcile
 * command) forces a full ingest and re-reads every association from HubSpot.
 * Both look at every record in staging, so a record that could not be
 * associated earlier is picked up as soon as its counterpart arrives.
 *
 * limit: create at most this many records' associations per rule, and
 * archive, create, update or write at most this many records per step.
 *
 * A dry run sends nothing to HubSpot. It still refreshes the staging copy and
 * stores the run and what it would have done, with the Link Health reasons;
 * it does not touch the review lists.
 */
export async function executeRun(ctx, { mode = 'incremental', limit = null } = {}) {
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
    ownedProperties: [],
    ingest: {},
    rules: [],
    merged: [],
    health: null,
    linkHealth: null,
    gaps: [],
    orphanArchive: null,
    partsDeal: null,
    confidenceCheck: null,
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
    overrides: new Map(),
    changed: {},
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

    // The service's own properties come first: one that was just created is read with the records below.
    summary.ownedProperties = await ensureOwnedProperties(ctx);
    run.owned = summary.ownedProperties;
    if (summary.ownedProperties.length) log.info('owned properties checked', { properties: summary.ownedProperties.map((p) => `${p.object}.${p.name}: ${p.status}`) });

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

    const plannedDealLinks = [];
    const quoteNumberCfg = mapping.dealQuoteNumber;
    const plannedQuoteNumberLinks = [];

    for (const rule of enabledRules(mapping)) {
      const stats = newRuleStats(rule);
      summary.rules.push(stats);
      run.refresh = mode === 'full' || ingested[rule.from]?.mode === 'full' || ingested[rule.to]?.mode === 'full';
      const outcome = await processRule(ctx, rule, run, stats);
      stats.links = outcome.links.slice(0, MAX_LINK_ROWS);
      stats.linksTruncated = outcome.links.length > MAX_LINK_ROWS;
      if (dealCfg.enabled && rule.from === dealCfg.header && rule.to === dealCfg.deal) {
        plannedDealLinks.push(...outcome.links.filter((link) => link.planned));
      }
      if (quoteNumberCfg.enabled && rule.from === quoteNumberCfg.header && rule.to === quoteNumberCfg.deal) {
        plannedQuoteNumberLinks.push(...outcome.links.filter((link) => link.planned));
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
    summary.orphanArchive = newOrphanStats(mapping, settings);
    if (summary.orphanArchive) {
      await archiveOrphans(ctx, run, summary.orphanArchive);
      await restoreArchived(ctx, run, summary.orphanArchive);
      for (const { items, failures, restore, ...counts } of summary.orphanArchive.targets) {
        const { items: restoreItems, failures: restoreFailures, ...restoreCounts } = restore || {};
        log.info('orphan records processed', { ...counts, restore: restore ? restoreCounts : null });
      }
    }
    summary.partsDeal = newPartsDealStats(mapping, settings);
    if (summary.partsDeal) {
      await syncPartsDeals(ctx, run, summary.partsDeal);
      const { items, changes, failures, ...counts } = summary.partsDeal;
      log.info('parts deals processed', counts);
    }

    const values = new Map();
    await recordLinkHealth(ctx, run, summary, { values });

    summary.confidenceCheck = newConfidenceStats(mapping);
    if (summary.confidenceCheck) {
      await checkConfidence(ctx, run, summary.confidenceCheck);
      const { items, quoteItems, ...counts } = summary.confidenceCheck;
      log.info('confidence checked', counts);
    }

    summary.dealAmount = newDealAmountStats(mapping, settings);
    if (summary.dealAmount) {
      await syncDealAmounts(ctx, run, { plannedLinks: plannedDealLinks }, summary.dealAmount);
      const { changes, items, held, failures, ...counts } = summary.dealAmount;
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
