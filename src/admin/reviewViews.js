import { DEAL_QUOTE_NUMBER_HOLDS, dealQuoteNumberHoldText, recordUrl } from '../review.js';
import { count, esc, plural, sections, shell, when } from './views.js';

/**
 * The Review section of the admin page: the records a run held for review or
 * could not match, and the deal amount changes the guard holds. Everything
 * here is read from the staging database. The one thing that can be changed is
 * releasing a held deal amount change, which is recorded in the staging
 * database and acted on by the service's next run.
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
};

export const reasonTitle = (status) => REASONS[status]?.title ?? status;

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
  no_target: (rule) => `Each of these quotes names a contact number that no ${rule.to.label} carries for its customer at customer level or on the quote's ship-to. The reason says whether the number exists on another ship-to of that customer or not at all. The next run links a quote as soon as a matching ${rule.to.label} exists. Quotes whose contact number is blank or 0 name no contact and are not listed.`,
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

const blank = (value) => (String(value ?? '') === '' ? '<span class="muted">blank</span>' : esc(value));

function quoteContactTable(catalog, rule, status, items) {
  const roles = status === 'multiple_targets' ? ['customer_level', 'ship_to'] : ['other_ship_to'];
  const rows = items.map((item) => {
    const q = item.context?.quote || {};
    return `<tr><td data-label="${esc(rule.from.label)}">${recordLink(catalog, rule.from, item.id)}${q.quoteNumber ? `<span class="sub">Quote ${esc(q.quoteNumber)}</span>` : ''}</td><td data-label="Customer">${blank(q.customerNumber)}</td><td data-label="Ship to">${blank(q.shipTo)}</td><td data-label="Contact number">${blank(q.contactNumber)}</td><td data-label="Date quoted" class="nowrap">${q.day ? esc(q.day) : blank(q.dateQuoted)}</td><td data-label="Why" class="detail">${esc(quoteContactReason(item))}</td>${roles.map((role) => `<td data-label="${ROLE_HEADINGS[role]}">${candidateCell(catalog, rule, item, role)}</td>`).join('')}<td data-label="On the list since" class="nowrap">${esc(when(item.firstSeenAt))}</td></tr>`;
  }).join('\n');
  return `<div class="table-wrap"><table class="rules records candidates">
<thead><tr><th>${esc(rule.from.label)}</th><th>Customer</th><th>Ship to</th><th>Contact number</th><th>Date quoted</th><th>Why</th>${roles.map((role) => `<th>${ROLE_HEADINGS[role]}</th>`).join('')}<th>On the list since</th></tr></thead>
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
  ];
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

/** "quote_number=Q-1" is shown as Q-1 when the rule matches on that one property. */
function keyValue(rule, key) {
  const text = String(key ?? '');
  if (rule.keys.length === 1 && text.startsWith(`${rule.keys[0]}=`)) return text.slice(rule.keys[0].length + 1);
  return text;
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

export function holdReasons(catalog, reasons) {
  const guard = catalog.dealAmount?.guard || {};
  const text = {
    sets_deal_to_zero: 'Would set the deal amount to 0',
    change_over_threshold: `Moves the deal amount by more than ${Number(guard.largeChangeThreshold).toLocaleString('en-US')}`,
    change_over_percent: `Changes the deal amount by more than ${guard.percentChangeThreshold}%`,
  };
  return (Array.isArray(reasons) ? reasons : []).map((reason) => text[reason] ?? String(reason)).join('; ');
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

/** The Review overview: what is held and what is unmatched, per kind of record, each count a link to its list. */
export function reviewPage({ csrf, dryRun, catalog, counts, holds, asOf, quoteNumbers = { held: 0, written: 0 }, notice = null, error = null }) {
  const of = (ruleId, status) => counts.find((c) => c.ruleId === ruleId && c.status === status)?.count ?? 0;
  const cell = (rule, status, label) => {
    const n = of(rule.id, status);
    return `<td class="num" data-label="${label}">${n ? `<a href="${esc(listUrl(rule.id, status))}">${count(n)}</a>` : '0'}</td>`;
  };
  const total = (statuses) => counts.filter((c) => statuses.includes(c.status) && catalog.rules.some((rule) => rule.id === c.ruleId)).reduce((sum, c) => sum + c.count, 0);
  const heldAssociations = total(['multiple_targets', 'associated_elsewhere']);
  const unmatched = total(['no_target']);
  const noId = total(['missing_key']);
  const failed = total(['failed']);

  const pairs = catalog.pairs.map((pair) => {
    const elsewhere = pair.rules.some((rule) => of(rule.id, 'associated_elsewhere') > 0);
    const rows = pair.rules.map((rule) => `<tr><td>${esc(rule.label)}<span class="sub">Matched on ${rule.keys.map((key) => `<code>${esc(key)}</code>`).join(' and ')}</span></td>${cell(rule, 'multiple_targets', 'Held for review')}${elsewhere ? cell(rule, 'associated_elsewhere', 'Linked elsewhere') : ''}${cell(rule, 'no_target', 'No match')}${cell(rule, 'missing_key', 'No ID')}${cell(rule, 'failed', 'Failed')}</tr>`).join('\n');
    const contactRule = pair.rules.find((rule) => rule.quoteContact);
    const policy = contactRule
      ? `\n<p class="hint">Add-only: a contact is added to a quote and none is removed. When a contact number exists both at customer level and on the quote's ship-to, quotes dated on or after ${esc(contactRule.quoteContact.cutoverDate)} are linked to the customer-level contact, and earlier quotes and quotes without a usable quote date are ${TIE_POLICY_TEXT[contactRule.quoteContact.tiePolicy] ?? 'held for review'}. Quotes whose contact number is blank or 0 name no contact: they are skipped and not listed here.</p>`
      : '';
    return `<section class="review-pair" id="${esc(pair.id)}">
<h3>${esc(pair.from.label)} <span class="health-to">to</span> ${esc(pair.to.label)}</h3>
<div class="table-wrap"><table class="rules">
<thead><tr><th>How it is matched</th><th class="num">Held for review</th>${elsewhere ? '<th class="num">Linked elsewhere</th>' : ''}<th class="num">No match</th><th class="num">No ID</th><th class="num">Failed</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>${policy}
</section>`;
  }).join('\n');

  const stat = (label, value, note, tone = '') => `<div class="stat${tone}">
<p class="stat-label">${label}</p>
<p class="stat-value">${count(value)}</p>
<p class="stat-note">${note}</p>
</div>`;
  const waiting = holds.open - holds.released;
  const dealCard = catalog.dealAmount
    ? `<section class="card">
<h2>Deal amount changes held</h2>
<p class="muted">Changes to a deal amount that the service did not apply because they are unusually large or would set the deal to 0.</p>
<p class="lead">${holds.open
    ? `<strong>${plural(holds.open, 'change is', 'changes are')} held.</strong>${holds.released ? ` ${plural(holds.released, 'is', 'are')} released and will be applied by the next ${dryRun ? 'live ' : ''}run; ${count(waiting)} still ${waiting === 1 ? 'waits' : 'wait'} for a decision.` : ''}`
    : 'No deal amount change is held.'}</p>
<p class="actions"><a class="button" href="/review/deal-amounts">${holds.open ? 'Review and release' : 'Open the list'}</a></p>
</section>`
    : '';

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

  const body = `${notices(notice, error)}<div class="stats">
${stat('Held associations', heldAssociations, 'more than one match, not linked', heldAssociations ? ' warn' : '')}
${stat('Held deal amounts', holds.open, holds.released ? `${count(holds.released)} released, waiting for a run` : 'not applied to the deal', holds.open ? ' warn' : '')}
${stat('No match', unmatched, 'on the lists below')}
${stat('No ID', noId, failed ? `and ${count(failed)} failed` : 'on the lists below', failed ? ' bad' : '')}
</div>
${dealCard}
${quoteNumberCard}
<section class="card">
<h2>Associations</h2>
<p class="muted">The records the service could not link, by the reason. ${asOf ? `As of the live run finished <span class="nowrap">${esc(when(asOf))}</span>.` : 'No live run has finished yet, so these lists are empty: a dry run does not fill them.'} Every live run brings the lists up to date, and a record leaves its list as soon as the reason is gone.</p>
${pairs}
<p class="hint">Choose a number to see the records, each with a link that opens it in HubSpot${catalog.portalId ? '' : ' (the links are off until the mapping has a <code>portalId</code>)'}. A record matched in more than one way can be on more than one list.</p>
</section>`;
  return page({ title: 'Review', heading: 'Review', sub: 'Records held for review and records without a match', csrf, dryRun, body });
}

/** One list: the records of one rule that are on the review list for one reason. */
export function recordsPage({ csrf, dryRun, catalog, rule, status, items, total, pageNumber, pageCount, pageSize }) {
  const reason = REASONS[status];
  const base = listUrl(rule.id, status);
  const linkDetail = status === 'multiple_targets' || status === 'associated_elsewhere';
  const keyHead = rule.keys.length === 1 ? `ID on the record (<code>${esc(rule.keys[0])}</code>)` : 'ID on the record';
  const rows = items.map((item) => {
    const key = keyValue(rule, item.key);
    const quoteNumber = rule.quoteNumberProperty ? item.context?.quote?.quoteNumber : null;
    return `<tr><td data-label="${esc(rule.from.label)}">${recordLink(catalog, rule.from, item.id)}${quoteNumber ? `<span class="sub">Quote ${esc(quoteNumber)}</span>` : ''}</td><td data-label="ID on the record">${key === '' ? '<span class="muted">empty</span>' : `<code>${esc(key)}</code>`}</td><td data-label="Detail" class="detail">${linkDetail ? detailWithLinks(catalog, rule, item.detail) : esc(item.detail)}</td><td data-label="On the list since" class="nowrap">${esc(when(item.firstSeenAt))}</td></tr>`;
  }).join('\n');
  // Held and unmatched quotes of the quote-to-contact rule are shown with the values matched on and their candidate contacts.
  const withCandidates = Boolean(rule.quoteContact) && (status === 'multiple_targets' || status === 'no_target');
  const listing = withCandidates
    ? quoteContactTable(catalog, rule, status, items)
    : `<div class="table-wrap"><table class="rules records">
<thead><tr><th>${esc(rule.from.label)}</th><th>${keyHead}</th><th>Detail</th><th>On the list since</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>`;
  const body = `${crumbs([{ href: '/review', label: 'Review' }, { label: `${rule.from.label} to ${rule.to.label}` }, { label: rule.label }])}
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
<p class="hint">${catalog.portalId ? 'A record ID opens the record in HubSpot in a new tab.' : 'Record links are off until the mapping has a <code>portalId</code>.'} The list is as the last live run found it.</p>
</section>`;
  return page({ title: `${reason.title}: ${rule.label}`, heading: 'Review', sub: `${rule.from.label} to ${rule.to.label}`, csrf, dryRun, body });
}

/** The header row and the rows of the CSV download of one review list. The quote number is the last column, for a rule that lists it. */
export function recordsCsvRows(catalog, rule, status, items) {
  const withQuoteNumber = Boolean(rule.quoteNumberProperty);
  const rows = [[`${rule.from.label} record ID`, 'HubSpot link', 'Reason', 'ID on the record', 'Detail', 'On the list since', ...(withQuoteNumber ? ['Quote number'] : [])]];
  for (const item of items) {
    rows.push([
      item.id, recordUrl(catalog.portalId, rule.from.objectType, item.id) ?? '', reasonTitle(status), item.key, item.detail, item.firstSeenAt,
      ...(withQuoteNumber ? [item.context?.quote?.quoteNumber ?? ''] : []),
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

/** The deals whose quote number the service did not write, with the reason. Nothing can be changed here. */
export function dealQuoteNumbersPage({ csrf, dryRun, catalog, items, total, written, byReason = {}, pageNumber, pageCount, pageSize }) {
  const { header, deal, dealProperty, quoteProperty } = catalog.dealQuoteNumber;
  const names = quoteNumberNames(catalog);
  const rows = items.map((item) => {
    const hold = quoteNumberHold(item);
    const quotes = hold.quotes.length
      ? hold.quotes.map((q) => `<span class="cand">${recordLink(catalog, header, q.id)}<span class="sub">${q.quoteNumber ? `Quote ${esc(q.quoteNumber)}` : 'No quote number'}</span></span>`).join('')
      : '<span class="muted">none</span>';
    return `<tr><td data-label="${esc(deal.label)}">${recordLink(catalog, deal, item.id)}</td><td data-label="${esc(dealProperty)} now">${blank(hold.dealValue)}</td><td data-label="${esc(header.label)}">${quotes}</td><td data-label="Why held" class="detail"><strong>${esc(QUOTE_NUMBER_HOLD_TITLES[hold.reason] ?? hold.reason)}.</strong> ${esc(dealQuoteNumberHoldText(hold, names))}.</td><td data-label="Held since" class="nowrap">${esc(when(item.firstSeenAt))}</td></tr>`;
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
<thead><tr><th>${esc(deal.label)}</th><th><code>${esc(dealProperty)}</code> now</th><th>${esc(header.label)}</th><th>Why held</th><th>Held since</th></tr></thead>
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
  const rows = [[`${deal.label} record ID`, `${deal.label} link`, `${dealProperty} now`, 'Reason', 'Why held', `${header.label} record IDs`, `${header.label} links`, 'Quote numbers', 'Held since']];
  for (const item of items) {
    const hold = quoteNumberHold(item);
    rows.push([
      item.id, recordUrl(catalog.portalId, deal.objectType, item.id) ?? '', hold.dealValue, QUOTE_NUMBER_HOLD_TITLES[hold.reason] ?? hold.reason, dealQuoteNumberHoldText(hold, names),
      hold.quotes.map((q) => q.id).join('; '), hold.quotes.map((q) => recordUrl(catalog.portalId, header.objectType, q.id) ?? '').join('; '), hold.quotes.map((q) => q.quoteNumber ?? '').join('; '), item.firstSeenAt,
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

const releaseEffect = (dryRun) => (dryRun
  ? 'The service is in dry-run mode, so a release is recorded now and applied by the first live run.'
  : 'The next run, scheduled or started with Sync now, then sets the deal amount in HubSpot.');

/** The deal amount changes the guard holds, with a way to release them. */
export function dealAmountsPage({ csrf, dryRun, catalog, holds, applied = [], counts, pageNumber, pageCount, pageSize, notice = null, error = null }) {
  const { header, deal } = catalog.dealAmount;
  const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const waiting = counts.open - counts.released;
  const rows = holds.map((hold) => {
    const state = hold.releasedAt
      ? `<span class="badge good">Released</span><span class="sub">${esc(when(hold.releasedAt))}, waiting for the next ${dryRun ? 'live ' : ''}run</span><form method="post" action="/review/deal-amounts/cancel">${hidden}<input type="hidden" name="hold" value="${esc(hold.id)}"><button type="submit" class="quiet">Cancel release</button></form>`
      : `<label class="check pick"><input type="checkbox" name="hold" value="${esc(hold.id)}" form="release"> Select</label>`;
    return `<tr><td data-label="${esc(deal.label)}">${recordLink(catalog, deal, hold.dealId)}</td><td data-label="${esc(header.label)}">${recordLink(catalog, header, hold.headerId)}${hold.quoteNumber ? `<span class="sub">Quote ${esc(hold.quoteNumber)}</span>` : ''}</td><td class="num" data-label="Deal amount now">${money(hold.from)}</td><td class="num" data-label="Quote amount, not applied">${money(hold.to)}</td><td class="num" data-label="Difference">${difference(hold.from, hold.to)}</td><td data-label="Why held" class="detail">${esc(holdReasons(catalog, hold.reasons))}</td><td data-label="Held since" class="nowrap">${esc(when(hold.firstHeldAt))}</td><td data-label="Release" class="act">${state}</td></tr>`;
  }).join('\n');
  const done = applied.map((hold) => `<tr><td data-label="${esc(deal.label)}">${recordLink(catalog, deal, hold.dealId)}</td><td data-label="${esc(header.label)}">${recordLink(catalog, header, hold.headerId)}${hold.quoteNumber ? `<span class="sub">Quote ${esc(hold.quoteNumber)}</span>` : ''}</td><td class="num" data-label="Deal amount before">${money(hold.from)}</td><td class="num" data-label="Set to">${money(hold.releasedAmount)}</td><td data-label="Released" class="nowrap">${esc(when(hold.releasedAt))}</td><td data-label="Applied by a run" class="nowrap">${esc(when(hold.appliedAt))}</td></tr>`).join('\n');
  const body = `${notices(notice, error)}${crumbs([{ href: '/review', label: 'Review' }, { label: 'Deal amount changes held' }])}
<section class="card">
<div class="list-head">
<div>
<h2>Deal amount changes held</h2>
<p class="muted">${counts.open
    ? `${plural(counts.open, 'change', 'changes')} not applied${counts.released ? `; ${count(counts.released)} released and waiting for a run, ${count(waiting)} waiting for a decision` : ''}. The deal still carries the amount under Deal amount now.`
    : 'No deal amount change is held.'}</p>
</div>
${counts.open ? '<p class="actions"><a class="button secondary" href="/review/deal-amounts.csv">Download CSV</a></p>' : ''}
</div>
${counts.open ? `<form id="release" method="get" action="/review/deal-amounts/release"></form>
<div class="table-wrap"><table class="rules records holds">
<thead><tr><th>${esc(deal.label)}</th><th>${esc(header.label)}</th><th class="num">Deal amount now</th><th class="num">Quote amount, not applied</th><th class="num">Difference</th><th>Why held</th><th>Held since</th><th>Release</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>
${pager('/review/deal-amounts', pageNumber, pageCount, counts.open, pageSize)}
${waiting ? `<div class="release-bar">
<button type="submit" form="release">Release selected</button>
<button type="submit" form="release" name="all" value="1" class="secondary">Release all ${count(Math.min(waiting, pageSize))}${waiting > pageSize ? ' oldest' : ''}</button>
<p class="hint">Nothing is released yet at this step: the next page lists what you chose and asks you to confirm.</p>
</div>` : ''}` : ''}
<p class="hint">Releasing a change lets the service set that deal to the quote amount shown. ${releaseEffect(dryRun)} A release is for the amount shown: if the quote amount changes before the run, the change is held again and needs a new decision. Every run looks at each held change again, and a change leaves this list when it is applied or no longer applies.</p>
</section>${applied.length ? `
<section class="card">
<h2>Released and applied</h2>
<p class="muted">The latest changes released on this page that a run has applied to the deal.</p>
<div class="table-wrap"><table class="rules records applied">
<thead><tr><th>${esc(deal.label)}</th><th>${esc(header.label)}</th><th class="num">Deal amount before</th><th class="num">Set to</th><th>Released</th><th>Applied by a run</th></tr></thead>
<tbody>
${done}
</tbody>
</table></div>
</section>` : ''}`;
  return page({ title: 'Deal amount changes held', heading: 'Review', sub: 'Deal amount changes held', csrf, dryRun, body });
}

/** The step between choosing changes and releasing them: lists exactly what will be released. */
export function releaseConfirmPage({ csrf, dryRun, catalog, holds, notFound = 0 }) {
  const { header, deal } = catalog.dealAmount;
  const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const rows = holds.map((hold) => `<tr><td data-label="${esc(deal.label)}">${recordLink(catalog, deal, hold.dealId)}</td><td data-label="${esc(header.label)}">${recordLink(catalog, header, hold.headerId)}${hold.quoteNumber ? `<span class="sub">Quote ${esc(hold.quoteNumber)}</span>` : ''}</td><td class="num" data-label="Deal amount now">${money(hold.from)}</td><td class="num" data-label="Will be set to">${money(hold.to)}</td><td class="num" data-label="Difference">${difference(hold.from, hold.to)}</td><td data-label="Why held" class="detail">${esc(holdReasons(catalog, hold.reasons))}</td></tr>`).join('\n');
  const inputs = holds.map((hold) => `<input type="hidden" name="hold" value="${esc(`${hold.id}:${hold.to}`)}">`).join('');
  const body = `${crumbs([{ href: '/review', label: 'Review' }, { href: '/review/deal-amounts', label: 'Deal amount changes held' }, { label: 'Release' }])}
${notFound ? `<p class="notice info" role="status">${plural(notFound, 'chosen change is', 'chosen changes are')} left out: already released, applied, or no longer held.</p>\n` : ''}<section class="card">
<h2>Release ${plural(holds.length, 'deal amount change', 'deal amount changes')}</h2>
${holds.length ? `<p class="muted">Each deal below will be set to the amount under Will be set to. ${releaseEffect(dryRun)} A release can be cancelled on the list until a run has applied it.</p>
<div class="table-wrap"><table class="rules records">
<thead><tr><th>${esc(deal.label)}</th><th>${esc(header.label)}</th><th class="num">Deal amount now</th><th class="num">Will be set to</th><th class="num">Difference</th><th>Why held</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>
<form method="post" action="/review/deal-amounts/release" class="release-bar">
${hidden}${inputs}
<button type="submit">Release ${plural(holds.length, 'change', 'changes')}</button>
<a class="button secondary" href="/review/deal-amounts">Back, release nothing</a>
</form>` : `<p class="lead">Nothing was chosen. Tick Select on the changes to release, then choose Release selected.</p>
<p class="actions"><a class="button secondary" href="/review/deal-amounts">Back to the list</a></p>`}
</section>`;
  return page({ title: 'Release deal amount changes', heading: 'Review', sub: 'Release deal amount changes', csrf, dryRun, body });
}
