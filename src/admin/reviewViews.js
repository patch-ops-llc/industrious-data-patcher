import { bucketOf, BUCKETS, describeReason } from '../linkReasons.js';
import { DEAL_QUOTE_NUMBER_HOLDS, dealQuoteNumberHoldText, recordUrl } from '../review.js';
import { PARTS_CLASS_TITLES } from '../steps.js';
import { count, esc, plural, sections, shell, when } from './views.js';

/**
 * The Review section of the admin page: the records that are not linked, each
 * once per line with its Link Health reason, who acts on it and what to do,
 * and the lists of the steps beyond linking: orphan lines and tasks, parts
 * deals for quotes with no deal, confidence against the deal, and deal amounts
 * that differ from the quote. Everything here is read from the staging
 * database; the bucket, owner and action of a reason come from the mapping
 * (linkHealth), so they can change without a run. Nothing can be changed
 * here: whether a step writes is set by its mode, in the service's variables.
 */

const REASONS = {
  multiple_targets: {
    column: 'Held for review',
    title: 'Held for review: more than one match',
    explain: (rule) => `The ID on each of these matches more than one ${rule.to.label}, so the service does not pick one. Make the ID unique on the ${rule.to.label} records, or link the right one by hand; the next run takes it off this list.`,
  },
  associated_elsewhere: {
    column: 'Linked elsewhere',
    title: 'Held for review: linked to a different record',
    explain: (rule) => `Each of these is already linked to a different ${rule.to.label} record than the one its ID matches, so the service leaves it alone.`,
  },
  no_target: {
    column: 'No match',
    title: 'No match',
    explain: (rule) => `The ID on each of these matches no ${rule.to.label}. The next run links a record as soon as a matching ${rule.to.label} record exists.`,
  },
  missing_key: {
    column: 'No ID',
    title: 'No ID',
    explain: (rule) => `Each of these has no value in ${rule.keys.join(' and ') || 'its ID field'}, so there is nothing to match on.`,
  },
  failed: {
    column: 'Failed',
    title: 'Failed',
    explain: () => 'HubSpot refused the association for each of these. The error is shown with the record; the next run tries again.',
  },
  pending: {
    column: 'Not linked yet',
    title: 'Not linked yet',
    explain: (rule) => `Each of these matches a ${rule.to.label} and is not linked to it yet. The next live run links it.`,
  },
  skipped: {
    column: 'Left out',
    title: 'Left out by the rule',
    explain: (rule) => `The rule leaves these out without evaluating them${rule.skip ? ` (${rule.skip.property} below ${rule.skip.cutoff})` : ''}. They are expected, and are left out of the Link health percentage.`,
  },
};

export const reasonTitle = (status) => REASONS[status]?.title ?? status;

// ---- Link Health reasons ---------------------------------------------------

/** "quote_number=Q-1" is shown as Q-1 when the rule matches on that one property. */
function keyValue(rule, key) {
  const text = String(key ?? '');
  if (rule.keys.length === 1 && text.startsWith(`${rule.keys[0]}=`)) return text.slice(rule.keys[0].length + 1);
  return text;
}

/** The rule a review item was written under, or the one the list is for. */
const ruleOf = (catalog, item, fallback = null) => catalog.rules.find((rule) => rule.id === item.ruleId) || fallback;

/** The line a rule belongs to: the rules that link the same two kinds of record. */
const pairOf = (catalog, rule) => catalog.pairs.find((pair) => pair.rules.some((r) => r.id === rule.id)) || { id: '', from: rule.from, to: rule.to, rules: [rule], columns: [], quoteNumber: false };

/** Why a review item is on the list: { code, title, bucket, bucketLabel, owner, action }, the action written out for this record. */
export function itemReason(catalog, rule, item) {
  return describeReason(catalog.linkHealth, item.reason, {
    ...(item.vars || {}),
    id: item.id,
    key: keyValue(rule, item.key),
    fromLabel: rule.from.label,
    toLabel: rule.to.label,
    cutoff: rule.skip?.cutoff,
  });
}

const REASON_HEAD = '<th>Reason</th><th>Owner</th><th>Action</th>';
const reasonCells = (reason) => `<td data-label="Reason" class="detail">${esc(reason.title)}<span class="sub">${esc(reason.bucketLabel)}</span></td><td data-label="Owner">${esc(reason.owner)}</td><td data-label="Action" class="detail">${esc(reason.action)}</td>`;
// The columns every CSV download ends with. "Reason" is already the name of an older column, so the Link Health reason is "Gap reason".
const REASON_CSV_HEAD = ['Gap reason', 'Reason code', 'Bucket', 'Owner', 'Action'];
const reasonCsv = (reason) => [reason.title, reason.code, reason.bucketLabel, reason.owner, reason.action];

const columnHead = (pair) => pair.columns.map((column) => `<th>${esc(column.label)}</th>`).join('');
const columnCells = (pair, item) => pair.columns.map((column) => `<td data-label="${esc(column.label)}">${blank(item.vars?.[column.property])}</td>`).join('');
const columnCsvHead = (pair) => pair.columns.map((column) => column.label);
const columnCsv = (pair, item) => pair.columns.map((column) => item.vars?.[column.property] ?? '');

/** The address of a line's list, narrowed to a bucket or to one reason. */
export function lineUrl(pairId, { bucket = null, reason = null, csv = false } = {}) {
  return `/review/records${csv ? '.csv' : ''}?line=${encodeURIComponent(pairId)}${bucket ? `&bucket=${encodeURIComponent(bucket)}` : ''}${reason !== null && reason !== undefined ? `&reason=${encodeURIComponent(reason)}` : ''}`;
}

// Epicor Quote to Epicor Contact (add-only). The reason codes are the ones the run records with each quote.
const TIE_POLICY_TEXT = {
  hold: 'held for review',
  prefer_ship_to: 'linked to the ship-to contact',
  prefer_customer_level: 'linked to the customer-level contact',
};

const QUOTE_CONTACT_REASONS = {
  duplicate_contacts: () => 'More than one Epicor Contact carries the same customer, ship-to and contact number',
  both_before_cutover: (context) => `The contact number exists at customer level and on the quote's ship-to, and the quote is dated before ${context?.cutoverDate ?? 'the cutover date'}`,
  both_no_quote_date: () => "The contact number exists at customer level and on the quote's ship-to, and the quote has no usable quote date",
  on_other_ship_to: () => 'The contact number exists for this customer, but only on another ship-to',
  contact_number_not_found: () => 'This customer has no Epicor Contact with this contact number',
  customer_has_no_contacts: () => 'This customer has no Epicor Contact in HubSpot',
};

/** Why a quote is on the list, in words. Falls back to the text the run recorded. */
export function quoteContactReason(item) {
  const text = QUOTE_CONTACT_REASONS[item.context?.reason];
  return text ? text(item.context) : String(item.detail ?? '');
}

