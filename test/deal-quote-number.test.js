import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { loadMapping, mappingProblems, normalizeMapping } from '../src/config.js';
import { sameQuoteNumber } from '../src/engine/dealQuoteNumber.js';
import { executeRun } from '../src/engine/run.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { DEAL_QUOTE_NUMBER_LIST, reviewCatalog } from '../src/review.js';
import { startAdmin } from './admin-helpers.js';
import { makeHarness, makePortalHarness, P, SHIPPED_MAPPING_FILE } from './helpers.js';

const PORTAL = '44686929';
const dealUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-3/${id}`;
const quoteUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/${P.quote}/${id}`;
const quoteNum = (fake, dealId) => fake.record(P.deal, dealId).properties.quote_num;
const updates = (fake) => fake.writes.filter((w) => w.kind === 'update');
const written = (fake) => updates(fake).flatMap((w) => w.inputs.map((input) => [String(input.id), input.properties])).sort((a, b) => Number(a[0]) - Number(b[0]));
const sorted = (pairs) => [...pairs].sort((a, b) => Number(a[0]) - Number(b[0]));

/** A deal and a quote with the same amount, so the deal amount step has nothing to do. */
function pair(fake, { number, dealValue, linked = true, byId = true }) {
  const deal = fake.addRecord(P.deal, { amount: '100', ...(dealValue === undefined ? {} : { quote_num: dealValue }) });
  const quote = fake.addRecord(P.quote, { quote_number: number, customer_uid: '', amount: '100', hubspot_deal_id: byId ? deal : '' });
  if (linked) fake.associate(P.quote, quote, P.deal, deal, 99);
  return { deal, quote };
}

function seed(fake) {
  const s = {
    // Written: one quote, and the deal has no quote number.
    fresh: pair(fake, { number: '9001', linked: false }), // the run makes the association itself
    linked: pair(fake, { number: '9002' }), // associated before the run, found by hubspot_deal_id
    hand: pair(fake, { number: '9003', byId: false }), // associated by hand: matched by neither key
    emptyText: pair(fake, { number: '9004', dealValue: '' }),
    // Already there: nothing to write.
    same: pair(fake, { number: '9005', dealValue: '9005' }),
    sameAsNumber: pair(fake, { number: '9006', dealValue: '9006.0' }),
    // Held: the deal carries another number. Never overwritten.
    different: pair(fake, { number: '9007', dealValue: '7777' }),
    zero: pair(fake, { number: '9008', dealValue: '0' }),
    // Held: the quote number is not a number, and quote_num is a number property.
    text: pair(fake, { number: 'Q-ABC' }),
    // Left alone: the quote has no number to write.
    blankQuote: pair(fake, { number: '' }),
    zeroQuote: pair(fake, { number: '0' }),
  };
  // Held: two quotes on one deal, and the deal has no quote number.
  s.multi = pair(fake, { number: '9010' });
  s.multiOther = fake.addRecord(P.quote, { quote_number: '9011', customer_uid: '', amount: '100', hubspot_deal_id: s.multi.deal });
  fake.associate(P.quote, s.multiOther, P.deal, s.multi.deal, 99);
  // Already there: two quotes on one deal, and the deal carries the number of one of them.
  s.multiSame = pair(fake, { number: '9012', dealValue: '9012' });
  s.multiSameOther = fake.addRecord(P.quote, { quote_number: '9013', customer_uid: '', amount: '100', hubspot_deal_id: s.multiSame.deal });
  fake.associate(P.quote, s.multiSameOther, P.deal, s.multiSame.deal, 99);
  // A deal with no quote is not looked at.
  s.alone = fake.addRecord(P.deal, { amount: '100' });
  return s;
}

const HELD = (s) => ({ [s.different.deal]: 'different_value', [s.zero.deal]: 'different_value', [s.text.deal]: 'not_a_number', [s.multi.deal]: 'multiple_quotes' });

