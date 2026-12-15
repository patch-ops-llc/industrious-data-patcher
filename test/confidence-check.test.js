import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { executeRun } from '../src/engine/run.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { makePortalHarness, P, seedPortalSchema } from './helpers.js';

// Confidence against the deal: monitoring only. In the portal the deal's
// dropdown (confidence_percentage, a percentage) is copied to the deal's
// percent_confidence (a fraction), from there to the quote (a fraction) and
// from the quote to its lines (a percentage). These tests run the shipped
// mapping against a fake account laid out like the Industrious portal.

const exceptions = (list) => Object.fromEntries(list.map((item) => [item.id, item.reason]));

function seed(fake) {
  fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  const family = (number, { deal = {}, quote = {}, lines = [], extraDeal = null } = {}) => {
    const ids = { lines: [] };
    ids.deal = fake.addRecord(P.deal, { amount: '10', quote_num: number, ...deal });
    ids.quote = fake.addRecord(P.quote, { quote_number: number, customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: ids.deal, amount: '10', ...quote });
    fake.associate(P.quote, ids.quote, P.deal, ids.deal, 99);
    if (extraDeal) {
      ids.extraDeal = fake.addRecord(P.deal, { amount: '10', ...extraDeal });
      fake.associate(P.quote, ids.quote, P.deal, ids.extraDeal, 99);
    }
    for (const value of lines) {
      const line = fake.addRecord(P.line, { quote_number: number, percent_confidence: value });
      fake.associate(P.line, line, P.quote, ids.quote, 98);
      ids.lines.push(line);
    }
    return ids;
  };
  return {
    // The value reached the quote; of its lines one agrees, one is blank, one differs, and one is on the wrong scale.
    mixed: family('3001', { deal: { confidence_percentage: '60', percent_confidence: '0.6' }, quote: { percent_confidence: '0.6' }, lines: ['60', '', '40', '0.6'] }),
    // The quote was linked after the confidence was set: quote and line never got it.
    neverCopied: family('3002', { deal: { confidence_percentage: '80', percent_confidence: '0.8' }, lines: [''] }),
    // The quote carries another value than the deal.
    quoteDiffers: family('3003', { deal: { confidence_percentage: '40' }, quote: { percent_confidence: '0.2' } }),
    // The deal's dropdown is blank; its percent_confidence, a fraction, is used instead.
    fallback: family('3004', { deal: { percent_confidence: '0.25' }, quote: { percent_confidence: '0.25' }, lines: ['25'] }),
    // The deal carries no confidence at all: a line that carries one is listed, a blank line is not.
    dealBlank: family('3005', { lines: ['50', ''] }),
    // A closed deal.
    closed: family('3006', { deal: { confidence_percentage: '100', hs_is_closed: 'true' } }),
    // One quote on two deals that disagree.
    twoDeals: family('3007', { deal: { confidence_percentage: '20' }, quote: { percent_confidence: '0.2' }, lines: ['20'], extraDeal: { confidence_percentage: '60' } }),
    // One quote on two deals, of which one carries no confidence: that deal says nothing, and the other is compared.
    oneBlank: family('3008', { deal: { confidence_percentage: '40' }, quote: { percent_confidence: '0.4' }, lines: ['40', ''], extraDeal: {} }),
  };
}

