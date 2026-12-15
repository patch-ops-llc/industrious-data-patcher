import { LINE_CONFIDENCE_LIST, QUOTE_CONFIDENCE_LIST } from '../config.js';
import { confidenceRows, saveReviewItems } from '../db/store.js';
import { isBlank, toNumber } from '../util.js';

const MAX_ROWS = 50_000;

export const LINE_REASONS = ['differs', 'line_blank', 'deal_blank', 'deals_disagree'];
export const QUOTE_REASONS = ['quote_differs', 'quote_blank'];

export function newConfidenceStats(mapping) {
  const cfg = mapping.confidenceCheck;
  if (!cfg?.enabled) return null;
  const name = (object, key) => (key ? mapping.objects[object]?.properties?.[key] ?? null : null);
  return {
    lineLabel: mapping.objects[cfg.line]?.label || cfg.line,
    quoteLabel: mapping.objects[cfg.header]?.label || cfg.header,
    dealLabel: mapping.objects[cfg.deal]?.label || cfg.deal,
    lineProperty: name(cfg.line, cfg.lineProperty),
    quoteProperty: name(cfg.header, cfg.quoteProperty),
    dealProperty: name(cfg.deal, cfg.dealProperty),
    dealFallbackProperty: name(cfg.deal, cfg.dealFallbackProperty),
    // Deals that are on a quote and carry a confidence.
    dealsWithConfidence: 0,
    // Their quotes: the first hop. A blank quote is a gap; a different value is a mismatch.
    quotes: { compared: 0, agree: 0, blank: 0, differs: 0 },
    // The lines of those quotes, and lines that carry a confidence of their own: the second hop.
    lines: { compared: 0, agree: 0, blank: 0, differs: 0, dealBlank: 0, dealsDisagree: 0 },
    // gaps: the deal has a confidence and the quote or the line has none. mismatches: both have one and they differ.
    gaps: 0,
    mismatches: 0,
    onClosedDeals: 0,
    items: [],
    quoteItems: [],
    itemsTruncated: false,
  };
}

/** A confidence as a percentage, written without trailing zeros; '' when blank. Text that is not a number is kept as it is. */
function percent(value, scale = 1) {
  if (isBlank(value)) return '';
  const number = toNumber(value);
  if (number === null) return String(value).trim();
  return String(Math.round(number * scale * 10_000) / 10_000);
}

const same = (a, b) => (toNumber(a) !== null && toNumber(b) !== null ? Math.abs(toNumber(a) - toNumber(b)) < 0.00005 : a === b);

/** Why a line or a quote is on its list, in words. */
export function confidenceText(row, stats) {
  const deal = stats.dealLabel || 'Deal';
  const deals = (row.dealIds || []).join(', ');
  const texts = {
    differs: `The line carries confidence ${row.lineConfidence} and ${deal} ${deals} carries ${row.dealConfidence}`,
    line_blank: `${deal} ${deals} carries confidence ${row.dealConfidence} and the line carries none${row.quoteConfidence === '' ? '; its quote carries none either' : ''}`,
    deal_blank: `The line carries confidence ${row.lineConfidence} and ${deal} ${deals} carries none`,
    deals_disagree: `The quote is on ${deal} ${deals}, which carry different confidences (${row.dealConfidence})`,
    quote_differs: `The quote carries confidence ${row.quoteConfidence} and ${deal} ${deals} carries ${row.dealConfidence}`,
    quote_blank: `${deal} ${deals} carries confidence ${row.dealConfidence} and the quote carries none`,
  };
  return texts[row.reason] ?? String(row.reason ?? '');
}

/**
 * Line and quote confidence against deal confidence. Monitoring only: nothing
 * is written to HubSpot, in any mode, and nothing is read from it either; the
 * comparison is made on the staging copy.
 *
 * In the portal the confidence travels from the deal to its quote and from
 * the quote to its lines, each hop a workflow. The first hop only runs when
 * the confidence changes on the deal, so a quote linked afterwards never gets
 * it. The check follows the same path (line to Epicor Quote to Deal, by the
 * associations) and lists the exceptions, a missing value apart from a
 * different one:
 *
 *   quote_blank     the deal carries a confidence and the quote none   (gap)
 *   quote_differs   both carry one and they differ                (mismatch)
 *   line_blank      the deal carries one and the line none             (gap)
 *   differs         line and deal both carry one and they differ  (mismatch)
 *   deal_blank      the line carries one and the deal none
 *   deals_disagree  the quote is on deals with different confidences
 *
 * A quote on more than one deal is compared with the deals that carry a
 * confidence; a deal without one does not make the deals disagree.
 *
 * Every value is turned into a percentage before it is compared (the scales
 * are in confidenceCheck in the mapping). The deal's value is its
 * dealProperty; when that is blank, its dealFallbackProperty.
 *
 * Lines with no quote, and quotes with no deal, have nothing to compare.
 */