test('deal quote number: the shipped mapping writes the Epicor Quote quote_number onto the Deal quote_num, and nothing else', () => {
  const mapping = loadMapping(SHIPPED_MAPPING_FILE);
  assert.deepEqual(mappingProblems(mapping), []);
  const { notes, reasons, ...cfg } = mapping.dealQuoteNumber;
  assert.deepEqual(cfg, { enabled: true, header: 'quoteHeader', deal: 'deal', numbersOnly: true });
  // Each way a deal is held has a Link Health reason, and each of them is a decision.
  assert.deepEqual(reasons, { multiple_quotes: 'deal_has_multiple_quotes', different_value: 'deal_quote_number_differs', not_a_number: 'quote_number_not_numeric' });
  for (const code of Object.values(reasons)) assert.equal(mapping.linkHealth.reasons[code].bucket, 'needs_decision', code);
  assert.equal(mapping.objects.quoteHeader.properties.quoteNumber, 'quote_number');
  // The number property "Quote Num", not the text property "Quote Number", which is blank on every deal.
  assert.equal(mapping.objects.deal.properties.quoteNumber, 'quote_num');
  assert.ok(!Object.values(mapping.objects.deal.properties).includes('quote_number'));
  const catalog = reviewCatalog(mapping);
  assert.equal(catalog.dealQuoteNumber.quoteProperty, 'quote_number');
  assert.equal(catalog.dealQuoteNumber.dealProperty, 'quote_num');

  // Off unless the mapping turns it on, and checked when it is on.
  assert.equal(normalizeMapping({}).dealQuoteNumber.enabled, false);
  const raw = () => JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
  const withoutDealProperty = raw();
  delete withoutDealProperty.objects.deal.properties.quoteNumber;
  withoutDealProperty.rules = withoutDealProperty.rules.filter((r) => r.id !== 'header_to_deal_by_quote_number');
  assert.match(mappingProblems(normalizeMapping(withoutDealProperty)).join('\n'), /dealQuoteNumber: objects\.deal\.properties\.quoteNumber is not defined/);
  const badFlag = raw();
  badFlag.dealQuoteNumber.numbersOnly = 'yes';
  assert.match(mappingProblems(normalizeMapping(badFlag)).join('\n'), /dealQuoteNumber\.numbersOnly must be true or false/);
  const reserved = raw();
  reserved.rules[0].id = 'deal_quote_number';
  assert.match(mappingProblems(normalizeMapping(reserved)).join('\n'), /deal_quote_number/);

  assert.equal(sameQuoteNumber('9006', '9006.0'), true);
  assert.equal(sameQuoteNumber(' q-1 ', 'Q-1'), true);
  assert.equal(sameQuoteNumber('9006', '9007'), false);
  assert.equal(sameQuoteNumber('0', ''), false);
});

