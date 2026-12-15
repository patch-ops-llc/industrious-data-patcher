import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { partsDealPolicy } from '../src/config.js';
import { executeRun } from '../src/engine/run.js';
import { runPreflight } from '../src/preflight.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { makePortalHarness, P } from './helpers.js';

// Parts deals for quotes with no deal: a pass over the backlog the portal's
// workflow never picked up. These tests run the shipped mapping against a
// fake account laid out like the Industrious portal.

const DEAL_LINE = 'quoteHeader-deal';
const FIRST_LOAD = '2025-08-28T15:00:00.000Z';
const STAGE = '1033262470';
const switchedOn = { ruleModes: { partsDeal: 'apply' }, partsDealStage: STAGE };
const reasonOf = (run, id) => run.gaps.find((g) => g.line === DEAL_LINE && g.id === String(id))?.reason;
const creates = (fake) => fake.writes.filter((w) => w.kind === 'create');
const items = (run) => Object.fromEntries(run.partsDeal.items.map((item) => [item.id, item.result]));

function seed(fake) {
  const backlog = { at: FIRST_LOAD };
  const company = fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' }, backlog);
  const contact = fake.addRecord(P.contact, { email: 'buyer@example.com' }, backlog);
  const colleague = fake.addRecord(P.contact, { email: 'colleague@example.com' }, backlog);
  const quote = (number, properties = {}, when = backlog) => {
    const id = fake.addRecord(P.quote, { quote_number: number, customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: '', amount: '100', ...properties }, when);
    fake.associate(P.quote, id, P.company, company, 95);
    return id;
  };
  const q = {
    // The backlog: created in the first load, no deal.
    flagged: quote('5001', { parts_inquiry_y_n: 'true', name: 'Pump parts', amount: '250.5', hubspot_owner_id: '77' }),
    partsLine: quote('5002'),
    neither: quote('5003'),
    staleByNumber: quote('5005', { parts_inquiry_y_n: 'true' }),
    staleByAssociation: quote('5006', { parts_inquiry_y_n: 'true' }),
    notANumber: quote('Q-77', { parts_inquiry_y_n: 'true' }),
    twinA: quote('5008', { parts_inquiry_y_n: 'true' }),
    twinB: quote('5008', { parts_inquiry_y_n: 'true' }),
    // Created since: flagged or not, these are the workflow's.
    newFlagged: quote('6001', { parts_inquiry_y_n: 'true' }, { at: '2026-10-20T10:00:00.000Z' }),
    newPlain: quote('6002', {}, { at: '2026-10-20T10:00:00.000Z' }),
  };
  // A quote that has its deal is no candidate.
  const deal = fake.addRecord(P.deal, { amount: '100' }, backlog);
  q.withDeal = quote('5009', { parts_inquiry_y_n: 'true', hubspot_deal_id: deal });
  fake.associate(P.quote, q.withDeal, P.deal, deal, 99);
  // The flagged quote carries a contact under type 103 (the one the workflow copies) and has a parts line; 5002 has a parts line only.
  fake.associate(P.quote, q.flagged, P.contact, contact, 103);
  fake.addRecord(P.line, { quote_number: '5001', line_item_id: 'L-1', parts_inquiry_y_n: 'true' }, backlog);
  fake.addRecord(P.line, { quote_number: '5002', line_item_id: 'L-2', parts_inquiry_y_n: 'true' }, backlog);
  fake.addRecord(P.line, { quote_number: '5003', line_item_id: 'L-3' }, backlog);
  return { q, company, contact, colleague, deal };
}

