// Why a record is not linked, and who acts on it.
//
// Every record a rule looks at ends up with one reason code. A reason belongs
// to one bucket, has an owner and an action sentence. The reasons, their
// buckets, owners and sentences live in the mapping file (linkHealth), and
// each rule says which reason an outcome stands for (rules[].reasons), so
// both can be changed without touching the code. What is here are the six
// bucket names, the fallbacks for a mapping that says nothing, and the plain
// functions the run, the report and the admin page share. Nothing in this
// file reads HubSpot or the staging database.

/** The buckets, in the order they are shown. The names are fixed; labels and owners come from the mapping. */
export const BUCKETS = ['healthy', 'expected', 'fix_in_epicor', 'fix_in_hubspot', 'needs_decision', 'next_run'];

export const LINKED = 'linked';
export const UNCLASSIFIED = 'unclassified';

export const DEFAULT_BUCKETS = {
  healthy: { label: 'Healthy', owner: 'No one' },
  expected: { label: 'Expected', owner: 'No one' },
  fix_in_epicor: { label: 'Fix in Epicor', owner: 'Industrious (Epicor)' },
  fix_in_hubspot: { label: 'Fix in HubSpot', owner: 'Industrious (HubSpot)' },
  needs_decision: { label: 'Needs decision', owner: 'Industrious, with PatchOps' },
  next_run: { label: 'Next run', owner: 'The service' },
};

