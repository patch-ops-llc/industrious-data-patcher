import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { listedQuoteNumberProperty, loadMapping, mappingProblems, normalizeMapping } from '../src/config.js';
import { executeRun } from '../src/engine/run.js';
import { writeRunReport } from '../src/report.js';
import { reviewCatalog } from '../src/review.js';
import { startAdmin } from './admin-helpers.js';
import { makePortalHarness, P, SHIPPED_MAPPING_FILE } from './helpers.js';

const PORTAL = '44686929';
const RULE = 'header_to_deal';
const quoteUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/${P.quote}/${id}`;
const csvLines = (text) => text.replace(/^\uFEFF/, '').trim().split('\r\n');
const SIX = 'record ID,HubSpot link,Reason,ID on the record,Detail,On the list since';
// What every download ends with since Link Health has reasons: why, who acts, what to do; and for quotes, whether it is a parts inquiry.
const WHY = 'Gap reason,Reason code,Bucket,Owner,Action';
const notFound = (quoteNumber, partsInquiry = '') => `"HubSpot deal id points at no deal (deleted, or never a deal)",deal_id_not_found,Fix in Epicor,Industrious (Epicor),Correct or clear the HubSpot deal id on quote ${quoteNumber} in Epicor.,${partsInquiry}`;

function seed(fake) {
  const quote = (properties) => fake.addRecord(P.quote, { customer_uid: '', amount: '10', ...properties });
  const q = {
    // hubspot_deal_id names a deal that does not exist: the "no match" rows of this rule.
    noMatch: quote({ quote_number: '8809127', hubspot_deal_id: '900000001' }),
    noMatchOther: quote({ quote_number: '8809128', hubspot_deal_id: '900000002' }),
    noMatchBlankNumber: quote({ quote_number: '', hubspot_deal_id: '900000003' }),
    noMatchFormula: quote({ quote_number: '=1+1', hubspot_deal_id: '900000004' }),
    // No hubspot_deal_id at all.
    noId: quote({ quote_number: '8809130', hubspot_deal_id: '' }),
  };
  // A task and a line that match no quote, for the lists of the other rules.
  const task = fake.addRecord(P.task, { quote_id: '4444', key1: '7000' });
  const line = fake.addRecord(P.line, { quote_number: '5555' });
  return { q, task, line };
}

test('unmatched export: the shipped mapping lists the quote number for the hubspot_deal_id rule only', () => {
  const mapping = loadMapping(SHIPPED_MAPPING_FILE);
  assert.deepEqual(mappingProblems(mapping), []);
  assert.deepEqual(mapping.rules.filter((r) => r.listQuoteNumber).map((r) => r.id), [RULE]);
  const rule = mapping.rules.find((r) => r.id === RULE);
  // The quote number property that was already mapped.
  assert.equal(listedQuoteNumberProperty(mapping, rule), 'quote_number');
  assert.equal(listedQuoteNumberProperty(mapping, mapping.rules.find((r) => r.id === 'header_to_deal_by_quote_number')), null);
  const catalog = reviewCatalog(mapping);
  assert.deepEqual(catalog.rules.filter((r) => r.quoteNumberProperty).map((r) => [r.id, r.quoteNumberProperty]), [[RULE, 'quote_number']]);

  const raw = JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
  raw.rules.find((r) => r.id === RULE).listQuoteNumber = 'yes';
  assert.match(mappingProblems(normalizeMapping(raw)).join('\n'), /rules\.header_to_deal\.listQuoteNumber must be true or false/);
  const noProperty = JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
  noProperty.rules.find((r) => r.id === 'tasks_to_header').listQuoteNumber = true;
  delete noProperty.objects.quoteTask.properties.quoteNumber;
  assert.match(mappingProblems(normalizeMapping(noProperty)).join('\n'), /rules\.tasks_to_header\.listQuoteNumber/);
});

test('unmatched export: the quotes the hubspot_deal_id rule could not match are listed with their Epicor quote number after the six columns there were; the existing columns are unchanged', async () => {
  // The rules' own lists; the orphan archive step is off here (test/orphan-archive.test.js covers it).
  const h = await makePortalHarness({ mutateMapping: (m) => { m.orphanArchive.enabled = false; } });
  const { fake } = h;
  const { q, task, line } = seed(fake);
  fake.updateRecord(P.quote, q.noMatchOther, { parts_inquiry_y_n: 'Y' });
  fake.advance(10);

  // ---- the run report (dry run and live run alike) ----
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  const rule = h.rule(dry, RULE);
  assert.equal(rule.noTarget, 4);
  assert.equal(rule.missingKey, 1);
  const noMatch = rule.unresolved.find((u) => u.id === q.noMatch);
  assert.deepEqual([noMatch.status, noMatch.key, noMatch.context], ['no_target', 'hubspot_deal_id=900000001', { quote: { quoteNumber: '8809127' } }]);
  const report = fs.readFileSync(writeRunReport(h.outputDir, dry).unresolved, 'utf8').trim().split('\n');
  assert.equal(report[0], 'rule,record_id,status,epicor_key,detail,reason,quote_number,customer_level_contact_ids,ship_to_contact_ids,other_ship_to_contact_ids,candidates_already_linked');
  assert.ok(report.includes(`${RULE},${q.noMatch},no_target,hubspot_deal_id=900000001,no Deal found,,8809127,,,,`));
  assert.ok(report.includes(`${RULE},${q.noMatchOther},no_target,hubspot_deal_id=900000002,no Deal found,,8809128,,,,`));
  assert.ok(report.includes(`${RULE},${q.noMatchBlankNumber},no_target,hubspot_deal_id=900000003,no Deal found,,,,,,`));
  assert.ok(report.includes(`${RULE},${q.noMatchFormula},no_target,hubspot_deal_id=900000004,no Deal found,,=1+1,,,,`));
  assert.ok(report.some((row) => row.startsWith(`${RULE},${q.noId},missing_key,`) && row.endsWith(',8809130,,,,')));
  // The other rules' rows are as they were: no quote number.
  const taskRow = report.find((row) => row.startsWith(`tasks_to_header,${task},no_target,`));
  assert.ok(taskRow.endsWith(',,,,,,'), taskRow);
  assert.ok(report.find((row) => row.startsWith(`lines_to_header,${line},no_target,`)).endsWith(',,,,,,'));
  // The quote number rule lists the same quotes (they have no deal at all) without the extra value.
  assert.ok(report.find((row) => row.startsWith(`header_to_deal_by_quote_number,${q.noMatch},no_target,`)).endsWith(',,,,,,'));

  // ---- the Review page and its CSV download, after a live run ----
  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(live, RULE).noTarget, 4);
  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();

  const csv = await a.request('GET', `/review/records.csv?rule=${RULE}&status=no_target`, { cookie });
  assert.equal(csv.status, 200);
  const lines = csvLines(csv.text);
  // The six columns there were, in the same order, then the quote number, then the reason columns and the parts inquiry flag.
  assert.equal(lines[0], `Epicor Quote ${SIX},Quote number,${WHY},Parts inquiry`);
  assert.equal(lines.length, 5);
  const since = '2026-11-01T00:40:00.000Z';
  // A quote number that starts like a formula is written as text in the download, like every other cell.
  assert.deepEqual(lines.slice(1), [
    `${q.noMatch},${quoteUrl(q.noMatch)},No match,hubspot_deal_id=900000001,no Deal found,${since},8809127,${notFound('8809127')}`,
    `${q.noMatchOther},${quoteUrl(q.noMatchOther)},No match,hubspot_deal_id=900000002,no Deal found,${since},8809128,${notFound('8809128', 'Y')}`,
    `${q.noMatchBlankNumber},${quoteUrl(q.noMatchBlankNumber)},No match,hubspot_deal_id=900000003,no Deal found,${since},,${notFound('(blank)')}`,
    `${q.noMatchFormula},${quoteUrl(q.noMatchFormula)},No match,hubspot_deal_id=900000004,no Deal found,${since},'=1+1,${notFound('=1+1')}`,
  ]);
  // The rule's other lists carry it too. A quote with no deal ID and no deal is to be given a deal in HubSpot.
  const noIdCsv = csvLines((await a.request('GET', `/review/records.csv?rule=${RULE}&status=missing_key`, { cookie })).text);
  assert.equal(noIdCsv[0], `Epicor Quote ${SIX},Quote number,${WHY},Parts inquiry`);
  assert.ok(noIdCsv[1].startsWith(`${q.noId},${quoteUrl(q.noId)},`) && noIdCsv[1].endsWith(`,${since},8809130,Quote has no deal,quote_without_deal,Fix in HubSpot,Industrious (HubSpot),Create the deal for this quote.,`), noIdCsv[1]);

  // The page shows the quote number under the record link.
  const page = await a.request('GET', `/review/records?rule=${RULE}&status=no_target`, { cookie });
  assert.equal(page.status, 200);
  const rows = page.text.split('<tbody>')[1].split('</tbody>')[0].trim().split('\n');
  assert.equal(rows.length, 4);
  assert.ok(rows.find((r) => r.includes(`href="${quoteUrl(q.noMatch)}"`)).includes('<span class="sub">Quote 8809127</span>'));
  assert.ok(!rows.find((r) => r.includes(`href="${quoteUrl(q.noMatchBlankNumber)}"`)).includes('<span class="sub">Quote '));
  // And whether the quote is a parts inquiry, so those can be told apart.
  assert.match(page.text, /<th>Detail<\/th><th>Parts inquiry<\/th><th>Reason<\/th><th>Owner<\/th><th>Action<\/th>/);
  assert.ok(rows.find((r) => r.includes(`href="${quoteUrl(q.noMatchOther)}"`)).includes('<td data-label="Parts inquiry">Y</td>'));
  assert.ok(rows.find((r) => r.includes(`href="${quoteUrl(q.noMatch)}"`)).includes('<td data-label="Parts inquiry"><span class="muted">blank</span></td>'));

  // Every other rule's download has the six columns it had, then the reason columns, and no quote number.
  // The line list ends with the line's Quoted flag, which the mapping shows for lines.
  const others = [
    ['tasks_to_header', 'no_target', 'Epicor Task', 'task_quote_missing', ''], ['lines_to_header', 'no_target', 'Epicor Quote Line Item', 'line_quote_missing', ',Quoted'],
  ];
  for (const [ruleId, status, label, code, added] of others) {
    const other = csvLines((await a.request('GET', `/review/records.csv?rule=${ruleId}&status=${status}`, { cookie })).text);
    assert.equal(other[0], `${label} ${SIX},${WHY}${added}`, ruleId);
    assert.ok(other.length > 1, ruleId);
    for (const row of other.slice(1)) assert.ok(row.includes(`,${since},`) && row.includes(`,${code},Fix in Epicor,Industrious (Epicor),`), row);
  }
  // The quote number rule lists none of these quotes: each is on the list once, under the deal ID rule.
  const byNumber = csvLines((await a.request('GET', `/review/records.csv?rule=header_to_deal_by_quote_number&status=no_target`, { cookie })).text);
  assert.deepEqual(byNumber, [`Epicor Quote ${SIX},${WHY},Parts inquiry`]);
  // The list of the whole line has every quote once, with its quote number.
  const lineCsv = csvLines((await a.request('GET', '/review/records.csv?line=quoteHeader-deal', { cookie })).text);
  assert.equal(lineCsv[0], `Epicor Quote ${SIX},Quote number,${WHY},Parts inquiry`);
  assert.deepEqual(lineCsv.slice(1).map((row) => row.split(',')[0]).sort(), Object.values(q).map(String).sort());

  // A row that was on the list before these changes has no quote number and no reason stored; the next live run fills them in.
  await h.db.query('UPDATE review_items SET context = NULL, reason = NULL, vars = NULL WHERE rule_id = $1', [RULE]);
  const stale = csvLines((await a.request('GET', `/review/records.csv?rule=${RULE}&status=no_target`, { cookie })).text);
  assert.equal(stale[1], `${q.noMatch},${quoteUrl(q.noMatch)},No match,hubspot_deal_id=900000001,no Deal found,${since},,Not classified yet,unclassified,Needs decision,PatchOps,The next live run gives this record its reason.,`);
  fake.advance(30);
  await executeRun(h.ctx(), { mode: 'incremental' });
  const filled = csvLines((await a.request('GET', `/review/records.csv?rule=${RULE}&status=no_target`, { cookie })).text);
  assert.equal(filled[1], `${q.noMatch},${quoteUrl(q.noMatch)},No match,hubspot_deal_id=900000001,no Deal found,${since},8809127,${notFound('8809127')}`);

  // A quote number that changes in Epicor shows on the list after the next run.
  fake.advance(30);
  fake.updateRecord(P.quote, q.noMatchBlankNumber, { quote_number: '8809129' });
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  const changed = csvLines((await a.request('GET', `/review/records.csv?rule=${RULE}&status=no_target`, { cookie })).text);
  assert.equal(changed[3], `${q.noMatchBlankNumber},${quoteUrl(q.noMatchBlankNumber)},No match,hubspot_deal_id=900000003,no Deal found,${since},8809129,${notFound('8809129')}`);

  // Nothing was written for these quotes at any point, and no association was removed.
  assert.ok(fake.writes.every((w) => w.kind !== 'archive' && w.kind !== 'update'));
  await a.close();
  await h.cleanup();
});

test('unmatched export: without listQuoteNumber the download has the six columns it always had, followed by the reason columns', async () => {
  const h = await makePortalHarness({ mutateMapping: (m) => { delete m.rules.find((r) => r.id === RULE).listQuoteNumber; } });
  const { fake } = h;
  const { q } = seed(fake);
  fake.advance(10);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(live, RULE).unresolved.find((u) => u.id === q.noMatch).context, undefined);
  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();
  const lines = csvLines((await a.request('GET', `/review/records.csv?rule=${RULE}&status=no_target`, { cookie })).text);
  assert.equal(lines[0], `Epicor Quote ${SIX},${WHY},Parts inquiry`);
  assert.equal(lines[1], `${q.noMatch},${quoteUrl(q.noMatch)},No match,hubspot_deal_id=900000001,no Deal found,2026-11-01T00:10:00.000Z,${notFound('8809127')}`);
  await a.close();
  await h.cleanup();
});