test('deal quote number: written when the deal has exactly one Epicor Quote and quote_num is blank, for new and for existing associations; held for more than one quote or a different value; never overwritten', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const s = seed(fake);
  fake.advance(10);
  const expectedWrites = [
    [s.fresh.deal, { quote_num: '9001' }], [s.linked.deal, { quote_num: '9002' }], [s.hand.deal, { quote_num: '9003' }], [s.emptyText.deal, { quote_num: '9004' }],
  ];

  // ---- dry run: nothing is sent, and the report says what a live run would write ----
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(dry.status, 'ok');
  assert.equal(fake.writes.length, 0);
  let q = dry.dealQuoteNumber;
  assert.deepEqual([q.dealProperty, q.quoteProperty, q.dealLabel, q.quoteLabel], ['quote_num', 'quote_number', 'Deal', 'Epicor Quote']);
  assert.deepEqual([q.dealsWithQuote, q.inSync, q.planned, q.written, q.heldCount, q.failed, q.notAttempted], [13, 3, 4, 0, 4, 0, 0]);
  assert.deepEqual(q.heldByReason, { multiple_quotes: 1, different_value: 2, not_a_number: 1 });
  assert.deepEqual(q.skipped, { quote_number_blank: 2, deal_not_found: 0, no_quote: 0 });
  assert.deepEqual(sorted(q.changes.map((c) => [c.dealId, { quote_num: c.quoteNumber }])), sorted(expectedWrites));
  for (const deal of [s.fresh, s.linked, s.hand, s.emptyText]) assert.ok([undefined, '', null].includes(quoteNum(fake, deal.deal)));
  // A dry run records nothing: no audit rows, no review list, staging copy as read.
  assert.equal(await h.count('deal_quote_number_writes'), 0);
  assert.deepEqual(await h.review(DEAL_QUOTE_NUMBER_LIST), {});
  assert.ok(summaryLines(dry).includes('Deal quote numbers (quote_num): 4 would be written, already there 3, held for review 4, failed 0'));
  let markdown = renderRunMarkdown(dry);
  assert.match(markdown, /## Deal quote numbers/);
  assert.match(markdown, /\| Deal records with an Epicor Quote \| Already carry the quote number \| Would be written \| Held for review \| Failed \|\n\| --- \| --- \| --- \| --- \| --- \|\n\| 13 \| 3 \| 4 \| 4 \| 0 \|/);
  let csv = fs.readFileSync(writeRunReport(h.outputDir, dry).dealQuoteNumbers, 'utf8').trim().split('\n');
  assert.equal(csv[0], 'deal_id,quote_id,quote_number,deal_value_before,result,detail');
  assert.ok(csv.includes(`${s.linked.deal},${s.linked.quote},9002,,planned,`));
  assert.ok(csv.includes(`${s.fresh.deal},${s.fresh.quote},9001,,planned,`));
  assert.equal(csv.length, 1 + 4 + 4);

  // ---- live run ----
  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  q = live.dealQuoteNumber;
  assert.deepEqual([q.dealsWithQuote, q.inSync, q.planned, q.written, q.heldCount, q.failed], [13, 3, 0, 4, 4, 0]);
  // One association was added (the quote that named its deal); the quote number went onto that deal in the same run.
  assert.equal(h.rule(live, 'header_to_deal').created, 1);
  assert.deepEqual(fake.associated(P.quote, s.fresh.quote, P.deal), [s.fresh.deal]);
  // Exactly these deals were written, with quote_num and nothing else. quote_number is not a property the service writes on a deal.
  assert.deepEqual(written(fake), sorted(expectedWrites));
  assert.ok(updates(fake).every((w) => w.type === P.deal || w.type === '0-3'));
  assert.ok(fake.writes.every((w) => w.kind === 'associate' || w.kind === 'update'));
  for (const [dealId, properties] of expectedWrites) {
    assert.equal(quoteNum(fake, dealId), properties.quote_num);
    assert.equal(fake.record(P.deal, dealId).properties.quote_number, undefined);
    assert.equal(fake.record(P.deal, dealId).properties.amount, '100');
  }
  // Never overwritten: a deal that carried a value carries the same value.
  assert.equal(quoteNum(fake, s.different.deal), '7777');
  assert.equal(quoteNum(fake, s.zero.deal), '0');
  assert.equal(quoteNum(fake, s.same.deal), '9005');
  assert.equal(quoteNum(fake, s.sameAsNumber.deal), '9006.0');
  assert.equal(quoteNum(fake, s.multiSame.deal), '9012');
  // Not written: more than one quote, a quote number that is not a number, a quote without a number, a deal without a quote.
  for (const dealId of [s.multi.deal, s.text.deal, s.blankQuote.deal, s.zeroQuote.deal, s.alone]) assert.ok([undefined, ''].includes(quoteNum(fake, dealId)), dealId);

  // Held for review, each with its reason.
  assert.deepEqual(Object.fromEntries(q.held.map((x) => [x.dealId, x.reason])), HELD(s));
  assert.deepEqual(await h.review(DEAL_QUOTE_NUMBER_LIST), HELD(s));
  const { rows: items } = await h.db.query('SELECT hubspot_id, match_key, detail, context FROM review_items WHERE rule_id = $1 AND resolved_at IS NULL', [DEAL_QUOTE_NUMBER_LIST]);
  const item = (id) => items.find((row) => row.hubspot_id === id);
  assert.equal(item(s.multi.deal).detail, 'The Deal has 2 Epicor Quote records (quote numbers 9010, 9011) and quote_num is blank, so the service does not choose one');
  assert.deepEqual(item(s.multi.deal).context, { quotes: [{ id: s.multi.quote, quoteNumber: '9010' }, { id: s.multiOther, quoteNumber: '9011' }] });
  assert.equal(item(s.different.deal).detail, 'quote_num on the Deal is already 7777, which is not the quote number of its Epicor Quote (9007); it is not overwritten');
  assert.equal(item(s.different.deal).match_key, '7777');
  assert.equal(item(s.zero.deal).detail, 'quote_num on the Deal is already 0, which is not the quote number of its Epicor Quote (9008); it is not overwritten');
  assert.equal(item(s.text.deal).detail, 'The quote number Q-ABC is not a number, and quote_num on the Deal only takes numbers');

  // Every write is on record, so it can be undone from a list.
  const { rows: audit } = await h.db.query('SELECT run_id, deal_id, header_id, property, quote_number FROM deal_quote_number_writes ORDER BY deal_id::bigint');
  assert.deepEqual(audit.map((r) => [r.deal_id, r.header_id, r.property, r.quote_number, r.run_id]), [
    [s.fresh.deal, s.fresh.quote, 'quote_num', '9001', live.runId], [s.linked.deal, s.linked.quote, 'quote_num', '9002', live.runId],
    [s.hand.deal, s.hand.quote, 'quote_num', '9003', live.runId], [s.emptyText.deal, s.emptyText.quote, 'quote_num', '9004', live.runId],
  ].sort((a, b) => Number(a[0]) - Number(b[0])));

  // The run report.
  assert.ok(summaryLines(live).includes('Deal quote numbers (quote_num): 4 written, already there 3, held for review 4, failed 0'));
  markdown = renderRunMarkdown(live);
  assert.match(markdown, /\| Deal records with an Epicor Quote \| Already carry the quote number \| Written \| Held for review \| Failed \|\n\| --- \| --- \| --- \| --- \| --- \|\n\| 13 \| 3 \| 4 \| 4 \| 0 \|/);
  assert.match(markdown, /Held for review, nothing written: 1 with more than one Epicor Quote and no quote number, 2 that already carry a different number, 1 whose quote number is not a number\./);
  assert.match(markdown, /Left alone:\n- quote_number_blank: 2/);
  csv = fs.readFileSync(writeRunReport(h.outputDir, live).dealQuoteNumbers, 'utf8').trim().split('\n');
  assert.ok(csv.includes(`${s.hand.deal},${s.hand.quote},9003,,written,`));
  assert.ok(csv.includes(`${s.multi.deal},${s.multi.quote}; ${s.multiOther},9010; 9011,,held: multiple_quotes,"The Deal has 2 Epicor Quote records (quote numbers 9010, 9011) and quote_num is blank, so the service does not choose one"`));
  assert.ok(csv.includes(`${s.different.deal},${s.different.quote},9007,7777,held: different_value,"quote_num on the Deal is already 7777, which is not the quote number of its Epicor Quote (9007); it is not overwritten"`));
  assert.ok(h.logs.some((l) => l.msg === 'deal quote numbers processed' && l.runId === live.runId && l.written === 4 && l.heldCount === 4 && !('held' in l) && !('changes' in l)));

  // ---- the next runs: nothing more to write, the same deals held, nothing overwritten ----
  for (const mode of ['incremental', 'full']) {
    fake.advance(30);
    const writes = fake.writes.length;
    const next = await executeRun(h.ctx(), { mode });
    assert.equal(next.status, 'ok');
    assert.equal(fake.writes.length, writes, mode);
    const n = next.dealQuoteNumber;
    assert.deepEqual([n.dealsWithQuote, n.inSync, n.written, n.heldCount, n.failed], [13, 7, 0, 4, 0], mode);
    assert.deepEqual(await h.review(DEAL_QUOTE_NUMBER_LIST), HELD(s));
    assert.equal(await h.count('deal_quote_number_writes'), 4);
    // A quote that was only associated by hand now matches its deal by quote number.
    const byNumber = h.rule(next, 'header_to_deal_by_quote_number');
    assert.equal(byNumber.created, 0);
    assert.ok(!byNumber.unresolved.some((u) => u.id === s.hand.quote));
  }
  assert.equal(quoteNum(fake, s.different.deal), '7777');

  // ---- someone settles the held deals in HubSpot; they leave the list ----
  fake.advance(30);
  fake.updateRecord(P.deal, s.different.deal, { quote_num: '' }); // cleared: the service fills it in
  fake.updateRecord(P.deal, s.zero.deal, { quote_num: '9008' }); // typed in by hand
  fake.updateRecord(P.deal, s.multi.deal, { quote_num: '9011' }); // one of the two quotes chosen by hand
  fake.advance(10);
  const settled = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([settled.dealQuoteNumber.written, settled.dealQuoteNumber.heldCount, settled.dealQuoteNumber.inSync], [1, 1, 9]);
  assert.equal(quoteNum(fake, s.different.deal), '9007');
  assert.equal(quoteNum(fake, s.zero.deal), '9008');
  assert.equal(quoteNum(fake, s.multi.deal), '9011');
  assert.deepEqual(await h.review(DEAL_QUOTE_NUMBER_LIST), { [s.text.deal]: 'not_a_number' });
  assert.equal(await h.count('deal_quote_number_writes'), 5);
  // No association was removed at any point.
  assert.ok(fake.writes.every((w) => w.kind !== 'archive'));
  assert.deepEqual(fake.associated(P.deal, s.multi.deal, P.quote).sort(), [s.multi.quote, s.multiOther].sort());
  await h.cleanup();
});

