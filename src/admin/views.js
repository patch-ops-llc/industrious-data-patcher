import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bucketCounts, BUCKETS, DEFAULT_BUCKETS, healthShare } from '../linkReasons.js';
import { stepTexts } from '../steps.js';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

// Changes whenever the stylesheet does, so a browser never pairs a new page with an old stylesheet.
const STYLE_VERSION = crypto.createHash('sha256')
  .update(fs.readFileSync(fileURLToPath(new URL('./admin.css', import.meta.url))))
  .digest('hex')
  .slice(0, 12);

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

export function when(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** 29838 becomes 29,838. Anything that is not a whole number is shown as it is. */
export function count(value) {
  const number = typeof value === 'number' ? value : Number(value);
  if (value === null || value === undefined || value === '' || !Number.isInteger(number)) return esc(value);
  return number.toLocaleString('en-US');
}

const LOGO = '<img class="logo" src="/assets/logo.svg" alt="Industrious Group" width="193" height="40">';

function page(title, body, { bodyClass = '', refresh = null } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#29292b">${refresh ? `
<meta http-equiv="refresh" content="${esc(refresh.seconds)}; url=${esc(refresh.url)}">` : ''}
<title>${esc(title)} | Industrious Group</title>
<link rel="icon" type="image/png" href="/assets/favicon.png">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<link rel="stylesheet" href="/assets/admin.css?v=${STYLE_VERSION}">
</head>
<body${bodyClass ? ` class="${bodyClass}"` : ''}>
${body}
</body>
</html>
`;
}

/**
 * The signed-in pages: header with the logo and sign out, the title band with
 * the mode the service is in, then the page's own content. nav is the list of
 * sections to link to ([{ href, label, active }]); none when there is only one.
 */
export function shell({ title, eyebrow = 'Epicor and HubSpot', heading, sub, csrf, dryRun, nav = [], body, refresh = null }) {
  const mode = dryRun
    ? ['dry', 'Dry run', 'Runs change nothing in HubSpot']
    : ['live', 'Live', 'Runs write to HubSpot'];
  const links = nav.length
    ? `<nav class="nav" aria-label="Sections">${nav.map((item) => `<a href="${esc(item.href)}"${item.active ? ' class="active" aria-current="page"' : ''}>${esc(item.label)}</a>`).join('')}</nav>`
    : '';
  return page(title, `<header class="top">
<div class="wrap top-inner">
${LOGO}
${links}
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button type="submit" class="quiet">Sign out</button></form>
</div>
</header>
<div class="hero">
<div class="wrap hero-inner">
<div>
<p class="eyebrow">${esc(eyebrow)}</p>
<h1>${esc(heading)}</h1>
<p class="hero-sub">${esc(sub)}</p>
</div>
<p class="mode ${mode[0]}"><strong>${mode[1]}</strong><span>${mode[2]}</span></p>
</div>
</div>
<main class="wrap">
${body}
</main>
<footer class="foot">
<div class="wrap">Industrious Group &middot; HubSpot association cleanup</div>
</footer>`, { refresh });
}

/** The sections of the admin page. Review is only there when the service handed the page its mapping. */
export function sections(active, review) {
  if (!review) return [];
  return [
    { href: '/', label: 'Overview', active: active === 'overview' },
    { href: '/review', label: 'Review', active: active === 'review' },
  ];
}

function panelPage(title, inner) {
  return page(title, `<main class="panel-main">
<div class="panel">
${LOGO}
${inner}
</div>
<p class="panel-foot">Industrious Group &middot; HubSpot association cleanup</p>
</main>`, { bodyClass: 'dark' });
}

export function loginPage({ error = '' } = {}) {
  return panelPage('Sign in', `<p class="eyebrow">Association cleanup</p>
<h1>Sign in</h1>
<p class="muted">Run status, schedule and alerts for the Epicor and HubSpot association cleanup.</p>
${error ? `<p class="notice bad" role="alert">${esc(error)}</p>` : ''}
<form method="post" action="/login">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit" class="wide">Sign in</button>
</form>`);
}

export function messagePage(title, text) {
  return panelPage(title, `<p class="eyebrow">Association cleanup</p>
<h1>${esc(title)}</h1>
<p>${esc(text)}</p>`);
}

const STATUS = {
  ok: ['good', 'OK'],
  completed_with_errors: ['warn', 'Completed with errors'],
  failed: ['bad', 'Failed'],
  running: ['info', 'Running'],
  skipped: ['info', 'Skipped'],
};

function stat(label, value, note, tone = '') {
  return `<div class="stat${tone ? ` ${tone}` : ''}">
<p class="stat-label">${esc(label)}</p>
<p class="stat-value">${count(value)}</p>
<p class="stat-note">${esc(note)}</p>
</div>`;
}

export const plural = (n, one, many) => `${count(n)} ${n === 1 ? one : many}`;

const RELOAD_SECONDS = 5;

/** Share linked, to one decimal and rounded down, so 100% is only shown when nothing is missing. */
function share(linked, of) {
  if (!of) return null;
  if (linked >= of) return '100%';
  if (linked <= 0) return '0%';
  return `${(Math.floor((linked / of) * 1000) / 10).toFixed(1)}%`;
}

const BUCKET_TONES = { expected: 'quiet', fix_in_epicor: 'warn', fix_in_hubspot: 'warn', needs_decision: 'warn', next_run: 'quiet' };

/**
 * One line of Link health by bucket: how many records are healthy, and for
 * every other bucket how many are in it, each a link to those records. The
 * percentage is healthy over everything that is not expected. The buckets are
 * worked out from the reasons the run recorded and the mapping as it is now.
 */
function bucketRow(group, linkHealth, review) {
  const n = (value) => Math.max(0, Number(value) || 0);
  const records = n(group.records);
  const buckets = linkHealth ? bucketCounts(linkHealth, group.reasons) : Object.fromEntries(BUCKETS.map((name) => [name, n(group.buckets?.[name])]));
  const healthy = buckets.healthy;
  const counted = Math.max(0, records - buckets.expected);
  const percent = healthShare(healthy, counted);
  const complete = counted > 0 && healthy >= counted;
  const width = counted ? Math.min(100, (healthy / counted) * 100).toFixed(2) : '0';
  const line = `${group.from}-${group.to}`.replace(/[^A-Za-z0-9_-]/g, '');
  const label = (bucket) => esc(linkHealth?.buckets?.[bucket]?.label || DEFAULT_BUCKETS[bucket].label);
  const chips = BUCKETS.filter((bucket) => bucket !== 'healthy' && buckets[bucket] > 0).map((bucket) => {
    const inner = `<strong>${count(buckets[bucket])}</strong> ${label(bucket)}`;
    return `<li class="chip ${BUCKET_TONES[bucket]}">${review ? `<a href="/review/records?line=${esc(encodeURIComponent(line))}&amp;bucket=${esc(bucket)}">${inner}</a>` : inner}</li>`;
  });
  if (complete) chips.unshift(`<li class="chip good">Every ${buckets.expected ? 'counted ' : ''}record is healthy</li>`);
  if (!records) chips.push('<li class="chip quiet">No records yet</li>');
  const keys = (group.keys || []).map((key) => `<code>${esc(key)}</code>`).join(' or ');
  return `<li class="health-row">
<div class="health-what">
<p class="health-name">${esc(group.fromLabel)} <span class="health-to">to</span> ${esc(group.toLabel)}</p>
<p class="hint">${plural(records, 'record', 'records')}${buckets.expected ? `, ${count(buckets.expected)} expected and left out of the percentage` : ''}${keys ? `. Matched on ${keys}.` : '.'}</p>
</div>
<div class="health-figure">
<p class="health-share${complete ? ' good' : ''}">${percent ?? '&ndash;'}</p>
<p class="health-count"><strong>${count(healthy)}</strong> of ${count(counted)} healthy</p>
</div>
<svg class="health-bar" role="img" aria-label="${percent ? `${percent} healthy` : 'Nothing to link'}" width="100%" height="8" focusable="false"><rect class="track" width="100%" height="8"></rect><rect class="fill${complete ? ' good' : ''}" width="${width}%" height="8"></rect></svg>
<ul class="chips">
${chips.join('\n')}
</ul>
</li>`;
}

// A run stored before the reasons existed has no buckets: it is shown as it was counted then.
function healthRow(group, dryRun, review, linkHealth = null) {
  if (group.reasons && typeof group.reasons === 'object') return bucketRow(group, linkHealth, review);
  const n = (value) => Math.max(0, Number(value) || 0);
  const [records, withKey, linked, skipped] = [n(group.records), n(group.withKey), n(group.linked), n(group.skipped)];
  const percent = share(linked, withKey);
  const complete = withKey > 0 && linked >= withKey;
  const width = withKey ? Math.min(100, (linked / withKey) * 100).toFixed(2) : '0';
  const to = esc(group.toLabel);
  // "ID" for the Epicor IDs; the quote-to-contact rule matches on the quote's contact number.
  const noun = esc(group.keyNoun || 'ID');
  const withNoun = `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;
  // The records behind a chip are listed on the Review page, under this pair of record types.
  const listed = review ? `/review#${esc(`${group.from}-${group.to}`.replace(/[^A-Za-z0-9_-]/g, ''))}` : null;
  const rest = [
    [n(group.pending), 'warn', dryRun ? 'would be linked by a live run' : 'not linked yet', false],
    [n(group.failed), 'bad', 'failed', true],
    [n(group.held), 'warn', 'held for review', true],
    [n(group.noMatch), 'warn', `${n(group.noMatch) === 1 ? 'matches' : 'match'} no ${to}`, true],
    // Records without an Epicor ID are on the Review page; quotes that name no contact are skipped, not listed.
    [n(group.noKey), 'quiet', `${n(group.noKey) === 1 ? 'has' : 'have'} no ${noun}`, !group.keyNoun],
    // Records the rule leaves out without evaluating them (skipBelow, Key1 on Epicor Tasks). Not on the Review page.
    [group.skip ? skipped : 0, 'quiet', `skipped: <code>${esc(group.skip?.property)}</code> below ${esc(group.skip?.cutoff)}`, false],
  ].filter(([value]) => value > 0).map(([value, tone, text, onReview]) => {
    const inner = `<strong>${count(value)}</strong> ${text}`;
    return `<li class="chip ${tone}">${listed && onReview ? `<a href="${listed}">${inner}</a>` : inner}</li>`;
  });
  if (complete) rest.unshift(`<li class="chip good">Every ${skipped ? 'evaluated ' : ''}record${n(group.noKey) ? ` with ${withNoun}` : ''} is linked</li>`);
  if (!records) rest.push('<li class="chip quiet">No records yet</li>');
  const chips = rest.join('\n');
  const keys = (group.keys || []).map((key) => `<code>${esc(key)}</code>`).join(' or ');
  return `<li class="health-row">
<div class="health-what">
<p class="health-name">${esc(group.fromLabel)} <span class="health-to">to</span> ${to}</p>
<p class="hint">${plural(records, 'record', 'records')}${skipped ? `, ${count(records - skipped)} evaluated` : ''}${n(group.noKey) ? `, ${count(withKey)} with ${withNoun}` : ''}${keys ? `. Matched on ${keys}.` : '.'}</p>
</div>
<div class="health-figure">
<p class="health-share${complete ? ' good' : ''}">${percent ?? '&ndash;'}</p>
<p class="health-count"><strong>${count(linked)}</strong> of ${count(withKey)} linked</p>
</div>
<svg class="health-bar" role="img" aria-label="${percent ? `${percent} linked` : 'Nothing to link'}" width="100%" height="8" focusable="false"><rect class="track" width="100%" height="8"></rect><rect class="fill${complete ? ' good' : ''}" width="${width}%" height="8"></rect></svg>
<ul class="chips">
${chips}
</ul>
</li>`;
}

/** What the steps beyond linking found in the same run: orphans, parts deals, confidence and deal amounts. */
function checksBlock(health, review) {
  const steps = stepTexts(health.steps, health.dryRun);
  if (!steps.length) return '';
  const badge = (step) => (step.flagging
    ? '<span class="badge warn">Flagging, not archiving</span>'
    : step.mode === null ? '<span class="badge info">Monitoring only</span>' : step.mode === 'apply' ? '<span class="badge warn">Switched on</span>' : '<span class="badge info">Report only</span>');
  return `
<h3 class="checks-title">Checks and write rules</h3>
<ul class="checks">
${steps.map((step) => `<li><p class="check-name">${esc(step.title)} ${badge(step)}</p><p class="hint">${esc(step.text)}</p></li>`).join('\n')}
</ul>${review ? '\n<p class="hint">The records behind these counts are listed under <a href="/review#checks">Review</a>.</p>' : ''}`;
}

/** How many records of each type are linked to the record their ID matches, as the last finished run found it. */
function healthCard(health, review, linkHealth = null, waiting = null) {
  const groups = Array.isArray(health?.groups) ? health.groups : [];
  if (!groups.length) {
    return `<section class="card">
<h2>Link health</h2>
<p class="muted">How many records of each type are linked to the record their ID matches. Every run works this out; the figures appear here when the next run has finished.</p>
</section>`;
  }
  const kind = health.mode === 'full' ? 'reconciliation' : 'sync';
  const caveat = health.dryRun
    ? ' That was a dry run, so nothing was linked by it.'
    : health.limit ? ` That run was limited to ${esc(health.limit)} records per association.` : '';
  if (groups.every((group) => group.reasons && typeof group.reasons === 'object')) {
    const label = (bucket) => esc(linkHealth?.buckets?.[bucket]?.label || DEFAULT_BUCKETS[bucket].label);
    const owner = (bucket) => esc(linkHealth?.buckets?.[bucket]?.owner || DEFAULT_BUCKETS[bucket].owner);
    const held = [
      waiting?.dealAmounts ? `${plural(waiting.dealAmounts, 'deal has', 'deals have')} an amount that is held, not set` : '',
      waiting?.dealQuoteNumbers ? `${plural(waiting.dealQuoteNumbers, 'deal has', 'deals have')} a quote number that was not written` : '',
    ].filter(Boolean);
    return `<section class="card">
<h2>Link health</h2>
<p class="muted">Every record is healthy, or it is in a bucket that says who acts. As of the ${kind} finished <span class="nowrap">${esc(when(health.finishedAt))}</span>.${caveat}</p>
<ul class="health">
${groups.map((group) => bucketRow(group, linkHealth, review)).join('\n')}
</ul>
<p class="hint">The percentage is healthy records over all records except the expected ones. ${label('fix_in_epicor')}: ${owner('fix_in_epicor')}. ${label('fix_in_hubspot')}: ${owner('fix_in_hubspot')}. ${label('needs_decision')}: ${owner('needs_decision')}. ${label('next_run')}: the service links it on its next live run. A record is counted once per line, under its primary reason.${review ? ' Choose a count to see the records with their reason, owner and action, or open <a href="/review">Review</a>.' : ''}</p>${held.length ? `
<p class="hint">Also waiting for a decision${review ? ', listed under <a href="/review">Review</a>' : ''}: ${held.join('; ')}.</p>` : ''}${checksBlock(health, review)}
</section>`;
  }
  return `<section class="card">
<h2>Link health</h2>
<p class="muted">How many records of each type are linked in HubSpot to the record their ID matches. As of the ${kind} finished <span class="nowrap">${esc(when(health.finishedAt))}</span>.${caveat}</p>
<ul class="health">
${groups.map((group) => healthRow(group, health.dryRun, review, linkHealth)).join('\n')}
</ul>
<p class="hint">The percentage is the share of records that carry an ID. Records without an ID cannot be matched and are listed separately.${groups.some((group) => group.skip && Number(group.skipped) > 0) ? ' Skipped records are not evaluated: they are left out of the percentage and are not on any list.' : ''}${review ? ' The records that are held, unmatched or without an ID are listed under <a href="/review">Review</a>.' : ''}</p>
</section>`;
}

/** Sync now, and when the next scheduled run is. Empty when the page has no run control. */
function syncBlock(sync, hidden) {
  if (!sync) return '';
  const effect = sync.dryRun
    ? 'Dry run: reads from HubSpot, changes nothing.'
    : 'Live: writes to HubSpot, like a scheduled run.';
  if (sync.running) {
    const what = sync.runningTrigger === 'manual' ? 'A run started here' : 'A scheduled run';
    return `<div class="sync">
${sync.watching ? '' : '<form method="get" action="/"><input type="hidden" name="watch" value="run"><button type="submit" class="secondary">Follow this run</button></form>'}
<p class="sync-state"><strong>${what} is in progress</strong>, <span class="nowrap">started ${esc(when(sync.runningSince))}.</span></p>
<p class="hint">${sync.watching ? `This page reloads every ${RELOAD_SECONDS} seconds until the run finishes.` : 'Sync now is available again when it finishes.'}</p>
</div>`;
  }
  let next;
  if (!sync.enabled) next = '<strong>Scheduled runs are paused.</strong>';
  else if (sync.nextRunAt) next = `Next scheduled run: <span class="nowrap">${esc(when(sync.nextRunAt))}</span>`;
  else next = 'Scheduled runs are on.';
  return `<div class="sync">
<form method="post" action="/run">${hidden}<button type="submit">Sync now</button></form>
<p class="sync-state">${next}</p>
<p class="hint">${effect}</p>
</div>`;
}

function lastRunCard(run, sync, hidden, review) {
  const controls = syncBlock(sync, hidden);
  if (!run) {
    return `<section class="card">
<div class="run-head">
<div>
<h2>Last run</h2>
<p class="muted">No run has been recorded yet.</p>
</div>
${controls}
</div>
</section>`;
  }
  const [tone, label] = STATUS[run.status] || ['info', run.status];
  const summary = run.summary || {};
  const dry = run.dryRun;
  const fillLabel = dry ? 'Would fill' : 'Filled';
  const totals = { filled: 0, noMatch: 0, held: 0, failed: 0 };
  const rules = (summary.rules || []).map((rule) => {
    const filled = dry ? rule.planned : (rule.created || 0) + (rule.createdUnverified || 0);
    const held = (rule.multipleTargets || 0) + (rule.associatedElsewhere || 0);
    totals.filled += Number(filled) || 0;
    totals.noMatch += Number(rule.noTarget) || 0;
    totals.held += held;
    totals.failed += Number(rule.failed) || 0;
    return `<tr><td>${esc(rule.label)}</td><td class="num" data-label="Checked">${count(rule.sources)}</td><td class="num" data-label="${fillLabel}">${count(filled)}</td><td class="num" data-label="No match">${count(rule.noTarget)}</td><td class="num" data-label="Held for review">${count(held)}</td><td class="num" data-label="Failed">${count(rule.failed)}</td></tr>`;
  }).join('\n');

  // The steps beyond linking: orphan archive, parts deals, confidence and deal amounts, each in the words of the report.
  const steps = stepTexts(summary, dry);
  const dealsHeld = Number(summary.dealAmount?.heldCount) || 0;
  const dealsFailed = (Number(summary.dealAmount?.failed) || 0) + (Number(summary.partsDeal?.failed) || 0)
    + (summary.orphanArchive?.targets || []).reduce((sum, target) => sum + (Number(target.failed) || 0) + (Number(target.flag?.failed) || 0) + (Number(target.flag?.clearFailed) || 0) + (Number(target.restore?.failed) || 0), 0);
  const deal = steps.map((step) => `<p class="deal-line">${esc(step.text)}</p>`).join('\n');

  // Epicor Quote to Epicor Contact: the same run, counted the way that rule is described.
  const contacts = (summary.rules || []).filter((rule) => rule.quoteContact).map((rule) => {
    const q = rule.quoteContact;
    return `<p class="deal-line">${esc(rule.label)}: ${count(q.evaluated)} evaluated, ${count(q.skipped)} skipped (contact number blank or 0), ${count(q.alreadyLinked)} already linked, ${count(dry ? q.wouldLink : q.linked)} ${dry ? 'would be linked' : 'linked'}, ${count(q.held)} held for review, ${count(q.unmatched)} unmatched.</p>`;
  }).join('\n');

  // Rules that leave records out without evaluating them (skipBelow): how many, and why.
  const skips = (summary.rules || []).filter((rule) => rule.skip).map((rule) => {
    const skipped = Number(rule.skipped) || 0;
    return `<p class="deal-line">${esc(rule.label)}: ${count(skipped)} skipped, not evaluated (<code>${esc(rule.skip.property)}</code> is a number below ${esc(rule.skip.cutoff)}), ${count((Number(rule.sources) || 0) - skipped)} evaluated.</p>`;
  }).join('\n');

  // Rules that count a record without an ID as linked when it is on the record its second key names (linkedWithoutKey).
  const secondKeys = (summary.rules || []).filter((rule) => rule.linkedWithoutKey && Number(rule.linkedWithoutKey.linked) > 0).map((rule) => {
    const other = rule.linkedWithoutKey;
    return `<p class="deal-line">${esc(rule.label)}: ${count(other.linked)} with no ID count as linked: HubSpot already has each on the record whose <code>${esc(other.to)}</code> equals its <code>${esc(other.from)}</code>.</p>`;
  }).join('\n');

  const quoteNumber = summary.dealQuoteNumber;
  const quoteNumbersHeld = Number(quoteNumber?.heldCount) || 0;
  const quoteNumbers = quoteNumber
    ? `<p class="deal-line">Deal quote numbers (<code>${esc(quoteNumber.dealProperty)}</code>): ${count(dry ? quoteNumber.planned : quoteNumber.written)} ${dry ? 'would be written' : 'written'}, ${count(quoteNumber.inSync)} already there, ${count(quoteNumbersHeld)} held for review, ${count(quoteNumber.failed)} failed.</p>`
    : '';

  const held = totals.held + dealsHeld + quoteNumbersHeld;
  const failed = totals.failed + dealsFailed + (Number(quoteNumber?.failed) || 0);
  const stats = summary.rules?.length
    ? `<div class="stats">
${stat(fillLabel, totals.filled, totals.filled === 1 ? 'association' : 'associations')}
${stat('Held for review', held, `${plural(totals.held, 'association', 'associations')}, ${plural(dealsHeld, 'deal amount', 'deal amounts')}${quoteNumber ? `, ${plural(quoteNumbersHeld, 'deal quote number', 'deal quote numbers')}` : ''}`, held ? 'warn' : '')}
${stat('No match', totals.noMatch, totals.noMatch === 1 ? 'record without a match' : 'records without a match')}
${stat('Failed', failed, failed ? 'see the service log' : 'nothing failed', failed ? 'bad' : '')}
</div>`
    : '';

  const kind = run.mode === 'full' ? 'Reconciliation' : 'Sync';
  const timing = run.finishedAt ? `finished ${when(run.finishedAt)}` : `started ${when(run.startedAt)}, not finished`;
  return `<section class="card">
<div class="run-head">
<div>
<h2>Last run</h2>
<p class="run-state"><span class="badge ${tone}">${esc(label)}</span> <span class="badge ${dry ? 'info' : 'live'}">${dry ? 'Dry run' : 'Live'}</span> <span class="run-when">${kind}, ${esc(timing)}</span></p>
</div>
${controls}
</div>
${stats}
<dl class="wide">
<dt>Type</dt><dd>${kind}</dd>
<dt>Started</dt><dd>${esc(when(run.startedAt))}</dd>
<dt>Finished</dt><dd>${run.finishedAt ? esc(when(run.finishedAt)) : 'Not finished'}</dd>
<dt>Run ID</dt><dd><code>${esc(run.runId)}</code></dd>
${run.error ? `<dt>Error</dt><dd class="error-text">${esc(run.error)}</dd>` : ''}
</dl>
${rules ? `<div class="table-wrap"><table class="rules">
<thead><tr><th>Association</th><th class="num">Checked</th><th class="num">${fillLabel}</th><th class="num">No match</th><th class="num">Held for review</th><th class="num">Failed</th></tr></thead>
<tbody>
${rules}
</tbody>
</table></div>` : ''}
${skips}
${secondKeys}
${contacts}
${deal}
${quoteNumbers}
${review && (rules || deal) ? '<p class="hint">The records held for review and the records without a match are listed under <a href="/review">Review</a>.</p>' : ''}
</section>`;
}

function channelLines(channels, fromAddress) {
  let email;
  if (!channels.emailConfigured) email = ['off', 'Not set up. The Resend API key and the sender address are set as service variables.'];
  else if (!channels.email) email = ['off', 'Set up, but there are no recipients yet.'];
  else email = ['on', `Ready. Sent from ${fromAddress}.`];
  const slack = channels.slack ? ['on', 'Ready. The webhook is set as a service variable.'] : ['off', 'Not set up.'];
  return `<ul class="channels">
<li><span class="dot ${email[0]}"></span><span><strong>Email (Resend)</strong> ${esc(email[1])}</span></li>
<li><span class="dot ${slack[0]}"></span><span><strong>Slack</strong> ${esc(slack[1])}</span></li>
</ul>`;
}

function lastSent(state) {
  if (!state.lastSentAt) return '<p class="muted">No alert has been sent yet.</p>';
  const results = Object.entries(state.lastResult || {});
  const detail = results.length
    ? results.map(([channel, result]) => `${esc(channel)}: ${esc(result)}`).join('; ')
    : 'no channel was set up, so nothing was sent';
  return `<p class="muted">Last message: ${esc(state.lastSubject || '')}, ${esc(when(state.lastSentAt))} (${detail}).</p>`;
}

function passwordCard(password, hidden) {
  const source = password.changedAt
    ? `Set on this page on ${esc(when(password.changedAt))}. The ADMIN_PASSWORD service variable no longer signs in.`
    : 'This is still the starting password, the ADMIN_PASSWORD service variable.';
  return `<section class="card">
<h2>Password</h2>
<p class="muted">${source}</p>
<form method="post" action="/password">
${hidden}
<label for="current_password">Current password</label>
<input id="current_password" name="current_password" type="password" autocomplete="current-password" required>
<label for="new_password">New password</label>
<input id="new_password" name="new_password" type="password" autocomplete="new-password" minlength="${esc(password.minLength)}" maxlength="${esc(password.maxLength)}" required>
<p class="hint">At least ${esc(password.minLength)} characters.</p>
<label for="confirm_password">Confirm new password</label>
<input id="confirm_password" name="confirm_password" type="password" autocomplete="new-password" minlength="${esc(password.minLength)}" maxlength="${esc(password.maxLength)}" required>
<button type="submit">Change password</button>
</form>
<p class="hint">Changing the password signs out every other session. If it is forgotten, give the ADMIN_PASSWORD service variable a new value in Railway: the service restarts and that value is the password again.</p>
</section>`;
}

function scheduleCard(sync, hidden) {
  if (!sync) return '';
  const state = sync.enabled
    ? `Scheduled runs are on: ${esc(sync.intervalLabel.toLowerCase())}.`
    : '<strong>Scheduled runs are paused.</strong> Runs only start with Sync now.';
  const source = sync.source === 'page'
    ? `Set on this page on ${esc(when(sync.updatedAt))}. The RUN_INTERVAL_MINUTES service variable no longer applies.`
    : 'This is still the starting schedule, from the RUN_INTERVAL_MINUTES service variable.';
  const options = sync.choices
    .map((choice) => `<option value="${esc(choice.minutes)}"${choice.minutes === sync.intervalMinutes ? ' selected' : ''}>${esc(choice.label)}</option>`)
    .join('\n');
  return `<section class="card">
<h2>Schedule</h2>
<p class="muted">${state}</p>
<form method="post" action="/schedule">
${hidden}
<label class="check"><input type="checkbox" name="enabled" value="1"${sync.enabled ? ' checked' : ''}> Run on a schedule</label>
<label for="interval_minutes">How often</label>
<select id="interval_minutes" name="interval_minutes">
${options}
</select>
<p class="hint">Counted from the start of one run to the start of the next. A change takes effect straight away.</p>
<button type="submit">Save schedule</button>
</form>
<p class="hint">${source}</p>
</section>`;
}

export function dashboardPage({ csrf, run, health = null, linkHealth = null, waiting = null, review = false, alertSettings, alertState, channels, fromAddress, service, password, sync = null, form = null, notice = null, error = null, maxRecipients }) {
  const values = form || {
    enabled: alertSettings.enabled,
    recipients: alertSettings.emailRecipients.join('\n'),
    repeatMinutes: String(alertSettings.repeatMinutes),
  };
  const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const refresh = sync?.running && sync.watching ? { seconds: RELOAD_SECONDS, url: '/?watch=run' } : null;
  const body = `${notice ? `<p class="notice good" role="status">${esc(notice)}</p>` : ''}
${error ? `<p class="notice bad" role="alert">${esc(error)}</p>` : ''}
${refresh ? `<p class="notice info" role="status">A run is in progress. This page reloads every ${RELOAD_SECONDS} seconds until it finishes.</p>` : ''}
${healthCard(health, review, linkHealth, waiting)}
${lastRunCard(run, sync, hidden, review)}
<div class="columns">
<div class="column">
${scheduleCard(sync, hidden)}
<section class="card">
<h2>Alerts</h2>
<p class="muted">An alert goes out when a run fails or finishes with errors, again at most once per repeat interval while runs keep failing, and once more when a run succeeds again.${alertState.failing ? ' <strong>Runs are currently failing.</strong>' : ''}</p>
${channelLines(channels, fromAddress)}
<form method="post" action="/alerts">
${hidden}
<label class="check"><input type="checkbox" name="enabled" value="1"${values.enabled ? ' checked' : ''}> Send alerts</label>
<label for="recipients">Email recipients</label>
<textarea id="recipients" name="recipients" rows="4" spellcheck="false" placeholder="name@example.com">${esc(values.recipients)}</textarea>
<p class="hint">One address per line, or separated by commas. Up to ${esc(maxRecipients)}.</p>
<label for="repeat_minutes">Repeat interval (minutes)</label>
<input id="repeat_minutes" name="repeat_minutes" type="number" min="0" max="10080" step="1" required value="${esc(values.repeatMinutes)}">
<p class="hint">While runs keep failing, send at most one alert per this many minutes. 0 sends one for every failing run.</p>
<button type="submit">Save alert settings</button>
</form>
</section>
</div>
<div class="column">
<section class="card">
<h2>Test alert</h2>
<p class="muted">Sends a test message to the saved recipients and to Slack, whether or not alerts are switched on.</p>
${lastSent(alertState)}
<form method="post" action="/alerts/test">${hidden}<button type="submit" class="secondary">Send test alert</button></form>
</section>
${passwordCard(password, hidden)}
<section class="card">
<h2>Service</h2>
<dl>
<dt>Mode</dt><dd>${service.dryRun ? 'Dry run: runs change nothing in HubSpot' : 'Live: runs write to HubSpot'}</dd>${sync ? '' : `
<dt>Schedule</dt><dd>Every ${esc(service.intervalMinutes)} minutes</dd>`}
</dl>
<p class="hint">${sync
    ? 'The mode, the field mappings and all keys are service settings and cannot be changed here.'
    : 'The mode, the schedule, the field mappings and all keys are service settings and cannot be changed here.'}</p>
</section>
</div>
</div>`;
  return shell({
    title: 'Association cleanup',
    heading: 'Association cleanup',
    sub: sync ? 'Link health, runs, schedule and alerts' : 'Link health, run status and alerts',
    csrf,
    dryRun: service.dryRun,
    nav: sections('overview', review),
    body,
    refresh,
  });
}
