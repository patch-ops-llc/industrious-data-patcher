import { enabledRules, isPlaceholder, listedQuoteNumberProperty, QUOTE_CONTACT_MATCHER, quoteContactPolicy, RESERVED_RULE_ID, skipBelowPolicy } from './config.js';
import { extraColumns, normalizeLinkHealth } from './linkReasons.js';
import { isBlank } from './util.js';

/**
 * What the admin page's Review section needs to know about the mapping: which
 * rules exist, what their records are called, and how to link to a record in
 * HubSpot. Plain data, worked out once when the service starts.
 */

// HubSpot's own objects are addressed by name in the API and by type ID in record links.
const STANDARD_TYPE_IDS = { contacts: '0-1', contact: '0-1', companies: '0-2', company: '0-2', deals: '0-3', deal: '0-3', tickets: '0-5', ticket: '0-5' };

/** The object type ID used in HubSpot record links, or null when it cannot be told. */
export function objectTypeId(objectType) {
  const type = String(objectType ?? '').trim().toLowerCase();
  if (/^\d+-\d+$/.test(type)) return type;
  return STANDARD_TYPE_IDS[type] ?? null;
}

/** The address of a record in HubSpot, or null without a portal ID, a known object type or a numeric record ID. */
export function recordUrl(portalId, objectType, id) {
  const typeId = objectTypeId(objectType);
  if (!/^\d+$/.test(String(portalId ?? '')) || !typeId || !/^\d+$/.test(String(id ?? ''))) return null;
  return `https://app.hubspot.com/contacts/${portalId}/record/${typeId}/${id}`;
}

// What a rule found for a record on the review list (review_items.status), in the order they are shown.
// Why the record is there, and who acts, is its Link Health reason (review_items.reason, linkReasons.js).
export const REVIEW_STATUSES = ['multiple_targets', 'associated_elsewhere', 'no_target', 'missing_key', 'failed', 'pending', 'skipped'];

// ---- deal quote numbers held for review -----------------------------------

/** The name the held deals are kept under in review_items (rule_id). Not an association rule. */
export const DEAL_QUOTE_NUMBER_LIST = RESERVED_RULE_ID;

export const HOLD_MULTIPLE_QUOTES = 'multiple_quotes';
export const HOLD_DIFFERENT_VALUE = 'different_value';
export const HOLD_NOT_A_NUMBER = 'not_a_number';
export const DEAL_QUOTE_NUMBER_HOLDS = [HOLD_MULTIPLE_QUOTES, HOLD_DIFFERENT_VALUE, HOLD_NOT_A_NUMBER];

/** Why a deal is held, in words. names: { dealLabel, quoteLabel, dealProperty }. */
export function dealQuoteNumberHoldText(hold, names = {}) {
  const quote = names.quoteLabel || 'Epicor Quote';
  const deal = names.dealLabel || 'Deal';
  const property = names.dealProperty || 'the quote number';
  const quotes = Array.isArray(hold.quotes) ? hold.quotes : [];
  const numbers = quotes.map((q) => (isBlank(q.quoteNumber) ? '(blank)' : q.quoteNumber)).join(', ');
  if (hold.reason === HOLD_MULTIPLE_QUOTES) {
    return `The ${deal} has ${quotes.length} ${quote} records (quote numbers ${numbers}) and ${property} is blank, so the service does not choose one`;
  }
  if (hold.reason === HOLD_DIFFERENT_VALUE) {
    return `${property} on the ${deal} is already ${hold.dealValue}, which is not the quote number of its ${quote} (${numbers}); it is not overwritten`;
  }
  if (hold.reason === HOLD_NOT_A_NUMBER) {
    return `The quote number ${numbers} is not a number, and ${property} on the ${deal} only takes numbers`;
  }
  return String(hold.reason ?? '');
}

export function reviewCatalog(mapping, settings = null) {
  const linkHealth = mapping.linkHealth?.buckets ? mapping.linkHealth : normalizeLinkHealth(mapping.linkHealth);
  const object = (key) => {
    const obj = mapping.objects[key] || {};
    const quoteNumber = obj.properties?.quoteNumber;
    return { key, label: obj.label || key, objectType: obj.objectType ?? null, hasQuoteNumber: Boolean(quoteNumber) && !isPlaceholder(quoteNumber) };
  };
  const rules = enabledRules(mapping).map((rule) => ({
    id: rule.id,
    label: rule.label,
    from: object(rule.from),
    to: object(rule.to),
    keys: (rule.match || []).map((pair) => mapping.objects[rule.from]?.properties?.[pair.from]).filter(Boolean),
    // The property that holds the quote number, for a rule that lists it with every record (listQuoteNumber).
    quoteNumberProperty: listedQuoteNumberProperty(mapping, rule),
    // The records the rule leaves out (skipBelow): { property, cutoff }, or null.
    skip: skipBelowPolicy(mapping, rule, settings),
    // Epicor Quote to Epicor Contact: the cutover date and tie policy in force, shown with its lists.
    ...(rule.matcher === QUOTE_CONTACT_MATCHER ? { quoteContact: quoteContactPolicy(rule, settings) } : {}),
  }));
  // Rules between the same two kinds of record are shown together, as in Link health.
  const pairs = [];
  for (const rule of rules) {
    let pair = pairs.find((p) => p.from.key === rule.from.key && p.to.key === rule.to.key);
    if (!pair) {
      // columns: what the lists of this line show besides the usual, such as whether a quote is a parts inquiry.
      pair = { id: `${rule.from.key}-${rule.to.key}`.replace(/[^A-Za-z0-9_-]/g, ''), from: rule.from, to: rule.to, rules: [], columns: extraColumns(linkHealth, rule.from.key) };
      pairs.push(pair);
    }
    pair.rules.push(rule);
  }
  // The lists of a line show the quote number of a record that has one, unless the number is the ID every rule of the line matches on.
  for (const pair of pairs) {
    const property = mapping.objects[pair.from.key]?.properties?.quoteNumber;
    pair.quoteNumber = pair.from.hasQuoteNumber && !pair.rules.every((rule) => rule.keys.length === 1 && rule.keys[0] === property);
  }
  const cfg = mapping.dealAmount;
  const dealAmount = cfg?.enabled
    ? {
      header: object(cfg.header),
      deal: object(cfg.deal),
      quoteNumberProperty: mapping.objects[cfg.header]?.properties?.quoteNumber ?? null,
      guard: {
        largeChangeThreshold: cfg.guard?.largeChangeThreshold ?? null,
        percentChangeThreshold: cfg.guard?.percentChangeThreshold ?? null,
      },
      reasons: cfg.reasons || {},
    }
    : null;
  // The quote number written onto deals: the deals held for review are listed on a page of their own.
  const number = mapping.dealQuoteNumber;
  const dealQuoteNumber = number?.enabled
    ? {
      header: object(number.header),
      deal: object(number.deal),
      quoteProperty: mapping.objects[number.header]?.properties?.quoteNumber ?? null,
      dealProperty: mapping.objects[number.deal]?.properties?.quoteNumber ?? null,
      reasons: number.reasons || {},
    }
    : null;
  return { portalId: mapping.portalId ?? null, rules, pairs, dealAmount, dealQuoteNumber, linkHealth };
}
