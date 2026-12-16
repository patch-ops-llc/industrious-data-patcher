import { DEAL_AMOUNT_LIST, dealAmountMode, sampleIds } from '../config.js';
import { dealAmountChangesOfRun, insertDealAmountChanges, saveReviewItems, setStagedProperty, stagedAssociationPairs, stagedPropertyValues } from '../db/store.js';
import { compareIds, isBlank, toNumber } from '../util.js';

const MAX_ROWS = 50_000;

export const HOLD_MULTIPLE_QUOTES = 'multiple_quotes';
export const HOLD_MULTIPLE_DEALS = 'multiple_deals';
export const HOLD_QUOTE_AMOUNT_ZERO = 'quote_amount_zero';
// How many of the changes a run logged are also written to the service log, one line each, as read back from the database.
const MAX_LOGGED_LINES = 100;

const totals = () => ({ count: 0, up: 0, upTotal: 0, down: 0, downTotal: 0, net: 0 });

export function newDealAmountStats(mapping, settings) {
  const mode = dealAmountMode(mapping, settings);
  if (!mode) return null;
  const cfg = mapping.dealAmount;
  return {
    item: cfg.item ?? 'B3',
    mode,
    dealLabel: mapping.objects[cfg.deal]?.label || cfg.deal,
    quoteLabel: mapping.objects[cfg.header]?.label || cfg.header,
    dealsWithQuote: 0,
    inSync: 0,
    // Deals whose amount is not their quote's amount and that can be set, before anything is changed.
    differs: 0,
    open: totals(),
    closed: totals(),
    all: totals(),
    proposed: 0,
    planned: 0,
    updated: 0,
    // Rows the database holds for this run in deal_amount_changes, read back after they were written.
    logged: 0,
    failed: 0,
    notAttempted: 0,
    noLongerDiffers: 0,
    // sample: how many deals DEAL_AMOUNT_ONLY_DEAL_IDS names, or null when every deal is in scope. outsideSample: deals that differ and are not named.
    sample: mode === 'apply' ? sampleIds(settings, 'dealAmount')?.size ?? null : null,
    outsideSample: 0,
    heldCount: 0,
    heldByReason: { [HOLD_MULTIPLE_QUOTES]: 0, [HOLD_MULTIPLE_DEALS]: 0, [HOLD_QUOTE_AMOUNT_ZERO]: 0 },
    skipped: { quote_amount_blank: 0, quote_not_found: 0 },
    changes: [],
    items: [],
    held: [],
    failures: [],
    itemsTruncated: false,
  };
}

export function sameAmount(a, b) {
  const x = toNumber(a);
  const y = toNumber(b);
  if (x === null && y === null) return true;
  if (x === null || y === null) return false;
  return Math.abs(x - y) < 0.005;
}

const amountText = (value) => (isBlank(value) ? '' : String(value).trim());
const round2 = (n) => Math.round(n * 100) / 100;
const isTrue = (value) => String(value).toLowerCase() === 'true';

function setFor(map, key) {
  if (!map.has(key)) map.set(key, new Set());
  return map.get(key);
}

function addTo(sum, change) {
  const delta = round2((toNumber(change.to) ?? 0) - (toNumber(change.from) ?? 0));
  sum.count += 1;
  if (delta > 0) {
    sum.up += 1;
    sum.upTotal = round2(sum.upTotal + delta);
  } else if (delta < 0) {
    sum.down += 1;
    sum.downTotal = round2(sum.downTotal + delta);
  }
  sum.net = round2(sum.upTotal + sum.downTotal);
}