test('confidence: a blank quote or line is a gap, a different value is a mismatch, and each is counted and listed apart; nothing is written', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const f = seed(fake);
  // A line with a confidence under a quote with no deal has nothing to be compared with.
  fake.addRecord(P.quote, { quote_number: '3999', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: '', percent_confidence: '0.5' });
  fake.addRecord(P.line, { quote_number: '3999', percent_confidence: '50' });
  fake.advance(10);

  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(dry.status, 'ok');
  const c = dry.confidenceCheck;
  assert.equal(c.dealsWithConfidence, 8);
  assert.deepEqual(c.quotes, { compared: 6, agree: 3, blank: 2, differs: 1 });
  assert.deepEqual(c.lines, { compared: 10, agree: 3, blank: 3, differs: 2, dealBlank: 1, dealsDisagree: 1 });
  assert.deepEqual([c.gaps, c.mismatches, c.onClosedDeals], [5, 3, 1]);

  // Exceptions only: a quote or a line that agrees is not listed.
  assert.deepEqual(exceptions(c.quoteItems), {
    [f.neverCopied.quote]: 'quote_blank',
    [f.closed.quote]: 'quote_blank',
    [f.quoteDiffers.quote]: 'quote_differs',
  });
  assert.deepEqual(exceptions(c.items), {
    [f.mixed.lines[1]]: 'line_blank',
    [f.mixed.lines[2]]: 'differs',
    [f.mixed.lines[3]]: 'differs',
    [f.neverCopied.lines[0]]: 'line_blank',
    [f.dealBlank.lines[0]]: 'deal_blank',
    [f.twoDeals.lines[0]]: 'deals_disagree',
    [f.oneBlank.lines[1]]: 'line_blank',
  });
  // Two deals with different values disagree; a deal with no value beside one that has it does not.
  const disagree = c.items.find((item) => item.id === f.twoDeals.lines[0]);
  assert.deepEqual([disagree.dealConfidence, disagree.dealIds], ['20, 60', [f.twoDeals.deal, f.twoDeals.extraDeal]]);
  const oneBlank = c.items.find((item) => item.id === f.oneBlank.lines[1]);
  assert.deepEqual([oneBlank.dealConfidence, oneBlank.dealIds], ['40', [f.oneBlank.deal]]);
  // Every value is shown as a percentage, whatever scale its property uses.
  const differs = c.quoteItems.find((item) => item.id === f.quoteDiffers.quote);
  assert.deepEqual([differs.quoteConfidence, differs.dealConfidence, differs.dealClosed], ['20', '40', false]);
  const wrongScale = c.items.find((item) => item.id === f.mixed.lines[3]);
  assert.deepEqual([wrongScale.lineConfidence, wrongScale.dealConfidence], ['0.6', '60']);
  assert.equal(c.quoteItems.find((item) => item.id === f.closed.quote).dealClosed, true);

  const text = summaryLines(dry).join('\n');
  assert.match(text, /Confidence against the deal \(monitoring only\): 6 quotes on a deal with a confidence: 3 carry the same value, 2 carry none \(gap\), 1 carry a different one \(mismatch\)\. 10 lines compared: 3 agree, 3 carry none where the deal has one \(gap\), 2 differ \(mismatch\), 1 carry one where the deal has none, 1 whose quote is on deals that disagree\. In all 5 gaps and 3 mismatches; 1 of the exceptions are on closed deals\./);
  const markdown = renderRunMarkdown(dry);
  assert.match(markdown, /## Confidence against the deal \(monitoring only\)/);
  assert.match(markdown, /\| Epicor Quote on a Deal that has a confidence \| 6 \| 3 \| 2 \| 1 \|/);
  assert.match(markdown, /\| Epicor Quote Line Item under those quotes, and lines that carry a confidence \| 10 \| 3 \| 3 \| 2 \|/);
  const files = writeRunReport(h.outputDir, dry);
  const csv = fs.readFileSync(files.confidence, 'utf8').trim().split('\n');
  assert.equal(csv[0], 'record,record_id,quote_number,quote_id,exception,kind,line_confidence,quote_confidence,deal_confidence,deal_ids,deal_state');
  assert.equal(csv.length, 1 + 10);
  assert.equal(csv.filter((row) => row.split(',')[5] === 'gap').length, 5);
  assert.equal(csv.filter((row) => row.split(',')[5] === 'mismatch').length, 3);
  assert.ok(csv.includes(`quote,${f.closed.quote},3006,${f.closed.quote},quote_blank,gap,,,100,${f.closed.deal},closed`), csv.join('\n'));

  // A dry run fills no list. A live run fills one list for quotes and one for lines, and writes no confidence anywhere.
  assert.equal(await h.count('review_items', `rule_id IN ('line_confidence', 'quote_confidence')`), 0);
  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual(live.confidenceCheck.quotes, c.quotes);
  assert.deepEqual(live.confidenceCheck.lines, c.lines);
  const list = async (rule) => Object.fromEntries((await h.db.query(`SELECT hubspot_id, status FROM review_items WHERE rule_id = $1 AND resolved_at IS NULL`, [rule])).rows.map((row) => [row.hubspot_id, row.status]));
  assert.deepEqual(await list('quote_confidence'), exceptions(c.quoteItems));
  assert.deepEqual(await list('line_confidence'), exceptions(c.items));
  const reasons = (await h.db.query(`SELECT DISTINCT reason FROM review_items WHERE rule_id IN ('line_confidence', 'quote_confidence') ORDER BY 1`)).rows.map((row) => row.reason);
  assert.deepEqual(reasons, ['deal_confidence_blank', 'deal_confidences_disagree', 'line_confidence_blank', 'line_confidence_differs', 'quote_confidence_blank', 'quote_confidence_differs']);
  for (const write of fake.writes) {
    assert.ok(['associate', 'associate-default', 'update'].includes(write.kind), write.kind);
    for (const input of write.inputs) assert.ok(!Object.keys(input.properties || {}).some((name) => /confidence/.test(name)), JSON.stringify(input));
  }

  // The gap closes once the value reaches the quote, and the list follows.
  fake.advance(30);
  fake.updateRecord(P.quote, f.neverCopied.quote, { percent_confidence: '0.8' });
  fake.updateRecord(P.line, f.neverCopied.lines[0], { percent_confidence: '80' });
  fake.advance(10);
  const later = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([later.confidenceCheck.quotes.blank, later.confidenceCheck.lines.blank, later.confidenceCheck.gaps], [1, 2, 3]);
  assert.ok(!(f.neverCopied.quote in (await list('quote_confidence'))));
  await h.cleanup();
});