test('parts deals: as shipped nothing is created, in a live run as well; the report breaks the quotes with no deal down into flagged and not flagged, and counts only the backlog', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { q } = seed(fake);
  fake.advance(10);

  const policy = partsDealPolicy(h.mapping, h.settings);
  assert.deepEqual([policy.mode, policy.undecided, policy.backlogBefore, policy.pipeline, policy.dealstage, policy.createFor], ['report', true, '2025-09-01', '707027574', null, ['parts_flag']]);

  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  assert.equal(run.dryRun, false);
  assert.deepEqual(creates(fake), []);
  assert.equal(await h.count('parts_deals_created'), 0);
  assert.equal(fake.types.get('deals').records.size, 1);

  const p = run.partsDeal;
  assert.equal(p.mode, 'report');
  assert.equal(p.quotesWithoutDeal, 10);
  // Flagged against not flagged, three ways.
  assert.deepEqual(p.byClass, { parts_flag: 7, parts_line: 1, neither: 2 });
  // New quotes are never the service's: counted, and nothing else.
  assert.equal(p.notBacklog, 2);
  assert.deepEqual(p.backlogByClass, { parts_flag: 6, parts_line: 1, neither: 1 });
  assert.equal(p.notSelected, 2);
  assert.deepEqual(p.skipped, { quote_number_blank: 0, quote_number_not_numeric: 1, quote_number_on_multiple_quotes: 2 });
  assert.equal(p.proposed, 3);
  assert.deepEqual(p.proposedByClass, { parts_flag: 3, parts_line: 0, neither: 0 });
  assert.deepEqual(items(run), {
    [q.flagged]: 'proposed', [q.staleByNumber]: 'proposed', [q.staleByAssociation]: 'proposed',
    [q.partsLine]: 'not_selected', [q.neither]: 'not_selected', [q.notANumber]: 'skipped', [q.twinA]: 'skipped', [q.twinB]: 'skipped',
  });

  // Link Health: a backlog quote in scope says so; a new quote and a quote out of scope keep the reason they had.
  assert.equal(reasonOf(run, q.flagged), 'parts_deal_proposed');
  assert.equal(reasonOf(run, q.notANumber), 'parts_deal_skipped');
  for (const id of [q.partsLine, q.neither, q.newFlagged, q.newPlain]) assert.equal(reasonOf(run, id), 'quote_without_deal', id);

  // No stage is chosen in the shipped mapping, and the report says so, with the stages there are to choose from.
  assert.equal(p.undecided, true);
  assert.deepEqual(p.stages.map((s) => s.id), ['1033591216', STAGE, '1033270570', '1033270571']);
  const text = summaryLines(run).join('\n');
  assert.match(text, /Parts deals \(report only, nothing is written\): 10 quotes have no deal \(7 flagged as parts inquiry, 3 not flagged \(1 with a parts line, 2 with none\)\)\. Backlog only: 8 of them were created before 2025-09-01 \(6 flagged as parts inquiry, 2 not flagged \(1 with a parts line, 1 with none\)\); the 2 created since are left to the portal's workflow and never get a deal from the service\. 3 would be created \(3 flagged as parts inquiry, 0 not flagged \(0 with a parts line, 0 with none\)\)/);
  assert.match(text, /No stage is chosen for these deals yet \(PARTS_DEAL_STAGE, or partsDeal\.dealProperties in the mapping\), so nothing is created whatever the mode\./);
  const markdown = renderRunMarkdown(run);
  assert.match(markdown, /## Parts deals for quotes with no deal: report only, nothing is written/);
  assert.match(markdown, /\| No deal \| 10 \| 7 \| 3 \| 1 \| 2 \|/);
  assert.match(markdown, /\| In the backlog \(created before 2025-09-01\) \| 8 \| 6 \| 2 \| 1 \| 1 \|/);
  assert.match(markdown, /\| Would be created \| 3 \| 3 \| 0 \| 0 \| 0 \|/);
  assert.match(markdown, /stage not chosen/);
  assert.match(markdown, /90% Contract - Shepard to Close \(1033262470\)/);
  // The workflows a created deal would set off.
  for (const workflow of ['1695293054', '1744251267', '1632151885', '1632139168', '560066058']) assert.ok(markdown.includes(workflow), workflow);
  assert.match(markdown, /Closes the deal as Closed Lost with reason L18 once it is 90 days old/);

  const files = writeRunReport(h.outputDir, run);
  const csv = fs.readFileSync(files.partsDeals, 'utf8').trim().split('\n');
  assert.equal(csv.length, 1 + 8);
  assert.ok(csv.some((row) => row.includes(q.flagged) && row.includes('5001') && row.includes('Pump parts')), csv.join('\n'));

  // The Review list of a live run: the backlog quotes, each with its status and reason.
  const list = (await h.db.query(`SELECT hubspot_id, status, reason FROM review_items WHERE rule_id = 'parts_deal' AND resolved_at IS NULL`)).rows;
  assert.equal(list.length, 8);
  assert.deepEqual(list.find((row) => row.hubspot_id === q.flagged), { hubspot_id: q.flagged, status: 'proposed', reason: 'parts_deal_proposed' });
  await h.cleanup();

  // Asking for apply while no stage is chosen still only reports.
  const eager = await makePortalHarness({ settings: { ruleModes: { partsDeal: 'apply' } } });
  seed(eager.fake);
  eager.fake.advance(10);
  const asked = await executeRun(eager.ctx(), { mode: 'incremental' });
  assert.deepEqual([asked.partsDeal.mode, asked.partsDeal.undecided, asked.partsDeal.proposed, asked.partsDeal.created], ['report', true, 3, 0]);
  assert.deepEqual(creates(eager.fake), []);
  await eager.cleanup();
});

test('parts deals: switched on with a stage chosen, a live run creates one deal per flagged backlog quote that HubSpot has no deal for, by association or by quote_num, and logs it', async () => {
  const h = await makePortalHarness({ settings: switchedOn });
  const { fake } = h;
  const { q, company, contact } = seed(fake);
  fake.advance(10);

  // A dry run creates nothing and says what a live run would do.
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual([dry.partsDeal.mode, dry.partsDeal.planned, dry.partsDeal.created], ['apply', 3, 0]);
  assert.deepEqual(fake.writes, []);
  assert.equal(reasonOf(dry, q.flagged), 'parts_deal_pending');

  // Since the staging copy was made, one quote got a deal that carries its number and another was put on a deal by hand.
  // Neither change touched a record the next run reads again, so only asking HubSpot at that moment can tell.
  const byNumber = fake.addRecord(P.deal, { quote_num: '5005', amount: '1' }, { at: FIRST_LOAD });
  const byHand = fake.addRecord(P.deal, { amount: '1' }, { at: FIRST_LOAD });
  fake.associate(P.quote, q.staleByAssociation, P.deal, byHand, 99);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  const p = live.partsDeal;
  assert.deepEqual([p.mode, p.created, p.failed, p.notSelected, p.notBacklog], ['apply', 1, 0, 2, 2]);
  assert.deepEqual(p.existing, { byAssociation: 1, byQuoteNumber: 1 });
  assert.deepEqual(p.createdByClass, { parts_flag: 1, parts_line: 0, neither: 0 });
  assert.deepEqual([p.pipelineLabel, p.stageLabel], ['Parts Pipeline', '90% Contract - Shepard to Close']);

  // One create request, one deal: the flagged backlog quote.
  assert.equal(creates(fake).length, 1);
  const [input] = creates(fake)[0].inputs;
  assert.equal(creates(fake)[0].inputs.length, 1);
  const closeDate = new Date(new Date(live.startedAt).getTime() + 60 * 86_400_000).toISOString();
  assert.deepEqual(input.properties, {
    product_group: 'PARTS',
    pricing_type: 'Firm',
    trucking: 'Customer Pays',
    enp_intellectual_property_: 'true',
    deal_source: 'Epicor OEM Parts Created',
    pipeline: '707027574',
    dealstage: STAGE,
    closedate: closeDate,
    dealname: 'Pump parts',
    amount: '250.5',
    hubspot_owner_id: '77',
    quote_num: '5001',
  });
  // The deal's text property quote_number is never written.
  for (const write of fake.writes) for (const each of write.inputs) assert.ok(!('quote_number' in (each.properties || {})), JSON.stringify(each));
  const dealId = p.changes[0].dealId;
  assert.deepEqual(fake.associated(P.deal, dealId, P.quote), [q.flagged]);
  assert.deepEqual(fake.associationTypes(P.deal, dealId, P.quote, q.flagged), [100]);
  assert.deepEqual(fake.associated(P.deal, dealId, P.company), [company]);
  assert.deepEqual(fake.associationTypes(P.deal, dealId, P.company, company), [341]);
  assert.deepEqual(fake.associated(P.deal, dealId, P.contact), [contact]);
  assert.deepEqual(fake.associationTypes(P.deal, dealId, P.contact, contact), [3]);

  // The log: the deal, its quote, how the quote was classed, and everything the deal was created with.
  const log = (await h.db.query('SELECT deal_id, header_id, quote_number, parts_class, properties, associations FROM parts_deals_created')).rows;
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].deal_id, log[0].header_id, log[0].quote_number, log[0].parts_class], [dealId, q.flagged, '5001', 'parts_flag']);
  assert.deepEqual(log[0].properties, input.properties);
  assert.deepEqual(log[0].associations.map((a) => [a.toId, a.typeId]), [[q.flagged, 100], [company, 341], [contact, 3]]);
  assert.ok(!JSON.stringify(log).includes('test-token'));

  // The quotes that turned out to have a deal are listed with the deal that was found, and get none.
  const found = Object.fromEntries(p.items.filter((item) => item.result === 'exists').map((item) => [item.id, item.dealIds]));
  assert.deepEqual(found, { [q.staleByNumber]: [byNumber], [q.staleByAssociation]: [byHand] });
  assert.match(summaryLines(live).join('\n'), /Parts deals \(switched on\): .* 1 created \(1 flagged as parts inquiry, 0 not flagged \(0 with a parts line, 0 with none\)\), 2 already have a deal in HubSpot \(1 associated, 1 by quote number\), 2 in a class that gets no deal, 3 that cannot get one/);

  // The next run finds the quote on its deal and creates nothing more.
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(next.partsDeal.created, 0);
  assert.equal(creates(fake).length, 1);
  assert.equal(reasonOf(next, q.flagged), undefined);
  assert.equal(await h.count('parts_deals_created'), 1);
  // New quotes, flagged or not, never got a deal from the service.
  for (const id of [q.newFlagged, q.newPlain]) assert.deepEqual(fake.associated(P.quote, id, P.deal), [], id);
  await h.cleanup();
});

