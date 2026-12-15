import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { executeRun } from '../src/engine/run.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { makePortalHarness, P } from './helpers.js';

// Deal amount true-up (Zach's decision of 2026-12-15): the Epicor Quote
// amount is the source of truth for the amount of the deal the quote is on.
// Closed deals are included, the size of the change does not matter, and the
// quote does not have to have gained lines. These tests run the shipped
// mapping against a fake account laid out like the Industrious portal.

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
    // A change the earlier rule would have held: the quote went to 0.
    toZero: pair('4003', '0', '5000'),
    inSync: pair('4004', '100.00', '100'),
    noQuoteAmount: pair('4005', '', '250'),
    twoQuotes: pair('4006', '300', '700'),
    twoDeals: pair('4008', '60', '10'),
  };
  f.twoQuotes.second = quote('4007', '400', f.twoQuotes.deal);
  f.twoDeals.second = fake.addRecord(P.deal, { amount: '20' });
  fake.associate(P.quote, f.twoDeals.quote, P.deal, f.twoDeals.second, 99);
  return f;
}

test('deal amounts: as shipped a live run changes no amount; it reports the deals that differ, open against closed with the dollar change, and holds deals with more than one quote', async () => {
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
  assert.deepEqual([d.dealsWithQuote, d.inSync, d.differs, d.proposed, d.updated, d.toZero], [8, 1, 3, 3, 0, 1]);
  assert.deepEqual(d.open, { count: 2, up: 1, upTotal: 100, down: 1, downTotal: -5000, net: -4900 });
  assert.deepEqual(d.closed, { count: 1, up: 0, upTotal: 0, down: 1, downTotal: -300, net: -300 });
  assert.deepEqual(d.all, { count: 3, up: 1, upTotal: 100, down: 2, downTotal: -5300, net: -5200 });
  // Held with a reason, and counted: there is no one amount to take.
  assert.equal(d.heldCount, 3);
  assert.deepEqual(d.heldByReason, { multiple_quotes: 1, multiple_deals: 2 });
  assert.deepEqual(d.held.map((row) => [row.dealId, row.result]).sort(), [[f.twoQuotes.deal, 'multiple_quotes'], [f.twoDeals.deal, 'multiple_deals'], [f.twoDeals.second, 'multiple_deals']].sort());
  assert.equal(d.skipped.quote_amount_blank, 1);
  assert.deepEqual(d.changes, [
    { dealId: f.open.deal, headerId: f.open.quote, quoteNumber: '4001', from: '900', to: '1000', dealClosed: false },
    { dealId: f.closed.deal, headerId: f.closed.quote, quoteNumber: '4002', from: '800', to: '500', dealClosed: true },
    { dealId: f.toZero.deal, headerId: f.toZero.quote, quoteNumber: '4003', from: '5000', to: '0', dealClosed: false },
  ]);

  const text = summaryLines(run).join('\n');
  assert.match(text, /Deal amounts \(report only, nothing is written\): 8 deals have a quote; 1 carry the quote amount, 3 differ: 3 would be set to the quote amount\. Open deals 2 \(1 up \+100\.00, 1 down -5,000\.00, net -4,900\.00\); closed deals 1 \(0 up 0\.00, 1 down -300\.00, net -300\.00\); total change -5,200\.00\. 1 of them have a quote amount of 0\. Held, not changed: 1 with more than one quote, 2 whose quote is on more than one deal\. 1 left alone because the quote has no amount\./);
  const markdown = renderRunMarkdown(run);
  assert.match(markdown, /## Deal amounts \(Item B3\): report only, nothing is written/);
  assert.match(markdown, /\| Open deals \| 2 \| 1 \| 100 \| 1 \| -5000 \| -4900 \|/);
  assert.match(markdown, /\| Closed deals \| 1 \| 0 \| 0 \| 1 \| -300 \| -300 \|/);
  assert.match(markdown, /\| All \| 3 \| 1 \| 100 \| 2 \| -5300 \| -5200 \|/);
  assert.match(markdown, /Held, not changed, because there is no one amount to take: 1 Deal record\(s\) with more than one Epicor Quote, and 2 whose Epicor Quote is on more than one Deal\./);
  const files = writeRunReport(h.outputDir, run);
  const csv = fs.readFileSync(files.dealChanges, 'utf8').trim().split('\n');
  assert.equal(csv[0], 'deal_id,quote_id,quote_number,deal_state,amount_before,amount_after,change,mode,result,detail');
  assert.ok(csv.includes(`${f.closed.deal},${f.closed.quote},4002,closed,800,500,-300,report,proposed,`), csv.join('\n'));
  assert.ok(csv.some((row) => row.startsWith(`${f.twoQuotes.deal},`) && row.includes('held: multiple_quotes')), csv.join('\n'));

  // The Review list of a live run: what would be set, and what is held, each with its reason.
  const list = (await h.db.query(`SELECT hubspot_id, status, reason FROM review_items WHERE rule_id = 'deal_amount' AND resolved_at IS NULL`)).rows;
  assert.deepEqual(Object.fromEntries(list.map((row) => [row.hubspot_id, `${row.status}/${row.reason}`])), {
    [f.open.deal]: 'proposed/deal_amount_differs',
    [f.closed.deal]: 'proposed/deal_amount_differs',
    [f.toZero.deal]: 'proposed/deal_amount_differs',
    [f.twoQuotes.deal]: 'multiple_quotes/deal_amount_multiple_quotes',
    [f.twoDeals.deal]: 'multiple_deals/deal_amount_multiple_deals',
    [f.twoDeals.second]: 'multiple_deals/deal_amount_multiple_deals',
  });
  await h.cleanup();
});

test('deal amounts: switched on, a live run sets every differing deal to its quote amount, closed deals and large swings included, and logs the amount before and after', async () => {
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
  assert.deepEqual([live.dealAmount.updated, live.dealAmount.failed, live.dealAmount.heldCount], [3, 0, 3]);
  assert.deepEqual([amountOf(fake, f.open.deal), amountOf(fake, f.closed.deal), amountOf(fake, f.toZero.deal)], ['1000', '500', '0']);
  // Amount is the only property written, and only on the three deals.
  assert.deepEqual(amountWrites(fake).flatMap((w) => w.inputs), [
    { id: f.open.deal, properties: { amount: '1000' } },
    { id: f.closed.deal, properties: { amount: '500' } },
    { id: f.toZero.deal, properties: { amount: '0' } },
  ]);
  // Left alone: in sync, a quote without an amount, and the held deals.
  assert.deepEqual([amountOf(fake, f.inSync.deal), amountOf(fake, f.noQuoteAmount.deal), amountOf(fake, f.twoQuotes.deal), amountOf(fake, f.twoDeals.deal), amountOf(fake, f.twoDeals.second)], ['100', '250', '700', '10', '20']);

  // The log holds what is needed to put every amount back.
  assert.deepEqual(await changes(h), [
    { deal_id: f.open.deal, header_id: f.open.quote, quote_number: '4001', amount_before: '900', amount_after: '1000', deal_closed: false },
    { deal_id: f.closed.deal, header_id: f.closed.quote, quote_number: '4002', amount_before: '800', amount_after: '500', deal_closed: true },
    { deal_id: f.toZero.deal, header_id: f.toZero.quote, quote_number: '4003', amount_before: '5000', amount_after: '0', deal_closed: false },
  ]);
  assert.match(summaryLines(live).join('\n'), /Deal amounts \(switched on\): 8 deals have a quote; 1 carry the quote amount, 3 differ: 3 set to the quote amount\./);
  const csv = fs.readFileSync(writeRunReport(h.outputDir, live).dealChanges, 'utf8').trim().split('\n');
  assert.ok(csv.includes(`${f.toZero.deal},${f.toZero.quote},4003,open,5000,0,-5000,apply,updated,`), csv.join('\n'));

  // The next run finds the three in sync and changes nothing; a requote, with no new line, is followed straight away.
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([next.dealAmount.inSync, next.dealAmount.differs, next.dealAmount.updated], [4, 0, 0]);
  fake.advance(30);
  fake.updateRecord(P.quote, f.closed.quote, { amount: '650.25' });
  fake.advance(10);
  const requote = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(requote.dealAmount.updated, 1);
  assert.equal(amountOf(fake, f.closed.deal), '650.25');
  assert.equal(await h.count('deal_amount_changes'), 4);
  await h.cleanup();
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
  fake.rejectInputsOnce({ pathIncludes: '/deals/batch/update', predicate: (input) => input.id === f.toZero.deal });

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  // A refused write is an error of the run, so it raises the alert like any other failed write.
  assert.equal(live.status, 'completed_with_errors');
  assert.deepEqual([live.dealAmount.updated, live.dealAmount.noLongerDiffers, live.dealAmount.failed], [0, 2, 1]);
  assert.deepEqual([amountOf(fake, f.open.deal), amountOf(fake, f.closed.deal), amountOf(fake, f.toZero.deal)], ['1000', '800', '5000']);
  assert.equal(await h.count('deal_amount_changes'), 0);
  assert.equal(live.dealAmount.failures[0].dealId, f.toZero.deal);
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