const QUOTE_CONTACT_EXPLAIN = {
  multiple_targets: (rule) => `Each of these quotes names a contact number that fits more than one ${rule.to.label}, so the service did not choose. Either the number exists both at customer level and on the quote's ship-to and the quote is dated before ${rule.quoteContact.cutoverDate} or has no usable quote date, or two ${rule.to.label} records carry the same customer, ship-to and contact number. Both candidates are shown, with whether the quote already carries them. Nothing is removed from a quote: to settle one, link the right contact to the quote in HubSpot, or leave it as it is. A quote stays on this list for as long as more than one contact fits it.`,
  no_target: (rule) => `Each of these quotes names a contact number that no ${rule.to.label} carries for its customer at customer level or on the quote's ship-to. The reason says whether the number exists on another ship-to of that customer or not at all. The next run links a quote as soon as a matching ${rule.to.label} exists. Quotes whose contact number is blank or 0 name no contact; they are listed under their own reason.`,
  missing_key: () => 'Each of these quotes names no contact: its contact number is blank or 0, or its customer number is blank. Nothing is linked for them, and nothing is removed. The reason says which value is missing and what to do.',
};

const explain = (rule, status) => (rule.quoteContact && QUOTE_CONTACT_EXPLAIN[status] ? QUOTE_CONTACT_EXPLAIN[status](rule) : REASONS[status].explain(rule));

const ROLE_HEADINGS = { customer_level: 'Customer-level contact', ship_to: 'Ship-to contact', other_ship_to: 'Same number on another ship-to' };

export const candidatesOf = (item, role) => (Array.isArray(item.context?.candidates) ? item.context.candidates.filter((c) => c && c.role === role) : []);

/** The candidate contacts of one role: each a record link, with its name, its ship-to and whether the quote already carries it. */
function candidateCell(catalog, rule, item, role) {
  const list = candidatesOf(item, role);
  if (!list.length) return '<span class="muted">none</span>';
  return list.map((c) => {
    const notes = [
      c.label ? esc(c.label) : '',
      role !== 'customer_level' && c.shipTo !== undefined && c.shipTo !== '' ? `Ship to ${esc(c.shipTo)}` : '',
      c.linked === true ? 'On the quote already' : c.linked === false ? 'Not on the quote' : '',
    ].filter(Boolean).join(' &middot; ');
    return `<span class="cand">${recordLink(catalog, rule.to, c.id)}${notes ? `<span class="sub">${notes}</span>` : ''}</span>`;
  }).join('');
}

function blank(value) {
  return String(value ?? '') === '' ? '<span class="muted">blank</span>' : esc(value);
}

function quoteContactTable(catalog, rule, status, items) {
  const roles = status === 'multiple_targets' ? ['customer_level', 'ship_to'] : ['other_ship_to'];
  const pair = pairOf(catalog, rule);
  const rows = items.map((item) => {
    const q = item.context?.quote || {};
    const reason = itemReason(catalog, rule, item);
    return `<tr><td data-label="${esc(rule.from.label)}">${recordLink(catalog, rule.from, item.id)}${q.quoteNumber ? `<span class="sub">Quote ${esc(q.quoteNumber)}</span>` : ''}</td><td data-label="Customer">${blank(q.customerNumber)}</td><td data-label="Ship to">${blank(q.shipTo)}</td><td data-label="Contact number">${blank(q.contactNumber)}</td><td data-label="Date quoted" class="nowrap">${q.day ? esc(q.day) : blank(q.dateQuoted)}</td><td data-label="Why" class="detail">${esc(quoteContactReason(item))}</td>${roles.map((role) => `<td data-label="${ROLE_HEADINGS[role]}">${candidateCell(catalog, rule, item, role)}</td>`).join('')}${columnCells(pair, item)}${reasonCells(reason)}<td data-label="On the list since" class="nowrap">${esc(when(item.firstSeenAt))}</td></tr>`;
  }).join('\n');
  return `<div class="table-wrap"><table class="rules records candidates">
<thead><tr><th>${esc(rule.from.label)}</th><th>Customer</th><th>Ship to</th><th>Contact number</th><th>Date quoted</th><th>Why</th>${roles.map((role) => `<th>${ROLE_HEADINGS[role]}</th>`).join('')}${columnHead(pair)}${REASON_HEAD}<th>On the list since</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>`;
}

/** The rows of the CSV download for a quote-to-contact list: one row per quote, the candidate contacts side by side. */
export function quoteContactCsvRows(catalog, rule, status, items) {
  const roles = ['customer_level', 'ship_to', 'other_ship_to'];
  const names = { customer_level: 'Customer-level contact', ship_to: 'Ship-to contact', other_ship_to: 'Other ship-to contact' };
  const head = [
    `${rule.from.label} record ID`, 'HubSpot link', 'Quote number', 'List', 'Why',
    'Customer number', 'Ship to', 'Person contact number', 'Date quoted',
    ...roles.flatMap((role) => [`${names[role]} record ID`, `${names[role]} link`, `${names[role]} name`, ...(role === 'customer_level' ? [] : [`${names[role]} ship to`]), `${names[role]} already on the quote`]),
    'Cutover date', 'Detail', 'On the list since',
    ...REASON_CSV_HEAD, ...columnCsvHead(pairOf(catalog, rule)),
  ];
  const pair = pairOf(catalog, rule);
  const join = (values) => values.join('; ');
  const rows = [head];
  for (const item of items) {
    const q = item.context?.quote || {};
    rows.push([
      item.id, recordUrl(catalog.portalId, rule.from.objectType, item.id) ?? '', q.quoteNumber ?? '', reasonTitle(status), quoteContactReason(item),
      q.customerNumber ?? '', q.shipTo ?? '', q.contactNumber ?? '', q.dateQuoted ?? '',
      ...roles.flatMap((role) => {
        const list = candidatesOf(item, role);
        return [
          join(list.map((c) => c.id)),
          join(list.map((c) => recordUrl(catalog.portalId, rule.to.objectType, c.id) ?? '')),
          join(list.map((c) => c.label ?? '')),
          ...(role === 'customer_level' ? [] : [join(list.map((c) => c.shipTo ?? ''))]),
          join(list.map((c) => (c.linked === true ? 'yes' : c.linked === false ? 'no' : ''))),
        ];
      }),
      item.context?.cutoverDate ?? '', item.detail, item.firstSeenAt,
      ...reasonCsv(itemReason(catalog, rule, item)), ...columnCsv(pair, item),
    ]);
  }
  return rows;
}

/** A record ID, as a link that opens the record in HubSpot when the portal ID and the object type are known. */
function recordLink(catalog, object, id) {
  const url = recordUrl(catalog.portalId, object?.objectType, id);
  return url ? `<a class="ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(id)}</a>` : esc(id);
}

