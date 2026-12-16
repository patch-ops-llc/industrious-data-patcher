import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadMapping, mappingProblems, normalizeMapping } from '../src/config.js';
import { executeRun } from '../src/engine/run.js';
import { describeReason, normalizeLinkHealth } from '../src/linkReasons.js';
import { objectTypeId, recordUrl, reviewCatalog } from '../src/review.js';
import { startAdmin } from './admin-helpers.js';
import { addQuoteFamily, makeHarness, SHIPPED_MAPPING_FILE, T } from './helpers.js';

const PORTAL = '44686929';
const withPortal = { mutateMapping: (raw) => { raw.portalId = PORTAL; } };
const browser = (a) => ({ origin: a.base, 'sec-fetch-site': 'same-origin' });
const link = (type, id) => `<a class="ext" href="https://app.hubspot.com/contacts/${PORTAL}/record/${type}/${id}" target="_blank" rel="noopener noreferrer">${id}</a>`;
const rowsOf = (text) => text.split('<tbody>')[1].split('</tbody>')[0].trim().split('\n');
// The action sentences of the reasons every mapping has, as the lists show them.
const reasonAction = (code, vars) => describeReason(normalizeLinkHealth(), code, vars).action;
const NO_MATCH_ACTION = reasonAction('no_match', { fromLabel: 'Quote line', toLabel: 'Quote header', key: 'NOPE' });

test('review: the portal ID is a mapping setting; record links are built from it and from the object type', () => {
  const shipped = loadMapping(SHIPPED_MAPPING_FILE);
  assert.equal(shipped.portalId, PORTAL);
  assert.deepEqual(mappingProblems(shipped).filter((p) => /portalId/.test(p)), []);
  assert.equal(normalizeMapping({ portalId: 44686929 }).portalId, PORTAL);
  assert.equal(normalizeMapping({}).portalId, null);
  for (const bad of ['abc', '12 34', '44686929/../x', '-1']) {
    assert.match(mappingProblems(normalizeMapping({ portalId: bad })).join('\n'), /portalId must be the HubSpot portal \(account\) ID: digits only/, bad);
  }

  assert.equal(recordUrl(PORTAL, '2-45361208', '123'), `https://app.hubspot.com/contacts/${PORTAL}/record/2-45361208/123`);
  assert.equal(recordUrl(PORTAL, 'deals', '9'), `https://app.hubspot.com/contacts/${PORTAL}/record/0-3/9`);
  assert.equal(recordUrl(PORTAL, 'companies', '9'), `https://app.hubspot.com/contacts/${PORTAL}/record/0-2/9`);
  assert.equal(recordUrl(PORTAL, 'contacts', '9'), `https://app.hubspot.com/contacts/${PORTAL}/record/0-1/9`);
  assert.equal(objectTypeId('0-3'), '0-3');
  // No link without a portal ID, for an object type that cannot be told, or for anything that is not a record ID.
  assert.equal(recordUrl(null, 'deals', '9'), null);
  assert.equal(recordUrl('', 'deals', '9'), null);
  assert.equal(recordUrl(PORTAL, 'p_custom_name', '9'), null);
  assert.equal(recordUrl(PORTAL, 'deals', '9/../x'), null);
  assert.equal(recordUrl(PORTAL, 'deals', 'javascript:alert(1)'), null);
  assert.equal(recordUrl('1/evil', 'deals', '9'), null);

  // The shipped mapping: every rule's records can be linked, and the two ways to find a quote's deal are one group.
  const catalog = reviewCatalog(shipped);
  assert.equal(catalog.portalId, PORTAL);
  assert.deepEqual(catalog.pairs.map((p) => [p.id, p.rules.map((r) => r.id)]), [
    ['quoteLine-quoteHeader', ['lines_to_header']],
    ['quoteTask-quoteHeader', ['tasks_to_header']],
    ['quoteHeader-deal', ['header_to_deal', 'header_to_deal_by_quote_number']],
    ['quoteHeader-company', ['header_to_company']],
    ['icCode-company', ['ic_codes_to_company']],
    ['quoteHeader-contact', ['quote_to_epicor_contact']],
    ['quoteTask-company', ['tasks_to_company']],
    ['contact-company', ['contacts_to_company']],
  ]);
  for (const rule of catalog.rules) {
    assert.ok(recordUrl(catalog.portalId, rule.from.objectType, '1'), rule.id);
    assert.ok(recordUrl(catalog.portalId, rule.to.objectType, '1'), rule.id);
  }
  // The lists of the checks and write rules: each names the record it lists, and the deal amount list lists deals.
  assert.deepEqual(catalog.lists.map((l) => [l.id, l.record.objectType]), [
    ['parts_deal', '2-45361208'],
    ['quote_confidence', '2-45361208'],
    ['line_confidence', '2-45402132'],
    ['deal_amount', 'deals'],
  ]);
  assert.deepEqual(catalog.orphans.map((o) => [o.id, o.pair, o.log.id]), [['lines', 'quoteLine-quoteHeader', 'archived-lines'], ['tasks', 'quoteTask-quoteHeader', 'archived-tasks']]);
  assert.equal(recordUrl(catalog.portalId, catalog.lists.at(-1).record.objectType, '5'), `https://app.hubspot.com/contacts/${PORTAL}/record/0-3/5`);
});