test('deal quote number: the deal and its quotes are read from HubSpot again before a write, so a value typed in since the staging copy was read is not overwritten', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const typed = pair(fake, { number: '9101' });
  const second = pair(fake, { number: '9102' });
  const gone = pair(fake, { number: '9103' });
  const plain = pair(fake, { number: '9104' });
  fake.advance(10);
  await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(fake.writes.length, 0);

  // Changes the staging copy does not have: dated before the last read, so the next read of changes misses them.
  const before = { at: '2026-10-20T00:00:00.000Z' };
  fake.updateRecord(P.deal, typed.deal, { quote_num: '4242' }, before);
  const extra = fake.addRecord(P.quote, { quote_number: '9199', customer_uid: '', amount: '100', hubspot_deal_id: '' }, before);
  fake.associate(P.quote, extra, P.deal, second.deal, 99);
  fake.deleteRecord(P.deal, gone.deal);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  const q = live.dealQuoteNumber;
  assert.deepEqual(written(fake), [[plain.deal, { quote_num: '9104' }]]);
  assert.equal(quoteNum(fake, typed.deal), '4242');
  assert.ok([undefined, ''].includes(quoteNum(fake, second.deal)));
  assert.deepEqual([q.written, q.heldCount, q.skipped.deal_not_found], [1, 2, 1]);
  assert.deepEqual(await h.review(DEAL_QUOTE_NUMBER_LIST), { [typed.deal]: 'different_value', [second.deal]: 'multiple_quotes' });
  await h.cleanup();
});

