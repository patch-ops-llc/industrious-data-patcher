import { quoteContactPolicy } from '../config.js';
import { getDisplayProperties } from '../db/store.js';
import { displayLabel } from './display.js';

/**
 * Epicor Quote to Epicor Contact (Item B2, add-only).
 *
 * A quote names its contact by three values: the customer number, the ship-to
 * number and the contact number (Epicor QuoteHed.PrcConNum, the primary /
 * sold-to customer contact). The same contact number can exist twice for one
 * customer: once at customer level (the Epicor Contact has no ship-to number)
 * and once on a ship-to. The rules, in order:
 *
 *   skip        the quote has no contact number (blank or "0") or no customer
 *               number. Nothing to match; not a problem to report.
 *   C           Epicor Contacts keyed (customer, no ship-to, contact number)
 *   E           when the quote has a ship-to: Epicor Contacts keyed
 *               (customer, ship-to, contact number)
 *   hold        C or E is more than one record (duplicate contacts)
 *   link        only C exists: C. Only E exists: E.
 *   C and E     quote dated on or after the cutover date: C.
 *               Dated before it, or without a usable quote date (blank or
 *               not a date): the tie policy decides. hold holds the quote for
 *               review, prefer_ship_to links E, prefer_customer_level links C.
 *   unmatched   neither exists, with the reason: the contact number is on
 *               another ship-to of that customer, is not on that customer at
 *               all, or the customer has no Epicor Contact in HubSpot.
 *
 * Values are trimmed; blank, missing and whitespace-only all count as "".
 * Ship-to numbers are compared without regard to case. "0" means blank for
 * the contact number only: a ship-to "0" is a ship-to like any other. The
 * customer number follows the mapping's keyNormalization, as it does for the
 * quote-to-company rule.
 *
 * Everything here is worked out on the staging copy; nothing is read from or
 * written to HubSpot.
 */

const EDGE_SPACE = /^[\s\u00a0]+|[\s\u00a0]+$/g;

/** Trimmed text; '' for null, undefined and whitespace. */
export function clean(value) {
  return value === null || value === undefined ? '' : String(value).replace(EDGE_SPACE, '');
}

/** Contact number as compared: '' when blank or "0". */
export function contactNumberKey(value) {
  const text = clean(value).toLowerCase();
  return text === '0' ? '' : text;
}

/** Ship-to number as compared: lower case, "0" kept. */
export function shipToKey(value) {
  return clean(value).toLowerCase();
}

/** Customer number as compared, by the mapping's keyNormalization (the same as every other Epicor ID). */
export function customerKey(value, norm = {}) {
  const text = clean(value);
  if (text === '' || (norm.treatAsBlank || []).includes(text.toLowerCase())) return '';
  return norm.caseInsensitive === false ? text : text.toLowerCase();
}

/**
 * The calendar day of a quote date as 'YYYY-MM-DD', or null when it is blank
 * or cannot be read. Accepts 'YYYY-MM-DD', an ISO date and time, and a
 * timestamp in milliseconds (HubSpot stores a date as midnight UTC).
 */
export function quoteDay(value) {
  const text = clean(value);
  if (text === '') return null;
  const day = (date) => (Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10));
  if (/^\d{11,14}$/.test(text)) return day(new Date(Number(text)));
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ](.*))?$/.exec(text);
  if (!iso) return null;
  const dateOnly = day(new Date(`${iso[1]}T00:00:00Z`));
  if (dateOnly !== iso[1]) return null;
  if (iso[2] === undefined) return dateOnly;
  // With a time zone the instant decides the day (in UTC); without one the day is as written.
  if (/(?:z|[+-]\d{2}:?\d{2})$/i.test(iso[2])) return day(new Date(text.replace(' ', 'T')));
  return Number.isNaN(Date.parse(`${iso[1]}T${iso[2]}Z`)) ? null : dateOnly;
}

const SEP = '\u0000';