test('parts deals: scope and stage are configuration; a create is never sent twice; the grace period holds a quote back', async () => {
  // Every class in scope, and another stage: what the configuration says is what is created.
  const all = await makePortalHarness({ settings: { ruleModes: { partsDeal: 'apply' }, partsDealStage: '1033591216', partsDealCreateFor: ['parts_flag', 'parts_line', 'neither'] } });
  const first = seed(all.fake);
  all.fake.advance(10);
  const run = await executeRun(all.ctx(), { mode: 'incremental' });
  assert.equal(run.partsDeal.created, 5);
  assert.deepEqual(run.partsDeal.createdByClass, { parts_flag: 3, parts_line: 1, neither: 1 });
  assert.ok(creates(all.fake).every((w) => w.inputs.every((input) => input.properties.dealstage === '1033591216' && input.properties.pipeline === '707027574')));
  // A quote without a name gets one from its number; a quote without an owner gets no owner.
  const plain = creates(all.fake).flatMap((w) => w.inputs).find((input) => input.properties.quote_num === '5003');
  assert.equal(plain.properties.dealname, 'Quote 5003');
  assert.ok(!('hubspot_owner_id' in plain.properties));
  for (const id of [first.q.newFlagged, first.q.newPlain, first.q.notANumber, first.q.twinA, first.q.twinB]) assert.deepEqual(all.fake.associated(P.quote, id, P.deal), [], id);
  await all.cleanup();

  // A stage that is not in the pipeline: nothing is created, and the run says why.
  const wrong = await makePortalHarness({ settings: { ruleModes: { partsDeal: 'apply' }, partsDealStage: 'nope' } });
  seed(wrong.fake);
  wrong.fake.advance(10);
  const refused = await executeRun(wrong.ctx(), { mode: 'incremental' });
  assert.deepEqual([refused.partsDeal.created, refused.partsDeal.failed, refused.partsDeal.stageFound], [0, 3, false]);
  assert.deepEqual(creates(wrong.fake), []);
  assert.match(summaryLines(refused).join('\n'), /The stage nope set for parts deals does not exist in HubSpot/);
  await wrong.cleanup();

  // HubSpot answers the create with a server error: it is not sent again in that run. The next run asks HubSpot
  // whether the deal exists before it tries once more.
  const flaky = await makePortalHarness({ settings: switchedOn });
  const third = seed(flaky.fake);
  flaky.fake.advance(10);
  flaky.fake.failNext({ pathIncludes: '/deals/batch/create', status: 502, times: 5 });
  const failed = await executeRun(flaky.ctx(), { mode: 'incremental' });
  assert.deepEqual([failed.partsDeal.created, failed.partsDeal.failed], [0, 3]);
  assert.equal(flaky.fake.requests.filter((r) => r.path.endsWith('/deals/batch/create')).length, 1);
  assert.equal(await flaky.count('parts_deals_created'), 0);
  flaky.fake.failures.length = 0;
  flaky.fake.advance(30);
  const retried = await executeRun(flaky.ctx(), { mode: 'incremental' });
  assert.deepEqual([retried.partsDeal.created, retried.partsDeal.failed], [3, 0]);
  assert.equal(flaky.fake.associated(P.quote, third.q.flagged, P.deal).length, 1);
  await flaky.cleanup();

  // The grace period: with the backlog day moved past today, a quote created minutes ago waits, and gets its deal later.
  const grace = await makePortalHarness({ settings: { ...switchedOn, partsDealBacklogBefore: '2027-01-01' } });
  const fresh = grace.fake.addRecord(P.quote, { quote_number: '7001', customer_uid: 'U9', shipping_customer_id: '19', person_contact_number: '0', hubspot_deal_id: '', parts_inquiry_y_n: 'true' });
  grace.fake.advance(10);
  const early = await executeRun(grace.ctx(), { mode: 'incremental' });
  assert.deepEqual([early.partsDeal.inGrace, early.partsDeal.created], [1, 0]);
  assert.equal(reasonOf(early, fresh), 'parts_deal_in_grace');
  grace.fake.advance(25 * 60);
  const later = await executeRun(grace.ctx(), { mode: 'incremental' });
  assert.deepEqual([later.partsDeal.inGrace, later.partsDeal.created], [0, 1]);
  await grace.cleanup();

  // Switched off: the step does not run at all.
  const off = await makePortalHarness({ settings: { ruleModes: { partsDeal: 'off' } } });
  seed(off.fake);
  off.fake.advance(10);
  const none = await executeRun(off.ctx(), { mode: 'incremental' });
  assert.equal(none.partsDeal ?? null, null);
  await off.cleanup();
});

