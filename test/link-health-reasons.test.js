import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { loadMapping, mappingProblems, normalizeMapping } from '../src/config.js';
import { executeRun } from '../src/engine/run.js';
import { bucketCounts, bucketOf, BUCKETS, describeReason, fillAction, healthShare, normalizeLinkHealth, reasonCode, reasonTable } from '../src/linkReasons.js';
import { runPreflight } from '../src/preflight.js';
import { renderRunMarkdown, writeRunReport } from '../src/report.js';
import { startAdmin } from './admin-helpers.js';
import { makePortalHarness, P, seedPortalSchema, SHIPPED_MAPPING_FILE } from './helpers.js';

const PORTAL = '44686929';
const DEAL_LINE = 'quoteHeader-deal';
const quoteUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/${P.quote}/${id}`;
const quoteLink = (id) => `<a class="ext" href="${quoteUrl(id)}" target="_blank" rel="noopener noreferrer">${id}</a>`;
const csvLines = (text) => text.replace(/^\uFEFF/, '').trim().split('\r\n');
const rowsOf = (text) => text.split('<tbody>')[1].split('</tbody>')[0].trim().split('\n');
const rawMapping = () => JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
const groupOf = (run, from, to) => run.health.find((g) => g.from === from && g.to === to);
const gapsOf = (run, line) => run.gaps.filter((g) => g.line === line);
const gapOf = (run, line, id) => run.gaps.find((g) => g.line === line && g.id === String(id));
const openItems = async (h, where = 'true') => (await h.db.query(`SELECT rule_id, hubspot_id, status, reason FROM review_items WHERE resolved_at IS NULL AND ${where} ORDER BY hubspot_id`)).rows;

/**
 * One portal with a quote for every case the brief names. Every quote has a
 * company and names no contact, so the deal line is the one that differs.
 */
function seed(fake) {
  fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  const quote = (number, properties = {}) => fake.addRecord(P.quote, { quote_number: number, customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', amount: '10', ...properties });
  const deal = (properties = {}) => fake.addRecord(P.deal, { amount: '10', ...properties });
  const d = { linked: deal(), toLink: deal(), deleted: deal(), mergedA: deal(), mergedB: deal(), mergedC: deal(), mergedD: deal(), byHand: deal(), unconfirmed: deal(), dupA: deal({ quote_num: '7008' }), dupB: deal({ quote_num: '7008' }) };
  const q = {
    // Linked already through the deal ID.
    linked: quote('7001', { hubspot_deal_id: d.linked }),
    // Not linked yet, and it can be.
    toLink: quote('7002', { hubspot_deal_id: d.toLink }),
    // No deal ID and no deal: a plain quote and a parts inquiry.
    noDeal: quote('7003', { hubspot_deal_id: '' }),
    partsInquiry: quote('7004', { hubspot_deal_id: '', parts_inquiry_y_n: 'Y' }),
    // A deal ID that is not a record ID, and one that points at a deleted deal.
    notAnId: quote('7005', { hubspot_deal_id: 'D-12 (old)' }),
    deleted: quote('7006', { hubspot_deal_id: d.deleted }),
    // A deal ID that points at a merged deal: one quote is already on the survivor, one is not.
    mergedOn: quote('7007', { hubspot_deal_id: d.mergedA }),
    mergedOff: quote('7009', { hubspot_deal_id: d.mergedC }),
    // The quote number is typed on two deals.
    dupNumber: quote('7008', { hubspot_deal_id: '' }),
    // On a deal made by hand: the service writes the quote number onto that deal, and the next run links it.
    byHand: quote('7010', { hubspot_deal_id: '' }),
    // On a deal made by hand whose quote number cannot be written (not a number): nothing confirms the link.
    unconfirmed: quote('Q-ABC', { hubspot_deal_id: '' }),
  };
  fake.associate(P.quote, q.linked, P.deal, d.linked, 99);
  fake.associate(P.quote, q.mergedOn, P.deal, d.mergedA, 99);
  fake.associate(P.quote, q.byHand, P.deal, d.byHand, 99);
  fake.associate(P.quote, q.unconfirmed, P.deal, d.unconfirmed, 99);
  fake.deleteRecord(P.deal, d.deleted);
  d.survivorOn = fake.mergeRecords(P.deal, d.mergedA, d.mergedB);
  d.survivorOff = fake.mergeRecords(P.deal, d.mergedC, d.mergedD);
  return { q, d };
}

const DEAL_REASONS = {
  toLink: ['link_pending', 'next_run'],
  noDeal: ['quote_without_deal', 'fix_in_hubspot'],
  partsInquiry: ['quote_without_deal', 'fix_in_hubspot'],
  notAnId: ['deal_id_not_a_record_id', 'fix_in_epicor'],
  deleted: ['deal_id_not_found', 'fix_in_epicor'],
  mergedOff: ['merged_deal_link_pending', 'next_run'],
  dupNumber: ['quote_number_on_multiple_deals', 'needs_decision'],
  byHand: ['deal_quote_number_pending', 'next_run'],
  unconfirmed: ['deal_link_unconfirmed', 'needs_decision'],
};

test('link health: the shipped mapping gives every reason a bucket, an owner and an action, with the defaults that were agreed', () => {
  const mapping = loadMapping(SHIPPED_MAPPING_FILE);
  assert.deepEqual(mappingProblems(mapping), []);
  assert.deepEqual(BUCKETS, ['healthy', 'expected', 'fix_in_epicor', 'fix_in_hubspot', 'needs_decision', 'next_run']);
  assert.deepEqual(Object.keys(mapping.linkHealth.buckets), BUCKETS);
  const bucket = (code) => mapping.linkHealth.reasons[code].bucket;
  const action = (code) => mapping.linkHealth.reasons[code].action;

  // Task key1 under 6000: expected.
  assert.equal(bucket('task_key1_below_cutoff'), 'expected');
  // Quote with no deal, parts inquiries included: fix in HubSpot.
  assert.equal(bucket('quote_without_deal'), 'fix_in_hubspot');
  assert.equal(action('quote_without_deal'), 'Create the deal for this quote.');
  // A deal ID that is not a record ID, or points at a deleted deal: fix in Epicor.
  for (const code of ['deal_id_not_a_record_id', 'deal_id_not_found']) {
    assert.equal(bucket(code), 'fix_in_epicor', code);
    assert.equal(action(code), 'Correct or clear the HubSpot deal id on quote {quoteNumber} in Epicor.', code);
  }
  // A merged deal that is not linked yet: the service links the survivor.
  assert.equal(bucket('merged_deal_link_pending'), 'next_run');
  // Quote number on more than one deal, pre-2025 contact ties, and deal amounts held because there is no one amount to take or the quote amount is 0: a decision.
  for (const code of ['quote_number_on_multiple_deals', 'contact_tie_before_cutover', 'contact_tie_no_quote_date', 'deal_amount_multiple_quotes', 'deal_amount_multiple_deals', 'deal_amount_quote_zero']) assert.equal(bucket(code), 'needs_decision', code);
  // Contact number "0" or blank: fix in Epicor.
  assert.equal(bucket('quote_contact_number_blank'), 'fix_in_epicor');
  assert.equal(action('quote_contact_number_blank'), 'Add the contact to the quote in Epicor.');
  // Quote with no company, or customer number with no company: fix in HubSpot, naming the customer number.
  for (const code of ['quote_company_missing', 'quote_customer_id_blank']) {
    assert.equal(bucket(code), 'fix_in_hubspot', code);
    assert.match(action(code), /\{customerNumber\}/, code);
  }
  assert.match(action('quote_company_missing'), /It usually means the customer never reached HubSpot\./);
  // Line or task whose quote is missing in HubSpot: fix in Epicor.
  for (const code of ['line_quote_missing', 'task_quote_missing']) assert.equal(bucket(code), 'fix_in_epicor', code);
  // Not linked yet but linkable: next run.
  assert.equal(bucket('link_pending'), 'next_run');
  assert.equal(bucket('linked'), 'healthy');

  // What the checks and write rules only report belongs to PatchOps, and says that Industrious has nothing to do.
  for (const code of ['orphan_archive_proposed', 'parts_deal_proposed', 'deal_amount_differs']) {
    assert.equal(bucket(code), 'needs_decision', code);
    assert.equal(mapping.linkHealth.reasons[code].owner, 'PatchOps', code);
    assert.match(action(code), /^No action for Industrious\./, code);
  }
  // A record inside its grace period is looked at again by a later run.
  for (const code of ['orphan_in_grace', 'parts_deal_in_grace']) assert.equal(bucket(code), 'next_run', code);

  // Every reason a rule, a list or a step can give is in the table, with a title, an action and an owner.
  const used = new Set(['linked']);
  for (const rule of mapping.rules) for (const code of Object.values(rule.reasons)) used.add(code);
  for (const section of ['dealAmount', 'dealQuoteNumber', 'orphanArchive', 'partsDeal', 'confidenceCheck']) for (const code of Object.values(mapping[section].reasons)) used.add(code);
  for (const code of used) {
    const reason = describeReason(mapping.linkHealth, code, {});
    assert.ok(BUCKETS.includes(reason.bucket) && reason.title && reason.action && reason.owner, code);
    assert.doesNotMatch(reason.title, /not in the mapping/, code);
  }
  // The quote shows the parts inquiry flag, read from parts_inquiry_y_n, and the line its Quoted flag.
  assert.deepEqual(mapping.linkHealth.columns, { quoteHeader: [{ property: 'partsInquiry', label: 'Parts inquiry' }], quoteLine: [{ property: 'quoted', label: 'Quoted' }] });
  assert.equal(mapping.objects.quoteHeader.properties.partsInquiry, 'parts_inquiry_y_n');
  // The properties the checks read are optional, so a portal that lacks one cannot fail a run.
  assert.deepEqual(mapping.objects.quoteHeader.optional, ['partsInquiry', 'confidence']);
  assert.deepEqual(mapping.objects.quoteLine.optional, ['quoted', 'lineItemId', 'partsInquiry', 'confidence', 'waitingForHeader']);
  assert.deepEqual(mapping.objects.quoteTask.optional, ['taskId', 'waitingForHeader']);
  assert.deepEqual(mapping.objects.deal.optional, ['mergedIds', 'confidence', 'confidenceFraction']);
  assert.deepEqual(mapping.rules.find((r) => r.id === 'header_to_deal').resolveMerged, { property: 'mergedIds', maxLookups: 2000 });
  // The table for the README: one row per reason, in bucket order.
  const table = reasonTable(mapping.linkHealth);
  assert.equal(table.length, Object.keys(mapping.linkHealth.reasons).filter((code) => typeof mapping.linkHealth.reasons[code] === 'object').length);
  assert.deepEqual([...new Set(table.map((row) => row.bucket))], BUCKETS);
});

test('link health: the buckets are configuration; a mapping that names an unknown bucket or reason is refused', () => {
  const problems = (mutate) => {
    const raw = rawMapping();
    mutate(raw);
    return mappingProblems(normalizeMapping(raw)).join('\n');
  };
  assert.equal(problems(() => {}), '');
  // Moving a reason to another bucket, renaming a bucket or its owner, and changing an action are all valid.
  assert.equal(problems((m) => {
    m.linkHealth.reasons.quote_without_deal.bucket = 'expected';
    m.linkHealth.reasons.quote_without_deal.owner = 'Becky';
    m.linkHealth.reasons.quote_without_deal.action = 'Nothing to do for quote {quoteNumber}.';
    m.linkHealth.buckets.fix_in_epicor = { label: 'Epicor team', owner: 'Epicor admins' };
  }), '');
  assert.match(problems((m) => { m.linkHealth.reasons.quote_without_deal.bucket = 'someday'; }), /linkHealth\.reasons\.quote_without_deal\.bucket/);
  assert.match(problems((m) => { m.linkHealth.reasons.linked.bucket = 'expected'; }), /linkHealth\.reasons\.linked/);
  assert.match(problems((m) => { delete m.linkHealth.reasons.quote_without_deal; }), /rules\.header_to_deal\.reasons\.noKey.*quote_without_deal/);
  assert.match(problems((m) => { m.rules.find((r) => r.id === 'header_to_deal').reasons.noSuchOutcome = 'linked'; }), /rules\.header_to_deal\.reasons\.noSuchOutcome/);
  assert.match(problems((m) => { m.linkHealth.buckets.sometime = { label: 'x', owner: 'y' }; }), /linkHealth\.buckets\.sometime/);
  assert.match(problems((m) => { m.linkHealth.columns.quoteHeader = [{ property: 'nope', label: 'x' }]; }), /linkHealth\.columns\.quoteHeader/);
  assert.match(problems((m) => { m.dealAmount.reasons.proposed = 'nope'; }), /dealAmount\.reasons\.proposed/);
  assert.match(problems((m) => { m.orphanArchive.reasons.proposed = 'nope'; }), /orphanArchive\.reasons\.proposed/);
  assert.match(problems((m) => { m.partsDeal.reasons.exists = 'nope'; }), /partsDeal\.reasons\.exists/);
  assert.match(problems((m) => { m.confidenceCheck.reasons.quote_blank = 'nope'; }), /confidenceCheck\.reasons\.quote_blank/);
  assert.match(problems((m) => { m.objects.quoteHeader.optional = ['quoteNumber']; }), /optional/);
  assert.match(problems((m) => { m.rules.find((r) => r.id === 'header_to_deal_by_quote_number').resolveMerged = { property: 'mergedIds' }; }), /resolveMerged/);

  // The same counted reasons under a changed mapping: no code and no run.
  const reasons = { linked: 90, quote_without_deal: 6, task_key1_below_cutoff: 4 };
  const shipped = normalizeLinkHealth(rawMapping().linkHealth);
  assert.deepEqual(bucketCounts(shipped, reasons), { healthy: 90, expected: 4, fix_in_epicor: 0, fix_in_hubspot: 6, needs_decision: 0, next_run: 0 });
  const changed = rawMapping().linkHealth;
  changed.reasons.quote_without_deal.bucket = 'expected';
  assert.deepEqual(bucketCounts(normalizeLinkHealth(changed), reasons), { healthy: 90, expected: 10, fix_in_epicor: 0, fix_in_hubspot: 0, needs_decision: 0, next_run: 0 });
  // A reason the mapping does not know is never dropped: it waits for a decision.
  assert.equal(bucketOf(shipped, 'made_up'), 'needs_decision');
  assert.deepEqual(describeReason(shipped, 'made_up', {}), { code: 'made_up', title: 'made_up (not in the mapping)', bucket: 'needs_decision', bucketLabel: 'Needs decision', owner: 'PatchOps', action: 'PatchOps adds a reason for this case to the mapping.' });
});

test('link health: the percentage is healthy over everything except expected, rounded down; an action sentence is filled in from the record', () => {
  assert.equal(healthShare(0, 0), null);
  assert.equal(healthShare(5, 5), '100%');
  assert.equal(healthShare(0, 5), '0%');
  assert.equal(healthShare(1, 3), '33.3%');
  assert.equal(healthShare(2, 3), '66.6%');
  // 100% is only shown when nothing is missing.
  assert.equal(healthShare(29837, 29838), '99.9%');
  assert.equal(healthShare(9999, 10000), '99.9%');

  assert.equal(fillAction('Correct or clear the HubSpot deal id on quote {quoteNumber} in Epicor.', { quoteNumber: '8809127' }), 'Correct or clear the HubSpot deal id on quote 8809127 in Epicor.');
  assert.equal(fillAction('On {targets}; quote {quoteNumber}; {nope}.', { targets: ['1', '2'], quoteNumber: '  ' }), 'On 1, 2; quote (blank); (blank).');
  assert.equal(fillAction('No placeholders.', null), 'No placeholders.');

  // Which reason an outcome stands for: the finer case first, then "has a record of that type another way", then the outcome.
  const rule = loadMapping(SHIPPED_MAPPING_FILE).rules.find((r) => r.id === 'header_to_deal');
  assert.equal(reasonCode(rule, 'linked'), 'linked');
  assert.equal(reasonCode(rule, 'noKey'), 'quote_without_deal');
  assert.equal(reasonCode(rule, 'noKey', { hasParent: true }), 'deal_link_unconfirmed');
  assert.equal(reasonCode(rule, 'noMatch'), 'deal_id_not_found');
  assert.equal(reasonCode(rule, 'noMatch', { fact: 'notARecordId' }), 'deal_id_not_a_record_id');
  assert.equal(reasonCode(rule, 'pending'), 'link_pending');
  assert.equal(reasonCode(rule, 'pending', { fact: 'mergedPending' }), 'merged_deal_link_pending');
  assert.equal(reasonCode(rule, 'failed'), 'link_failed');
});

test('link health: every quote is counted once on the deal line, under one reason; a dry run reports the buckets and changes nothing', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { q } = seed(fake);
  fake.advance(10);

  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(dry.status, 'ok');
  // DRY_RUN is what it was: reads only, nothing in HubSpot changes and the review list is not filled.
  assert.equal(fake.writes.length, 0);
  assert.equal((await openItems(h)).length, 0);

  // One finding per quote: the 11 quotes are 11 records, and the ten that are not linked are ten gaps, each once.
  const group = groupOf(dry, 'quoteHeader', 'deal');
  assert.deepEqual(group.rules, ['header_to_deal', 'header_to_deal_by_quote_number']);
  assert.equal(group.records, 11);
  const gaps = gapsOf(dry, DEAL_LINE);
  assert.equal(gaps.length, 9);
  assert.equal(new Set(gaps.map((g) => g.id)).size, 9);
  for (const [name, [reason, bucket]] of Object.entries(DEAL_REASONS)) {
    assert.deepEqual([gapOf(dry, DEAL_LINE, q[name]).reason, gapOf(dry, DEAL_LINE, q[name]).bucket], [reason, bucket], name);
  }
  // Healthy: the quote on its deal, and the quote that is already on the deal its merged deal became.
  assert.equal(gapOf(dry, DEAL_LINE, q.linked), undefined);
  assert.equal(gapOf(dry, DEAL_LINE, q.mergedOn), undefined);
  assert.deepEqual(group.reasons, {
    deal_id_not_a_record_id: 1, deal_id_not_found: 1, deal_link_unconfirmed: 1, deal_quote_number_pending: 1, link_pending: 1, linked: 2,
    merged_deal_link_pending: 1, quote_number_on_multiple_deals: 1, quote_without_deal: 2,
  });
  assert.deepEqual(group.buckets, { healthy: 2, expected: 0, fix_in_epicor: 2, fix_in_hubspot: 2, needs_decision: 2, next_run: 3 });
  assert.equal(Object.values(group.buckets).reduce((sum, n) => sum + n, 0), group.records);
  assert.deepEqual([group.healthy, group.counted], [2, 11]);

  // A quote with no deal is in neither rule's count twice: the deal ID rule gives the reason, the quote number rule gives none.
  for (const name of ['noDeal', 'partsInquiry']) {
    const gap = gapOf(dry, DEAL_LINE, q[name]);
    assert.equal(gap.ruleId, 'header_to_deal', name);
    assert.equal(dry.gaps.filter((g) => g.id === q[name] && g.object === 'quoteHeader' && g.line === DEAL_LINE).length, 1, name);
  }
  assert.equal(gapOf(dry, DEAL_LINE, q.partsInquiry).vars.partsInquiry, 'Y');
  assert.equal(gapOf(dry, DEAL_LINE, q.noDeal).vars.partsInquiry, undefined);
  // The held quote speaks through the rule that holds it.
  assert.equal(gapOf(dry, DEAL_LINE, q.dupNumber).ruleId, 'header_to_deal_by_quote_number');
  assert.equal(gapOf(dry, DEAL_LINE, q.notAnId).detail, '"D-12 (old)" is not a HubSpot record ID');

  // The other lines of the same run: every quote names no contact, and every quote has its company.
  assert.deepEqual(groupOf(dry, 'quoteHeader', 'contact').reasons, { quote_contact_number_blank: 11 });
  assert.deepEqual(groupOf(dry, 'quoteHeader', 'contact').buckets, { healthy: 0, expected: 0, fix_in_epicor: 11, fix_in_hubspot: 0, needs_decision: 0, next_run: 0 });
  assert.deepEqual(groupOf(dry, 'quoteHeader', 'company').reasons, { link_pending: 11 });

  // The run report: one row per line with the buckets and the percentage, then every reason with its owner and action.
  const markdown = renderRunMarkdown(dry);
  assert.match(markdown, /## Link health/);
  assert.match(markdown, /\| Line \| Records \| Healthy \| Expected \| Fix in Epicor \| Fix in HubSpot \| Needs decision \| Next run \| Healthy % \|/);
  assert.match(markdown, /\| Epicor Quote to Deal \| 11 \| 2 \| 0 \| 2 \| 2 \| 2 \| 3 \| 18\.1% \|/);
  assert.match(markdown, /\| Epicor Quote to Epicor Contact \| 11 \| 0 \| 0 \| 11 \| 0 \| 0 \| 0 \| 0% \|/);
  assert.match(markdown, /\| Epicor Quote to Deal \| Quote has no deal \(`quote_without_deal`\) \| Fix in HubSpot \| Industrious \(HubSpot\) \| 2 \| Create the deal for this quote\. \|/);
  assert.match(markdown, /\| Epicor Quote to Deal \| HubSpot deal id is not a record id \(`deal_id_not_a_record_id`\) \| Fix in Epicor \| Industrious \(Epicor\) \| 1 \| Correct or clear the HubSpot deal id on quote \{quoteNumber\} in Epicor\. \|/);
  assert.match(markdown, /Header to deal[^\n]*: 2 record\(s\) carry the ID of a record that was merged into another one\. They are matched to the surviving record\./);

  // The gaps CSV: every record that is not linked, once per line, with reason, bucket, owner and the action filled in.
  const files = writeRunReport(h.outputDir, dry);
  const csv = fs.readFileSync(files.gaps, 'utf8').trim().split('\n');
  assert.equal(csv[0], 'line,record_id,rule,reason_code,reason,bucket,owner,action,epicor_key,detail,quote_number,parts_inquiry,quoted');
  const dealRows = csv.filter((row) => row.startsWith('Epicor Quote to Deal,'));
  assert.equal(dealRows.length, 9);
  assert.ok(dealRows.includes(`Epicor Quote to Deal,${q.partsInquiry},header_to_deal,quote_without_deal,Quote has no deal,Fix in HubSpot,Industrious (HubSpot),Create the deal for this quote.,hubspot_deal_id=,,7004,Y,`), dealRows.join('\n'));
  assert.ok(dealRows.includes(`Epicor Quote to Deal,${q.notAnId},header_to_deal,deal_id_not_a_record_id,HubSpot deal id is not a record id,Fix in Epicor,Industrious (Epicor),Correct or clear the HubSpot deal id on quote 7005 in Epicor.,hubspot_deal_id=D-12 (old),"""D-12 (old)"" is not a HubSpot record ID",7005,,`), dealRows.join('\n'));
  assert.equal(csv.filter((row) => row.split(',')[1] === q.noDeal && row.startsWith('Epicor Quote to Deal,')).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(files.json, 'utf8')).gaps.length, dry.gaps.length);
  await h.cleanup();
});

test('link health: a deal ID that points at a merged deal is followed to the surviving deal; already there is healthy, otherwise the live run adds the link and removes nothing', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { q, d } = seed(fake);
  fake.advance(10);

  // Dry run: the quote that is on the survivor is healthy; the other one waits for a live run. Nothing is written.
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(fake.writes.length, 0);
  assert.equal(gapOf(dry, DEAL_LINE, q.mergedOn), undefined);
  const pending = gapOf(dry, DEAL_LINE, q.mergedOff);
  assert.deepEqual([pending.reason, pending.bucket, pending.vars.targets], ['merged_deal_link_pending', 'next_run', [d.survivorOff]]);
  assert.equal(h.rule(dry, 'header_to_deal').viaMerge, 2);
  assert.deepEqual(fake.associated(P.quote, q.mergedOff, P.deal), []);

  // Live run: the survivor is linked, with the portal's association type. The only writes are added links and quote numbers.
  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  assert.deepEqual(fake.associated(P.quote, q.mergedOff, P.deal), [d.survivorOff]);
  assert.deepEqual(fake.associationTypes(P.quote, q.mergedOff, P.deal, d.survivorOff), [99]);
  assert.deepEqual(fake.associated(P.quote, q.mergedOn, P.deal), [d.survivorOn]);
  assert.ok(h.rule(live, 'header_to_deal').links.some((l) => l.fromId === q.mergedOff && l.toId === d.survivorOff));
  assert.ok(fake.writes.every((w) => w.kind === 'associate' || w.kind === 'update'), 'nothing is removed or replaced');
  assert.ok(fake.writes.filter((w) => w.kind === 'update').every((w) => w.inputs.every((input) => Object.keys(input.properties).every((name) => name === 'quote_num' || name === 'amount'))));
  assert.equal(gapOf(live, DEAL_LINE, q.mergedOff), undefined);
  const group = groupOf(live, 'quoteHeader', 'deal');
  // toLink and mergedOff are linked now; byHand is linked once its deal carries the number (the next run).
  assert.deepEqual(group.buckets, { healthy: 4, expected: 0, fix_in_epicor: 2, fix_in_hubspot: 2, needs_decision: 2, next_run: 1 });

  // The next run: nothing left to add, and the quote on the deal made by hand is healthy, through the number written onto its deal.
  fake.advance(30);
  const writes = fake.writes.length;
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(fake.writes.length, writes);
  assert.equal(gapOf(next, DEAL_LINE, q.byHand), undefined);
  assert.deepEqual(groupOf(next, 'quoteHeader', 'deal').buckets, { healthy: 5, expected: 0, fix_in_epicor: 2, fix_in_hubspot: 2, needs_decision: 2, next_run: 0 });
  await h.cleanup();
});

test('link health: a merged deal the staging copy has not seen is read from HubSpot by its old ID, in a dry run too; an ID HubSpot does not know is not read again at every run', async () => {
  for (const dryRun of [true, false]) {
    const h = await makePortalHarness();
    const { fake } = h;
    fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
    fake.advance(10);
    await executeRun(h.ctx(), { mode: 'incremental' });

    // Deals the incremental read does not pick up (older than the last read): two that were merged, and one on its own.
    const old = new Date(fake.clock - 3 * 24 * 3_600_000).toISOString();
    const a = fake.addRecord(P.deal, { amount: '5' }, { at: old });
    const b = fake.addRecord(P.deal, { amount: '5' }, { at: old });
    const alone = fake.addRecord(P.deal, { amount: '5' }, { at: old });
    const survivor = fake.mergeRecords(P.deal, a, b, { at: old });
    fake.advance(30);
    const quote = (number, dealId) => fake.addRecord(P.quote, { quote_number: number, customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: dealId });
    const merged = quote('7101', a);
    const unstaged = quote('7102', alone);
    const unknown = quote('7103', '999000111');
    fake.advance(10);

    const before = fake.requests.length;
    const writes = fake.writes.length;
    const run = await executeRun(h.ctx({ dryRun }), { mode: 'incremental' });
    assert.equal(run.status, 'ok');
    // One read by ID, for the three IDs staging could not place.
    const reads = fake.requests.slice(before).filter((r) => r.path.endsWith(`/${P.deal}/batch/read`) && r.body.inputs.some((input) => String(input.id) === a));
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0].body.inputs.map((input) => String(input.id)).sort(), [a, alone, '999000111'].sort());
    assert.ok(reads[0].body.properties.includes('hs_merged_object_ids'));
    assert.deepEqual(run.merged, [{ rule: 'header_to_deal', property: 'hs_merged_object_ids', unknownIds: 3, lookedUp: 3, notLookedUp: 0, survivors: 1, foundAsIs: 1, notFound: 1 }]);
    assert.match(renderRunMarkdown(run), /Merged records \(header_to_deal\): 3 ID\(s\) that match no record in the staging database were read from HubSpot by ID\. 1 turned out to be merged into another record, which is now matched instead; 1 exist and were added to staging; 1 do not exist in HubSpot\./);

    if (dryRun) {
      assert.equal(fake.writes.length, writes, 'a dry run only reads');
      assert.deepEqual([gapOf(run, DEAL_LINE, merged).reason, gapOf(run, DEAL_LINE, merged).vars.targets], ['merged_deal_link_pending', [survivor]]);
      assert.equal(gapOf(run, DEAL_LINE, unstaged).reason, 'link_pending');
      assert.deepEqual(fake.associated(P.quote, merged, P.deal), []);
    } else {
      assert.deepEqual(fake.associated(P.quote, merged, P.deal), [survivor]);
      assert.deepEqual(fake.associated(P.quote, unstaged, P.deal), [alone]);
      assert.equal(gapOf(run, DEAL_LINE, merged), undefined);
      assert.ok(fake.writes.slice(writes).every((w) => w.kind === 'associate' || w.kind === 'update'));
    }
    // The ID HubSpot does not know: to be corrected in Epicor, and remembered so the next runs do not ask again.
    assert.deepEqual([gapOf(run, DEAL_LINE, unknown).reason, gapOf(run, DEAL_LINE, unknown).bucket], ['deal_id_not_found', 'fix_in_epicor']);
    assert.deepEqual((await h.db.query('SELECT object_key, hubspot_id FROM merged_lookups')).rows, [{ object_key: 'deal', hubspot_id: '999000111' }]);
    fake.advance(30);
    const mark = fake.requests.length;
    const again = await executeRun(h.ctx({ dryRun }), { mode: 'incremental' });
    assert.equal(fake.requests.slice(mark).filter((r) => r.path.endsWith(`/${P.deal}/batch/read`) && r.body.inputs.some((input) => String(input.id) === '999000111')).length, 0);
    assert.deepEqual(again.merged.map((m) => [m.unknownIds, m.lookedUp]), [[0, 0]]);
    assert.equal(gapOf(again, DEAL_LINE, unknown).reason, 'deal_id_not_found');
    // A day later it is read once more, in case the deal came back.
    fake.advance(25 * 60);
    const later = fake.requests.length;
    await executeRun(h.ctx({ dryRun }), { mode: 'incremental' });
    assert.equal(fake.requests.slice(later).filter((r) => r.path.endsWith(`/${P.deal}/batch/read`) && r.body.inputs.some((input) => String(input.id) === '999000111')).length, 1);
    await h.cleanup();
  }
});

test('link health: when HubSpot does not answer a read by an old ID with the surviving deal, the quote is listed for Epicor; a portal without the optional properties still runs', async () => {
  // HubSpot not resolving the old ID on read: the survivor is still found once it is in staging, through its merged IDs.
  const h = await makePortalHarness();
  h.fake.resolveMergedOnRead = false;
  h.fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  h.fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  const old = new Date(h.fake.clock - 3 * 24 * 3_600_000).toISOString();
  const a = h.fake.addRecord(P.deal, { amount: '5' }, { at: old });
  const b = h.fake.addRecord(P.deal, { amount: '5' }, { at: old });
  const survivor = h.fake.mergeRecords(P.deal, a, b, { at: old });
  const quote = h.fake.addRecord(P.quote, { quote_number: '7201', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: a });
  h.fake.advance(10);
  const blind = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual(blind.merged.map((m) => [m.lookedUp, m.survivors, m.notFound]), [[1, 0, 1]]);
  assert.equal(gapOf(blind, DEAL_LINE, quote).reason, 'deal_id_not_found');
  assert.deepEqual(h.fake.associated(P.quote, quote, P.deal), []);
  // The full refresh copies every deal, the survivor with its merged IDs among them, and the quote is linked to it.
  h.fake.advance(30);
  const full = await executeRun(h.ctx(), { mode: 'full' });
  assert.equal(gapOf(full, DEAL_LINE, quote), undefined);
  assert.deepEqual(h.fake.associated(P.quote, quote, P.deal), [survivor]);
  await h.cleanup();

  // A portal where neither optional property exists: they are left out of the read, the run is fine, and preflight says so.
  const seedWithout = (fake) => {
    seedPortalSchema(fake);
    fake.types.get(P.quote).props.delete('parts_inquiry_y_n');
    fake.types.get('deals').props.delete('hs_merged_object_ids');
  };
  const p = await makePortalHarness({ seed: seedWithout });
  p.fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  const deal = p.fake.addRecord(P.deal, { amount: '5' });
  const linked = p.fake.addRecord(P.quote, { quote_number: '7301', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: deal });
  const none = p.fake.addRecord(P.quote, { quote_number: '7302', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: '' });
  p.fake.advance(10);
  const run = await executeRun(p.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  assert.deepEqual(run.ingest.quoteHeader.missingOptional, ['parts_inquiry_y_n']);
  assert.deepEqual(run.ingest.deal.missingOptional, ['hs_merged_object_ids']);
  const searched = (type) => p.fake.requests.filter((r) => r.path.endsWith(`/${type}/search`)).flatMap((r) => r.body.properties);
  assert.ok(searched(P.quote).length > 0 && !searched(P.quote).includes('parts_inquiry_y_n'));
  assert.ok(searched('deals').length > 0 && !searched('deals').includes('hs_merged_object_ids'));
  assert.deepEqual(p.fake.associated(P.quote, linked, P.deal), [deal]);
  assert.equal(gapOf(run, DEAL_LINE, none).reason, 'quote_without_deal');
  assert.match(renderRunMarkdown(run), /parts_inquiry_y_n/);
  const { ok, checks } = await runPreflight(p.ctx({ dryRun: true }));
  assert.equal(ok, true, JSON.stringify(checks.filter((c) => !c.ok)));
  const optional = checks.filter((c) => /optional, and not on this object/.test(c.detail));
  assert.deepEqual(optional.map((c) => [c.name, c.ok]), [['property quoteHeader.partsInquiry (parts_inquiry_y_n)', true], ['property deal.mergedIds (hs_merged_object_ids)', true]]);
  await p.cleanup();
});

// The rule's own reasons: the orphan archive step, which gives an orphan line or task a reason of its own, is off here (test/orphan-archive.test.js covers it).
test('link health: lines, tasks, companies, IC codes and contacts each get their reason, bucket and action', async () => {
  const h = await makePortalHarness({ mutateMapping: (m) => { m.orphanArchive.enabled = false; } });
  const { fake } = h;
  fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  fake.addRecord(P.company, { customer_uid: 'DUP', epicor_customer_id: 'DUP', epicor_customer_number: '13' });
  fake.addRecord(P.company, { customer_uid: 'DUP', epicor_customer_id: 'DUP', epicor_customer_number: '13' });
  const deal = fake.addRecord(P.deal, { amount: '10' });
  const quote = (number, properties) => fake.addRecord(P.quote, { quote_number: number, shipping_customer_id: '11', person_contact_number: '0', hubspot_deal_id: deal, amount: '10', ...properties });
  const q = {
    ok: quote('8001', { customer_uid: 'U1' }),
    noCompany: quote('8002', { customer_uid: 'U404', shipping_customer_id: '4040' }),
    noCustomerId: quote('8003', { customer_uid: '', shipping_customer_id: '5050' }),
    twoCompanies: quote('8004', { customer_uid: 'DUP', shipping_customer_id: '13' }),
  };
  const line = { ok: fake.addRecord(P.line, { quote_number: '8001' }), orphan: fake.addRecord(P.line, { quote_number: '9999' }), blank: fake.addRecord(P.line, { quote_number: '' }) };
  const task = {
    ok: fake.addRecord(P.task, { quote_id: '8001', key1: '7000' }),
    below: fake.addRecord(P.task, { quote_id: '9999', key1: '5999' }),
    orphan: fake.addRecord(P.task, { quote_id: '9999', key1: '6000' }),
    noQuote: fake.addRecord(P.task, { quote_id: '0', key1: '6500' }),
  };
  const ic = { ok: fake.addRecord(P.ic, { customer_uid: 'U1' }), orphan: fake.addRecord(P.ic, { customer_uid: 'U404' }), blank: fake.addRecord(P.ic, { customer_uid: '' }) };
  fake.advance(10);

  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  const reason = (lineId, id) => {
    const gap = gapOf(run, lineId, id);
    const text = describeReason(h.mapping.linkHealth, gap.reason, { ...gap.vars, cutoff: 6000 });
    return [gap.reason, gap.bucket, text.owner, text.action];
  };
  // Lines and tasks whose quote is missing: fix in Epicor. A task below the cutoff: expected.
  assert.deepEqual(reason('quoteLine-quoteHeader', line.orphan), ['line_quote_missing', 'fix_in_epicor', 'Industrious (Epicor)', 'Quote 9999 is not in HubSpot. Check the quote in Epicor so that it syncs to HubSpot.']);
  assert.deepEqual(reason('quoteLine-quoteHeader', line.blank).slice(0, 2), ['line_quote_number_blank', 'fix_in_epicor']);
  assert.deepEqual(reason('quoteTask-quoteHeader', task.orphan), ['task_quote_missing', 'fix_in_epicor', 'Industrious (Epicor)', 'Quote 9999 is not in HubSpot. Check the quote in Epicor so that it syncs to HubSpot.']);
  assert.deepEqual(reason('quoteTask-quoteHeader', task.below), ['task_key1_below_cutoff', 'expected', 'No one', 'No action. Tasks whose Key1 is below 6000 are left out by agreement.']);
  assert.deepEqual(reason('quoteTask-quoteHeader', task.noQuote).slice(0, 2), ['task_quote_number_blank', 'needs_decision']);
  // A quote whose customer has no company: fix in HubSpot, and the action names the customer number.
  assert.deepEqual(reason('quoteHeader-company', q.noCompany), ['quote_company_missing', 'fix_in_hubspot', 'Industrious (HubSpot)', 'Create or sync the company for customer number 4040 in HubSpot: no company carries customer ID U404 (quote 8002). It usually means the customer never reached HubSpot.']);
  assert.deepEqual(reason('quoteHeader-company', q.noCustomerId), ['quote_customer_id_blank', 'fix_in_hubspot', 'Industrious (HubSpot)', 'Quote 8003 carries no customer ID, so it has no company. Check that customer number 5050 reached HubSpot and that the quote carries its customer ID.']);
  assert.deepEqual(reason('quoteHeader-company', q.twoCompanies).slice(0, 2), ['customer_on_multiple_companies', 'fix_in_hubspot']);
  assert.deepEqual(reason('icCode-company', ic.orphan).slice(0, 2), ['ic_code_company_missing', 'fix_in_hubspot']);
  assert.deepEqual(reason('icCode-company', ic.blank).slice(0, 2), ['ic_code_customer_id_blank', 'fix_in_epicor']);
  // A quote that names no contact: fix in Epicor.
  assert.deepEqual(reason('quoteHeader-contact', q.ok), ['quote_contact_number_blank', 'fix_in_epicor', 'Industrious (Epicor)', 'Add the contact to the quote in Epicor.']);

  // The percentage of the task line leaves the expected task out: 1 healthy of 3 counted.
  const tasks = groupOf(run, 'quoteTask', 'quoteHeader');
  assert.deepEqual(tasks.buckets, { healthy: 1, expected: 1, fix_in_epicor: 1, fix_in_hubspot: 0, needs_decision: 1, next_run: 0 });
  assert.deepEqual([tasks.records, tasks.healthy, tasks.counted, healthShare(tasks.healthy, tasks.counted)], [4, 1, 3, '33.3%']);
  assert.match(renderRunMarkdown(run), /\| Epicor Task to Epicor Quote \| 4 \| 1 \| 1 \| 1 \| 0 \| 1 \| 0 \| 33\.3% \|/);
  // Every line: the buckets add up to the records, and every gap is in the bucket of its reason.
  for (const group of run.health) {
    assert.equal(Object.values(group.buckets).reduce((sum, n) => sum + n, 0), group.records, group.from);
    assert.equal(group.counted, group.records - group.buckets.expected, group.from);
  }
  for (const gap of run.gaps) assert.equal(gap.bucket, bucketOf(h.mapping.linkHealth, gap.reason), gap.id);
  // And every record that is not linked is on the review list once per line.
  // (The deal with four quotes and no quote number is on its own list, Deal quote numbers; it is not a link.)
  // The checks and write rules keep lists of their own as well (the deal with four quotes is on the deal amount list).
  const items = await openItems(h, `rule_id NOT IN ('deal_quote_number', 'deal_amount', 'parts_deal', 'line_confidence', 'quote_confidence')`);
  assert.equal(items.length, run.gaps.length);
  assert.equal(new Set(items.map((item) => `${item.rule_id}|${item.hubspot_id}`)).size, items.length);
  assert.ok(items.every((item) => item.reason));
  await h.cleanup();
});

test('link health: the admin page shows the buckets of each line, the Review lists filter by bucket, and every row and CSV says why, who acts and what to do', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { q, d } = seed(fake);
  fake.advance(10);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  const requestsBefore = fake.requests.length;

  // A quote with no deal is on the review list once, under the deal ID rule, not under both rules.
  const dealItems = await openItems(h, `rule_id LIKE 'header_to_deal%'`);
  assert.deepEqual(dealItems.filter((item) => item.hubspot_id === q.noDeal), [{ rule_id: 'header_to_deal', hubspot_id: q.noDeal, status: 'missing_key', reason: 'quote_without_deal' }]);
  assert.equal(new Set(dealItems.map((item) => item.hubspot_id)).size, dealItems.length);
  assert.deepEqual(Object.fromEntries(dealItems.map((item) => [item.hubspot_id, item.reason])), {
    [q.noDeal]: 'quote_without_deal', [q.partsInquiry]: 'quote_without_deal', [q.notAnId]: 'deal_id_not_a_record_id', [q.deleted]: 'deal_id_not_found',
    [q.dupNumber]: 'quote_number_on_multiple_deals', [q.byHand]: 'deal_quote_number_pending', [q.unconfirmed]: 'deal_link_unconfirmed',
  });

  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock), env: { DRY_RUN: 'false' } });
  const { cookie } = await a.login();
  const healthRow = (text, name) => text.slice(text.indexOf('<h2>Link health</h2>'), text.indexOf('<h2>Last run</h2>')).split('<li class="health-row">').find((part) => part.includes(`<p class="health-name">${name}</p>`));
  const dealName = 'Epicor Quote <span class="health-to">to</span> Deal';
  const chips = (row) => [...row.matchAll(/<li class="chip (\w+)"><a href="([^"]+)"><strong>(\d+)<\/strong> (.*?)<\/a><\/li>/g)].map((m) => m.slice(1));

  // ---- Link Health: per-bucket counts for the line, the percentage over everything except expected ----
  const home = await a.request('GET', '/', { cookie });
  const row = healthRow(home.text, dealName);
  assert.match(row, /<p class="health-share">36\.3%<\/p>\n<p class="health-count"><strong>4<\/strong> of 11 healthy<\/p>/);
  assert.match(row, /<p class="hint">11 records\. Matched on <code>hubspot_deal_id<\/code> or <code>quote_number<\/code>\.<\/p>/);
  assert.deepEqual(chips(row), [
    ['warn', `/review/records?line=${DEAL_LINE}&amp;bucket=fix_in_epicor`, '2', 'Fix in Epicor'],
    ['warn', `/review/records?line=${DEAL_LINE}&amp;bucket=fix_in_hubspot`, '2', 'Fix in HubSpot'],
    ['warn', `/review/records?line=${DEAL_LINE}&amp;bucket=needs_decision`, '2', 'Needs decision'],
    ['quiet', `/review/records?line=${DEAL_LINE}&amp;bucket=next_run`, '1', 'Next run'],
  ]);
  assert.match(home.text, /The percentage is healthy records over all records except the expected ones\. Fix in Epicor: Industrious \(Epicor\)\. Fix in HubSpot: Industrious \(HubSpot\)\. Needs decision: Industrious, with PatchOps\./);

  // ---- the Review list of one bucket: the two quotes with no deal, the parts inquiry among them, each once ----
  const list = await a.request('GET', `/review/records?line=${DEAL_LINE}&bucket=fix_in_hubspot`, { cookie });
  assert.equal(list.status, 200);
  assert.match(list.text, /<h2>Fix in HubSpot<\/h2>\n<p class="muted">2 Epicor Quote records\. Owner unless a reason names another: Industrious \(HubSpot\)\.<\/p>/);
  assert.match(list.text, /<thead><tr><th>Epicor Quote<\/th><th>ID on the record<\/th><th>Detail<\/th><th>Parts inquiry<\/th><th>Reason<\/th><th>Owner<\/th><th>Action<\/th><th>On the list since<\/th><\/tr><\/thead>/);
  const since = '2026-11-01 00:10 UTC';
  assert.deepEqual(rowsOf(list.text), [
    `<tr><td data-label="Epicor Quote">${quoteLink(q.noDeal)}<span class="sub">Quote 7003</span></td><td data-label="ID on the record"><code>hubspot_deal_id=</code></td><td data-label="Detail" class="detail"></td><td data-label="Parts inquiry"><span class="muted">blank</span></td><td data-label="Reason" class="detail">Quote has no deal<span class="sub">Fix in HubSpot</span></td><td data-label="Owner">Industrious (HubSpot)</td><td data-label="Action" class="detail">Create the deal for this quote.</td><td data-label="On the list since" class="nowrap">${since}</td></tr>`,
    `<tr><td data-label="Epicor Quote">${quoteLink(q.partsInquiry)}<span class="sub">Quote 7004</span></td><td data-label="ID on the record"><code>hubspot_deal_id=</code></td><td data-label="Detail" class="detail"></td><td data-label="Parts inquiry">Y</td><td data-label="Reason" class="detail">Quote has no deal<span class="sub">Fix in HubSpot</span></td><td data-label="Owner">Industrious (HubSpot)</td><td data-label="Action" class="detail">Create the deal for this quote.</td><td data-label="On the list since" class="nowrap">${since}</td></tr>`,
  ]);
  // The filter: every bucket of the line with its count, the one shown marked.
  assert.ok(list.text.includes(`<p class="filters"><span class="filters-label">Show</span> <a href="/review/records?line=${DEAL_LINE}">All 7</a> <a href="/review/records?line=${DEAL_LINE}&amp;bucket=fix_in_epicor">Fix in Epicor 2</a> <strong aria-current="true">Fix in HubSpot 2</strong> <a href="/review/records?line=${DEAL_LINE}&amp;bucket=needs_decision">Needs decision 2</a> <a href="/review/records?line=${DEAL_LINE}&amp;bucket=next_run">Next run 1</a></p>`));

  // Each bucket holds its own records, and together they are the line: no quote is on two of them.
  const idsOn = async (bucket) => rowsOf((await a.request('GET', `/review/records?line=${DEAL_LINE}&bucket=${bucket}`, { cookie })).text).map((r) => r.match(/record\/[^/]+\/(\d+)"/)[1]);
  const byBucket = {};
  for (const bucket of ['fix_in_epicor', 'fix_in_hubspot', 'needs_decision', 'next_run']) byBucket[bucket] = await idsOn(bucket);
  assert.deepEqual(byBucket, {
    fix_in_epicor: [q.notAnId, q.deleted],
    fix_in_hubspot: [q.noDeal, q.partsInquiry],
    needs_decision: [q.dupNumber, q.unconfirmed],
    next_run: [q.byHand],
  });
  const all = rowsOf((await a.request('GET', `/review/records?line=${DEAL_LINE}`, { cookie })).text);
  assert.equal(all.length, 7);
  // The actions name the quote, and the deals are links into the portal.
  const fixInEpicor = rowsOf((await a.request('GET', `/review/records?line=${DEAL_LINE}&bucket=fix_in_epicor`, { cookie })).text);
  assert.ok(fixInEpicor[0].includes('<td data-label="Reason" class="detail">HubSpot deal id is not a record id<span class="sub">Fix in Epicor</span></td><td data-label="Owner">Industrious (Epicor)</td><td data-label="Action" class="detail">Correct or clear the HubSpot deal id on quote 7005 in Epicor.</td>'));
  assert.ok(fixInEpicor[1].includes('<td data-label="Action" class="detail">Correct or clear the HubSpot deal id on quote 7006 in Epicor.</td>'));
  const decisions = rowsOf((await a.request('GET', `/review/records?line=${DEAL_LINE}&bucket=needs_decision`, { cookie })).text);
  const dealLink = (id) => `<a class="ext" href="https://app.hubspot.com/contacts/${PORTAL}/record/0-3/${id}" target="_blank" rel="noopener noreferrer">${id}</a>`;
  assert.ok(decisions[0].includes(`matches Deal ${dealLink(d.dupA)}, ${dealLink(d.dupB)}`), decisions[0]);
  assert.ok(decisions[0].includes(`<td data-label="Action" class="detail">Quote number 7008 is on more than one deal (${d.dupA}, ${d.dupB}). Decide which deal the quote belongs to, then clear the quote number on the other deals or link the quote by hand.</td>`));

  // ---- the CSV of a bucket: the columns there were, then reason, owner, action and the parts inquiry flag ----
  const csv = await a.request('GET', `/review/records.csv?line=${DEAL_LINE}&bucket=fix_in_hubspot`, { cookie });
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('content-disposition'), 'attachment; filename="review-quoteHeader-deal-fix_in_hubspot-2026-11-01.csv"');
  const iso = '2026-11-01T00:10:00.000Z';
  assert.deepEqual(csvLines(csv.text), [
    'Epicor Quote record ID,HubSpot link,Reason,ID on the record,Detail,On the list since,Quote number,Gap reason,Reason code,Bucket,Owner,Action,Parts inquiry',
    `${q.noDeal},${quoteUrl(q.noDeal)},No ID,hubspot_deal_id=,,${iso},7003,Quote has no deal,quote_without_deal,Fix in HubSpot,Industrious (HubSpot),Create the deal for this quote.,`,
    `${q.partsInquiry},${quoteUrl(q.partsInquiry)},No ID,hubspot_deal_id=,,${iso},7004,Quote has no deal,quote_without_deal,Fix in HubSpot,Industrious (HubSpot),Create the deal for this quote.,Y`,
  ]);
  const whole = csvLines((await a.request('GET', `/review/records.csv?line=${DEAL_LINE}`, { cookie })).text);
  assert.equal(whole.length, 8);
  assert.equal(whole.filter((line) => line.startsWith(`${q.noDeal},`)).length, 1);
  // One reason on its own.
  const oneReason = csvLines((await a.request('GET', `/review/records.csv?line=${DEAL_LINE}&reason=deal_id_not_found`, { cookie })).text);
  assert.deepEqual(oneReason.slice(1).map((line) => line.split(',')[0]), [q.deleted]);

  // ---- the Review overview: the line by reason, with bucket and owner ----
  const overview = await a.request('GET', '/review', { cookie });
  const block = overview.text.split('<section class="review-pair"').find((part) => part.startsWith(` id="${DEAL_LINE}"`));
  const reasonRows = [...block.matchAll(/<span class="sub"><code>(\w+)<\/code><\/span><\/td><td data-label="Bucket">(.*?)<\/td><td data-label="Owner">(.*?)<\/td><td class="num" data-label="Records"><a href="[^"]+reason=(\w+)">(\d+)<\/a>/g)].map((m) => [m[1], m[2], m[3], m[5]]);
  assert.deepEqual(reasonRows, [
    ['deal_id_not_a_record_id', 'Fix in Epicor', 'Industrious (Epicor)', '1'],
    ['deal_id_not_found', 'Fix in Epicor', 'Industrious (Epicor)', '1'],
    ['quote_without_deal', 'Fix in HubSpot', 'Industrious (HubSpot)', '2'],
    ['deal_link_unconfirmed', 'Needs decision', 'Industrious, with PatchOps', '1'],
    ['quote_number_on_multiple_deals', 'Needs decision', 'Industrious, with PatchOps', '1'],
    ['deal_quote_number_pending', 'Next run', 'The service', '1'],
  ]);

  // None of these pages called HubSpot, and the only links that leave the site go to portal 44686929.
  assert.equal(fake.requests.length, requestsBefore);
  for (const text of [home.text, list.text, overview.text]) {
    assert.doesNotMatch(text, /<script|<[^>]*\sstyle=|javascript:/i);
    for (const [, href] of text.matchAll(/<a [^>]*href="([^"]+)"/g)) assert.ok(href.startsWith('/') || href.startsWith(`https://app.hubspot.com/contacts/${PORTAL}/record/`), href);
  }
  await a.close();

  // ---- the buckets are the mapping's: move a reason, and the same stored run and lists follow, with no new run ----
  const moved = rawMapping();
  moved.linkHealth.reasons.quote_without_deal = { bucket: 'expected', owner: 'Becky', title: 'Quote has no deal (agreed)', action: 'Nothing to do for quote {quoteNumber}.' };
  const b = await startAdmin(h, { mapping: normalizeMapping(moved), now: () => new Date(fake.clock), env: { DRY_RUN: 'false' } });
  const signedIn = await b.login();
  const movedRow = healthRow((await b.request('GET', '/', { cookie: signedIn.cookie })).text, dealName);
  // 4 healthy of the 9 that count: the two quotes with no deal are expected now.
  assert.match(movedRow, /<p class="health-share">44\.4%<\/p>\n<p class="health-count"><strong>4<\/strong> of 9 healthy<\/p>/);
  assert.match(movedRow, /<p class="hint">11 records, 2 expected and left out of the percentage\./);
  assert.deepEqual(chips(movedRow).map((chip) => [chip[2], chip[3]]), [['2', 'Expected'], ['2', 'Fix in Epicor'], ['2', 'Needs decision'], ['1', 'Next run']]);
  const movedCsv = csvLines((await b.request('GET', `/review/records.csv?line=${DEAL_LINE}&bucket=expected`, { cookie: signedIn.cookie })).text);
  assert.equal(movedCsv.length, 3);
  assert.ok(movedCsv[1].endsWith(',7003,Quote has no deal (agreed),quote_without_deal,Expected,Becky,Nothing to do for quote 7003.,'), movedCsv[1]);
  assert.equal(csvLines((await b.request('GET', `/review/records.csv?line=${DEAL_LINE}&bucket=fix_in_hubspot`, { cookie: signedIn.cookie })).text).length, 1);
  assert.equal(fake.requests.length, requestsBefore);
  await b.close();
  await h.cleanup();
});