/** Looks up Epicor Contacts by (customer, ship-to, contact number). */
export function contactIndex(contacts, norm) {
  const byKey = new Map();
  const byNumber = new Map();
  const customers = new Set();
  for (const contact of contacts) {
    const customer = customerKey(contact.customer, norm);
    if (customer === '') continue;
    customers.add(customer);
    const number = contactNumberKey(contact.contactNumber);
    if (number === '') continue;
    const entry = { id: String(contact.id), shipTo: clean(contact.shipTo), label: contact.label || '' };
    const push = (map, key) => {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(entry);
    };
    push(byKey, [customer, shipToKey(contact.shipTo), number].join(SEP));
    push(byNumber, [customer, number].join(SEP));
  }
  return {
    find: (customer, shipTo, number) => byKey.get([customer, shipTo, number].join(SEP)) || [],
    withNumber: (customer, number) => byNumber.get([customer, number].join(SEP)) || [],
    hasCustomer: (customer) => customers.has(customer),
  };
}

const candidate = (role) => (entry) => ({ id: entry.id, role, shipTo: entry.shipTo, label: entry.label });

/**
 * Decides one quote. quote: { customer, shipTo, contactNumber, dateQuoted }.
 * Returns { outcome, reason, targetId, candidates, day }:
 *
 *   outcome     skip | link | hold | unmatched
 *   reason      see REASONS below
 *   targetId    the Epicor Contact to link (outcome link)
 *   candidates  [{ id, role, shipTo, label }], role customer_level, ship_to
 *               or other_ship_to
 *   day         the quote date as YYYY-MM-DD, or null
 */
export function resolveQuoteContact(quote, index, { cutoverDate, tiePolicy, norm = {} }) {
  const number = contactNumberKey(quote.contactNumber);
  if (number === '') return { outcome: 'skip', reason: 'blank_contact_number', targetId: null, candidates: [], day: null };
  const customer = customerKey(quote.customer, norm);
  if (customer === '') return { outcome: 'skip', reason: 'blank_customer', targetId: null, candidates: [], day: null };

  const shipTo = shipToKey(quote.shipTo);
  const customerLevel = index.find(customer, '', number);
  const exact = shipTo === '' ? [] : index.find(customer, shipTo, number);
  const day = quoteDay(quote.dateQuoted);
  const candidates = [...customerLevel.map(candidate('customer_level')), ...exact.map(candidate('ship_to'))];
  const link = (reason, entry) => ({ outcome: 'link', reason, targetId: entry.id, candidates, day });

  if (customerLevel.length > 1 || exact.length > 1) return { outcome: 'hold', reason: 'duplicate_contacts', targetId: null, candidates, day };
  if (customerLevel.length === 1 && exact.length === 0) return link('customer_level_only', customerLevel[0]);
  if (exact.length === 1 && customerLevel.length === 0) return link('ship_to_only', exact[0]);
  if (customerLevel.length === 1 && exact.length === 1) {
    if (day !== null && day >= cutoverDate) return link('both_on_or_after_cutover', customerLevel[0]);
    // A quote without a usable date cannot be placed on either side of the cutover, so it goes the way of the earlier quotes.
    const tie = day === null ? 'both_no_quote_date' : 'both_before_cutover';
    if (tiePolicy === 'prefer_ship_to') return link(`${tie}_ship_to`, exact[0]);
    if (tiePolicy === 'prefer_customer_level') return link(`${tie}_customer_level`, customerLevel[0]);
    return { outcome: 'hold', reason: tie, targetId: null, candidates, day };
  }

  const elsewhere = index.withNumber(customer, number);
  if (elsewhere.length) {
    return { outcome: 'unmatched', reason: 'on_other_ship_to', targetId: null, candidates: elsewhere.map(candidate('other_ship_to')), day };
  }
  return { outcome: 'unmatched', reason: index.hasCustomer(customer) ? 'contact_number_not_found' : 'customer_has_no_contacts', targetId: null, candidates: [], day };
}