/** Reasons every mapping has, whether or not it lists them. A mapping can redefine any of them except the bucket of "linked". */
export const DEFAULT_REASONS = {
  linked: { bucket: 'healthy', title: 'Linked', action: 'No action.' },
  link_pending: { bucket: 'next_run', title: 'Not linked yet, and it can be', action: 'No action. The service links it on its next live run.' },
  link_failed: { bucket: 'next_run', owner: 'PatchOps', title: 'HubSpot refused the link', action: 'No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays.' },
  no_id: { bucket: 'fix_in_epicor', title: 'No ID on the record', action: 'Add the missing ID ({key}) to this {fromLabel} in Epicor.' },
  no_match: { bucket: 'fix_in_epicor', title: 'The ID matches no record', action: 'No {toLabel} carries {key}. Check the ID on this {fromLabel} in Epicor, and that the {toLabel} reached HubSpot.' },
  multiple_matches: { bucket: 'needs_decision', title: 'The ID matches more than one record', action: 'More than one {toLabel} carries {key} ({targets}). Decide which one is right, then make the ID unique or link the right one by hand.' },
  linked_elsewhere: { bucket: 'needs_decision', title: 'Linked to a different record', action: 'This {fromLabel} is linked to {toLabel} {parents}, not to the one its ID matches ({targets}). Decide which one is right.' },
  skipped: { bucket: 'expected', title: 'Left out by the rule', action: 'No action.' },
  orphan_archive_proposed: { bucket: 'needs_decision', owner: 'PatchOps', title: 'No quote in HubSpot: would be archived', action: 'No action for Industrious. This {fromLabel} has no {toLabel} in HubSpot. The service archives such records once archiving is switched on; until then it only reports them.' },
  orphan_in_grace: { bucket: 'next_run', title: 'No quote in HubSpot yet: inside the grace period', action: 'No action. This {fromLabel} is newer than the grace period. It is looked at again once the grace period has passed.' },
  orphan_archive_pending: { bucket: 'next_run', title: 'No quote in HubSpot: being archived', action: 'No action. The service archives this {fromLabel} on a coming live run.' },
  orphan_archive_failed: { bucket: 'next_run', owner: 'PatchOps', title: 'HubSpot refused the archive', action: 'No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays.' },
  orphan_waiting_for_header: { bucket: 'expected', title: 'Waiting for its quote header (flagged)', action: 'No action. This {fromLabel} has no {toLabel} in HubSpot yet and carries the flag "Waiting for quote header". The service links it and clears the flag as soon as the quote arrives.' },
  orphan_flag_pending: { bucket: 'next_run', title: 'Waiting for its quote header: the flag is being set', action: 'No action. This {fromLabel} has no {toLabel} in HubSpot yet. The service sets the flag "Waiting for quote header" on a coming live run.' },
  orphan_flag_failed: { bucket: 'next_run', owner: 'PatchOps', title: 'HubSpot refused the flag', action: 'No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays.' },
  orphan_flag_held: { bucket: 'needs_decision', owner: 'PatchOps', title: 'No quote in HubSpot, and the flag is not set', action: 'This {fromLabel} has no {toLabel} in HubSpot and carries a percent confidence. The service does not flag it: writing to it would put it on the list Jitterbit reads to update Epicor. Decide what to do with it by hand.' },
  parts_deal_proposed: { bucket: 'needs_decision', owner: 'PatchOps', title: 'Quote has no deal: a parts deal would be created', action: 'No action for Industrious. The service creates a parts deal for quote {quoteNumber} once creating is switched on; until then it only reports it.' },
  parts_deal_in_grace: { bucket: 'next_run', title: 'Quote has no deal yet: inside the grace period', action: 'No action. Quote {quoteNumber} is newer than the grace period. It is looked at again once the grace period has passed.' },
  parts_deal_pending: { bucket: 'next_run', title: 'Quote has no deal: a parts deal is being created', action: 'No action. The service creates a parts deal for quote {quoteNumber} on a coming live run.' },
  parts_deal_created: { bucket: 'next_run', title: 'Parts deal created in this run', action: 'No action. The service created a parts deal for quote {quoteNumber}; the next run counts the quote as linked.' },
  parts_deal_exists: { bucket: 'next_run', title: 'A deal for the quote was found in HubSpot', action: 'No action. HubSpot already has a deal for quote {quoteNumber}; the next run links it or counts the quote as linked.' },
  parts_deal_skipped: { bucket: 'needs_decision', title: 'Quote has no deal and one cannot be created for it', action: 'Quote {quoteNumber} has no deal and the service does not create one: its quote number is blank, not a number, or on more than one Epicor Quote. Correct the quote, or create the deal by hand.' },
  parts_deal_failed: { bucket: 'next_run', owner: 'PatchOps', title: 'HubSpot refused the parts deal', action: 'No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays.' },
  line_confidence_differs: { bucket: 'needs_decision', title: 'Line confidence differs from the deal', action: 'The line carries confidence {lineConfidence} and its deal {dealIds} carries {dealConfidence}. Check why the deal confidence did not reach the line.' },
  line_confidence_blank: { bucket: 'needs_decision', title: 'Deal has a confidence and the line has none', action: 'Deal {dealIds} carries confidence {dealConfidence} and the line carries none. Check why the deal confidence did not reach the line.' },
  deal_confidence_blank: { bucket: 'needs_decision', title: 'Line has a confidence and the deal has none', action: 'The line carries confidence {lineConfidence} and its deal {dealIds} carries none. Decide which is right.' },
  quote_confidence_blank: { bucket: 'needs_decision', title: 'Deal has a confidence and the quote has none', action: 'Deal {dealIds} carries confidence {dealConfidence} and quote {quoteNumber} carries none, so its lines get none. The deal confidence is only copied when it changes on the deal.' },
  quote_confidence_differs: { bucket: 'needs_decision', title: 'Quote confidence differs from the deal', action: 'Quote {quoteNumber} carries confidence {quoteConfidence} and its deal {dealIds} carries {dealConfidence}. Check why the deal confidence did not reach the quote.' },
  deal_confidences_disagree: { bucket: 'needs_decision', title: "The quote's deals carry different confidences", action: "The line's quote is on more than one deal ({dealIds}) and they carry different confidences ({dealConfidence}). Decide which deal the quote belongs to." },
  deal_amount_differs: { bucket: 'needs_decision', owner: 'PatchOps', title: 'Deal amount differs from the quote: would be set', action: 'No action for Industrious. Deal {dealId} carries {from} and its quote {quoteNumbers} carries {to}. The service sets the deal amount once the true-up is switched on; until then it only reports it.' },
  deal_amount_pending: { bucket: 'next_run', title: 'Deal amount differs from the quote: being set', action: 'No action. The service sets deal {dealId} to {to} on a coming live run.' },
  deal_amount_multiple_quotes: { bucket: 'needs_decision', title: 'Deal has more than one quote: amount not set', action: 'Deal {dealId} has more than one quote (quote numbers {quoteNumbers}), so the service does not choose an amount. Decide which quote the deal belongs to, or set the amount by hand.' },
  deal_amount_multiple_deals: { bucket: 'needs_decision', title: 'Quote is on more than one deal: amount not set', action: 'Quote {quoteNumbers} is on more than one deal, so the service does not set its amount on deal {dealId}. Decide which deal the quote belongs to.' },
  deal_amount_quote_zero: { bucket: 'needs_decision', title: 'Quote amount is 0: deal amount not set', action: 'Quote {quoteNumbers} carries an amount of 0 and deal {dealId} carries {from}, so the service does not set the deal amount. Decide which is right, then correct the quote amount in Epicor or the deal amount by hand.' },
  deal_amount_failed: { bucket: 'next_run', owner: 'PatchOps', title: 'HubSpot refused the deal amount', action: 'No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays.' },
  deal_has_multiple_quotes: { bucket: 'needs_decision', title: 'Deal has more than one quote and no quote number', action: 'Deal {dealId} has more than one quote (quote numbers {quoteNumbers}). Decide which quote number the deal should carry and set it on the deal in HubSpot.' },
  deal_quote_number_differs: { bucket: 'needs_decision', title: 'Deal carries a different quote number', action: 'Deal {dealId} carries quote number {dealValue}, which is not the number of its quote ({quoteNumbers}). Decide which is right, then correct the number on the deal or the association.' },
  quote_number_not_numeric: { bucket: 'needs_decision', title: 'Quote number is not a number', action: 'Quote number {quoteNumbers} is not a number, so it cannot be written onto deal {dealId}. Decide whether the quote number is right in Epicor.' },
  unclassified: { bucket: 'needs_decision', owner: 'PatchOps', title: 'No reason is mapped for this record', action: 'PatchOps adds a reason for this case to the mapping.' },
};