export async function checkConfidence(ctx, run, stats) {
  const { api, db, mapping } = ctx;
  const cfg = mapping.confidenceCheck;
  if (!cfg?.enabled || !stats) return stats;
  const lineObj = mapping.objects[cfg.line];
  const headerObj = mapping.objects[cfg.header];
  const dealObj = mapping.objects[cfg.deal];
  const rows = await confidenceRows(db, {
    lineKey: cfg.line,
    lineType: lineObj.objectType,
    headerKey: cfg.header,
    headerType: headerObj.objectType,
    dealKey: cfg.deal,
    dealType: dealObj.objectType,
    lineProperty: stats.lineProperty,
    quoteProperty: stats.quoteProperty,
    dealProperty: stats.dealProperty,
    dealFallbackProperty: stats.dealFallbackProperty,
    quoteNumberProperty: headerObj.properties.quoteNumber ?? null,
    closedProperty: dealObj.properties.isClosed ?? null,
  });

  const quotes = new Map();
  const dealsSeen = new Map();
  for (const row of rows) {
    if (!quotes.has(row.headerId)) {
      quotes.set(row.headerId, { id: row.headerId, quoteNumber: String(row.quoteNumber ?? '').trim(), confidence: percent(row.quoteValue, cfg.quoteScale), deals: new Map(), lines: new Map() });
    }
    const quote = quotes.get(row.headerId);
    const confidence = isBlank(row.dealValue) ? percent(row.dealFallback, cfg.dealFallbackScale) : percent(row.dealValue, cfg.dealScale);
    quote.deals.set(row.dealId, { confidence, closed: row.dealClosed });
    dealsSeen.set(row.dealId, confidence);
    if (row.lineId) quote.lines.set(row.lineId, percent(row.lineValue, cfg.lineScale));
  }
  stats.dealsWithConfidence = [...dealsSeen.values()].filter((value) => value !== '').length;

  const lineItems = [];
  const quoteItems = [];
  for (const quote of quotes.values()) {
    // A quote on more than one deal is compared with the deals that carry a confidence. A deal
    // without one says nothing, so it does not make the deals disagree; two different values do.
    const all = [...quote.deals.entries()];
    const carrying = all.filter(([, deal]) => deal.confidence !== '');
    const deals = carrying.length ? carrying : all;
    const values = deals.map(([, deal]) => deal.confidence);
    const disagree = !values.every((value) => same(value, values[0]));
    const dealConfidence = disagree ? values.join(', ') : values[0];
    const base = { quoteNumber: quote.quoteNumber, headerId: quote.id, dealIds: deals.map(([id]) => id), dealConfidence, quoteConfidence: quote.confidence, dealClosed: deals.every(([, deal]) => deal.closed) };
    const note = (list, id, reason, lineConfidence = '') => {
      if (base.dealClosed) stats.onClosedDeals += 1;
      list.push({ id, reason, lineConfidence, ...base });
    };

    // First hop, when the mapping names the quote's confidence: deal to quote.
    if (stats.quoteProperty && !disagree && dealConfidence !== '') {
      stats.quotes.compared += 1;
      if (quote.confidence === '') {
        stats.quotes.blank += 1;
        note(quoteItems, quote.id, 'quote_blank');
      } else if (!same(quote.confidence, dealConfidence)) {
        stats.quotes.differs += 1;
        note(quoteItems, quote.id, 'quote_differs');
      } else {
        stats.quotes.agree += 1;
      }
    }

    // Second hop: what reached the lines, against the deal.
    for (const [lineId, lineConfidence] of quote.lines) {
      if (disagree) {
        stats.lines.compared += 1;
        stats.lines.dealsDisagree += 1;
        note(lineItems, lineId, 'deals_disagree', lineConfidence);
      } else if (lineConfidence === '' && dealConfidence === '') {
        continue;
      } else {
        stats.lines.compared += 1;
        if (lineConfidence === '') {
          stats.lines.blank += 1;
          note(lineItems, lineId, 'line_blank');
        } else if (dealConfidence === '') {
          stats.lines.dealBlank += 1;
          note(lineItems, lineId, 'deal_blank', lineConfidence);
        } else if (!same(lineConfidence, dealConfidence)) {
          stats.lines.differs += 1;
          note(lineItems, lineId, 'differs', lineConfidence);
        } else {
          stats.lines.agree += 1;
        }
      }
    }
  }
  stats.gaps = stats.quotes.blank + stats.lines.blank;
  stats.mismatches = stats.quotes.differs + stats.lines.differs;
  stats.itemsTruncated = lineItems.length > MAX_ROWS || quoteItems.length > MAX_ROWS;
  stats.items = lineItems.slice(0, MAX_ROWS);
  stats.quoteItems = quoteItems.slice(0, MAX_ROWS);

  if (run.persist && !api.dryRun && !stats.itemsTruncated) {
    const item = (row) => ({
      id: row.id,
      status: row.reason,
      key: row.quoteNumber,
      detail: confidenceText(row, stats),
      reason: cfg.reasons[row.reason] ?? null,
      context: { headerId: row.headerId, dealIds: row.dealIds, lineConfidence: row.lineConfidence, quoteConfidence: row.quoteConfidence, dealConfidence: row.dealConfidence, dealClosed: row.dealClosed },
      vars: { quoteNumber: row.quoteNumber, lineConfidence: row.lineConfidence, quoteConfidence: row.quoteConfidence, dealConfidence: row.dealConfidence, dealIds: row.dealIds },
    });
    await saveReviewItems(db, { ruleId: LINE_CONFIDENCE_LIST, items: lineItems.map(item), now: run.startedAt });
    await saveReviewItems(db, { ruleId: QUOTE_CONFIDENCE_LIST, items: quoteItems.map(item), now: run.startedAt });
  }
  return stats;
}