test('deal quote number: a write HubSpot refuses is reported, not recorded as done, and tried again on the next run', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const a = pair(fake, { number: '9201' });
  const b = pair(fake, { number: '9202' });
  fake.advance(10);
  fake.rejectInputsOnce({ pathIncludes: '/deals/batch/update', predicate: (input) => String(input.id) === b.deal });
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'completed_with_errors');
  assert.deepEqual([run.dealQuoteNumber.written, run.dealQuoteNumber.failed], [1, 1]);
  assert.deepEqual(run.dealQuoteNumber.failures.map((f) => [f.dealId, f.quoteNumber]), [[b.deal, '9202']]);
  assert.equal(quoteNum(fake, a.deal), '9201');
  assert.ok([undefined, ''].includes(quoteNum(fake, b.deal)));
  assert.equal(await h.count('deal_quote_number_writes'), 1);
  assert.match(summaryLines(run).join('\n'), /Deal quote numbers \(quote_num\): 1 written, already there 0, held for review 0, failed 1/);
  const csv = fs.readFileSync(writeRunReport(h.outputDir, run).dealQuoteNumbers, 'utf8');
  assert.match(csv, new RegExp(`\\n${b.deal},${b.quote},9202,,failed,`));

  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(next.status, 'ok');
  assert.deepEqual([next.dealQuoteNumber.written, next.dealQuoteNumber.failed, next.dealQuoteNumber.inSync], [1, 0, 1]);
  assert.equal(quoteNum(fake, b.deal), '9202');
  assert.equal(await h.count('deal_quote_number_writes'), 2);
  await h.cleanup();
});