test('review: the held and unmatched records are listed per kind of record, paged, with links to HubSpot and a CSV download; the pages only read the staging database', async () => {
  const h = await makeHarness(withPortal);
  const { fake } = h;
  addQuoteFamily(fake, { quote: 'Q1', customer: 'C1', contactNumber: '1' });
  // A quote whose number is typed on two deals: held, the service does not pick one.
  const multi = fake.addRecord(T.header, { epicor_quote_num: 'MULTI', epicor_cust_id: 'C1', epicor_quote_contact_num: '1', quote_amount: '10' });
  const dealA = fake.addRecord(T.deal, { epicor_quote_num: 'MULTI', amount: '10' });
  const dealB = fake.addRecord(T.deal, { epicor_quote_num: 'MULTI', amount: '10' });
  // Lines that match nothing: one plain, one that looks like markup, one that looks like a spreadsheet formula.
  const plain = fake.addRecord(T.line, { epicor_quote_num: 'NOPE' });
  const markup = fake.addRecord(T.line, { epicor_quote_num: '<img src=x onerror=alert(1)>' });
  const formula = fake.addRecord(T.line, { epicor_quote_num: '=HYPERLINK("http://evil.example","x")' });
  const noId = fake.addRecord(T.line, { epicor_quote_num: '' });
  for (let i = 0; i < 202; i += 1) fake.addRecord(T.line, { epicor_quote_num: `GONE-${i}` });
  fake.advance(10);

  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();

  // Signed out, there is nothing to see.
  for (const url of ['/review', '/review/records?rule=lines_to_header&status=no_target', '/review/records.csv?rule=lines_to_header&status=no_target', '/review/deal-amounts', '/review/deal-amounts.csv']) {
    const signedOut = await a.request('GET', url);
    assert.equal(signedOut.status, 401, url);
    assert.doesNotMatch(signedOut.text, /hubspot\.com|GONE-|NOPE/);
  }

  // Before a live run the lists are empty, and the page says why. A dry run does not fill them.
  await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  let page = await a.request('GET', '/review', { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /No live run has finished yet, so these lists are empty: a dry run does not fill them\./);
  assert.doesNotMatch(page.text, /href="\/review\/records/);

  fake.advance(30);
  assert.equal((await executeRun(h.ctx(), { mode: 'incremental' })).status, 'ok');
  const requestsBefore = fake.requests.length;

  // The overview: one block per pair of record types, one row per reason, every count a link to its list.
  page = await a.request('GET', '/review', { cookie });
  assert.match(page.text, /As of the live run finished <span class="nowrap">2026-11-01 00:40 UTC<\/span>\./);
  assert.deepEqual([...page.text.matchAll(/<section class="review-pair" id="([^"]+)">\n<h3>(.*?)<\/h3>/g)].map((m) => [m[1], m[2].replace(/<[^>]+>/g, '')]), [
    ['quoteLine-quoteHeader', 'Quote line to Quote header'],
    ['quoteTask-quoteHeader', 'Quote task to Quote header'],
    ['quoteHeader-deal', 'Quote header to Deal'],
    ['quoteHeader-company', 'Quote header to Company'],
    ['icCode-company', 'IC code to Company'],
    ['quoteHeader-contact', 'Quote header to Contact'],
  ]);
  const pair = (id) => page.text.split('<section class="review-pair"').find((part) => part.startsWith(` id="${id}"`));
  assert.match(pair('quoteLine-quoteHeader'), /<p class="hint">Matched on <code>epicor_quote_num<\/code>\.<\/p>/);
  assert.ok(pair('quoteLine-quoteHeader').includes('<tr><td>The ID matches no record<span class="sub"><code>no_match</code></span></td><td data-label="Bucket">Fix in Epicor</td><td data-label="Owner">Industrious (Epicor)</td><td class="num" data-label="Records"><a href="/review/records?line=quoteLine-quoteHeader&amp;reason=no_match">205</a></td></tr>'));
  assert.ok(pair('quoteLine-quoteHeader').includes('<td class="num" data-label="Records"><a href="/review/records?line=quoteLine-quoteHeader&amp;reason=no_id">1</a></td>'));
  assert.ok(pair('quoteLine-quoteHeader').includes('<p class="filters"><span class="filters-label">Show</span> <strong aria-current="true">All 206</strong> <a href="/review/records?line=quoteLine-quoteHeader&amp;bucket=fix_in_epicor">Fix in Epicor 206</a></p>'));
  assert.ok(pair('quoteHeader-deal').includes('<td data-label="Bucket">Needs decision</td><td data-label="Owner">Industrious, with PatchOps</td><td class="num" data-label="Records"><a href="/review/records?line=quoteHeader-deal&amp;reason=multiple_matches">1</a></td>'));
  assert.match(pair('quoteTask-quoteHeader'), /<p class="lead">Nothing is on the list for this line\.<\/p>/);
  const stats = [...page.text.matchAll(/<p class="stat-label">(.*?)<\/p>\n<p class="stat-value">(.*?)<\/p>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(stats, [['Fix in Epicor', '206'], ['Fix in HubSpot', '0'], ['Needs decision', '1'], ['Next run', '0']]);

  // The held association: the quote, its number, and the deals it matches, every one a link into HubSpot.
  const held = await a.request('GET', '/review/records?rule=header_to_deal&status=multiple_targets', { cookie });
  assert.equal(held.status, 200);
  assert.match(held.text, /<h2>Held for review: more than one match<\/h2>/);
  assert.match(held.text, /1 Quote header record\. The ID on each of these matches more than one Deal, so the service does not pick one\./);
  assert.deepEqual(rowsOf(held.text), [
    `<tr><td data-label="Quote header">${link('2-1001', multi)}</td><td data-label="ID on the record"><code>MULTI</code></td><td data-label="Detail" class="detail">matches Deal ${link('0-3', dealA)}, ${link('0-3', dealB)}</td><td data-label="Reason" class="detail">The ID matches more than one record<span class="sub">Needs decision</span></td><td data-label="Owner">Industrious, with PatchOps</td><td data-label="Action" class="detail">More than one Deal carries MULTI (${dealA}, ${dealB}). Decide which one is right, then make the ID unique or link the right one by hand.</td><td data-label="On the list since" class="nowrap">2026-11-01 00:40 UTC</td></tr>`,
  ]);
  // The same record on the list of its line, and on the list of its bucket: once, with the same reason, owner and action.
  for (const url of ['/review/records?line=quoteHeader-deal', '/review/records?line=quoteHeader-deal&bucket=needs_decision', '/review/records?line=quoteHeader-deal&reason=multiple_matches']) {
    const byLine = await a.request('GET', url, { cookie });
    assert.equal(byLine.status, 200, url);
    assert.deepEqual(rowsOf(byLine.text), rowsOf(held.text), url);
  }
  const otherBucket = await a.request('GET', '/review/records?line=quoteHeader-deal&bucket=fix_in_epicor', { cookie });
  assert.match(otherBucket.text, /<p class="lead">Nothing is on this list\.<\/p>/);

  // The unmatched lines: 100 to a page, the rest on the next pages; a page number out of range shows the nearest page.
  const list = '/review/records?rule=lines_to_header&status=no_target';
  const first = await a.request('GET', list, { cookie });
  assert.equal(rowsOf(first.text).length, 100);
  assert.match(first.text, /205 Quote line records\. The ID on each of these matches no Quote header\./);
  assert.match(first.text, /<span>1 to 100 of 205<\/span>\n<span class="pager-links"><span class="off">Previous<\/span><span>Page 1 of 3<\/span><a href="\/review\/records\?rule=lines_to_header&amp;status=no_target&amp;page=2">Next<\/a><\/span>/);
  const last = await a.request('GET', `${list}&page=3`, { cookie });
  assert.equal(rowsOf(last.text).length, 5);
  assert.match(last.text, /<span>201 to 205 of 205<\/span>/);
  assert.match(last.text, /<a href="\/review\/records\?rule=lines_to_header&amp;status=no_target&amp;page=2">Previous<\/a><span>Page 3 of 3<\/span><span class="off">Next<\/span>/);
  for (const bad of ['99', '0', '-1', 'x', '1e3']) {
    const clamped = await a.request('GET', `${list}&page=${bad}`, { cookie });
    assert.equal(clamped.status, 200, bad);
    assert.match(clamped.text, bad === '99' ? /Page 3 of 3/ : /Page 1 of 3/, bad);
  }
  const all = [first.text, (await a.request('GET', `${list}&page=2`, { cookie })).text, last.text].join('\n');
  assert.ok(all.includes(`<tr><td data-label="Quote line">${link('2-1002', plain)}</td><td data-label="ID on the record"><code>NOPE</code></td><td data-label="Detail" class="detail">no Quote header found</td>`));
  // What is on a record is shown as text, never as markup.
  assert.ok(all.includes(`<td data-label="Quote line">${link('2-1002', markup)}</td><td data-label="ID on the record"><code>&lt;img src=x onerror=alert(1)&gt;</code></td>`));
  assert.doesNotMatch(all, /<img src=x/);

  const none = await a.request('GET', '/review/records?rule=lines_to_header&status=missing_key', { cookie });
  assert.deepEqual(rowsOf(none.text).map((row) => row.slice(0, row.indexOf('<td data-label="Detail"'))), [
    `<tr><td data-label="Quote line">${link('2-1002', noId)}</td><td data-label="ID on the record"><span class="muted">empty</span></td>`,
  ]);
  assert.match(none.text, /Each of these has no value in epicor_quote_num, so there is nothing to match on\./);
  const empty = await a.request('GET', '/review/records?rule=tasks_to_header&status=failed', { cookie });
  assert.equal(empty.status, 200);
  assert.match(empty.text, /<p class="lead">Nothing is on this list\.<\/p>/);
  assert.doesNotMatch(empty.text, /Download CSV|<table/);

  // The CSV has every record of the list, with its link. A value a spreadsheet would run as a formula is written as text.
  const csv = await a.request('GET', '/review/records.csv?rule=lines_to_header&status=no_target', { cookie });
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(csv.headers.get('content-disposition'), 'attachment; filename="review-lines_to_header-no_target-2026-11-01.csv"');
  assert.equal(csv.headers.get('cache-control'), 'no-store');
  const csvLines = csv.text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
  assert.equal(csvLines.length, 206);
  // The columns the download always had, then why the record is on the list, who acts, and what to do.
  assert.equal(csvLines[0], 'Quote line record ID,HubSpot link,Reason,ID on the record,Detail,On the list since,Gap reason,Reason code,Bucket,Owner,Action');
  assert.ok(csvLines.includes(`${plain},https://app.hubspot.com/contacts/${PORTAL}/record/2-1002/${plain},No match,epicor_quote_num=NOPE,no Quote header found,2026-11-01T00:40:00.000Z,The ID matches no record,no_match,Fix in Epicor,Industrious (Epicor),"${NO_MATCH_ACTION}"`));
  // The download of the whole line has the same columns, for every record of the line.
  const lineCsv = await a.request('GET', '/review/records.csv?line=quoteLine-quoteHeader&bucket=fix_in_epicor', { cookie });
  assert.equal(lineCsv.headers.get('content-disposition'), 'attachment; filename="review-quoteLine-quoteHeader-fix_in_epicor-2026-11-01.csv"');
  const lineCsvLines = lineCsv.text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
  assert.equal(lineCsvLines.length, 207);
  assert.equal(lineCsvLines[0], csvLines[0]);
  assert.ok(lineCsvLines.includes(csvLines.find((line) => line.startsWith(`${plain},`))));
  for (const line of lineCsvLines) for (const cell of line.split(',')) assert.doesNotMatch(cell, /^"?[=+@]/, line);
  const formulaRow = csvLines.find((line) => line.startsWith(`${formula},`));
  assert.ok(formulaRow.includes(',"epicor_quote_num==HYPERLINK(""http://evil.example"",""x"")",'), 'quoted, and not at the start of a cell');
  for (const line of csvLines) for (const cell of line.split(',')) assert.doesNotMatch(cell, /^"?[=+@]/, line);

  // Whatever text a reason carries (HubSpot's own error text, for one) is shown as text, around the links too.
  await h.db.query(
    `INSERT INTO review_items (rule_id, hubspot_id, status, match_key, detail, first_seen_at, updated_at) VALUES
       ('header_to_deal', '900001', 'multiple_targets', 'epicor_quote_num=X', '<i>odd</i> matches Deal 11, 12; already has Deal 13 <b>and more</b>', now(), now()),
       ('header_to_deal', '900002', 'failed', 'epicor_quote_num=Y', '=cmd|x <script>alert(1)</script>', now(), now())`,
  );
  const odd = (await a.request('GET', '/review/records?rule=header_to_deal&status=multiple_targets', { cookie })).text;
  assert.ok(odd.includes(`<td data-label="Detail" class="detail">&lt;i&gt;odd&lt;/i&gt; matches Deal ${link('0-3', '11')}, ${link('0-3', '12')}; already has Deal ${link('0-3', '13')} &lt;b&gt;and more&lt;/b&gt;</td>`));
  const failedList = (await a.request('GET', '/review/records?rule=header_to_deal&status=failed', { cookie })).text;
  assert.ok(failedList.includes('<td data-label="Detail" class="detail">=cmd|x &lt;script&gt;alert(1)&lt;/script&gt;</td>'));
  assert.doesNotMatch(odd + failedList, /<script|<i>|<b>/);
  const failedCsv = (await a.request('GET', '/review/records.csv?rule=header_to_deal&status=failed', { cookie })).text;
  assert.ok(failedCsv.includes(`,Failed,epicor_quote_num=Y,'=cmd|x <script>alert(1)</script>,`), 'a cell that starts like a formula is written as text');

  // Addresses that name no list of this service.
  for (const url of [
    '/review/records', '/review/records?rule=nope&status=no_target', '/review/records?rule=lines_to_header&status=nope',
    '/review/records?rule=lines_to_header', '/review/records.csv?rule=x&status=no_target', '/review/', '/review/records/1', '/reviews', '/review/mapping',
    '/review/records?rule=contacts_to_header%27%20OR%201=1--&status=no_target',
    '/review/records?line=nope', '/review/records?line=quoteLine-quoteHeader&bucket=nope', '/review/records?line=quoteLine-quoteHeader&reason=%27%20OR%201=1--',
    '/review/records.csv?line=quoteLine-deal', '/review/records?line=quoteLine-quoteHeader%27--',
  ]) {
    assert.equal((await a.request('GET', url, { cookie })).status, 404, url);
  }

  // The overview links to Review, and the chips of Link health lead to the records of their line and bucket.
  const home = await a.request('GET', '/', { cookie });
  assert.match(home.text, /<nav class="nav" aria-label="Sections"><a href="\/" class="active" aria-current="page">Overview<\/a><a href="\/review">Review<\/a><\/nav>/);
  assert.ok(home.text.includes('<li class="chip warn"><a href="/review/records?line=quoteLine-quoteHeader&amp;bucket=fix_in_epicor"><strong>206</strong> Fix in Epicor</a></li>'));
  assert.ok(home.text.includes('<li class="chip warn"><a href="/review/records?line=quoteHeader-deal&amp;bucket=needs_decision"><strong>1</strong> Needs decision</a></li>'));
  assert.match(home.text, /or open <a href="\/review">Review<\/a>/);
  assert.match(page.text, /<a href="\/">Overview<\/a><a href="\/review" class="active" aria-current="page">Review<\/a>/);

  // All of that was read from the staging database: not one call to HubSpot, and nothing written.
  assert.equal(fake.requests.length, requestsBefore);
  // The pages carry no script and no inline style, and the only link that leaves the site goes to this portal in HubSpot.
  for (const text of [page.text, held.text, first.text, none.text, home.text]) {
    assert.doesNotMatch(text, /<script|<[^>]*\sstyle=|<[^>]*\son\w+=|javascript:/i);
    for (const [, href] of text.matchAll(/<a [^>]*href="([^"]+)"/g)) {
      assert.ok(href.startsWith('/') || href.startsWith(`https://app.hubspot.com/contacts/${PORTAL}/record/`), href);
    }
    for (const [tag] of text.matchAll(/<a [^>]*href="https:[^>]*>/g)) assert.match(tag, /target="_blank" rel="noopener noreferrer"/);
  }
  for (const secret of ['test-HUBSPOT-SECRET-0001', 'RESEND-SECRET-0002', 'SLACK-SECRET-0003', 'DB-SECRET-0004', 'correct horse battery staple']) {
    assert.ok(!a.bodies.join('\n').includes(secret));
  }
  await a.close();
  await h.cleanup();
});

test('review: without a portal ID the lists show the record IDs as text; without the mapping the page has no Review section', async () => {
  const h = await makeHarness();
  const line = h.fake.addRecord(T.line, { epicor_quote_num: 'NOPE' });
  h.fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });

  const a = await startAdmin(h, { mapping: h.mapping });
  const { cookie } = await a.login();
  const list = await a.request('GET', '/review/records?rule=lines_to_header&status=no_target', { cookie });
  assert.deepEqual(rowsOf(list.text).map((row) => row.slice(0, row.indexOf('<td data-label="Detail"'))), [`<tr><td data-label="Quote line">${line}</td><td data-label="ID on the record"><code>NOPE</code></td>`]);
  assert.doesNotMatch(list.text, /hubspot\.com/);
  assert.match(list.text, /Record links are off until the mapping has a <code>portalId<\/code>\./);
  const csv = await a.request('GET', '/review/records.csv?rule=lines_to_header&status=no_target', { cookie });
  assert.match(csv.text, new RegExp(`\\r\\n${line},,No match,`));
  await a.close();

  const b = await startAdmin(h);
  const signedIn = await b.login();
  for (const url of ['/review', '/review/records?rule=lines_to_header&status=no_target', '/review/deal-amounts']) {
    assert.equal((await b.request('GET', url, { cookie: signedIn.cookie })).status, 404, url);
  }
  // The page that released held deal amount changes is gone with the rule it belonged to.
  assert.equal((await b.request('POST', '/review/deal-amounts/release', { cookie: signedIn.cookie, form: { csrf: signedIn.csrf, hold: '1:0' } })).status, 404);
  assert.doesNotMatch((await b.request('GET', '/', { cookie: signedIn.cookie })).text, /\/review|class="nav"/);
  await b.close();
  await h.cleanup();
});