export const REASONS = {
  skip: ['blank_contact_number', 'blank_customer'],
  link: [
    'customer_level_only', 'ship_to_only', 'both_on_or_after_cutover',
    'both_before_cutover_ship_to', 'both_before_cutover_customer_level',
    'both_no_quote_date_ship_to', 'both_no_quote_date_customer_level',
  ],
  hold: ['duplicate_contacts', 'both_before_cutover', 'both_no_quote_date'],
  unmatched: ['on_other_ship_to', 'contact_number_not_found', 'customer_has_no_contacts'],
};

const idsOf = (candidates, role) => candidates.filter((c) => c.role === role).map((c) => c.id);

/** The reason in a sentence, for the review list and the reports. Record IDs follow the record type's name, as elsewhere. */
export function describeResolution(resolution, quote, { toLabel, cutoverDate }) {
  const { reason, candidates } = resolution;
  const number = clean(quote.contactNumber);
  const customer = clean(quote.customer);
  const shipTo = clean(quote.shipTo);
  const list = (role) => idsOf(candidates, role).join(', ');
  switch (reason) {
    case 'duplicate_contacts': {
      const parts = [];
      if (idsOf(candidates, 'customer_level').length) parts.push(`customer level ${toLabel} ${list('customer_level')}`);
      if (idsOf(candidates, 'ship_to').length) parts.push(`ship to "${shipTo}" ${toLabel} ${list('ship_to')}`);
      return `more than one ${toLabel} carries contact number ${number} for customer ${customer}: ${parts.join('; ')}`;
    }
    case 'both_before_cutover':
      return `contact number ${number} exists at customer level (${toLabel} ${list('customer_level')}) and on ship to "${shipTo}" (${toLabel} ${list('ship_to')}); the quote is dated ${resolution.day}, before ${cutoverDate}`;
    case 'both_no_quote_date':
      return `contact number ${number} exists at customer level (${toLabel} ${list('customer_level')}) and on ship to "${shipTo}" (${toLabel} ${list('ship_to')}); the quote has no usable quote date${clean(quote.dateQuoted) ? ` ("${clean(quote.dateQuoted)}")` : ''}`;
    case 'on_other_ship_to': {
      const where = candidates.map((c) => `ship to "${c.shipTo}" (${toLabel} ${c.id})`).join(', ');
      return `no ${toLabel} with contact number ${number} at customer level${shipTo ? ` or on ship to "${shipTo}"` : ''} for customer ${customer}; the number exists on ${where}`;
    }
    case 'contact_number_not_found':
      return `customer ${customer} has no ${toLabel} with contact number ${number}`;
    case 'customer_has_no_contacts':
      return `no ${toLabel} in HubSpot for customer ${customer}`;
    default:
      return '';
  }
}

/**
 * The quote-to-contact match for every staged quote, in the row shape the
 * rule engine works with (see match.js), plus what was decided:
 *
 *   missingKey  true for a skipped quote
 *   targetIds   the one Epicor Contact to link; the candidates of a held
 *               quote (always more than one); [] for an unmatched quote
 *   held        true for a held quote
 *   resolution  { outcome, reason, detail, context }; context is what the
 *               Review page shows for a held or unmatched quote. The rule
 *               engine adds to each candidate whether the quote already
 *               carries it in HubSpot (linked).
 */
