import { insertDealQuoteNumberWrites, saveReviewItems, setStagedProperty, stagedAssociationPairs, stagedPropertyValues } from '../db/store.js';
import { DEAL_QUOTE_NUMBER_LIST, dealQuoteNumberHoldText, HOLD_DIFFERENT_VALUE, HOLD_MULTIPLE_QUOTES, HOLD_NOT_A_NUMBER } from '../review.js';
import { compareIds, isBlank, plainNumber } from '../util.js';

const MAX_ROWS = 50_000;

export function newDealQuoteNumberStats(mapping) {
  const cfg = mapping.dealQuoteNumber;
  return {
    dealLabel: mapping.objects[cfg.deal]?.label || cfg.deal,
    quoteLabel: mapping.objects[cfg.header]?.label || cfg.header,
    dealProperty: mapping.objects[cfg.deal]?.properties?.quoteNumber ?? null,
    quoteProperty: mapping.objects[cfg.header]?.properties?.quoteNumber ?? null,
    dealsWithQuote: 0,
    inSync: 0,
    written: 0,
    planned: 0,
    heldCount: 0,
    heldByReason: { [HOLD_MULTIPLE_QUOTES]: 0, [HOLD_DIFFERENT_VALUE]: 0, [HOLD_NOT_A_NUMBER]: 0 },
    failed: 0,
    notAttempted: 0,
    skipped: { quote_number_blank: 0, deal_not_found: 0, no_quote: 0 },
    changes: [],
    held: [],
    failures: [],
  };
}

/** Two quote numbers are the same when they are the same number, or the same text without regard to case and outer spaces. */
export function sameQuoteNumber(a, b) {
  const x = plainNumber(a);
  const y = plainNumber(b);
  if (x !== null && y !== null) return x === y;
  return String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
}

function setFor(map, key) {
  if (!map.has(key)) map.set(key, new Set());
  return map.get(key);
}

/**
 * Writes the Epicor quote number onto the deal a quote is associated with.
 *
 * Every run looks at every deal that has an Epicor Quote, whether the run
 * made the association or it was there already. The quote number is written
 * only when both hold:
 *
 *   - the deal is associated with exactly one Epicor Quote, and
 *   - the deal's quote number property is blank.
 *
 * A value that is already on a deal is never overwritten. A deal is held for
 * review, with the reason, when it has more than one Epicor Quote and no
 * quote number, or when it carries a number that is not the number of any of
 * its quotes. Nothing else on a deal is written, and no association is
 * touched.
 *
 * The staging copy is only used to leave out the deals that already carry
 * the number of one of their quotes. For every other deal the associations,
 * the deal and its quotes are read from HubSpot again before anything is
 * decided, so a write never rests on the staging copy alone.
 *
 * In a dry run nothing is sent to HubSpot; the deals that would be written
 * are counted as planned. plannedLinks are the quote to deal associations a
 * dry run would have created, so it reports what a live run would do.
 */
