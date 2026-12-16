import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { loadSettings } from '../src/config.js';
import { executeRun } from '../src/engine/run.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { makePortalHarness, P } from './helpers.js';

// Deal amount true-up (Zach's decision of 2026-12-15): the Epicor Quote
// amount is the source of truth for the amount of the deal the quote is on.
// Closed deals are included, the size of the change does not matter, and the
// quote does not have to have gained lines. A quote amount of 0 is held
// (Zach's decision of 2026-12-16): a deal amount is never set to 0. These
// tests run the shipped mapping against a fake account laid out like the
// Industrious portal.

const switchedOn = { ruleModes: { dealAmount: 'apply' } };
const amountWrites = (fake) => fake.writes.filter((w) => w.kind === 'update' && w.inputs.some((input) => 'amount' in input.properties));
const amountOf = (fake, deal) => fake.record(P.deal, deal).properties.amount;
const changes = async (h) => (await h.db.query('SELECT deal_id, header_id, quote_number, amount_before, amount_after, deal_closed FROM deal_amount_changes ORDER BY id')).rows;

function seed(fake) {
  fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  const quote = (number, amount, deal) => {
    const id = fake.addRecord(P.quote, { quote_number: number, customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: deal, amount });
    fake.associate(P.quote, id, P.deal, deal, 99);
    return id;
  };
  const pair = (number, quoteAmount, dealAmount, dealProperties = {}) => {
    const deal = fake.addRecord(P.deal, { amount: dealAmount, quote_num: number, ...dealProperties });
    return { deal, quote: quote(number, quoteAmount, deal) };
  };
  const f = {
    open: pair('4001', '1000', '900'),
    closed: pair('4002', '500', '800', { hs_is_closed: 'true' }),
    // Held: the quote amount is 0 and the deal carries another amount.
    toZero: pair('4003', '0', '5000'),
    inSync: pair('4004', '100.00', '100'),
    noQuoteAmount: pair('4005', '', '250'),
    twoQuotes: pair('4006', '300', '700'),
    twoDeals: pair('4008', '60', '10'),
    // A large swing, which the earlier rule would have held.
    swing: pair('4009', '250000', '12'),
    // Quote and deal both 0: in sync, nothing to hold.
    zeroBoth: pair('4010', '0', '0'),
  };
  f.twoQuotes.second = quote('4007', '400', f.twoQuotes.deal);
  f.twoDeals.second = fake.addRecord(P.deal, { amount: '20' });
  fake.associate(P.quote, f.twoDeals.quote, P.deal, f.twoDeals.second, 99);
  return f;
}