/** Why a deal is on the list, in words. */
export function dealAmountText(row, stats) {
  const deal = stats.dealLabel || 'Deal';
  const quote = stats.quoteLabel || 'Epicor Quote';
  const shown = (value) => (isBlank(value) ? '(blank)' : value);
  if (row.result === HOLD_MULTIPLE_QUOTES) {
    return `The ${deal} has ${row.quotes.length} ${quote} records (amounts ${row.quotes.map((q) => shown(q.amount)).join(', ')}; the ${deal} carries ${shown(row.from)}), so the service does not choose an amount`;
  }
  if (row.result === HOLD_MULTIPLE_DEALS) {
    return `The ${quote} is on more than one ${deal}, so its amount ${shown(row.to)} is not set on this one (it carries ${shown(row.from)})`;
  }
  if (row.result === HOLD_QUOTE_AMOUNT_ZERO) {
    return `The ${quote} amount is 0 and the ${deal} carries ${shown(row.from)}, so the amount is not set: a quote amount of 0 does not say what the ${deal} is worth`;
  }
  if (row.result === 'failed') return `HubSpot refused the amount ${shown(row.to)} (the ${deal} carries ${shown(row.from)}): ${row.error || ''}`.trim();
  const closed = row.dealClosed ? `closed ${deal}` : `open ${deal}`;
  if (row.result === 'pending') return `The ${closed} carries ${shown(row.from)} and its quote ${shown(row.to)}; the amount is set on a coming live run`;
  return `The ${closed} carries ${shown(row.from)} and its quote ${shown(row.to)}; the amount would be set to ${shown(row.to)}`;
}

/**
 * Deal amount true-up. The Epicor Quote amount is the source of truth for the
 * amount of the deal the quote is on: when the two differ, the deal amount is
 * set to the quote amount. Open and closed deals alike, whatever the size of
 * the change, and whether or not the quote gained lines. Amount is the only
 * deal property written.
 *
 * Every run compares every deal that has an Epicor Quote. Three cases are
 * held with a reason instead of changed:
 *
 *   multiple_quotes    the deal has more than one Epicor Quote
 *   multiple_deals     the deal's quote is on more than one deal
 *   quote_amount_zero  the quote amount is 0 and the deal carries another
 *                      amount: a deal amount is never set to 0
 *
 * In the first two there is no one amount to take. A quote whose amount is
 * blank or not a number is left alone and counted.
 *
 * Mode "report" (the default) only lists what would change, whatever DRY_RUN
 * says. Mode "apply" changes deals on a live run. Before a deal is changed,
 * the deal, its quote and the associations between them are read from HubSpot
 * again, so a change never rests on the staging copy alone. Every change is
 * logged in deal_amount_changes with the amount before and after; the rows
 * are read back from the database and counted (logged).
 *
 * A sample (DEAL_AMOUNT_ONLY_DEAL_IDS) narrows what mode "apply" changes to
 * the deals it names; the others that differ are reported as in report mode.
 *
 * plannedLinks are the quote to deal associations a dry run would have
 * created, so it reports what a live run would do.
 */