test('deal quote number: --limit caps the writes; switched off, or without the section, nothing is written', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const pairs = [pair(fake, { number: '9301' }), pair(fake, { number: '9302' }), pair(fake, { number: '9303' })];
  fake.advance(10);

  h.mapping.dealQuoteNumber.enabled = false;
  const off = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(off.dealQuoteNumber, null);
  assert.equal(fake.writes.length, 0);
  assert.doesNotMatch(renderRunMarkdown(off), /Deal quote numbers/);
  assert.ok(!summaryLines(off).some((line) => line.startsWith('Deal quote numbers')));
  assert.equal(writeRunReport(h.outputDir, off).dealQuoteNumbers, undefined);

  h.mapping.dealQuoteNumber.enabled = true;
  fake.advance(30);
  const limited = await executeRun(h.ctx(), { mode: 'incremental', limit: 2 });
  assert.deepEqual([limited.dealQuoteNumber.written, limited.dealQuoteNumber.notAttempted], [2, 1]);
  assert.equal(updates(fake).flatMap((w) => w.inputs).length, 2);
  assert.match(renderRunMarkdown(limited), /1 more Deal record\(s\) need their quote number and were left for a run without --limit\./);
  fake.advance(30);
  const rest = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([rest.dealQuoteNumber.written, rest.dealQuoteNumber.inSync], [1, 2]);
  assert.deepEqual(pairs.map((p) => quoteNum(fake, p.deal)), ['9301', '9302', '9303']);

  // The fixture mapping has no dealQuoteNumber section: the step does not run.
  const plain = await makeHarness();
  assert.equal(plain.mapping.dealQuoteNumber.enabled, false);
  const run = await executeRun(plain.ctx(), { mode: 'incremental' });
  assert.equal(run.dealQuoteNumber, null);
  await plain.cleanup();
  await h.cleanup();
});