test('deal amounts: as shipped a live run changes no amount; it reports the deals that differ, open against closed with the dollar change, and holds deals with more than one quote and deals whose quote amount is 0', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const f = seed(fake);
  fake.advance(10);

  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  assert.equal(run.dryRun, false);
  assert.deepEqual(amountWrites(fake), []);
  assert.equal(await h.count('deal_amount_changes'), 0);
  assert.deepEqual([amountOf(fake, f.open.deal), amountOf(fake, f.closed.deal), amountOf(fake, f.toZero.deal)], ['900', '800', '5000']);

  const d = run.dealAmount;
  assert.equal(d.mode, 'report');
  assert.deepEqual([d.dealsWithQuote, d.inSync, d.differs, d.proposed, d.updated], [10, 2, 3, 3, 0]);
  assert.deepEqual(d.open, { count: 2, up: 2, upTotal: 250088, down: 0, downTotal: 0, net: 250088 });
  assert.deepEqual(d.closed, { count: 1, up: 0, upTotal: 0, down: 1, downTotal: -300, net: -300 });
  assert.deepEqual(d.all, { count: 3, up: 2, upTotal: 250088, down: 1, downTotal: -300, net: 249788 });
  // Held with a reason, and counted: there is no one amount to take, or the quote amount is 0.
  assert.equal(d.heldCount, 4);
  assert.deepEqual(d.heldByReason, { multiple_quotes: 1, multiple_deals: 2, quote_amount_zero: 1 });
  assert.deepEqual(d.held.map((row) => [row.dealId, row.result]).sort(), [[f.twoQuotes.deal, 'multiple_quotes'], [f.twoDeals.deal, 'multiple_deals'], [f.twoDeals.second, 'multiple_deals'], [f.toZero.deal, 'quote_amount_zero']].sort());
  assert.equal(d.skipped.quote_amount_blank, 1);
  // The deal whose quote amount is 0 is not among the deals that would be set, and not in the dollar totals.
  assert.deepEqual(d.changes, [
    { dealId: f.open.deal, headerId: f.open.quote, quoteNumber: '4001', from: '900', to: '1000', dealClosed: false },
    { dealId: f.closed.deal, headerId: f.closed.quote, quoteNumber: '4002', from: '800', to: '500', dealClosed: true },
    { dealId: f.swing.deal, headerId: f.swing.quote, quoteNumber: '4009', from: '12', to: '250000', dealClosed: false },
  ]);

  const text = summaryLines(run).join('\n');
  assert.match(text, /Deal amounts \(report only, nothing is written\): 10 deals have a quote; 2 carry the quote amount, 3 differ: 3 would be set to the quote amount\. Open deals 2 \(2 up \+250,088\.00, 0 down 0\.00, net \+250,088\.00\); closed deals 1 \(0 up 0\.00, 1 down -300\.00, net -300\.00\); total change \+249,788\.00\. Held, not changed: 1 with more than one quote, 2 whose quote is on more than one deal, 1 whose quote amount is 0\. 1 left alone because the quote has no amount\./);
  assert.doesNotMatch(text, /sample/i);
  const markdown = renderRunMarkdown(run);
  assert.match(markdown, /## Deal amounts \(Item B3\): report only, nothing is written/);
  assert.match(markdown, /\| Open deals \| 2 \| 2 \| 250088 \| 0 \| 0 \| 250088 \|/);
  assert.match(markdown, /\| Closed deals \| 1 \| 0 \| 0 \| 1 \| -300 \| -300 \|/);
  assert.match(markdown, /\| All \| 3 \| 2 \| 250088 \| 1 \| -300 \| 249788 \|/);
  assert.match(markdown, /\| Held: quote amount is 0 \|/);
  assert.match(markdown, /Held, not changed: 1 Deal record\(s\) with more than one Epicor Quote and 2 whose Epicor Quote is on more than one Deal, because there is no one amount to take; and 1 whose Epicor Quote amount is 0 while the Deal carries another amount/);
  const files = writeRunReport(h.outputDir, run);
  const csv = fs.readFileSync(files.dealChanges, 'utf8').trim().split('\n');
  assert.equal(csv[0], 'deal_id,quote_id,quote_number,deal_state,amount_before,amount_after,change,mode,result,detail');
  assert.ok(csv.includes(`${f.closed.deal},${f.closed.quote},4002,closed,800,500,-300,report,proposed,`), csv.join('\n'));
  assert.ok(csv.some((row) => row.startsWith(`${f.twoQuotes.deal},`) && row.includes('held: multiple_quotes')), csv.join('\n'));
  assert.ok(csv.includes(`${f.toZero.deal},${f.toZero.quote},4003,open,5000,0,-5000,report,held: quote_amount_zero,`), csv.join('\n'));

  // The Review list of a live run: what would be set, and what is held, each with its reason.
  const list = (await h.db.query(`SELECT hubspot_id, status, reason FROM review_items WHERE rule_id = 'deal_amount' AND resolved_at IS NULL`)).rows;
  assert.deepEqual(Object.fromEntries(list.map((row) => [row.hubspot_id, `${row.status}/${row.reason}`])), {
    [f.open.deal]: 'proposed/deal_amount_differs',
    [f.closed.deal]: 'proposed/deal_amount_differs',
    [f.swing.deal]: 'proposed/deal_amount_differs',
    [f.toZero.deal]: 'quote_amount_zero/deal_amount_quote_zero',
    [f.twoQuotes.deal]: 'multiple_quotes/deal_amount_multiple_quotes',
    [f.twoDeals.deal]: 'multiple_deals/deal_amount_multiple_deals',
    [f.twoDeals.second]: 'multiple_deals/deal_amount_multiple_deals',
  });
  await h.cleanup();
});