export async function matchQuoteContacts(db, mapping, rule, settings) {
  const cfg = rule.quoteContact;
  const policy = quoteContactPolicy(rule, settings);
  const fromObj = mapping.objects[rule.from];
  const toObj = mapping.objects[rule.to];
  const norm = mapping.keyNormalization;
  const toLabel = toObj.label || rule.to;
  const live = 'hubspot_id IS NOT NULL AND missing_since IS NULL';
  const quoteProps = {
    customer: fromObj.properties[cfg.customer.from],
    shipTo: fromObj.properties[cfg.shipTo.from],
    contactNumber: fromObj.properties[cfg.contactNumber.from],
    dateQuoted: fromObj.properties[cfg.quoteDate],
    quoteNumber: fromObj.properties.quoteNumber || null,
  };
  const contactProps = {
    customer: toObj.properties[cfg.customer.to],
    shipTo: toObj.properties[cfg.shipTo.to],
    contactNumber: toObj.properties[cfg.contactNumber.to],
  };

  const display = await getDisplayProperties(db, rule.to);
  const contactRows = (await db.query(
    `SELECT hubspot_id AS id, properties FROM staging_records WHERE object_key = $1 AND ${live}
     ORDER BY length(hubspot_id), hubspot_id`,
    [rule.to],
  )).rows;
  const index = contactIndex(contactRows.map((row) => ({
    id: row.id,
    customer: row.properties?.[contactProps.customer],
    shipTo: row.properties?.[contactProps.shipTo],
    contactNumber: row.properties?.[contactProps.contactNumber],
    label: displayLabel(display, row.properties),
  })), norm);

  const quoteRows = (await db.query(
    `SELECT hubspot_id AS id,
            properties->>$2 AS customer, properties->>$3 AS ship_to, properties->>$4 AS contact_number,
            properties->>$5 AS date_quoted, properties->>$6 AS quote_number
     FROM staging_records WHERE object_key = $1 AND ${live}
     ORDER BY length(hubspot_id), hubspot_id`,
    [rule.from, quoteProps.customer, quoteProps.shipTo, quoteProps.contactNumber, quoteProps.dateQuoted, quoteProps.quoteNumber ?? ''],
  )).rows;

  const known = new Map((await db.query(
    `SELECT from_id, array_agg(to_id) AS to_ids FROM staging_associations
     WHERE from_object_type = $1 AND to_object_type = $2 GROUP BY from_id`,
    [fromObj.objectType, toObj.objectType],
  )).rows.map((row) => [row.from_id, row.to_ids]));

  return quoteRows.map((row) => {
    const quote = { customer: row.customer, shipTo: row.ship_to, contactNumber: row.contact_number, dateQuoted: row.date_quoted };
    const resolution = resolveQuoteContact(quote, index, { ...policy, norm });
    const reported = resolution.outcome === 'hold' || resolution.outcome === 'unmatched';
    return {
      id: row.id,
      raw: [row.customer, row.ship_to, row.contact_number],
      missingKey: resolution.outcome === 'skip',
      held: resolution.outcome === 'hold',
      targetIds: resolution.outcome === 'link' ? [resolution.targetId] : resolution.outcome === 'hold' ? resolution.candidates.map((c) => c.id) : [],
      knownIds: known.get(row.id) || [],
      resolution: {
        outcome: resolution.outcome,
        reason: resolution.reason,
        detail: reported ? describeResolution(resolution, quote, { toLabel, cutoverDate: policy.cutoverDate }) : '',
        context: reported
          ? {
            reason: resolution.reason,
            quote: {
              quoteNumber: clean(row.quote_number),
              customerNumber: clean(row.customer),
              shipTo: clean(row.ship_to),
              contactNumber: clean(row.contact_number),
              dateQuoted: clean(row.date_quoted),
              day: resolution.day,
            },
            cutoverDate: policy.cutoverDate,
            candidates: resolution.candidates,
          }
          : null,
      },
    };
  });
}

export function newQuoteContactStats(rule, settings) {
  const reasons = {};
  for (const list of Object.values(REASONS)) for (const reason of list) reasons[reason] = 0;
  return {
    ...quoteContactPolicy(rule, settings),
    evaluated: 0,
    skipped: 0,
    alreadyLinked: 0,
    linked: 0,
    wouldLink: 0,
    held: 0,
    // Held quotes that already carry at least one of their candidate contacts in HubSpot.
    heldWithCandidateLinked: 0,
    unmatched: 0,
    reasons,
  };
}