test('deal quote number: the held deals are on the Review page with the reason and a CSV download, and the written ones can be downloaded; the pages read the staging database only', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const s = seed(fake);
  fake.advance(10);
  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();

  for (const url of ['/review/deal-quote-numbers', '/review/deal-quote-numbers.csv', '/review/deal-quote-numbers/written.csv']) {
    const signedOut = await a.request('GET', url);
    assert.equal(signedOut.status, 401, url);
    assert.doesNotMatch(signedOut.text, /hubspot\.com|9010/);
  }

  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.dealQuoteNumber.written, 4);
  const requests = fake.requests.length;

  // The overview has a card with the counts and a link to the list.
  let page = await a.request('GET', '/review', { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /<h2>Deal quote numbers<\/h2>/);
  assert.match(page.text, /href="\/review\/deal-quote-numbers"/);

  // The list: one row per held deal, with links to the deal and its quotes and the reason in words.
  page = await a.request('GET', '/review/deal-quote-numbers', { cookie });
  assert.equal(page.status, 200);
  const rows = page.text.split('<tbody>')[1].split('</tbody>')[0].trim().split('\n');
  assert.equal(rows.length, 4);
  const row = (dealId) => rows.find((r) => r.includes(`href="${dealUrl(dealId)}"`));
  assert.ok(row(s.multi.deal).includes(`href="${quoteUrl(s.multi.quote)}"`) && row(s.multi.deal).includes(`href="${quoteUrl(s.multiOther)}"`));
  assert.ok(row(s.multi.deal).includes('The Deal has 2 Epicor Quote records (quote numbers 9010, 9011) and quote_num is blank, so the service does not choose one.'));
  assert.ok(row(s.different.deal).includes('quote_num on the Deal is already 7777, which is not the quote number of its Epicor Quote (9007); it is not overwritten.'));
  assert.ok(row(s.text.deal).includes('The quote number Q-ABC is not a number, and quote_num on the Deal only takes numbers.'));
  assert.match(page.text, /href="\/review\/deal-quote-numbers\.csv"/);
  assert.match(page.text, /href="\/review\/deal-quote-numbers\/written\.csv"/);
  assert.doesNotMatch(page.text, /<script/i);

  // The held deals as CSV.
  let csv = await a.request('GET', '/review/deal-quote-numbers.csv', { cookie });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  let lines = csv.text.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'Deal record ID,Deal link,quote_num now,Reason,Why held,Epicor Quote record IDs,Epicor Quote links,Quote numbers,Held since,Gap reason,Reason code,Bucket,Owner,Action');
  assert.equal(lines.length, 5);
  // Why, who and what to do, for every held deal.
  assert.ok(lines.find((l) => l.startsWith(`${s.different.deal},`)).endsWith(`,Deal carries a different quote number,deal_quote_number_differs,Needs decision,"Industrious, with PatchOps","Deal ${s.different.deal} carries quote_num 7777, which is not the number of its quote (9007). Decide which is right, then correct quote_num on the deal or the association."`));
  assert.ok(lines.find((l) => l.startsWith(`${s.multi.deal},`)).includes(',deal_has_multiple_quotes,Needs decision,'));
  assert.ok(row(s.multi.deal).includes('<td data-label="Reason" class="detail">Deal has more than one quote and no quote number<span class="sub">Needs decision</span></td><td data-label="Owner">Industrious, with PatchOps</td>'));
  assert.ok(lines.some((l) => l.startsWith(`${s.different.deal},${dealUrl(s.different.deal)},7777,`) && l.includes(`,${s.different.quote},${quoteUrl(s.different.quote)},9007,`)));
  assert.ok(lines.some((l) => l.startsWith(`${s.multi.deal},${dealUrl(s.multi.deal)},,`) && l.includes('9010; 9011')));

  // The deals written, as CSV: what was written, where, by which run.
  csv = await a.request('GET', '/review/deal-quote-numbers/written.csv', { cookie });
  assert.equal(csv.status, 200);
  lines = csv.text.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'Deal record ID,Deal link,Property written,Quote number written,Epicor Quote record ID,Epicor Quote link,Written at,Run ID');
  assert.equal(lines.length, 5);
  assert.ok(lines.includes(`${s.linked.deal},${dealUrl(s.linked.deal)},quote_num,9002,${s.linked.quote},${quoteUrl(s.linked.quote)},2026-11-01T00:10:00.000Z,${live.runId}`));

  // The dashboard's last run card says what was done.
  page = await a.request('GET', '/', { cookie });
  assert.ok(page.text.includes('Deal quote numbers (<code>quote_num</code>): 4 written, 3 already there, 4 held for review, 0 failed.'));

  assert.equal(fake.requests.length, requests, 'no page asked HubSpot for anything');
  assert.equal(fake.writes.filter((w) => w.kind === 'update').flatMap((w) => w.inputs).length, 4);

  // With the step off, the pages are not there.
  const off = await makePortalHarness({ mutateMapping: (m) => { m.dealQuoteNumber.enabled = false; } });
  const b = await startAdmin(off, { mapping: off.mapping });
  const session = await b.login();
  assert.equal((await b.request('GET', '/review/deal-quote-numbers', { cookie: session.cookie })).status, 404);
  assert.doesNotMatch((await b.request('GET', '/review', { cookie: session.cookie })).text, /Deal quote numbers/);
  await b.close();
  await off.cleanup();
  await a.close();
  await h.cleanup();
});