test('deal amounts: switched on, a live run sets every differing deal to its quote amount, closed deals and large swings included, never to 0, and logs the amount before and after', async () => {
  const h = await makePortalHarness({ settings: switchedOn });
  const { fake } = h;
  const f = seed(fake);
  fake.advance(10);

  // A dry run changes nothing and says what a live run would do.
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual([dry.dealAmount.mode, dry.dealAmount.planned, dry.dealAmount.updated], ['apply', 3, 0]);
  assert.deepEqual(fake.writes, []);
  assert.equal(await h.count('deal_amount_changes'), 0);
  assert.match(summaryLines(dry).join('\n'), /Deal amounts \(switched on, and this was a dry run, so nothing was written\): .* 3 would be set to the quote amount/);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  assert.deepEqual([live.dealAmount.updated, live.dealAmount.logged, live.dealAmount.failed, live.dealAmount.heldCount], [3, 3, 0, 4]);
  assert.deepEqual([amountOf(fake, f.open.deal), amountOf(fake, f.closed.deal), amountOf(fake, f.swing.deal)], ['1000', '500', '250000']);
  // Amount is the only property written, and only on the three deals.
  assert.deepEqual(amountWrites(fake).flatMap((w) => w.inputs), [
    { id: f.open.deal, properties: { amount: '1000' } },
    { id: f.closed.deal, properties: { amount: '500' } },
    { id: f.swing.deal, properties: { amount: '250000' } },
  ]);
  // Left alone: in sync, a quote without an amount, and the held deals. The deal whose quote amount is 0 keeps its amount.
  assert.deepEqual([amountOf(fake, f.inSync.deal), amountOf(fake, f.noQuoteAmount.deal), amountOf(fake, f.twoQuotes.deal), amountOf(fake, f.twoDeals.deal), amountOf(fake, f.twoDeals.second), amountOf(fake, f.toZero.deal), amountOf(fake, f.zeroBoth.deal)], ['100', '250', '700', '10', '20', '5000', '0']);

  // The log holds what is needed to put every amount back.
  assert.deepEqual(await changes(h), [
    { deal_id: f.open.deal, header_id: f.open.quote, quote_number: '4001', amount_before: '900', amount_after: '1000', deal_closed: false },
    { deal_id: f.closed.deal, header_id: f.closed.quote, quote_number: '4002', amount_before: '800', amount_after: '500', deal_closed: true },
    { deal_id: f.swing.deal, header_id: f.swing.quote, quote_number: '4009', amount_before: '12', amount_after: '250000', deal_closed: false },
  ]);
  // What the database holds for the run is read back and written to the service log, one line per change.
  assert.deepEqual(h.logs.filter((line) => line.msg === 'deal amount change logged').map((line) => [line.runId, line.dealId, line.amountBefore, line.amountAfter, line.dealWas]), [
    [live.runId, f.open.deal, '900', '1000', 'open'],
    [live.runId, f.closed.deal, '800', '500', 'closed'],
    [live.runId, f.swing.deal, '12', '250000', 'open'],
  ]);
  assert.match(summaryLines(live).join('\n'), /Deal amounts \(switched on\): 10 deals have a quote; 2 carry the quote amount, 3 differ: 3 set to the quote amount\./);
  assert.match(renderRunMarkdown(live), /\| Set to the quote amount \| Logged in the database \|/);
  const csv = fs.readFileSync(writeRunReport(h.outputDir, live).dealChanges, 'utf8').trim().split('\n');
  assert.ok(csv.includes(`${f.swing.deal},${f.swing.quote},4009,open,12,250000,249988,apply,updated,`), csv.join('\n'));
  assert.ok(csv.includes(`${f.toZero.deal},${f.toZero.quote},4003,open,5000,0,-5000,apply,held: quote_amount_zero,`), csv.join('\n'));

  // The next run finds the three in sync and changes nothing; a requote, with no new line, is followed straight away.
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([next.dealAmount.inSync, next.dealAmount.differs, next.dealAmount.updated, next.dealAmount.heldByReason.quote_amount_zero], [5, 0, 0, 1]);
  fake.advance(30);
  fake.updateRecord(P.quote, f.closed.quote, { amount: '650.25' });
  fake.advance(10);
  const requote = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(requote.dealAmount.updated, 1);
  assert.equal(amountOf(fake, f.closed.deal), '650.25');
  assert.equal(await h.count('deal_amount_changes'), 4);

  // A quote that goes to 0 after its deal was set is held from then on; the deal keeps the amount it has.
  fake.advance(30);
  fake.updateRecord(P.quote, f.open.quote, { amount: '0' });
  fake.advance(10);
  const zeroed = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([zeroed.dealAmount.updated, zeroed.dealAmount.heldByReason.quote_amount_zero, amountOf(fake, f.open.deal)], [0, 2, '1000']);
  await h.cleanup();
});