/**
 * The reason text of a held association, with the record IDs it names turned
 * into links. Only IDs that directly follow the name of the record type, or
 * "key matches", are linked; everything else is shown as written.
 */
function detailWithLinks(catalog, rule, detail) {
  const text = String(detail ?? '');
  const label = rule.to.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`((?:${label}|key matches) )(\\d+(?:, \\d+)*)`, 'g');
  let out = '';
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    out += esc(text.slice(last, match.index) + match[1]);
    out += match[2].split(', ').map((id) => recordLink(catalog, rule.to, id)).join(', ');
    last = match.index + match[0].length;
  }
  return out + esc(text.slice(last));
}

function money(value) {
  const text = String(value ?? '').trim();
  if (text === '') return '<span class="muted">none</span>';
  const number = Number(text);
  if (!Number.isFinite(number)) return esc(text);
  return esc(number.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
}

function difference(from, to) {
  const before = Number(String(from ?? '').trim() || 0);
  const after = Number(String(to ?? '').trim());
  if (!Number.isFinite(before) || !Number.isFinite(after) || String(to ?? '').trim() === '') return '';
  const delta = Math.round((after - before) * 100) / 100;
  const shown = Math.abs(delta).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${delta < 0 ? '&minus;' : '+'}${esc(shown)}`;
}

function notices(notice, error) {
  return `${notice ? `<p class="notice good" role="status">${esc(notice)}</p>\n` : ''}${error ? `<p class="notice bad" role="alert">${esc(error)}</p>\n` : ''}`;
}

function crumbs(items) {
  return `<p class="crumbs">${items.map((item) => (item.href ? `<a href="${esc(item.href)}">${esc(item.label)}</a>` : `<span>${esc(item.label)}</span>`)).join(' <span class="sep" aria-hidden="true">/</span> ')}</p>`;
}

function pager(base, pageNumber, pageCount, total, pageSize) {
  if (!total) return '';
  const first = (pageNumber - 1) * pageSize + 1;
  const last = Math.min(total, pageNumber * pageSize);
  const link = (n, label) => `<a href="${esc(`${base}${base.includes('?') ? '&' : '?'}page=${n}`)}">${label}</a>`;
  return `<nav class="pager" aria-label="Pages">
<span>${count(first)} to ${count(last)} of ${count(total)}</span>
${pageCount > 1 ? `<span class="pager-links">${pageNumber > 1 ? link(pageNumber - 1, 'Previous') : '<span class="off">Previous</span>'}<span>Page ${count(pageNumber)} of ${count(pageCount)}</span>${pageNumber < pageCount ? link(pageNumber + 1, 'Next') : '<span class="off">Next</span>'}</span>` : ''}
</nav>`;
}

const page = (options) => shell({ nav: sections('review', true), ...options });

const listUrl = (ruleId, status) => `/review/records?rule=${encodeURIComponent(ruleId)}&status=${encodeURIComponent(status)}`;

const bucketLabel = (catalog, bucket) => catalog.linkHealth.buckets[bucket]?.label || bucket;

/** { reasonCode: records } for one line, from the open review items counted by rule and reason. */
function lineReasons(pair, reasonCounts) {
  const out = {};
  for (const c of reasonCounts) {
    if (pair.rules.some((rule) => rule.id === c.ruleId)) out[c.reason] = (out[c.reason] || 0) + c.count;
  }
  return out;
}

/** { bucket: records } for { reasonCode: records }, as the mapping buckets the reasons now. */
function bucketTotals(catalog, reasons) {
  const out = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0]));
  for (const [code, n] of Object.entries(reasons)) out[bucketOf(catalog.linkHealth, code)] += n;
  return out;
}

/** The links that narrow a line's list to one bucket. current is the bucket shown, or null for all of them. */
function bucketFilter(catalog, pair, totals, current) {
  const all = BUCKETS.reduce((sum, bucket) => sum + totals[bucket], 0);
  const link = (href, text, on) => (on ? `<strong aria-current="true">${text}</strong>` : `<a href="${esc(href)}">${text}</a>`);
  const parts = [link(lineUrl(pair.id), `All ${count(all)}`, current === null)];
  for (const bucket of BUCKETS) {
    if (!totals[bucket] && bucket !== current) continue;
    parts.push(link(lineUrl(pair.id, { bucket }), `${esc(bucketLabel(catalog, bucket))} ${count(totals[bucket])}`, bucket === current));
  }
  return `<p class="filters"><span class="filters-label">Show</span> ${parts.join(' ')}</p>`;
}

/** The Review overview: what is not healthy, per line and reason, each count a link to its list. */
export function reviewPage({ csrf, dryRun, catalog, reasonCounts = [], listCounts = {}, steps = null, logs = {}, asOf, quoteNumbers = { held: 0, written: 0 }, notice = null, error = null }) {
  const totals = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0]));
  const pairs = catalog.pairs.map((pair) => {
    const reasons = lineReasons(pair, reasonCounts);
    const byBucket = bucketTotals(catalog, reasons);
    for (const bucket of BUCKETS) totals[bucket] += byBucket[bucket];
    const listed = Object.entries(reasons)
      .map(([code, n]) => ({ n, raw: code, ...describeReason(catalog.linkHealth, code, null) }))
      .sort((a, b) => BUCKETS.indexOf(a.bucket) - BUCKETS.indexOf(b.bucket) || b.n - a.n || (a.code < b.code ? -1 : 1));
    const rows = listed.map((reason) => `<tr><td>${esc(reason.title)}<span class="sub"><code>${esc(reason.code)}</code></span></td><td data-label="Bucket">${esc(reason.bucketLabel)}</td><td data-label="Owner">${esc(reason.owner)}</td><td class="num" data-label="Records"><a href="${esc(lineUrl(pair.id, { reason: reason.raw }))}">${count(reason.n)}</a></td></tr>`).join('\n');
    const contactRule = pair.rules.find((rule) => rule.quoteContact);
    const policy = contactRule
      ? `\n<p class="hint">Add-only: a contact is added to a quote and none is removed. When a contact number exists both at customer level and on the quote's ship-to, quotes dated on or after ${esc(contactRule.quoteContact.cutoverDate)} are linked to the customer-level contact, and earlier quotes and quotes without a usable quote date are ${TIE_POLICY_TEXT[contactRule.quoteContact.tiePolicy] ?? 'held for review'}. Quotes whose contact number is blank or 0 name no contact: nothing is linked for them, and they are listed with that reason.${listed.length ? ` The held and unmatched quotes are also listed with their candidate contacts side by side: <a href="${esc(listUrl(contactRule.id, 'multiple_targets'))}">held</a>, <a href="${esc(listUrl(contactRule.id, 'no_target'))}">no match</a>.` : ''}</p>`
      : '';
    const matched = pair.rules.map((rule) => rule.keys.map((key) => `<code>${esc(key)}</code>`).join(' and ')).join(', or ');
    return `<section class="review-pair" id="${esc(pair.id)}">
<h3>${esc(pair.from.label)} <span class="health-to">to</span> ${esc(pair.to.label)}</h3>
<p class="hint">Matched on ${matched}.</p>
${listed.length ? `${bucketFilter(catalog, pair, byBucket, null)}
<div class="table-wrap"><table class="rules reasons">
<thead><tr><th>Reason</th><th>Bucket</th><th>Owner</th><th class="num">Records</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>` : '<p class="lead">Nothing is on the list for this line.</p>'}${policy}
</section>`;
  }).join('\n');

  const stat = (label, value, note, tone = '') => `<div class="stat${tone}">
<p class="stat-label">${label}</p>
<p class="stat-value">${count(value)}</p>
<p class="stat-note">${note}</p>
</div>`;
  // Deal amounts that are held and deal quote numbers that were not written are counted with the records, under the bucket of their reason.
  // What a step only proposes or monitors is not: it is on the step's own card.
  const others = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0]));
  for (const list of catalog.lists || []) {
    for (const status of list.decisions || []) others[bucketOf(catalog.linkHealth, list.reasons?.[status])] += Number(listCounts[list.id]?.[status]) || 0;
  }
  if (catalog.dealQuoteNumber) others.needs_decision += quoteNumbers.held;
  const note = (bucket, text) => (others[bucket] ? `${text}, and ${plural(others[bucket], 'held deal', 'held deals')}` : text);
  const checks = checksCard({ catalog, dryRun, listCounts, steps, logs, reasonCounts });

  const number = catalog.dealQuoteNumber;
  const quoteNumberCard = number
    ? `<section class="card">
<h2>Deal quote numbers</h2>
<p class="muted">The service writes an ${esc(number.header.label)}'s quote number (<code>${esc(number.quoteProperty)}</code>) onto the ${esc(number.deal.label)} it is associated with (<code>${esc(number.dealProperty)}</code>), when the ${esc(number.deal.label)} has exactly one ${esc(number.header.label)} and no quote number yet. A number that is already there is never overwritten.</p>
<p class="lead">${quoteNumbers.held
    ? `<strong>${plural(quoteNumbers.held, `${esc(number.deal.label)} is`, `${esc(number.deal.label)} records are`)} held.</strong> Nothing was written to ${quoteNumbers.held === 1 ? 'it' : 'them'}.`
    : `No ${esc(number.deal.label)} is held.`} ${plural(quoteNumbers.written, 'quote number has', 'quote numbers have')} been written so far.</p>
<p class="actions"><a class="button${quoteNumbers.held ? '' : ' secondary'}" href="/review/deal-quote-numbers">${quoteNumbers.held ? 'Review the held deals' : 'Open the list'}</a></p>
</section>`
    : '';

  const shown = (bucket) => totals[bucket] + others[bucket];
  const body = `${notices(notice, error)}<div class="stats">
${stat(esc(bucketLabel(catalog, 'fix_in_epicor')), shown('fix_in_epicor'), note('fix_in_epicor', 'records to correct in Epicor'), shown('fix_in_epicor') ? ' warn' : '')}
${stat(esc(bucketLabel(catalog, 'fix_in_hubspot')), shown('fix_in_hubspot'), note('fix_in_hubspot', 'records to correct in HubSpot'), shown('fix_in_hubspot') ? ' warn' : '')}
${stat(esc(bucketLabel(catalog, 'needs_decision')), shown('needs_decision'), note('needs_decision', 'records waiting for a decision'), shown('needs_decision') ? ' warn' : '')}
${stat(esc(bucketLabel(catalog, 'next_run')), shown('next_run'), note('next_run', 'records the service fixes itself'))}
</div>
${checks}
${quoteNumberCard}
<section class="card">
<h2>Associations</h2>
<p class="muted">Every record that is not linked, once per line, under the one reason that says why and who acts. ${asOf ? `As of the live run finished <span class="nowrap">${esc(when(asOf))}</span>.` : 'No live run has finished yet, so these lists are empty: a dry run does not fill them.'} Every live run brings the lists up to date, and a record leaves its list as soon as the reason is gone.${totals.expected ? ` ${plural(totals.expected, 'record is', 'records are')} expected: listed, and left out of the Link health percentage.` : ''}</p>
${pairs}
<p class="hint">Choose a number to see the records, each with its reason, its owner, what to do, and a link that opens it in HubSpot${catalog.portalId ? '' : ' (the links are off until the mapping has a <code>portalId</code>)'}. A record is on one list per line, under its primary reason. Which bucket a reason is in, its owner and its action are set in the mapping (<code>linkHealth</code>).</p>
</section>`;
  return page({ title: 'Review', heading: 'Review', sub: 'Records that are not linked, with the reason and who acts', csrf, dryRun, body });
}