/** What an outcome stands for in a rule that does not say (rules[].reasons). */
export const DEFAULT_RULE_REASONS = {
  pending: 'link_pending',
  failed: 'link_failed',
  noKey: 'no_id',
  noMatch: 'no_match',
  held: 'multiple_matches',
  linkedElsewhere: 'linked_elsewhere',
  skipped: 'skipped',
};

/** The keys a rule's reasons may use: the outcomes, the finer cases of an outcome, and the reasons of the quote-to-contact matcher. */
export const RULE_REASON_KEYS = [
  'pending', 'mergedPending', 'failed', 'noKey', 'noKeyButLinked', 'noMatch', 'noMatchButLinked', 'notARecordId', 'stampPending', 'held', 'linkedElsewhere', 'skipped',
  'blank_contact_number', 'blank_customer', 'duplicate_contacts', 'both_before_cutover', 'both_no_quote_date', 'on_other_ship_to', 'contact_number_not_found', 'customer_has_no_contacts',
];

/** linkHealth as the rest of the code reads it: every bucket and every built-in reason present. */
export function normalizeLinkHealth(input) {
  const cfg = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const buckets = {};
  for (const name of BUCKETS) buckets[name] = { ...DEFAULT_BUCKETS[name], ...(cfg.buckets?.[name] || {}) };
  for (const [name, value] of Object.entries(cfg.buckets || {})) if (!BUCKETS.includes(name)) buckets[name] = value;
  const reasons = {};
  for (const [code, value] of Object.entries({ ...DEFAULT_REASONS, ...(cfg.reasons || {}) })) {
    reasons[code] = value && typeof value === 'object' ? { ...(DEFAULT_REASONS[code] || {}), ...value } : value;
  }
  return { ...cfg, buckets, reasons, columns: cfg.columns && typeof cfg.columns === 'object' ? cfg.columns : {} };
}

const config = (linkHealth) => (linkHealth?.buckets && linkHealth?.reasons ? linkHealth : normalizeLinkHealth(linkHealth));

