import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeRun } from '../src/engine/run.js';
import { startAdmin } from './admin-helpers.js';
import { makePortalHarness, P, seedPartsDealFlows } from './helpers.js';

// The admin pages of the four checks and write rules: what the Overview and
// Review pages show, the list of each rule, its CSV, and the downloads of what
// the service archived, created and changed. Shipped mapping, fake portal.

const PORTAL = '44686929';
const HOUR = 3_600_000;
const STAGE = '1033262470';
const csvLines = (text) => text.replace(/^\uFEFF/, '').trim().split('\r\n');
const rowsOf = (text) => text.split('<tbody>')[1].split('</tbody>')[0].trim().split('\n');
const link = (type, id) => `<a class="ext" href="https://app.hubspot.com/contacts/${PORTAL}/record/${type}/${id}" target="_blank" rel="noopener noreferrer">${id}</a>`;

/** One record of every kind the four rules act on or report. */
function seed(fake) {
  const old = { at: '2025-08-28T15:00:00.000Z' };
  const company = fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' }, old);
  const quote = (number, properties = {}, deal = null) => {
    const id = fake.addRecord(P.quote, { quote_number: number, customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: deal ?? '', amount: '100', ...properties }, old);
    fake.associate(P.quote, id, P.company, company, 95);
    if (deal) fake.associate(P.quote, id, P.deal, deal, 99);
    return id;
  };
  const ids = {};
  // A deal whose amount differs from its quote, and whose confidence never reached the quote.
  ids.deal = fake.addRecord(P.deal, { amount: '900', quote_num: '2001', confidence_percentage: '60' }, old);
  ids.quote = quote('2001', { amount: '1000' }, ids.deal);
  // A deal with two quotes: held.
  ids.heldDeal = fake.addRecord(P.deal, { amount: '5', quote_num: '2002' }, old);
  ids.heldQuoteA = quote('2002', { amount: '7' }, ids.heldDeal);
  ids.heldQuoteB = quote('2003', { amount: '8' }, ids.heldDeal);
  // A deal whose quote amount is 0: held.
  ids.zeroDeal = fake.addRecord(P.deal, { amount: '4200', quote_num: '2006' }, old);
  ids.zeroQuote = quote('2006', { amount: '0' }, ids.zeroDeal);
  // A backlog quote flagged as a parts inquiry, with no deal; and one that is not flagged.
  ids.backlog = quote('2004', { parts_inquiry_y_n: 'true', name: 'Seal kit <b>', amount: '250' });
  ids.notFlagged = quote('2005');
  // An orphan line and an orphan task, older than the grace period.
  ids.orphanLine = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false' }, { at: fake.clock - 48 * HOUR });
  ids.orphanTask = fake.addRecord(P.task, { quote_id: '9001', key1: '6000', task_id: 'T-1' }, { at: fake.clock - 48 * HOUR });
  ids.line = fake.addRecord(P.line, { quote_number: '2001', line_item_id: 'L-2', quoted: 'true' }, old);
  fake.associate(P.line, ids.line, P.quote, ids.quote, 98);
  return ids;
}