export async function syncDealAmounts(ctx, run, { plannedLinks = [] } = {}, stats) {
  const { api, db, mapping, settings } = ctx;
  const mode = dealAmountMode(mapping, settings);
  if (!mode || !stats) return stats;
  const cfg = mapping.dealAmount;
  const headerObj = mapping.objects[cfg.header];
  const dealObj = mapping.objects[cfg.deal];
  const headerAmountProp = headerObj.properties.amount;
  const quoteProp = headerObj.properties.quoteNumber;
  const dealAmountProp = dealObj.properties.amount;
  const closedProp = dealObj.properties.isClosed;

  const quotesByDeal = new Map();
  const dealsByQuote = new Map();
  const link = (headerId, dealId) => {
    setFor(quotesByDeal, String(dealId)).add(String(headerId));
    setFor(dealsByQuote, String(headerId)).add(String(dealId));
  };
  for (const p of await stagedAssociationPairs(db, { fromType: headerObj.objectType, toType: dealObj.objectType })) link(p.fromId, p.toId);
  for (const l of plannedLinks) link(l.fromId, l.toId);

  const dealAmounts = await stagedPropertyValues(db, { objectKey: cfg.deal, property: dealAmountProp });
  const dealClosed = await stagedPropertyValues(db, { objectKey: cfg.deal, property: closedProp });
  const quoteAmounts = await stagedPropertyValues(db, { objectKey: cfg.header, property: headerAmountProp });
  const quoteNumbers = await stagedPropertyValues(db, { objectKey: cfg.header, property: quoteProp });

  const hold = (row) => {
    stats.heldCount += 1;
    stats.heldByReason[row.result] += 1;
    if (stats.held.length < MAX_ROWS) stats.held.push(row);
  };
  const differing = [];
  for (const dealId of [...quotesByDeal.keys()].sort(compareIds)) {
    if (!dealAmounts.has(dealId)) continue;
    const quotes = [...quotesByDeal.get(dealId)].filter((id) => quoteAmounts.has(id)).sort(compareIds);
    if (quotes.length === 0) {
      stats.skipped.quote_not_found += 1;
      continue;
    }
    stats.dealsWithQuote += 1;
    const from = amountText(dealAmounts.get(dealId));
    const closed = isTrue(dealClosed.get(dealId));
    const quote = (id) => ({ id, quoteNumber: String(quoteNumbers.get(id) ?? '').trim(), amount: amountText(quoteAmounts.get(id)) });
    if (quotes.length > 1) {
      hold({ dealId, result: HOLD_MULTIPLE_QUOTES, from, to: '', dealClosed: closed, quotes: quotes.map(quote) });
      continue;
    }
    const q = quote(quotes[0]);
    if (dealsByQuote.get(q.id).size > 1) {
      hold({ dealId, result: HOLD_MULTIPLE_DEALS, from, to: q.amount, dealClosed: closed, quotes: [q] });
      continue;
    }
    if (toNumber(q.amount) === null) {
      stats.skipped.quote_amount_blank += 1;
      continue;
    }
    if (sameAmount(q.amount, from)) {
      stats.inSync += 1;
      continue;
    }
    if (toNumber(q.amount) === 0) {
      hold({ dealId, result: HOLD_QUOTE_AMOUNT_ZERO, from, to: q.amount, dealClosed: closed, quotes: [q] });
      continue;
    }
    const change = { dealId, headerId: q.id, quoteNumber: q.quoteNumber, from, to: q.amount, dealClosed: closed };
    differing.push(change);
    stats.differs += 1;
    addTo(stats.all, change);
    addTo(closed ? stats.closed : stats.open, change);
  }

  const listed = [];
  const list = (change, result, error = null) => {
    listed.push({ ...change, result, ...(error ? { error } : {}) });
  };

  // With a sample in force, mode "apply" only changes the deals it names; the rest are reported.
  const only = mode === 'apply' ? sampleIds(settings, 'dealAmount') : null;
  const inScope = only ? differing.filter((change) => only.has(change.dealId)) : differing;
  const outside = only ? differing.filter((change) => !only.has(change.dealId)) : [];
  stats.outsideSample = outside.length;

  if (mode !== 'apply' || api.dryRun) {
    for (const change of differing) {
      const applying = mode === 'apply' && (!only || only.has(change.dealId));
      if (applying) stats.planned += 1;
      else stats.proposed += 1;
      list(change, applying ? 'pending' : 'proposed');
      if (stats.changes.length < MAX_ROWS) stats.changes.push(change);
    }
    return finish(ctx, run, stats, listed);
  }

  for (const change of outside) {
    stats.proposed += 1;
    list(change, 'proposed');
  }
  let budget = cfg.maxPerRun ?? Infinity;
  if (run.limit) budget = Math.min(budget, run.limit);
  const selected = inScope.slice(0, budget);
  for (const change of inScope.slice(selected.length)) {
    stats.notAttempted += 1;
    list(change, 'pending');
  }
  const done = [];
  if (selected.length) {
    // HubSpot is the authority: the pairs and their amounts are read again before a deal is changed.
    const dealIds = selected.map((c) => c.dealId);
    const headerIds = selected.map((c) => c.headerId);
    const quotesOf = await api.readAssociations(dealObj.objectType, headerObj.objectType, dealIds);
    const dealsOf = await api.readAssociations(headerObj.objectType, dealObj.objectType, headerIds);
    const deals = new Map((await api.batchRead(dealObj.objectType, dealIds, [dealAmountProp, closedProp])).map((d) => [String(d.id), d]));
    const headers = new Map((await api.batchRead(headerObj.objectType, headerIds, [headerAmountProp, quoteProp])).map((h) => [String(h.id), h]));
    const writes = [];
    for (const change of selected) {
      const deal = deals.get(change.dealId);
      const header = headers.get(change.headerId);
      const oneToOne = (quotesOf.get(change.dealId) || []).length === 1 && quotesOf.get(change.dealId)[0].id === change.headerId
        && (dealsOf.get(change.headerId) || []).length === 1;
      const to = amountText(header?.properties?.[headerAmountProp]);
      const from = amountText(deal?.properties?.[dealAmountProp]);
      if (!deal || !header || !oneToOne || toNumber(to) === null || toNumber(to) === 0 || sameAmount(to, from)) {
        // Looked at again from scratch on the next run, with a fresh staging copy.
        stats.noLongerDiffers += 1;
        continue;
      }
      writes.push({ ...change, from, to, dealClosed: isTrue(deal.properties?.[closedProp]) });
    }
    const failed = new Map((await api.updateObjects(dealObj.objectType, writes.map((w) => ({ id: w.dealId, properties: { [dealAmountProp]: w.to } })))).map((f) => [String(f.id), f.error]));
    for (const write of writes) {
      if (failed.has(write.dealId)) {
        stats.failed += 1;
        list(write, 'failed', failed.get(write.dealId));
        if (stats.failures.length < MAX_ROWS) stats.failures.push({ ...write, error: failed.get(write.dealId) });
        continue;
      }
      stats.updated += 1;
      done.push(write);
      if (stats.changes.length < MAX_ROWS) stats.changes.push(write);
    }
  }
  if (done.length) {
    await insertDealAmountChanges(db, { runId: run.runId, rows: done, now: run.startedAt });
    await setStagedProperty(db, { objectKey: cfg.deal, property: dealAmountProp, values: done.map((w) => ({ id: w.dealId, value: w.to })) });
    // What the database now holds for this run, read back: the count goes into the run summary, and the rows into the service log.
    const logged = await dealAmountChangesOfRun(db, { runId: run.runId });
    stats.logged = logged.length;
    for (const row of logged.slice(0, MAX_LOGGED_LINES)) {
      ctx.logger?.info('deal amount change logged', { runId: run.runId, dealId: row.dealId, quoteId: row.headerId, quoteNumber: row.quoteNumber, amountBefore: row.from, amountAfter: row.to, dealWas: row.dealClosed ? 'closed' : 'open' });
    }
    if (logged.length > MAX_LOGGED_LINES) ctx.logger?.info('deal amount changes logged', { runId: run.runId, logged: logged.length, linesWritten: MAX_LOGGED_LINES });
  }
  return finish(ctx, run, stats, listed);
}