test('deal amounts: a sample narrows a switched-on rule to the deals it names; the others are reported and not changed until the sample is removed', async () => {
  const h = await makePortalHarness({ settings: switchedOn });
  const { fake } = h;
  const f = seed(fake);
  // The sample names one deal that differs, one that is held and one that is in sync.
  h.settings.onlyIds = { dealAmount: [f.closed.deal, f.toZero.deal, f.inSync.deal] };
  fake.advance(10);

  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual([dry.dealAmount.sample, dry.dealAmount.planned, dry.dealAmount.outsideSample, dry.dealAmount.updated], [3, 1, 2, 0]);
  assert.deepEqual(fake.writes, []);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  const d = live.dealAmount;
  assert.deepEqual([d.mode, d.sample, d.differs, d.updated, d.logged, d.outsideSample, d.proposed, d.failed], ['apply', 3, 3, 1, 1, 2, 2, 0]);
  // Only the named deal that differs is changed. A named deal that is held stays held.
  assert.deepEqual(amountWrites(fake).flatMap((w) => w.inputs), [{ id: f.closed.deal, properties: { amount: '500' } }]);
  assert.deepEqual([amountOf(fake, f.open.deal), amountOf(fake, f.closed.deal), amountOf(fake, f.swing.deal), amountOf(fake, f.toZero.deal)], ['900', '500', '12', '5000']);
  assert.deepEqual(await changes(h), [
    { deal_id: f.closed.deal, header_id: f.closed.quote, quote_number: '4002', amount_before: '800', amount_after: '500', deal_closed: true },
  ]);
  const text = summaryLines(live).join('\n');
  assert.match(text, /3 differ: 1 set to the quote amount, 2 more would be set\./);
  assert.match(text, /A sample is in force \(DEAL_AMOUNT_ONLY_DEAL_IDS\): only the 3 deals it names can be changed, and the others are only reported\./);
  assert.match(renderRunMarkdown(live), /A sample is in force \(DEAL_AMOUNT_ONLY_DEAL_IDS names 3 deal\(s\)\): only those can be changed\. The other 2 that differ are reported and not changed until the variable is removed\./);
  const csv = fs.readFileSync(writeRunReport(h.outputDir, live).dealChanges, 'utf8').trim().split('\n');
  assert.ok(csv.includes(`${f.closed.deal},${f.closed.quote},4002,closed,800,500,-300,apply,updated,`), csv.join('\n'));
  assert.ok(csv.includes(`${f.open.deal},${f.open.quote},4001,open,900,1000,100,apply,proposed,outside the sample (DEAL_AMOUNT_ONLY_DEAL_IDS)`), csv.join('\n'));
  // The Review list still shows the others as waiting to be set.
  const list = (await h.db.query(`SELECT hubspot_id, status FROM review_items WHERE rule_id = 'deal_amount' AND resolved_at IS NULL AND status = 'proposed'`)).rows;
  assert.deepEqual(list.map((row) => row.hubspot_id).sort(), [f.open.deal, f.swing.deal].sort());

  // The sample stays in force run after run: nothing more is changed.
  fake.advance(30);
  const again = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([again.dealAmount.updated, again.dealAmount.outsideSample], [0, 2]);
  assert.equal(await h.count('deal_amount_changes'), 1);

  // With the sample removed the rest follow.
  h.settings.onlyIds = { dealAmount: null };
  fake.advance(30);
  const rest = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([rest.dealAmount.sample, rest.dealAmount.updated, rest.dealAmount.logged, rest.dealAmount.outsideSample], [null, 2, 2, 0]);
  assert.deepEqual([amountOf(fake, f.open.deal), amountOf(fake, f.swing.deal), amountOf(fake, f.toZero.deal)], ['1000', '250000', '5000']);
  await h.cleanup();
});