export async function syncDealQuoteNumbers(ctx, run, { plannedLinks = [] } = {}, stats = newDealQuoteNumberStats(ctx.mapping)) {
  const { api, db, mapping } = ctx;
  const cfg = mapping.dealQuoteNumber;
  const headerObj = mapping.objects[cfg.header];
  const dealObj = mapping.objects[cfg.deal];
  const quoteProperty = headerObj.properties.quoteNumber;
  const dealProperty = dealObj.properties.quoteNumber;
  const treatAsBlank = mapping.keyNormalization?.treatAsBlank || [];
  // "0" and the like stand for "no quote number" on a quote, as they do when records are matched.
  const noNumber = (value) => isBlank(value) || treatAsBlank.includes(String(value).trim().toLowerCase());

  const plannedByDeal = new Map();
  for (const link of plannedLinks) setFor(plannedByDeal, String(link.toId)).add(String(link.fromId));

  const quotesByDeal = new Map();
  for (const pair of await stagedAssociationPairs(db, { fromType: headerObj.objectType, toType: dealObj.objectType })) {
    setFor(quotesByDeal, pair.toId).add(pair.fromId);
  }
  for (const [dealId, quoteIds] of plannedByDeal) for (const id of quoteIds) setFor(quotesByDeal, dealId).add(id);

  const stagedDeals = await stagedPropertyValues(db, { objectKey: cfg.deal, property: dealProperty });
  const stagedQuotes = await stagedPropertyValues(db, { objectKey: cfg.header, property: quoteProperty });
  const toCheck = [];
  for (const [dealId, quoteIds] of quotesByDeal) {
    if (!stagedDeals.has(dealId)) continue;
    stats.dealsWithQuote += 1;
    const value = stagedDeals.get(dealId);
    const carriesOne = !isBlank(value) && [...quoteIds].some((id) => !noNumber(stagedQuotes.get(id)) && sameQuoteNumber(value, stagedQuotes.get(id)));
    if (carriesOne) stats.inSync += 1;
    else toCheck.push(dealId);
  }
  if (toCheck.length === 0) return finish(ctx, run, stats);
  toCheck.sort(compareIds);

  const linked = await api.readAssociations(dealObj.objectType, headerObj.objectType, toCheck);
  const quoteIdsOf = (dealId) => new Set([...(linked.get(dealId) || []).map((a) => a.id), ...(plannedByDeal.get(dealId) || [])]);
  const deals = new Map((await api.batchRead(dealObj.objectType, toCheck, [dealProperty])).map((d) => [String(d.id), d]));
  const allQuoteIds = [...new Set(toCheck.flatMap((dealId) => [...quoteIdsOf(dealId)]))];
  const quotes = new Map((await api.batchRead(headerObj.objectType, allQuoteIds, [quoteProperty])).map((q) => [String(q.id), q]));

  let writes = [];
  const hold = (dealId, reason, dealValue, list) => {
    stats.heldCount += 1;
    stats.heldByReason[reason] += 1;
    if (stats.held.length < MAX_ROWS) stats.held.push({ dealId, reason, dealValue: isBlank(dealValue) ? '' : String(dealValue).trim(), quotes: list });
  };
  for (const dealId of toCheck) {
    const deal = deals.get(dealId);
    if (!deal) {
      stats.skipped.deal_not_found += 1;
      continue;
    }
    const list = [...quoteIdsOf(dealId)].filter((id) => quotes.has(id)).sort(compareIds).map((id) => {
      const number = quotes.get(id).properties?.[quoteProperty];
      return { id, quoteNumber: noNumber(number) ? '' : String(number).trim() };
    });
    if (list.length === 0) {
      stats.skipped.no_quote += 1;
      continue;
    }
    const numbered = list.filter((q) => q.quoteNumber !== '');
    if (numbered.length === 0) {
      stats.skipped.quote_number_blank += 1;
      continue;
    }
    const value = deal.properties?.[dealProperty];
    if (!isBlank(value)) {
      if (numbered.some((q) => sameQuoteNumber(value, q.quoteNumber))) stats.inSync += 1;
      else hold(dealId, HOLD_DIFFERENT_VALUE, value, list);
      continue;
    }
    if (list.length > 1) {
      hold(dealId, HOLD_MULTIPLE_QUOTES, '', list);
      continue;
    }
    if (cfg.numbersOnly && plainNumber(list[0].quoteNumber) === null) {
      hold(dealId, HOLD_NOT_A_NUMBER, '', list);
      continue;
    }
    writes.push({ dealId, headerId: list[0].id, quoteNumber: list[0].quoteNumber });
  }

  if (run.limit && writes.length > run.limit) {
    stats.notAttempted += writes.length - run.limit;
    writes = writes.slice(0, run.limit);
  }
  const done = [];
  if (writes.length) {
    const inputs = writes.map((w) => ({ id: w.dealId, properties: { [dealProperty]: w.quoteNumber } }));
    const failed = new Map((await api.updateObjects(dealObj.objectType, inputs)).map((f) => [String(f.id), f.error]));
    for (const write of writes) {
      if (failed.has(write.dealId)) {
        stats.failed += 1;
        if (stats.failures.length < MAX_ROWS) stats.failures.push({ ...write, error: failed.get(write.dealId) });
        continue;
      }
      if (api.dryRun) stats.planned += 1;
      else stats.written += 1;
      done.push(write);
      if (stats.changes.length < MAX_ROWS) stats.changes.push(write);
    }
  }
  return finish(ctx, run, stats, done);
}

/** Records what a live run did: the deals written, the staging copy brought in line, and the held list. A dry run records none of it. */
async function finish(ctx, run, stats, done = []) {
  const { api, db, mapping } = ctx;
  const cfg = mapping.dealQuoteNumber;
  if (!run.persist || api.dryRun) return stats;
  if (done.length) {
    await insertDealQuoteNumberWrites(db, { runId: run.runId, property: stats.dealProperty, writes: done, now: run.startedAt });
    await setStagedProperty(db, { objectKey: cfg.deal, property: stats.dealProperty, values: done.map((w) => ({ id: w.dealId, value: w.quoteNumber })) });
  }
  // With more held deals than the run keeps in memory the list would be incomplete, so it is left as it was.
  if (stats.heldCount === stats.held.length) {
    await saveReviewItems(db, {
      ruleId: DEAL_QUOTE_NUMBER_LIST,
      items: stats.held.map((h) => ({ id: h.dealId, status: h.reason, key: h.dealValue, detail: dealQuoteNumberHoldText(h, stats), context: { quotes: h.quotes } })),
      now: run.startedAt,
    });
  }
  return stats;
}