test('admin: the checks and write rules are on the Overview and Review pages with their mode and counts; each has a list and a CSV; the pages only read', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const ids = seed(fake);
  fake.advance(10);
  const a = await startAdmin(h, { mapping: h.mapping, env: { DRY_RUN: 'false' }, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();

  // Signed out there is nothing to see, on the lists or the downloads.
  for (const url of ['/review/list?list=parts_deal', '/review/list.csv?list=deal_amount', '/review/log.csv?log=deal-amounts']) {
    assert.equal((await a.request('GET', url)).status, 401, url);
  }

  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  const requestsBefore = fake.requests.length;
  const writesBefore = fake.writes.length;

  // Overview: Link health ends with the checks, each with its mode, as the last run found them.
  const home = await a.request('GET', '/', { cookie });
  const health = home.text.slice(home.text.indexOf('<h2>Link health</h2>'), home.text.indexOf('<h2>Last run</h2>'));
  assert.match(health, /<h3 class="checks-title">Checks and write rules<\/h3>/);
  for (const name of ['Parts deals', 'Deal amounts']) {
    assert.ok(health.includes(`<p class="check-name">${name} <span class="badge info">Report only</span></p>`), name);
  }
  // Orphans are flagged, not archived: the badge says so, and the flag was set by this live run.
  for (const name of ['Orphan lines', 'Orphan tasks']) {
    assert.ok(health.includes(`<p class="check-name">${name} <span class="badge warn">Flagging, not archiving</span></p>`), name);
  }
  assert.ok(health.includes('<p class="check-name">Confidence <span class="badge info">Monitoring only</span></p>'));
  assert.match(health, /Orphan lines \(flagged, not archived\): 1 Epicor Quote Line Item has a quote number that matches no Epicor Quote and no Epicor Quote linked\. 1 qualify \(1 with Quoted false, 0 with a blank Quoted flag, which counts as not quoted\): 1 past the grace period, 0 inside the 24-hour grace period\. Flag &quot;Waiting for quote header&quot; \(waiting_for_quote_header\): 1 carry it \(1 set in this run, 0 from before\), 0 cleared/);
  assert.match(health, /Orphan tasks \(flagged, not archived\): 1 Epicor Task has .* 1 carry it \(1 set in this run, 0 from before\)/);
  assert.match(health, /Parts deals \(report only, nothing is written\): 2 quotes have no deal \(1 flagged as parts inquiry, 1 not flagged/);
  assert.match(health, /Deal amounts \(report only, nothing is written\): 3 deals have a quote; 0 carry the quote amount, 1 differ: 1 would be set to the quote amount/);
  assert.match(health, /Held, not changed: 1 with more than one quote, 0 whose quote is on more than one deal, 1 whose quote amount is 0\./);
  assert.match(health, /The records behind these counts are listed under <a href="\/review#checks">Review<\/a>\./);
  // The held deal is counted with what waits on a decision.
  assert.match(home.text, /2 deals have an amount that is held, not set/);

  // Review: one block per rule, with links to its records.
  const review = await a.request('GET', '/review', { cookie });
  const checks = review.text.slice(review.text.indexOf('<section class="card" id="checks">'));
  assert.match(checks, /<a href="\/review\/records\?line=quoteLine-quoteHeader&amp;reason=orphan_waiting_for_header">1 waiting for its quote header \(flagged\)<\/a>/);
  assert.match(checks, /<a href="\/review\/records\?line=quoteTask-quoteHeader&amp;reason=orphan_waiting_for_header">1 waiting for its quote header \(flagged\)<\/a>/);
  // A flagged orphan is expected: it is listed, and left out of the Link health percentage.
  assert.match(review.text, /\d+ records are expected: listed, and left out of the Link health percentage\./);
  assert.match(checks, /<a class="button" href="\/review\/list\?list=parts_deal">Open the list \(2\)<\/a> <a href="\/review\/list\?list=parts_deal&amp;status=proposed">1 would be created<\/a> &middot; <a href="\/review\/list\?list=parts_deal&amp;status=not_selected">1 class gets no deal<\/a>/);
  assert.match(checks, /<a class="button" href="\/review\/list\?list=quote_confidence">Open the list \(1\)<\/a>/);
  assert.match(checks, /<a class="button" href="\/review\/list\?list=line_confidence">Open the list \(1\)<\/a>/);
  assert.match(checks, /<a class="button" href="\/review\/list\?list=deal_amount">Open the list \(3\)<\/a> <a href="\/review\/list\?list=deal_amount&amp;status=proposed">1 would be set<\/a>/);
  // Nothing was archived, created or changed, so there is no log to download yet.
  assert.doesNotMatch(checks, /\/review\/log\.csv/);
  // Only what waits on a decision is counted as held: the deal with two quotes, not what a rule would do.
  assert.match(review.text, /deal_amount&amp;status=multiple_quotes/);
  assert.match(review.text, /deal_amount&amp;status=quote_amount_zero/);

  // The orphan line is listed under its line, by reason, with its Quoted flag.
  const orphans = await a.request('GET', '/review/records?line=quoteLine-quoteHeader&reason=orphan_waiting_for_header', { cookie });
  assert.equal(orphans.status, 200);
  assert.equal(rowsOf(orphans.text).length, 1);
  assert.ok(rowsOf(orphans.text)[0].includes(link(P.line, ids.orphanLine)));
  assert.ok(rowsOf(orphans.text)[0].includes('<td data-label="Quoted">false</td>'));
  assert.match(rowsOf(orphans.text)[0], /No action\. This Epicor Quote Line Item carries quote number 9001, which is on no Epicor Quote yet/);
  assert.match(rowsOf(orphans.text)[0], /The record carries the flag (&#39;|')Waiting for quote header(&#39;|')/);

  // Parts deals: the backlog quotes, flagged or not, the workflows a created deal would set off, the stage each deal would go into, and the mark with the exclusions it waits for.
  const parts = await a.request('GET', '/review/list?list=parts_deal', { cookie });
  assert.equal(parts.status, 200);
  assert.match(parts.text, /<h2>Parts deals for quotes with no deal <span class="badge info">Report only<\/span><\/h2>/);
  assert.match(parts.text, /Every deal the service creates is marked &quot;Created by cleanup service&quot; \(created_by_cleanup_service\) = Yes\. The deal property is in HubSpot\./);
  assert.match(parts.text, /The exclusion for marked deals is not in place in workflow 1713001647 \(HubSpot has no workflow with this ID\) and 1744251267 \(HubSpot has no workflow with this ID\)\. Until the property exists and every exclusion is in place, nothing is created whatever the mode\./);
  assert.match(parts.text, /<th>Deal stage<\/th><th>Close date<\/th>/);
  const partRows = rowsOf(parts.text);
  assert.equal(partRows.length, 2);
  const flagged = partRows.find((row) => row.includes(link(P.quote, ids.backlog)));
  assert.ok(flagged.includes('<td data-label="Result">Would be created</td>'));
  assert.ok(flagged.includes('<td data-label="Quote number">2004</td>'));
  assert.ok(flagged.includes('<td data-label="Quote name">Seal kit &lt;b&gt;</td>'), flagged);
  assert.ok(flagged.includes('<td data-label="Parts inquiry">Flagged: parts flag is Yes</td>'));
  assert.ok(partRows.find((row) => row.includes(link(P.quote, ids.notFlagged))).includes('<td data-label="Parts inquiry">Not flagged, no parts line</td>'));
  assert.match(parts.text, /<h3>Workflows a created deal would set off, or that were checked<\/h3>/);
  for (const workflow of ['1713001647', '1695293054', '1744251267', '1632151885', '1632139168', '560066058']) assert.ok(parts.text.includes(workflow), workflow);
  const onlyProposed = await a.request('GET', '/review/list?list=parts_deal&status=proposed', { cookie });
  assert.equal(rowsOf(onlyProposed.text).length, 1);
  const partsCsv = csvLines((await a.request('GET', '/review/list.csv?list=parts_deal', { cookie })).text);
  assert.equal(partsCsv[0].split(',').slice(0, 11).join(','), 'Epicor Quote record ID,HubSpot link,Result,Quote number,Quote name,Quote amount,Parts inquiry,Quote created,Deal stage,Close date,Deal');
  assert.equal(partsCsv.length, 3);
  assert.ok(partsCsv.some((row) => row.startsWith(`${ids.backlog},https://app.hubspot.com/contacts/${PORTAL}/record/${P.quote}/${ids.backlog},Would be created,2004,Seal kit <b>,250,Flagged: parts flag is Yes,`)), partsCsv.join('\n'));

  // Deal amounts: what would be set, with the change, and what is held with its reason.
  const amounts = await a.request('GET', '/review/list?list=deal_amount', { cookie });
  const amountRows = rowsOf(amounts.text);
  assert.equal(amountRows.length, 3);
  const zero = amountRows.find((row) => row.includes(link('0-3', ids.zeroDeal)));
  assert.ok(zero.includes('<td data-label="Result">Held: quote amount is 0</td>'), zero);
  assert.match(zero, /Quote amount is 0: deal amount not set<span class="sub">Needs decision<\/span>/);
  assert.match(zero, /Quote 2006 carries an amount of 0 and deal \d+ carries 4200, so the service does not set the deal amount to 0\./);
  const differing = amountRows.find((row) => row.includes(link('0-3', ids.zeroDeal)) === false && row.includes(link('0-3', ids.deal)));
  assert.ok(differing.includes('<td data-label="Result">Would be set</td>'), differing);
  assert.match(differing, /No action for Industrious\. Deal \d+ carries 900 and its quote 2001 carries 1000\./);
  const held = amountRows.find((row) => row.includes(link('0-3', ids.heldDeal)));
  assert.match(held, /Deal has more than one quote: amount not set<span class="sub">Needs decision<\/span>/);
  assert.match(held, /Decide which quote the deal belongs to, or set the amount by hand\./);
  const amountsCsv = csvLines((await a.request('GET', '/review/list.csv?list=deal_amount&status=proposed', { cookie })).text);
  assert.equal(amountsCsv.length, 2);
  assert.ok(amountsCsv[1].startsWith(`${ids.deal},https://app.hubspot.com/contacts/${PORTAL}/record/0-3/${ids.deal},Would be set,`), amountsCsv[1]);
  // The address of the page the earlier rule had leads here.
  const moved = await a.request('GET', '/review/deal-amounts', { cookie });
  assert.equal(moved.status, 303);
  assert.equal(moved.headers.get('location'), '/review/list?list=deal_amount');

  // Confidence: the quote that never got the deal's value is a gap, and so is its line.
  const quoteGaps = await a.request('GET', '/review/list?list=quote_confidence', { cookie });
  assert.match(quoteGaps.text, /<h2>Quote confidence against deal confidence <span class="badge info">Monitoring only<\/span><\/h2>/);
  assert.equal(rowsOf(quoteGaps.text).length, 1);
  assert.ok(rowsOf(quoteGaps.text)[0].includes(link(P.quote, ids.quote)));
  assert.match(quoteGaps.text, /Nothing can be changed on this page\./);
  const lineGaps = await a.request('GET', '/review/list?list=line_confidence', { cookie });
  assert.ok(rowsOf(lineGaps.text)[0].includes(link(P.line, ids.line)));

  // A list or a download that does not exist, or a status the list does not have.
  for (const url of ['/review/list', '/review/list?list=nope', '/review/list?list=lines_to_header', '/review/list?list=parts_deal&status=nope', '/review/list.csv?list=nope', '/review/log.csv', '/review/log.csv?log=nope', '/review/log.csv?log=../x']) {
    assert.equal((await a.request('GET', url, { cookie })).status, 404, url);
  }
  // An empty log is a CSV with its header and nothing else.
  for (const log of ['archived-lines', 'archived-tasks', 'parts-deals', 'deal-amounts']) {
    const empty = await a.request('GET', `/review/log.csv?log=${log}`, { cookie });
    assert.equal(empty.status, 200, log);
    assert.equal(csvLines(empty.text).length, 1, log);
  }

  // All of it came from the staging database, and the pages carry no script and no secret.
  assert.equal(fake.requests.length, requestsBefore);
  assert.equal(fake.writes.length, writesBefore);
  for (const text of [home.text, review.text, parts.text, amounts.text, quoteGaps.text, lineGaps.text, orphans.text]) {
    assert.doesNotMatch(text, /<script|<[^>]*\sstyle=|<[^>]*\son\w+=|javascript:/i);
    for (const [, href] of text.matchAll(/<a [^>]*href="([^"]+)"/g)) {
      assert.ok(href.startsWith('/') || href.startsWith(`https://app.hubspot.com/contacts/${PORTAL}/record/`), href);
    }
  }
  for (const secret of ['test-HUBSPOT-SECRET-0001', 'RESEND-SECRET-0002', 'SLACK-SECRET-0003', 'DB-SECRET-0004', 'correct horse battery staple', 'test-token']) {
    assert.ok(!a.bodies.join('\n').includes(secret), secret);
  }
  await a.close();
  await h.cleanup();
});

test('admin: once the rules are switched on, the pages say so and offer what was archived, created and changed as downloads', async () => {
  const modes = { ORPHAN_LINE_ARCHIVE_MODE: 'apply', ORPHAN_TASK_ARCHIVE_MODE: 'apply', PARTS_DEAL_MODE: 'apply', PARTS_DEAL_STAGE: STAGE, DEAL_AMOUNT_MODE: 'apply' };
  const h = await makePortalHarness({ settings: { ruleModes: { orphanLines: 'apply', orphanTasks: 'apply', partsDeal: 'apply', dealAmount: 'apply' }, partsDealStage: STAGE }, });
  const { fake } = h;
  // Both workflows carry the exclusion for marked deals, so the parts deal step may create.
  seedPartsDealFlows(fake);
  const ids = seed(fake);
  fake.advance(10);
  const a = await startAdmin(h, { mapping: h.mapping, env: { DRY_RUN: 'false', ...modes }, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();

  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  assert.deepEqual([run.orphanArchive.targets[0].archived, run.orphanArchive.targets[1].archived, run.partsDeal.created, run.dealAmount.updated], [1, 1, 1, 1]);
  const dealId = run.partsDeal.changes[0].dealId;

  const home = await a.request('GET', '/', { cookie });
  for (const name of ['Orphan lines', 'Orphan tasks', 'Parts deals', 'Deal amounts']) {
    assert.ok(home.text.includes(`<p class="check-name">${name} <span class="badge warn">Switched on</span></p>`), name);
  }
  assert.match(home.text, /Orphan lines \(switched on\): .* 1 archived/);
  assert.match(home.text, /Deal amounts \(switched on\): .* 1 set to the quote amount/);

  const review = await a.request('GET', '/review', { cookie });
  const checks = review.text.slice(review.text.indexOf('<section class="card" id="checks">'));
  assert.match(checks, /<a class="button secondary" href="\/review\/log\.csv\?log=archived-lines">Download the orphan lines archived \(1\)<\/a>/);
  assert.match(checks, /<a class="button secondary" href="\/review\/log\.csv\?log=archived-tasks">Download the orphan tasks archived \(1\)<\/a>/);
  assert.match(checks, /<a class="button secondary" href="\/review\/log\.csv\?log=parts-deals">Download the deals created \(1\)<\/a>/);
  assert.match(checks, /<a class="button secondary" href="\/review\/log\.csv\?log=deal-amounts">Download the amounts changed \(1\)<\/a>/);

  // What was archived: the record, its Epicor key, its quote number and the values it had.
  const lines = csvLines((await a.request('GET', '/review/log.csv?log=archived-lines', { cookie })).text);
  assert.equal(lines[0], 'Epicor Quote Line Item record ID,Line item ID,Quote number,Why,Record created,Archived at,Run ID,What became of it,Record now,Settled at,Values the record had');
  assert.equal(lines.length, 2);
  assert.ok(lines[1].startsWith(`${ids.orphanLine},L-1,9001,orphan_lines,`), lines[1]);
  assert.ok(lines[1].includes(run.runId));
  assert.ok(lines[1].includes('""quoted"":""false""'), lines[1]);
  const tasks = csvLines((await a.request('GET', '/review/log.csv?log=archived-tasks', { cookie })).text);
  assert.equal(tasks.length, 2);
  assert.ok(tasks[1].startsWith(`${ids.orphanTask},T-1,9001,orphan_tasks,`), tasks[1]);

  // What was created: the deal, its quote, and everything it was created with.
  const created = csvLines((await a.request('GET', '/review/log.csv?log=parts-deals', { cookie })).text);
  assert.equal(created.length, 2);
  assert.ok(created[1].startsWith(`${dealId},https://app.hubspot.com/contacts/${PORTAL}/record/0-3/${dealId},${ids.backlog},https://app.hubspot.com/contacts/${PORTAL}/record/${P.quote}/${ids.backlog},2004,Flagged: parts flag is Yes,`), created[1]);
  assert.ok(created[1].includes(`""dealstage"":""${STAGE}""`) && created[1].includes('""quote_num"":""2004""'), created[1]);

  // What was changed: the amount before and after, so it can be put back.
  const changed = csvLines((await a.request('GET', '/review/log.csv?log=deal-amounts', { cookie })).text);
  assert.equal(changed[0], 'Deal record ID,Deal link,Epicor Quote record ID,Epicor Quote link,Quote number,Deal was,Amount before,Amount after,Changed at,Run ID');
  assert.equal(changed.length, 2);
  assert.ok(changed[1].startsWith(`${ids.deal},https://app.hubspot.com/contacts/${PORTAL}/record/0-3/${ids.deal},${ids.quote},https://app.hubspot.com/contacts/${PORTAL}/record/${P.quote}/${ids.quote},2001,open,900,1000,`), changed[1]);

  // The list of the parts deals now shows the rule switched on and offers the download.
  const parts = await a.request('GET', '/review/list?list=parts_deal', { cookie });
  assert.match(parts.text, /<h2>Parts deals for quotes with no deal <span class="badge warn">Switched on<\/span><\/h2>/);
  assert.match(parts.text, /href="\/review\/log\.csv\?log=parts-deals">Download the deals created \(1\)<\/a>/);
  for (const secret of ['test-HUBSPOT-SECRET-0001', 'DB-SECRET-0004', 'correct horse battery staple', 'test-token']) {
    assert.ok(!a.bodies.join('\n').includes(secret), secret);
  }
  await a.close();
  await h.cleanup();
});