/**
 * The reason code for what a rule found for a record.
 *
 * outcome   linked, pending, failed, held, noMatch, noKey or skipped
 * fact      a finer case the rule noticed (mergedPending, notARecordId,
 *           linkedElsewhere, stampPending, or the quote-to-contact matcher's
 *           own reason); used when the rule maps it
 * hasParent the record is associated with some record of the target type
 */
export function reasonCode(rule, outcome, { fact = null, hasParent = false } = {}) {
  if (outcome === 'linked') return LINKED;
  const map = rule?.reasons || DEFAULT_RULE_REASONS;
  const tries = [fact, hasParent && (outcome === 'noKey' || outcome === 'noMatch') ? `${outcome}ButLinked` : null, outcome];
  for (const key of tries) if (key && typeof map[key] === 'string' && map[key] !== '') return map[key];
  return DEFAULT_RULE_REASONS[outcome] ?? UNCLASSIFIED;
}

/** The bucket a reason code is in. A code the mapping does not know needs a decision. */
export function bucketOf(linkHealth, code) {
  const cfg = config(linkHealth);
  const bucket = cfg.reasons[code ?? '']?.bucket;
  return BUCKETS.includes(bucket) ? bucket : 'needs_decision';
}

const shown = (value) => {
  if (Array.isArray(value)) return value.length ? value.join(', ') : '(blank)';
  const text = String(value ?? '').trim();
  return text === '' ? '(blank)' : text;
};

/** Fills {placeholders} in an action sentence. A value that is missing or blank reads "(blank)". */
export function fillAction(template, vars = {}) {
  return String(template ?? '').replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_, name) => shown(vars?.[name]));
}

/** A reason in full: { code, title, bucket, bucketLabel, owner, action }, the action filled in with vars. */
export function describeReason(linkHealth, code, vars = {}) {
  const cfg = config(linkHealth);
  const known = code && cfg.reasons[code] && typeof cfg.reasons[code] === 'object';
  const reason = known ? cfg.reasons[code] : cfg.reasons[UNCLASSIFIED];
  const bucket = BUCKETS.includes(reason.bucket) ? reason.bucket : 'needs_decision';
  return {
    code: code || UNCLASSIFIED,
    title: known ? (reason.title || code) : code ? `${code} (not in the mapping)` : 'Not classified yet',
    bucket,
    bucketLabel: cfg.buckets[bucket]?.label || bucket,
    owner: reason.owner || cfg.buckets[bucket]?.owner || '',
    action: known || code ? fillAction(reason.action, vars) : 'The next live run gives this record its reason.',
  };
}

/** { bucket: count } for { reasonCode: count }, every bucket present. */
export function bucketCounts(linkHealth, reasons) {
  const cfg = config(linkHealth);
  const out = Object.fromEntries(BUCKETS.map((name) => [name, 0]));
  for (const [code, n] of Object.entries(reasons || {})) out[bucketOf(cfg, code)] += Number(n) || 0;
  return out;
}

/** The reason table of a mapping: one row per reason, in bucket order, with the sentence as written (placeholders not filled). */
export function reasonTable(linkHealth) {
  const cfg = config(linkHealth);
  return Object.keys(cfg.reasons)
    .filter((code) => cfg.reasons[code] && typeof cfg.reasons[code] === 'object')
    .map((code) => ({ ...describeReason(cfg, code, null), action: String(cfg.reasons[code]?.action ?? '') }))
    .sort((a, b) => BUCKETS.indexOf(a.bucket) - BUCKETS.indexOf(b.bucket));
}

/** The extra columns the lists of an object show: [{ property (key under objects.<object>.properties), label }]. */
export function extraColumns(linkHealth, objectKey) {
  const list = config(linkHealth).columns?.[objectKey];
  return Array.isArray(list) ? list.filter((c) => c && typeof c.property === 'string' && c.property !== '').map((c) => ({ property: c.property, label: c.label || c.property })) : [];
}

/** Share healthy, to one decimal and rounded down, so 100% is only shown when nothing is missing. Null when there is nothing to count. */
export function healthShare(healthy, counted) {
  if (!counted) return null;
  if (healthy >= counted) return '100%';
  if (healthy <= 0) return '0%';
  return `${(Math.floor((healthy / counted) * 1000) / 10).toFixed(1)}%`;
}