/** One row of a list: the record, its ID, what the run found, the line's extra columns, then why, who and what to do. */
function recordRow(catalog, pair, rule, item, { rawKey = false } = {}) {
  const key = rawKey ? String(item.key ?? '') : keyValue(rule, item.key);
  // The quote number, unless it is the ID shown in the next column.
  const number = item.context?.quote?.quoteNumber ?? (pair.quoteNumber ? item.vars?.quoteNumber : null);
  const quoteNumber = number && String(number) !== key ? number : null;
  const linkDetail = item.status === 'multiple_targets' || item.status === 'associated_elsewhere' || Boolean(rule.quoteContact);
  return `<tr><td data-label="${esc(rule.from.label)}">${recordLink(catalog, rule.from, item.id)}${quoteNumber ? `<span class="sub">Quote ${esc(quoteNumber)}</span>` : ''}</td><td data-label="ID on the record">${key === '' ? '<span class="muted">empty</span>' : `<code>${esc(key)}</code>`}</td><td data-label="Detail" class="detail">${linkDetail ? detailWithLinks(catalog, rule, item.detail) : esc(item.detail)}</td>${columnCells(pair, item)}${reasonCells(itemReason(catalog, rule, item))}<td data-label="On the list since" class="nowrap">${esc(when(item.firstSeenAt))}</td></tr>`;
}

const recordsTable = (pair, keyHead, rows) => `<div class="table-wrap"><table class="rules records">
<thead><tr><th>${esc(pair.from.label)}</th><th>${keyHead}</th><th>Detail</th>${columnHead(pair)}${REASON_HEAD}<th>On the list since</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>`;

const linkHint = (catalog) => `${catalog.portalId ? 'A record ID opens the record in HubSpot in a new tab.' : 'Record links are off until the mapping has a <code>portalId</code>.'} The list is as the last live run found it; the reason, owner and action are as the mapping has them now.`;

/**
 * The list of one line: every record of it that is not linked, or the ones in
 * one bucket, or the ones with one reason. totals is { bucket: records } for
 * the whole line.
 */