test('deal amounts: the sample variable is a list of record IDs; anything else stops the service from starting', () => {
  assert.equal(loadSettings({}).onlyIds.dealAmount, null);
  assert.equal(loadSettings({ DEAL_AMOUNT_ONLY_DEAL_IDS: '  ' }).onlyIds.dealAmount, null);
  assert.deepEqual(loadSettings({ DEAL_AMOUNT_ONLY_DEAL_IDS: '101, 202;303\n404 101' }).onlyIds.dealAmount, ['101', '202', '303', '404']);
  assert.deepEqual(loadSettings({ ORPHAN_LINE_ARCHIVE_ONLY_IDS: '5,6', ORPHAN_TASK_ARCHIVE_ONLY_IDS: '7' }).onlyIds, { orphanLines: ['5', '6'], orphanTasks: ['7'], dealAmount: null, partsDeal: null });
  assert.throws(() => loadSettings({ DEAL_AMOUNT_ONLY_DEAL_IDS: '101, ten' }), /DEAL_AMOUNT_ONLY_DEAL_IDS must be a list of HubSpot record IDs/);
  assert.throws(() => loadSettings({ ORPHAN_LINE_ARCHIVE_ONLY_IDS: 'all' }), /ORPHAN_LINE_ARCHIVE_ONLY_IDS must be a list of HubSpot record IDs/);
});

test('deal amounts: HubSpot is read again before a deal is changed; a refused change is reported and not logged; the mode can be switched off', async () => {
  const h = await makePortalHarness({ settings: switchedOn });
  const { fake } = h;
  const f = seed(fake);
  fake.advance(10);
  await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });

  // Since the staging copy was made: one deal was set by hand (without the change reaching the next read), and another gained a second quote.
  const stale = { at: fake.clock - 3_600_000 };
  fake.updateRecord(P.deal, f.open.deal, { amount: '1000' }, stale);
  const extra = fake.addRecord(P.quote, { quote_number: '4099', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: '', amount: '1' }, stale);
  fake.associate(P.quote, extra, P.deal, f.closed.deal, 99);
  // And HubSpot refuses the third change.
  fake.rejectInputsOnce({ pathIncludes: '/deals/batch/update', predicate: (input) => input.id === f.swing.deal });

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  // A refused write is an error of the run, so it raises the alert like any other failed write.
  assert.equal(live.status, 'completed_with_errors');
  assert.deepEqual([live.dealAmount.updated, live.dealAmount.noLongerDiffers, live.dealAmount.failed], [0, 2, 1]);
  assert.deepEqual([amountOf(fake, f.open.deal), amountOf(fake, f.closed.deal), amountOf(fake, f.swing.deal), amountOf(fake, f.toZero.deal)], ['1000', '800', '12', '5000']);
  assert.equal(await h.count('deal_amount_changes'), 0);
  assert.equal(live.dealAmount.failures[0].dealId, f.swing.deal);
  assert.match(summaryLines(live).join('\n'), /0 set to the quote amount, 1 failed, 2 no longer differed when read again\./);
  await h.cleanup();

  const off = await makePortalHarness({ settings: { ruleModes: { dealAmount: 'off' } } });
  const g = seed(off.fake);
  off.fake.advance(10);
  const none = await executeRun(off.ctx(), { mode: 'incremental' });
  assert.equal(none.dealAmount ?? null, null);
  assert.equal(amountOf(off.fake, g.open.deal), '900');
  await off.cleanup();
});