test('confidence: without the quote confidence mapped only lines are compared; a portal without the properties still runs; switched off it does not run', async () => {
  const linesOnly = await makePortalHarness({ mutateMapping: (m) => { m.confidenceCheck.quoteProperty = null; } });
  seed(linesOnly.fake);
  linesOnly.fake.advance(10);
  const run = await executeRun(linesOnly.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual(run.confidenceCheck.quotes, { compared: 0, agree: 0, blank: 0, differs: 0 });
  assert.deepEqual(run.confidenceCheck.quoteItems, []);
  assert.equal(run.confidenceCheck.lines.compared, 10);
  assert.deepEqual([run.confidenceCheck.gaps, run.confidenceCheck.mismatches], [3, 2]);
  assert.doesNotMatch(summaryLines(run).join('\n'), /quotes on a deal with a confidence/);
  await linesOnly.cleanup();

  // The properties are optional: a portal that lacks them is read without them and the check finds nothing to compare.
  const bare = await makePortalHarness({
    seed: (fake) => {
      seedPortalSchema(fake);
      for (const type of [P.quote, P.line, 'deals']) fake.types.get(type).props.delete('percent_confidence');
      fake.types.get('deals').props.delete('confidence_percentage');
    },
  });
  const deal = bare.fake.addRecord(P.deal, { amount: '10' });
  const quote = bare.fake.addRecord(P.quote, { quote_number: '3101', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: deal });
  bare.fake.associate(P.quote, quote, P.deal, deal, 99);
  bare.fake.advance(10);
  const without = await executeRun(bare.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(without.status, 'ok');
  assert.deepEqual([without.confidenceCheck.quotes.compared, without.confidenceCheck.lines.compared, without.confidenceCheck.gaps], [0, 0, 0]);
  await bare.cleanup();

  const off = await makePortalHarness({ mutateMapping: (m) => { m.confidenceCheck.enabled = false; } });
  seed(off.fake);
  off.fake.advance(10);
  assert.equal((await executeRun(off.ctx({ dryRun: true }), { mode: 'incremental' })).confidenceCheck ?? null, null);
  await off.cleanup();
});