export function linePage({ csrf, dryRun, catalog, pair, bucket = null, reason = null, totals, items, total, pageNumber, pageCount, pageSize }) {
  const shownReason = reason !== null ? describeReason(catalog.linkHealth, reason, null) : null;
  const title = shownReason ? shownReason.title : bucket ? bucketLabel(catalog, bucket) : 'Everything that is not linked';
  const base = lineUrl(pair.id, { bucket, reason });
  const single = pair.rules.length === 1 ? pair.rules[0] : null;
  const keyHead = single && single.keys.length === 1 ? `ID on the record (<code>${esc(single.keys[0])}</code>)` : 'ID on the record';
  const rows = items.map((item) => recordRow(catalog, pair, ruleOf(catalog, item, pair.rules[0]), item, { rawKey: !single })).join('\n');
  const about = shownReason
    ? `${esc(shownReason.bucketLabel)}. Owner: ${esc(shownReason.owner)}.`
    : bucket
      ? `Owner unless a reason names another: ${esc(catalog.linkHealth.buckets[bucket]?.owner ?? '')}.`
      : 'Each record is listed once, under its primary reason.';
  const body = `${crumbs([{ href: '/review', label: 'Review' }, { href: `/review#${pair.id}`, label: `${pair.from.label} to ${pair.to.label}` }, { label: title }])}
<section class="card">
<div class="list-head">
<div>
<h2>${esc(title)}</h2>
<p class="muted">${plural(total, `${pair.from.label} record`, `${pair.from.label} records`)}. ${about}</p>
</div>
${total ? `<p class="actions"><a class="button secondary" href="${esc(lineUrl(pair.id, { bucket, reason, csv: true }))}">Download CSV</a></p>` : ''}
</div>
${bucketFilter(catalog, pair, totals, shownReason ? undefined : bucket)}
${total ? `${recordsTable(pair, keyHead, rows)}
${pager(base, pageNumber, pageCount, total, pageSize)}` : '<p class="lead">Nothing is on this list.</p>'}
<p class="hint">${linkHint(catalog)}</p>
</section>`;
  return page({ title: `${title}: ${pair.from.label} to ${pair.to.label}`, heading: 'Review', sub: `${pair.from.label} to ${pair.to.label}`, csrf, dryRun, body });
}

/** The header row and the rows of the CSV download of a line's list. */
export function lineCsvRows(catalog, pair, items) {
  const withQuoteNumber = Boolean(pair.quoteNumber) || pair.rules.some((rule) => rule.quoteNumberProperty);
  const rows = [[`${pair.from.label} record ID`, 'HubSpot link', 'Reason', 'ID on the record', 'Detail', 'On the list since', ...(withQuoteNumber ? ['Quote number'] : []), ...REASON_CSV_HEAD, ...columnCsvHead(pair)]];
  for (const item of items) {
    const rule = ruleOf(catalog, item, pair.rules[0]);
    rows.push([
      item.id, recordUrl(catalog.portalId, pair.from.objectType, item.id) ?? '', reasonTitle(item.status), item.key, item.detail, item.firstSeenAt,
      ...(withQuoteNumber ? [item.context?.quote?.quoteNumber ?? item.vars?.quoteNumber ?? ''] : []),
      ...reasonCsv(itemReason(catalog, rule, item)), ...columnCsv(pair, item),
    ]);
  }
  return rows;
}

/** One list: the records of one rule that are on the review list with one status. */
export function recordsPage({ csrf, dryRun, catalog, rule, status, items, total, pageNumber, pageCount, pageSize }) {
  const reason = REASONS[status];
  const base = listUrl(rule.id, status);
  const pair = pairOf(catalog, rule);
  const keyHead = rule.keys.length === 1 ? `ID on the record (<code>${esc(rule.keys[0])}</code>)` : 'ID on the record';
  const rows = items.map((item) => recordRow(catalog, pair, rule, item)).join('\n');
  // Held and unmatched quotes of the quote-to-contact rule are shown with the values matched on and their candidate contacts.
  const withCandidates = Boolean(rule.quoteContact) && (status === 'multiple_targets' || status === 'no_target');
  const listing = withCandidates ? quoteContactTable(catalog, rule, status, items) : recordsTable(pair, keyHead, rows);
  const body = `${crumbs([{ href: '/review', label: 'Review' }, { href: `/review#${pair.id}`, label: `${rule.from.label} to ${rule.to.label}` }, { label: rule.label }])}
<section class="card">
<div class="list-head">
<div>
<h2>${esc(reason.title)}</h2>
<p class="muted">${plural(total, `${rule.from.label} record`, `${rule.from.label} records`)}. ${esc(explain(rule, status))}</p>
</div>
${total ? `<p class="actions"><a class="button secondary" href="${esc(`/review/records.csv?rule=${encodeURIComponent(rule.id)}&status=${encodeURIComponent(status)}`)}">Download CSV</a></p>` : ''}
</div>
${total ? `${listing}
${pager(base, pageNumber, pageCount, total, pageSize)}` : '<p class="lead">Nothing is on this list.</p>'}
<p class="hint">${linkHint(catalog)} A record that is matched in more than one way is listed under the rule that gives its reason.</p>
</section>`;
  return page({ title: `${reason.title}: ${rule.label}`, heading: 'Review', sub: `${rule.from.label} to ${rule.to.label}`, csrf, dryRun, body });
}

/** The header row and the rows of the CSV download of one rule's list. The quote number follows the older columns, for a rule that lists it; the Link Health columns come last. */
export function recordsCsvRows(catalog, rule, status, items) {
  const withQuoteNumber = Boolean(rule.quoteNumberProperty);
  const pair = pairOf(catalog, rule);
  const rows = [[`${rule.from.label} record ID`, 'HubSpot link', 'Reason', 'ID on the record', 'Detail', 'On the list since', ...(withQuoteNumber ? ['Quote number'] : []), ...REASON_CSV_HEAD, ...columnCsvHead(pair)]];
  for (const item of items) {
    rows.push([
      item.id, recordUrl(catalog.portalId, rule.from.objectType, item.id) ?? '', reasonTitle(status), item.key, item.detail, item.firstSeenAt,
      ...(withQuoteNumber ? [item.context?.quote?.quoteNumber ?? item.vars?.quoteNumber ?? ''] : []),
      ...reasonCsv(itemReason(catalog, rule, item)), ...columnCsv(pair, item),
    ]);
  }
  return rows;
}

const QUOTE_NUMBER_HOLD_TITLES = {
  multiple_quotes: 'More than one quote',
  different_value: 'Carries a different number',
  not_a_number: 'Quote number is not a number',
};

const quoteNumberNames = (catalog) => ({
  dealLabel: catalog.dealQuoteNumber.deal.label,
  quoteLabel: catalog.dealQuoteNumber.header.label,
  dealProperty: catalog.dealQuoteNumber.dealProperty,
});

/** A held deal as the run recorded it (review_items), in the shape the hold text is written from. */
const quoteNumberHold = (item) => ({ reason: item.status, dealValue: item.key, quotes: Array.isArray(item.context?.quotes) ? item.context.quotes : [] });

/** Why a deal's quote number was not written, as a Link Health reason with its owner and what to do. */
function quoteNumberReason(catalog, item) {
  const hold = quoteNumberHold(item);
  return describeReason(catalog.linkHealth, catalog.dealQuoteNumber.reasons?.[item.status], {
    dealId: item.id,
    dealValue: hold.dealValue,
    quoteNumbers: hold.quotes.map((q) => (String(q.quoteNumber ?? '').trim() === '' ? '(blank)' : q.quoteNumber)),
  });
}

/** The deals whose quote number the service did not write, with the reason. Nothing can be changed here. */
export function dealQuoteNumbersPage({ csrf, dryRun, catalog, items, total, written, byReason = {}, pageNumber, pageCount, pageSize }) {
  const { header, deal, dealProperty, quoteProperty } = catalog.dealQuoteNumber;
  const names = quoteNumberNames(catalog);
  const rows = items.map((item) => {
    const hold = quoteNumberHold(item);
    const quotes = hold.quotes.length
      ? hold.quotes.map((q) => `<span class="cand">${recordLink(catalog, header, q.id)}<span class="sub">${q.quoteNumber ? `Quote ${esc(q.quoteNumber)}` : 'No quote number'}</span></span>`).join('')
      : '<span class="muted">none</span>';
    return `<tr><td data-label="${esc(deal.label)}">${recordLink(catalog, deal, item.id)}</td><td data-label="${esc(dealProperty)} now">${blank(hold.dealValue)}</td><td data-label="${esc(header.label)}">${quotes}</td><td data-label="Why held" class="detail"><strong>${esc(QUOTE_NUMBER_HOLD_TITLES[hold.reason] ?? hold.reason)}.</strong> ${esc(dealQuoteNumberHoldText(hold, names))}.</td>${reasonCells(quoteNumberReason(catalog, item))}<td data-label="Held since" class="nowrap">${esc(when(item.firstSeenAt))}</td></tr>`;
  }).join('\n');
  const reasons = DEAL_QUOTE_NUMBER_HOLDS.filter((reason) => byReason[reason] > 0).map((reason) => `${count(byReason[reason])} ${QUOTE_NUMBER_HOLD_TITLES[reason].toLowerCase()}`).join(', ');
  const body = `${crumbs([{ href: '/review', label: 'Review' }, { label: 'Deal quote numbers' }])}
<section class="card">
<div class="list-head">
<div>
<h2>Deal quote numbers held</h2>
<p class="muted">${total ? `${plural(total, `${deal.label} record`, `${deal.label} records`)}${reasons ? `: ${esc(reasons)}` : ''}. Nothing was written to ${total === 1 ? 'it' : 'them'}.` : `No ${esc(deal.label)} is held.`} The service writes an ${esc(header.label)}'s <code>${esc(quoteProperty)}</code> into <code>${esc(dealProperty)}</code> on its ${esc(deal.label)} only when the ${esc(deal.label)} has exactly one ${esc(header.label)} and <code>${esc(dealProperty)}</code> is blank. It never overwrites a number, and it does not choose between quotes.</p>
</div>
<p class="actions">${total ? '<a class="button secondary" href="/review/deal-quote-numbers.csv">Download CSV</a>' : ''}${written ? ' <a class="button secondary" href="/review/deal-quote-numbers/written.csv">Download the numbers written</a>' : ''}</p>
</div>
${total ? `<div class="table-wrap"><table class="rules records candidates">
<thead><tr><th>${esc(deal.label)}</th><th><code>${esc(dealProperty)}</code> now</th><th>${esc(header.label)}</th><th>Why held</th>${REASON_HEAD}<th>Held since</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>
${pager('/review/deal-quote-numbers', pageNumber, pageCount, total, pageSize)}` : '<p class="lead">Nothing is on this list.</p>'}
<p class="hint">To settle a held ${esc(deal.label)}, set <code>${esc(dealProperty)}</code> on it in HubSpot, or leave it as it is; the service will not change it. A ${esc(deal.label)} leaves this list when the reason is gone. ${plural(written, 'quote number has', 'quote numbers have')} been written by the service so far${written ? '; the download lists each one with its deal, quote and run' : ''}. The list is as the last live run found it${dryRun ? '; the service is in dry-run mode, so nothing is written' : ''}.</p>
</section>`;
  return page({ title: 'Deal quote numbers held', heading: 'Review', sub: 'Deal quote numbers held', csrf, dryRun, body });
}

/** The CSV download of the held deals: one row per deal, its quotes side by side. */
export function dealQuoteNumberCsvRows(catalog, items) {
  const { header, deal, dealProperty } = catalog.dealQuoteNumber;
  const names = quoteNumberNames(catalog);
  const rows = [[`${deal.label} record ID`, `${deal.label} link`, `${dealProperty} now`, 'Reason', 'Why held', `${header.label} record IDs`, `${header.label} links`, 'Quote numbers', 'Held since', ...REASON_CSV_HEAD]];
  for (const item of items) {
    const hold = quoteNumberHold(item);
    rows.push([
      item.id, recordUrl(catalog.portalId, deal.objectType, item.id) ?? '', hold.dealValue, QUOTE_NUMBER_HOLD_TITLES[hold.reason] ?? hold.reason, dealQuoteNumberHoldText(hold, names),
      hold.quotes.map((q) => q.id).join('; '), hold.quotes.map((q) => recordUrl(catalog.portalId, header.objectType, q.id) ?? '').join('; '), hold.quotes.map((q) => q.quoteNumber ?? '').join('; '), item.firstSeenAt,
      ...reasonCsv(quoteNumberReason(catalog, item)),
    ]);
  }
  return rows;
}

/** The CSV download of every quote number the service wrote onto a deal. */
export function dealQuoteNumberWrittenCsvRows(catalog, writes) {
  const { header, deal } = catalog.dealQuoteNumber;
  const rows = [[`${deal.label} record ID`, `${deal.label} link`, 'Property written', 'Quote number written', `${header.label} record ID`, `${header.label} link`, 'Written at', 'Run ID']];
  for (const w of writes) {
    rows.push([w.dealId, recordUrl(catalog.portalId, deal.objectType, w.dealId) ?? '', w.property, w.quoteNumber, w.headerId, recordUrl(catalog.portalId, header.objectType, w.headerId) ?? '', w.writtenAt, w.runId]);
  }
  return rows;
}

const modeBadge = (mode) => (mode === null || mode === undefined
  ? '<span class="badge info">Monitoring only</span>'
  : mode === 'apply' ? '<span class="badge warn">Switched on</span>' : '<span class="badge info">Report only</span>');

/** The address of a step's list, narrowed to one status. */
export function stepListUrl(listId, { status = null, csv = false } = {}) {
  return `/review/list${csv ? '.csv' : ''}?list=${encodeURIComponent(listId)}${status ? `&status=${encodeURIComponent(status)}` : ''}`;
}

const logUrl = (id) => `/review/log.csv?log=${encodeURIComponent(id)}`;

/**
 * The steps beyond linking, on the Review overview: what each found in the
 * last run, in the words of the run report, its mode, and its lists. steps is
 * { texts: [{ id, title, mode, text }], dryRun, finishedAt } or null.
 */
function checksCard({ catalog, dryRun, listCounts, steps, logs, reasonCounts }) {
  const lists = catalog.lists || [];
  const orphans = catalog.orphans || [];
  if (!lists.length && !orphans.length) return '';
  const textOf = (id) => (steps?.texts || []).find((step) => step.id === id)?.text ?? null;
  const found = (id) => (textOf(id) ? `<p class="hint">${esc(textOf(id))}</p>` : '<p class="hint">No run has reported on this yet.</p>');
  const blocks = [];
  for (const target of orphans) {
    const pair = catalog.pairs.find((p) => p.id === target.pair);
    const reasons = pair ? lineReasons(pair, reasonCounts) : {};
    const links = Object.entries(target.reasons || {})
      .filter(([, code]) => reasons[code] > 0)
      .map(([, code]) => `<a href="${esc(lineUrl(target.pair, { reason: code }))}">${count(reasons[code])} ${esc(lowerFirst(describeReason(catalog.linkHealth, code, null).title))}</a>`);
    const log = Number(logs[target.log.id]) || 0;
    blocks.push(`<li><p class="check-name">${esc(target.title)} ${target.flagging ? '<span class="badge warn">Flagging, not archiving</span>' : modeBadge(target.mode)}</p>
${found(`orphan_${target.id}`)}
<p class="actions">${links.length ? links.join(' &middot; ') : '<span class="muted">Nothing is on the list.</span>'}${log ? ` <a class="button secondary" href="${esc(logUrl(target.log.id))}">${esc(target.log.title)} (${count(log)})</a>` : ''}</p></li>`);
  }
  // A step with more than one list (confidence: quotes and lines) shows its text once.
  const shown = new Set();
  for (const list of lists) {
    const counts = listCounts[list.id] || {};
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    const byStatus = Object.keys(list.statuses).filter((status) => counts[status] > 0)
      .map((status) => `<a href="${esc(stepListUrl(list.id, { status }))}">${count(counts[status])} ${esc(list.statuses[status].toLowerCase())}</a>`);
    const log = list.log ? Number(logs[list.log.id]) || 0 : 0;
    const text = shown.has(list.step) ? '' : `\n${found(list.step)}`;
    shown.add(list.step);
    blocks.push(`<li><p class="check-name">${esc(list.title)} ${modeBadge(list.mode)}</p>${text}
<p class="actions"><a class="button${total ? '' : ' secondary'}" href="${esc(stepListUrl(list.id))}">${total ? `Open the list (${count(total)})` : 'Open the list'}</a>${byStatus.length ? ` ${byStatus.join(' &middot; ')}` : ''}${log ? ` <a class="button secondary" href="${esc(logUrl(list.log.id))}">${esc(list.log.title)} (${count(log)})</a>` : ''}</p></li>`);
  }
  const asOf = steps?.finishedAt ? `The counts are as the run finished <span class="nowrap">${esc(when(steps.finishedAt))}</span> found them${steps.dryRun ? '; that was a dry run, which does not fill the lists' : ''}.` : '';
  return `<section class="card" id="checks">
<h2>Checks and write rules</h2>
<p class="muted">What the service does besides linking. Each rule that writes has a mode of its own: in report-only mode it lists what it would do and writes nothing, in a live run as well. The mode is set in the service's variables${dryRun ? '; the service is in dry-run mode, so nothing is written whatever the modes say' : ''}. ${asOf}</p>
<ul class="checks">
${blocks.join('\n')}
</ul>
</section>`;
}

/** A title inside a sentence: its first letter in lower case, names such as HubSpot left as they are. */
const lowerFirst = (text) => String(text).charAt(0).toLowerCase() + String(text).slice(1);

/** The Link Health reason of a row of a step's list, with its action written out. */
function stepReason(catalog, list, item) {
  return describeReason(catalog.linkHealth, item.reason ?? list.reasons?.[item.status], {
    ...(item.vars || {}),
    id: item.id,
    key: item.key,
    fromLabel: list.record.label,
    toLabel: list.other?.label,
  });
}

function stepCell(catalog, column, item) {
  const value = column.value(item);
  if (column.kind === 'money') return Array.isArray(value) ? value.map(money).join('; ') : money(value);
  if (column.kind === 'change') return Array.isArray(value) ? difference(value[0], value[1]) : '';
  if (column.kind === 'when') return value ? esc(when(value)) : '<span class="muted">unknown</span>';
  if (column.kind === 'records') {
    const ids = Array.isArray(value) ? value : [];
    return ids.length ? ids.map((id) => recordLink(catalog, column.object, id)).join(', ') : '<span class="muted">none</span>';
  }
  return blank(value);
}

function stepCsvCell(column, item) {
  const value = column.value(item);
  if (column.kind === 'change') {
    const delta = Array.isArray(value) ? Math.round((Number(value[1]) - Number(value[0] || 0)) * 100) / 100 : NaN;
    return Number.isFinite(delta) && String(value[1] ?? '').trim() !== '' ? delta : '';
  }
  if (column.kind === 'records') return (Array.isArray(value) ? value : []).join('; ');
  if (Array.isArray(value)) return value.join('; ');
  return value ?? '';
}

/** The links that narrow a step's list to one status. current is the status shown, or null for all of them. */
function statusFilter(list, counts, current) {
  const all = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const link = (href, text, on) => (on ? `<strong aria-current="true">${text}</strong>` : `<a href="${esc(href)}">${text}</a>`);
  const parts = [link(stepListUrl(list.id), `All ${count(all)}`, current === null)];
  for (const status of Object.keys(list.statuses)) {
    if (!counts[status] && status !== current) continue;
    parts.push(link(stepListUrl(list.id, { status }), `${esc(list.statuses[status])} ${count(counts[status] || 0)}`, status === current));
  }
  return `<p class="filters"><span class="filters-label">Show</span> ${parts.join(' ')}</p>`;
}

/**
 * The list of one step: the quotes a parts deal would be created for, the
 * confidence exceptions, or the deals whose amount differs from the quote.
 * Read-only. counts is { status: records } for the whole list; text is what
 * the last run reported for the step, or null.
 */
export function stepListPage({ csrf, dryRun, catalog, list, status = null, counts = {}, items, total, pageNumber, pageCount, pageSize, text = null, logCount = 0 }) {
  const rows = items.map((item) => `<tr><td data-label="${esc(list.record.label)}">${recordLink(catalog, list.record, item.id)}</td><td data-label="Result">${esc(list.statuses[item.status] ?? item.status)}</td>${list.columns.map((column) => `<td data-label="${esc(column.label)}"${column.kind === 'money' || column.kind === 'change' ? ' class="num"' : ''}>${stepCell(catalog, column, item)}</td>`).join('')}<td data-label="Detail" class="detail">${esc(item.detail)}</td>${reasonCells(stepReason(catalog, list, item))}<td data-label="On the list since" class="nowrap">${esc(when(item.firstSeenAt))}</td></tr>`).join('\n');
  const held = list.hold
    ? `<div class="notice info"><p><strong>Held: nothing is created, whatever the mode.</strong> ${esc(list.hold.reason)}</p>${(list.hold.findings || []).length ? `<ul>${list.hold.findings.map((finding) => `<li>${esc(finding)}</li>`).join('')}</ul>` : ''}</div>`
    : '';
  const effects = (list.sideEffects || []).length
    ? `<h3>Workflows a created deal would set off, or that were checked</h3>
<div class="table-wrap"><table class="rules">
<thead><tr><th>Workflow</th><th>Effect on a created parts deal</th></tr></thead>
<tbody>
${list.sideEffects.map((w) => `<tr><td>${esc([w.workflow, w.name].filter(Boolean).join(' '))}</td><td class="detail">${esc(w.effect)}</td></tr>`).join('\n')}
</tbody>
</table></div>`
    : '';
  const title = status ? `${list.title}: ${list.statuses[status].toLowerCase()}` : list.title;
  const body = `${crumbs([{ href: '/review', label: 'Review' }, { href: '/review#checks', label: 'Checks and write rules' }, { label: list.title }])}
<section class="card">
<div class="list-head">
<div>
<h2>${esc(list.title)} ${modeBadge(list.mode)}</h2>
<p class="muted">${esc(list.about)}</p>
${text ? `<p class="hint">${esc(text)}</p>` : ''}
${held}
</div>
<p class="actions">${total ? `<a class="button secondary" href="${esc(stepListUrl(list.id, { status, csv: true }))}">Download CSV</a>` : ''}${list.log && logCount ? ` <a class="button secondary" href="${esc(logUrl(list.log.id))}">${esc(list.log.title)} (${count(logCount)})</a>` : ''}</p>
</div>
${statusFilter(list, counts, status)}
${total ? `<div class="table-wrap"><table class="rules records steps">
<thead><tr><th>${esc(list.record.label)}</th><th>Result</th>${list.columns.map((column) => `<th${column.kind === 'money' || column.kind === 'change' ? ' class="num"' : ''}>${esc(column.label)}</th>`).join('')}<th>Detail</th>${REASON_HEAD}<th>On the list since</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>
${pager(stepListUrl(list.id, { status }), pageNumber, pageCount, total, pageSize)}` : '<p class="lead">Nothing is on this list.</p>'}
${effects}
<p class="hint">${linkHint(catalog)} Nothing can be changed on this page${list.mode === null ? '.' : `: whether the service writes is set by the mode of the rule${dryRun ? ', and the service is in dry-run mode' : ''}.`}</p>
</section>`;
  return page({ title, heading: 'Review', sub: list.title, csrf, dryRun, body });
}

/** The CSV download of a step's list. */
export function stepListCsvRows(catalog, list, items) {
  const rows = [[`${list.record.label} record ID`, 'HubSpot link', 'Result', ...list.columns.map((column) => column.label), 'Detail', 'On the list since', ...REASON_CSV_HEAD]];
  for (const item of items) {
    rows.push([
      item.id, recordUrl(catalog.portalId, list.record.objectType, item.id) ?? '', list.statuses[item.status] ?? item.status,
      ...list.columns.map((column) => stepCsvCell(column, item)), item.detail, item.firstSeenAt,
      ...reasonCsv(stepReason(catalog, list, item)),
    ]);
  }
  return rows;
}

const json = (value) => JSON.stringify(value ?? {});

/** The CSV download of every record the service archived of one kind, with the values the record had. */
export function archiveLogCsvRows(catalog, target, archives) {
  const became = { returned: 'Sent again by Jitterbit', restored: 'Created again by the service, flagged', superseded: 'Archived again later' };
  const rows = [[`${target.label} record ID`, target.id === 'lines' ? 'Line item ID' : 'Task ID', 'Quote number', 'Why', 'Record created', 'Archived at', 'Run ID', 'What became of it', 'Record now', 'Settled at', 'Values the record had']];
  for (const a of archives.filter((row) => row.objectKey === target.objectKey)) {
    rows.push([a.id, a.recordKey, a.quoteNumber, a.reason, a.createdAt ?? '', a.archivedAt, a.runId, a.outcome ? became[a.outcome] ?? a.outcome : 'Not settled yet', a.liveId ?? '', a.outcomeAt ?? '', json(a.properties)]);
  }
  return rows;
}

/** The CSV download of every deal the service created for a quote with no deal. */
export function partsDealLogCsvRows(catalog, list, deals) {
  const deal = list.other;
  const rows = [[`${deal.label} record ID`, `${deal.label} link`, `${list.record.label} record ID`, `${list.record.label} link`, 'Quote number', 'Parts inquiry', 'Created at', 'Run ID', 'Values the deal was created with', 'Associations it was created with']];
  for (const d of deals) {
    rows.push([
      d.dealId, recordUrl(catalog.portalId, deal.objectType, d.dealId) ?? '', d.headerId, recordUrl(catalog.portalId, list.record.objectType, d.headerId) ?? '',
      d.quoteNumber, PARTS_CLASS_TITLES[d.partsClass] ?? d.partsClass, d.createdAt, d.runId, json(d.properties), json(d.associations),
    ]);
  }
  return rows;
}

/** The CSV download of every deal amount the service changed, with the amount before, so a change can be put back. */
export function dealAmountLogCsvRows(catalog, list, changes) {
  const quote = list.other;
  const rows = [[`${list.record.label} record ID`, `${list.record.label} link`, `${quote.label} record ID`, `${quote.label} link`, 'Quote number', 'Deal was', 'Amount before', 'Amount after', 'Changed at', 'Run ID']];
  for (const c of changes) {
    rows.push([
      c.dealId, recordUrl(catalog.portalId, list.record.objectType, c.dealId) ?? '', c.headerId, recordUrl(catalog.portalId, quote.objectType, c.headerId) ?? '',
      c.quoteNumber, c.dealClosed ? 'closed' : 'open', c.from, c.to, c.changedAt, c.runId,
    ]);
  }
  return rows;
}