const quoteNumbers = (row) => (row.quotes ? row.quotes.map((q) => q.quoteNumber).filter(Boolean) : [row.quoteNumber].filter(Boolean));

/** On a live run, brings the Review list in line with what was found. A dry run records none of it. */
async function finish(ctx, run, stats, listed) {
  const { api, db, mapping } = ctx;
  const cfg = mapping.dealAmount;
  stats.itemsTruncated = stats.heldCount > stats.held.length || listed.length > MAX_ROWS;
  stats.items = listed.slice(0, MAX_ROWS);
  if (!run.persist || api.dryRun || stats.itemsTruncated) return stats;
  await saveReviewItems(db, {
    ruleId: DEAL_AMOUNT_LIST,
    items: [...listed, ...stats.held].map((row) => ({
      id: row.dealId,
      status: row.result,
      key: quoteNumbers(row).join(', '),
      detail: dealAmountText(row, stats),
      reason: cfg.reasons[row.result] ?? null,
      context: { from: row.from, to: row.to, dealClosed: row.dealClosed, quotes: row.quotes ?? [{ id: row.headerId, quoteNumber: row.quoteNumber, amount: row.to }] },
      vars: { dealId: row.dealId, from: row.from, to: row.to, quoteNumbers: quoteNumbers(row) },
    })),
    now: run.startedAt,
  });
  return stats;
}