test('parts deals: preflight says that no stage is chosen, names the stage once one is, and fails on a stage or an association type the portal does not have', async () => {
  const check = async (settings, mutateMapping) => {
    const h = await makePortalHarness({ settings, mutateMapping });
    const result = await runPreflight(h.ctx({ dryRun: true }));
    assert.ok(h.fake.requests.every((r) => r.method === 'GET'));
    await h.cleanup();
    return { ok: result.ok, parts: Object.fromEntries(result.checks.filter((c) => c.name.startsWith('parts deals')).map((c) => [c.name, `${c.ok ? 'ok' : 'FAIL'} ${c.detail ?? ''}`.trim()])) };
  };

  const shipped = await check({});
  assert.equal(shipped.ok, true);
  assert.match(shipped.parts['parts deals: pipeline and stage'], /^ok not chosen yet \(PARTS_DEAL_PIPELINE, PARTS_DEAL_STAGE or partsDeal\.dealProperties\): nothing is created until both are set$/);
  assert.equal(shipped.parts['parts deals: association to quote, type 100'], 'ok');
  assert.equal(shipped.parts['parts deals: association to company, type 341'], 'ok');
  assert.equal(shipped.parts['parts deals: association to contact, type 3'], 'ok');

  const chosen = await check({ partsDealStage: '1033262470' });
  assert.equal(chosen.ok, true);
  assert.equal(chosen.parts['parts deals: pipeline 707027574'], 'ok "Parts Pipeline"');
  assert.equal(chosen.parts['parts deals: stage 1033262470'], 'ok "90% Contract - Shepard to Close"');

  const wrongStage = await check({ partsDealStage: '999' });
  assert.equal(wrongStage.ok, false);
  assert.equal(wrongStage.parts['parts deals: stage 999'], 'FAIL no such stage in "Parts Pipeline"');
  const wrongPipeline = await check({ partsDealStage: '1033262470', partsDealPipeline: '12345' });
  assert.equal(wrongPipeline.ok, false);
  assert.equal(wrongPipeline.parts['parts deals: pipeline 12345'], 'FAIL no such deal pipeline');

  const wrongType = await check({}, (m) => { m.partsDeal.associations.company.typeId = 999; });
  assert.equal(wrongType.ok, false);
  assert.match(wrongType.parts['parts deals: association to company, type 999'], /^FAIL not found from the deal\. Available: /);
});
