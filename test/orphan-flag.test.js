import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { loadSettings, mappingProblems, normalizeMapping } from '../src/config.js';
import { executeRun } from '../src/engine/run.js';
import { runPreflight } from '../src/preflight.js';
import { renderRunMarkdown, summaryLines } from '../src/report.js';
import { makePortalHarness, P, seedPortalSchemaBare } from './helpers.js';

// Orphans are flagged, not archived (Zach's decision of 2026-12-16): an
// orphan line or task past the grace period gets the checkbox "Waiting for
// quote header", a property the service owns, and loses it when its quote
// arrives. What was archived before that and did not come back from Jitterbit
// is created again. Shipped mapping, fake portal laid out like the real one.

const HOUR = 3_600_000;
const FLAG = 'waiting_for_quote_header';
const LINES = 'quoteLine-quoteHeader';
const TASKS = 'quoteTask-quoteHeader';
const target = (run, id) => run.orphanArchive.targets.find((t) => t.id === id);
const reasonOf = (run, line, id) => run.gaps.find((g) => g.line === line && g.id === String(id))?.reason;
const flagOf = (fake, type, id) => fake.record(type, id).properties[FLAG] || null;
const flagWrites = (fake) => fake.writes.filter((w) => w.kind === 'update' && w.inputs.some((i) => FLAG in (i.properties || {})));
const creates = (fake, type) => fake.writes.filter((w) => w.kind === 'create' && w.type === type).flatMap((w) => w.inputs);
const flagLog = async (h) => (await h.db.query('SELECT object_key, hubspot_id, record_key, quote_number, property, value, reason, run_id FROM record_flag_changes ORDER BY id')).rows;
const archiveLog = async (h) => (await h.db.query('SELECT object_key, hubspot_id, record_key, outcome, live_hubspot_id, outcome_run_id, restored_properties FROM record_archives ORDER BY id')).rows;
const old = (fake) => ({ at: fake.clock - 48 * HOUR });

test('owned properties: a dry run only says they are missing; the first live run creates each as a single checkbox and flags in the same run; nothing is created twice', async () => {
  const h = await makePortalHarness({ seed: seedPortalSchemaBare });
  const { fake } = h;
  const line = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false' }, old(fake));
  const task = fake.addRecord(P.task, { quote_id: '9001', key1: '6000', task_id: 'T-1' }, old(fake));
  fake.advance(10);

  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(dry.status, 'ok');
  assert.deepEqual(fake.writes, []);
  assert.deepEqual(dry.ownedProperties.map((p) => [p.object, p.name, p.label, p.status]), [
    ['quoteLine', FLAG, 'Waiting for quote header', 'missing'],
    ['quoteTask', FLAG, 'Waiting for quote header', 'missing'],
    ['deal', 'created_by_cleanup_service', 'Created by cleanup service', 'missing'],
  ]);
  assert.deepEqual([target(dry, 'lines').flag.state, target(dry, 'lines').flag.usable, target(dry, 'lines').flag.wouldSet, target(dry, 'tasks').flag.wouldSet], ['missing', false, 1, 1]);
  assert.equal(reasonOf(dry, LINES, line), 'orphan_flag_pending');
  assert.match(summaryLines(dry).join('\n'), /Flag "Waiting for quote header" \(waiting_for_quote_header\): 0 carry it, 1 would be flagged, 0 would be cleared\. The property is not in HubSpot yet; the first live run creates it\./);
  assert.match(renderRunMarkdown(dry), /\| Epicor Quote Line Item \(2-45402132\) \| Waiting for quote header \| waiting_for_quote_header \| not in HubSpot; a live run creates it \|/);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  assert.deepEqual(live.ownedProperties.map((p) => p.status), ['created', 'created', 'created']);
  const made = fake.writes.filter((w) => w.kind === 'create-property');
  assert.deepEqual(made.map((w) => [w.type, w.property.name, w.property.label, w.property.groupName, w.property.type, w.property.fieldType, w.property.formField]), [
    [P.line, FLAG, 'Waiting for quote header', 'epicor_quote_line_items_information', 'enumeration', 'booleancheckbox', false],
    [P.task, FLAG, 'Waiting for quote header', 'epicor_tasks_information', 'enumeration', 'booleancheckbox', false],
    ['deals', 'created_by_cleanup_service', 'Created by cleanup service', 'dealinformation', 'enumeration', 'booleancheckbox', false],
  ]);
  // A checkbox as the portal has them: Yes is "true", No is "false".
  assert.deepEqual(made[0].property.options.map((o) => [o.label, o.value]), [['Yes', 'true'], ['No', 'false']]);
  assert.ok(made.every((w) => w.property.description.length > 20));
  // The property is created before anything is read, so the same run can flag.
  assert.deepEqual([flagOf(fake, P.line, line), flagOf(fake, P.task, task)], ['true', 'true']);
  assert.deepEqual([target(live, 'lines').flag.set, target(live, 'tasks').flag.set], [1, 1]);
  assert.match(renderRunMarkdown(live), /\| Deal \(deals\) \| Created by cleanup service \| created_by_cleanup_service \| created in this run \|/);
  assert.ok(h.logs.some((entry) => entry.msg === 'owned property created' && entry.property === FLAG && entry.object === 'quoteLine'));

  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual(next.ownedProperties.map((p) => p.status), ['exists', 'exists', 'exists']);
  assert.equal(fake.writes.filter((w) => w.kind === 'create-property').length, 3);
  assert.deepEqual([target(next, 'lines').flag.alreadySet, target(next, 'lines').flag.set], [1, 0]);
  await h.cleanup();
});

test('owned properties: a property that exists and is not a checkbox is never changed and never written; a property HubSpot refuses to create is reported; either way the run completes with errors and nothing is flagged', async () => {
  // Someone created a text property with the service's name.
  const taken = await makePortalHarness({
    seed: (fake) => {
      seedPortalSchemaBare(fake);
      fake.defineProperty(P.line, { name: FLAG, label: 'Something else', type: 'string', fieldType: 'text' });
    },
  });
  const line = taken.fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false' }, old(taken.fake));
  taken.fake.advance(10);
  const run = await executeRun(taken.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'completed_with_errors');
  const owned = run.ownedProperties.find((p) => p.object === 'quoteLine');
  assert.equal(owned.status, 'unusable');
  assert.match(owned.error, /the property exists as string\/text and has no choice "true"; it must be a single checkbox/);
  assert.deepEqual(flagWrites(taken.fake), []);
  assert.equal(flagOf(taken.fake, P.line, line), null);
  assert.deepEqual([target(run, 'lines').flag.usable, target(run, 'lines').flag.wouldSet, target(run, 'lines').flag.set], [false, 1, 0]);
  assert.equal(reasonOf(run, LINES, line), 'orphan_flag_pending');
  assert.match(summaryLines(run).join('\n'), /The property could not be created or used in HubSpot, so no flag was written\./);
  assert.equal(taken.fake.types.get(P.line).props.get(FLAG).label, 'Something else');
  const pre = await runPreflight(taken.ctx({ dryRun: true }));
  assert.equal(pre.ok, false);
  assert.ok(pre.checks.some((c) => !c.ok && c.name === `owned property quoteLine.${FLAG} ("Waiting for quote header")`));
  await taken.cleanup();

  // The token may not create properties: reported, and tried again by the next run.
  const refused = await makePortalHarness({ seed: seedPortalSchemaBare });
  refused.fake.addRecord(P.task, { quote_id: '9001', key1: '6000', task_id: 'T-1' }, old(refused.fake));
  refused.fake.advance(10);
  refused.fake.failNext({ method: 'POST', pathIncludes: '/crm/properties/', status: 403, times: 3 });
  const failed = await executeRun(refused.ctx(), { mode: 'incremental' });
  assert.equal(failed.status, 'completed_with_errors');
  assert.deepEqual(failed.ownedProperties.map((p) => p.status), ['failed', 'failed', 'failed']);
  assert.match(failed.ownedProperties[0].error, /^403: /);
  assert.deepEqual(flagWrites(refused.fake), []);
  refused.fake.advance(30);
  const retried = await executeRun(refused.ctx(), { mode: 'incremental' });
  assert.equal(retried.status, 'ok');
  assert.deepEqual(retried.ownedProperties.map((p) => p.status), ['created', 'created', 'created']);
  assert.equal(target(retried, 'tasks').flag.set, 1);
  await refused.cleanup();
});

test('preflight: the owned properties are checked read-only; missing is fine because the first live run creates them', async () => {
  const bare = await makePortalHarness({ seed: seedPortalSchemaBare });
  const before = await runPreflight(bare.ctx({ dryRun: true }));
  assert.equal(before.ok, true);
  const check = (result, name) => result.checks.find((c) => c.name === name);
  assert.equal(check(before, `owned property quoteLine.${FLAG} ("Waiting for quote header")`).detail, 'not in HubSpot yet: the first live run creates it as a single checkbox in the group epicor_quote_line_items_information');
  assert.equal(check(before, 'owned property deal.created_by_cleanup_service ("Created by cleanup service")').detail, 'not in HubSpot yet: the first live run creates it as a single checkbox in the group dealinformation');
  assert.match(check(before, `property quoteTask.waitingForHeader (${FLAG})`).detail, /a property the service owns, and not on this object yet: the first live run creates it/);
  assert.ok(bare.fake.requests.every((r) => r.method === 'GET'));
  await bare.cleanup();

  const there = await makePortalHarness();
  const after = await runPreflight(there.ctx({ dryRun: true }));
  assert.equal(after.ok, true);
  assert.equal(check(after, `owned property quoteTask.${FLAG} ("Waiting for quote header")`).detail, 'in HubSpot, type enumeration/booleancheckbox');
  await there.cleanup();
});

test('flag: set once an orphan is past the grace period, kept while it waits, cleared in the run that links it to its quote, and every change is logged', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  const line = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false' }, old(fake));
  const blank = fake.addRecord(P.line, { quote_number: '9002', line_item_id: 'L-2' }, old(fake));
  const fresh = fake.addRecord(P.line, { quote_number: '9003', line_item_id: 'L-3', quoted: 'false' });
  const task = fake.addRecord(P.task, { quote_id: '9001', key1: '6500', task_id: 'T-1' }, old(fake));
  const lowTask = fake.addRecord(P.task, { quote_id: '9001', key1: '100', task_id: 'T-2' }, old(fake));
  fake.advance(10);

  // DRY_RUN: the report says what would be flagged and nothing is written, to HubSpot or to the log.
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual(fake.writes, []);
  assert.deepEqual([target(dry, 'lines').flag.wouldSet, target(dry, 'lines').flag.set, target(dry, 'tasks').flag.wouldSet], [2, 0, 1]);
  assert.equal(reasonOf(dry, LINES, line), 'orphan_flag_pending');
  assert.equal(await h.count('record_flag_changes'), 0);
  assert.match(summaryLines(dry).join('\n'), /Orphan lines \(flagged, not archived; this was a dry run, so nothing was written\): .* Flag "Waiting for quote header" \(waiting_for_quote_header\): 0 carry it, 2 would be flagged, 0 would be cleared\./);

  // Live: the two lines and the task past the grace period get the flag; the fresh line and the task below the Key1 cutoff do not.
  fake.advance(30);
  const first = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(first.status, 'ok');
  assert.deepEqual([flagOf(fake, P.line, line), flagOf(fake, P.line, blank), flagOf(fake, P.line, fresh), flagOf(fake, P.task, task), flagOf(fake, P.task, lowTask)], ['true', 'true', null, 'true', null]);
  assert.deepEqual(fake.archived, []);
  assert.equal(await h.count('record_archives'), 0);
  // Only the flag is written on those records: one property, nothing else.
  for (const write of flagWrites(fake)) for (const input of write.inputs) assert.deepEqual(input.properties, { [FLAG]: 'true' });
  assert.deepEqual((await flagLog(h)).map((row) => [row.object_key, row.hubspot_id, row.record_key, row.quote_number, row.property, row.value, row.reason, row.run_id]), [
    ['quoteLine', line, 'L-1', '9001', FLAG, 'true', 'orphan_lines', first.runId],
    ['quoteLine', blank, 'L-2', '9002', FLAG, 'true', 'orphan_lines', first.runId],
    ['quoteTask', task, 'T-1', '9001', FLAG, 'true', 'orphan_tasks', first.runId],
  ]);
  // What the database holds is read back and reported, and each change is a line in the service log.
  assert.deepEqual([target(first, 'lines').flag.logged, target(first, 'tasks').flag.logged], [{ set: 2, cleared: 0 }, { set: 1, cleared: 0 }]);
  assert.equal(h.logs.filter((entry) => entry.msg === 'flag set' && entry.runId === first.runId).length, 3);
  // Link Health: flagged is expected, so it is left out of the percentage; the fresh line waits for the next run.
  assert.equal(reasonOf(first, LINES, line), 'orphan_waiting_for_header');
  assert.equal(reasonOf(first, TASKS, task), 'orphan_waiting_for_header');
  assert.equal(reasonOf(first, LINES, fresh), 'orphan_in_grace');
  assert.equal(reasonOf(first, TASKS, lowTask), 'task_key1_below_cutoff');
  const health = first.health.find((g) => g.from === 'quoteLine');
  assert.deepEqual([health.buckets.expected, health.reasons.orphan_waiting_for_header], [2, 2]);
  const gap = first.gaps.find((g) => g.line === LINES && g.id === line);
  assert.equal(gap.bucket, 'expected');

  // The next run writes nothing more: the flag is there.
  fake.advance(30);
  const writesBefore = fake.writes.length;
  const second = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(fake.writes.length, writesBefore);
  assert.deepEqual([target(second, 'lines').flag.alreadySet, target(second, 'lines').flag.set, target(second, 'lines').flag.cleared], [2, 0, 0]);
  assert.equal(reasonOf(second, LINES, line), 'orphan_waiting_for_header');
  assert.equal(await h.count('record_flag_changes'), 3);

  // Epicor sends the quote: the run links the line and the task to it and clears their flags in the same run.
  const quote = fake.addRecord(P.quote, { quote_number: '9001', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0' });
  // The other line turns out to be quoted: it is no longer an orphan that qualifies, so it loses the flag as well.
  fake.updateRecord(P.line, blank, { quoted: 'true' });
  fake.advance(30);
  const third = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(third.status, 'ok');
  assert.deepEqual(fake.associated(P.line, line, P.quote), [quote]);
  assert.deepEqual(fake.associated(P.task, task, P.quote), [quote]);
  assert.deepEqual([flagOf(fake, P.line, line), flagOf(fake, P.line, blank), flagOf(fake, P.task, task)], [null, null, null]);
  assert.deepEqual([target(third, 'lines').flag.cleared, target(third, 'tasks').flag.cleared, target(third, 'lines').flag.logged], [2, 1, { set: 0, cleared: 2 }]);
  assert.equal(reasonOf(third, LINES, line), undefined);
  assert.equal(reasonOf(third, LINES, blank), 'line_quote_missing');
  assert.deepEqual((await flagLog(h)).slice(3).map((row) => [row.hubspot_id, row.value, row.reason]).sort(), [
    [blank, '', 'no_longer_an_orphan'],
    [line, '', 'linked_to_quote'],
    [task, '', 'linked_to_quote'],
  ].sort());
  assert.match(summaryLines(third).join('\n'), /Flag "Waiting for quote header" \(waiting_for_quote_header\): 0 carry it \(0 set in this run, 0 from before\), 2 cleared because the record is linked to its quote or no longer qualifies\./);
  assert.equal(h.logs.filter((entry) => entry.msg === 'flag cleared' && entry.runId === third.runId).length, 3);

  // And nothing more after that.
  fake.advance(30);
  const settled = fake.writes.length;
  const fourth = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(fake.writes.length, settled);
  assert.deepEqual([target(fourth, 'lines').flag.alreadySet, target(fourth, 'lines').flag.cleared], [0, 0]);
  await h.cleanup();
});

test('flag: a dry run clears nothing either, and a failure to write the flag is reported and tried again', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const line = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false', [FLAG]: 'true' }, old(fake));
  const other = fake.addRecord(P.line, { quote_number: '9005', line_item_id: 'L-5', quoted: 'false' }, old(fake));
  const quote = fake.addRecord(P.quote, { quote_number: '9001' });
  fake.associate(P.line, line, P.quote, quote, 98);
  fake.advance(10);

  // The flagged line is on its quote by now: a dry run says the flag would be cleared and leaves it.
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual(fake.writes, []);
  assert.deepEqual([target(dry, 'lines').flag.wouldClear, target(dry, 'lines').flag.wouldSet, target(dry, 'lines').flag.cleared], [1, 1, 0]);
  assert.equal(flagOf(fake, P.line, line), 'true');

  // HubSpot refuses the write for one record: it is counted and listed, the run completes with errors, and the next run sets it.
  fake.advance(30);
  fake.rejectInputsOnce({ pathIncludes: `/${P.line}/batch/update`, predicate: (input) => input.id === other });
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'completed_with_errors');
  assert.deepEqual([target(live, 'lines').flag.failed, target(live, 'lines').flag.set, target(live, 'lines').flag.cleared], [1, 0, 1]);
  assert.equal(reasonOf(live, LINES, other), 'orphan_flag_failed');
  assert.equal(flagOf(fake, P.line, line), null);
  assert.match(summaryLines(live).join('\n'), /HubSpot refused 1 \(1 to set, 0 to clear\)\./);
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(next.status, 'ok');
  assert.equal(flagOf(fake, P.line, other), 'true');
  assert.equal(reasonOf(next, LINES, other), 'orphan_waiting_for_header');
  await h.cleanup();
});

test('flag: a line that carries a percent confidence is never written, to set the flag or to clear it, because Jitterbit sends such a line to Epicor', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  // An orphan with a percent confidence, and a flagged line that got its quote and a percent confidence since.
  const orphan = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false', percent_confidence: '0.5' }, old(fake));
  const linked = fake.addRecord(P.line, { quote_number: '9002', line_item_id: 'L-2', quoted: 'false', percent_confidence: '0.9', [FLAG]: 'true' }, old(fake));
  const plain = fake.addRecord(P.line, { quote_number: '9003', line_item_id: 'L-3', quoted: 'false' }, old(fake));
  const quote = fake.addRecord(P.quote, { quote_number: '9002' });
  fake.associate(P.line, linked, P.quote, quote, 98);
  fake.advance(10);

  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  // The only record written is the one without a confidence.
  assert.deepEqual(flagWrites(fake).flatMap((w) => w.inputs.map((i) => i.id)), [plain]);
  for (const write of fake.writes.filter((w) => w.kind === 'update')) assert.ok(write.inputs.every((input) => input.id !== orphan && input.id !== linked));
  assert.deepEqual([flagOf(fake, P.line, orphan), flagOf(fake, P.line, linked), flagOf(fake, P.line, plain)], [null, 'true', 'true']);
  const flag = target(run, 'lines').flag;
  assert.deepEqual([flag.held, flag.clearHeld, flag.set, flag.cleared], [1, 1, 1, 0]);
  // Not flagged for that reason is a decision to take, and says so.
  assert.equal(reasonOf(run, LINES, orphan), 'orphan_flag_held');
  assert.equal(run.gaps.find((g) => g.line === LINES && g.id === orphan).bucket, 'needs_decision');
  assert.match(summaryLines(run).join('\n'), /2 left untouched because they carry a percent confidence \(1 not flagged, 1 not cleared\): a write to such a record would reach Epicor through Jitterbit\./);
  assert.match(renderRunMarkdown(run), /not flagged: carries a percent confidence/);
  await h.cleanup();
});

test('flag: the mapping says which property is the flag and that the service owns it; a flag that is not owned, or not optional, is refused when the mapping is loaded', () => {
  const problems = (mutate) => {
    const mapping = JSON.parse(fs.readFileSync(new URL('../config/mapping.json', import.meta.url), 'utf8'));
    mutate(mapping);
    return mappingProblems(normalizeMapping(mapping)).join('\n');
  };
  assert.equal(problems(() => {}), '');
  assert.match(problems((m) => { m.ownedProperties = m.ownedProperties.filter((p) => p.object !== 'quoteLine'); }), /orphanArchive\.lines\.flagProperty must be a property the service owns: list quoteLine\.waiting_for_quote_header under ownedProperties/);
  assert.match(problems((m) => { m.objects.quoteTask.optional = ['taskId']; }), /orphanArchive\.tasks\.flagProperty must be listed in objects\.quoteTask\.optional/);
  assert.match(problems((m) => { m.orphanArchive.lines.flagProperty = 'nope'; }), /orphanArchive\.lines/);
  assert.match(problems((m) => { m.orphanArchive.lines.neverFlagWhenKnown = ['nope']; }), /orphanArchive\.lines\.neverFlagWhenKnown/);
  assert.match(problems((m) => { m.orphanArchive.tasks.restoreHoldWhenKnown = [' ']; }), /orphanArchive\.tasks\.restoreHoldWhenKnown must be a list of HubSpot property names/);
  assert.match(problems((m) => { m.orphanArchive.restore.afterMinutes = -1; }), /orphanArchive\.restore\.afterMinutes must be a number of minutes, 0 or more/);
  assert.match(problems((m) => { m.orphanArchive.restore.enabled = 'yes'; }), /orphanArchive\.restore\.enabled must be true or false/);
  assert.match(problems((m) => { delete m.orphanArchive.tasks.keyProperty; }), /orphanArchive\.tasks\.keyProperty is needed by orphanArchive\.restore/);
  assert.match(problems((m) => { m.ownedProperties[0].name = 'Bad Name'; }), /ownedProperties\[0\]\.name must be a HubSpot property name/);
  assert.match(problems((m) => { m.ownedProperties[0].label = ''; }), /ownedProperties\[0\]\.label must be filled in/);
  assert.match(problems((m) => { m.ownedProperties.push({ ...m.ownedProperties[0] }); }), /ownedProperties\[3\] lists quoteLine\.waiting_for_quote_header a second time/);
  assert.match(problems((m) => { m.ownedProperties = m.ownedProperties.filter((p) => p.object !== 'deal'); }), /partsDeal\.marker\.property must be a property the service owns: list deal\.created_by_cleanup_service under ownedProperties/);
  assert.match(problems((m) => { m.partsDeal.marker.exclusions[0].workflow = 'abc'; }), /partsDeal\.marker must be null or/);

  // As shipped: both orphan rules report (nothing is archived), the flag is on, and the restore is on.
  const shipped = normalizeMapping(JSON.parse(fs.readFileSync(new URL('../config/mapping.json', import.meta.url), 'utf8')));
  assert.deepEqual([shipped.orphanArchive.lines.mode, shipped.orphanArchive.tasks.mode], ['report', 'report']);
  assert.deepEqual([shipped.orphanArchive.lines.flagProperty, shipped.orphanArchive.tasks.flagProperty], ['waitingForHeader', 'waitingForHeader']);
  assert.deepEqual(shipped.orphanArchive.lines.neverFlagWhenKnown, ['confidence']);
  assert.deepEqual(shipped.orphanArchive.restore, { enabled: true, afterMinutes: 60, maxPerRun: 50 });
  assert.deepEqual(shipped.ownedProperties.map((p) => [p.object, p.name, p.label, p.groupName]), [
    ['quoteLine', FLAG, 'Waiting for quote header', 'epicor_quote_line_items_information'],
    ['quoteTask', FLAG, 'Waiting for quote header', 'epicor_tasks_information'],
    ['deal', 'created_by_cleanup_service', 'Created by cleanup service', 'dealinformation'],
  ]);
  assert.equal(shipped.linkHealth.reasons.orphan_waiting_for_header.bucket, 'expected');
  // The sample of the parts deal step is a list of record IDs, like the other samples.
  assert.deepEqual(loadSettings({ PARTS_DEAL_ONLY_QUOTE_IDS: '11, 12' }).onlyIds.partsDeal, ['11', '12']);
  assert.throws(() => loadSettings({ PARTS_DEAL_ONLY_QUOTE_IDS: '11,abc' }), /PARTS_DEAL_ONLY_QUOTE_IDS/);
});

/** Orphans, archived by a live run while archiving was switched on; then archiving is switched off again, as in production. */
async function archivedPortal({ mutateMapping, graceHours } = {}) {
  const h = await makePortalHarness({ settings: { ruleModes: { orphanLines: 'apply', orphanTasks: 'apply' }, ...(graceHours === undefined ? {} : { graceHours: { orphanArchive: graceHours } }) }, mutateMapping });
  const { fake } = h;
  const ids = {
    // part_number and line_description are not read into the staging copy: only the recycling bin still has them.
    returning: fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false', part_number: 'P-1' }, old(fake)),
    lost: fake.addRecord(P.line, { quote_number: '9002', line_item_id: 'L-2', quoted: 'false', part_number: 'P-2', line_description: 'Seal kit', amount: '12.5', quote_line: '3' }, old(fake)),
    lostTask: fake.addRecord(P.task, { quote_id: '9002', key1: '6100', task_id: 'T-2', customer_id: 'C-7', task_description: 'Follow up' }, old(fake)),
  };
  fake.advance(10);
  const archive = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(archive, 'lines').archived, target(archive, 'tasks').archived], [2, 1]);
  assert.equal(fake.archived.length, 3);
  h.settings.ruleModes = {};
  return { h, fake, ids, archive };
}

test('restore: an archived record Jitterbit sent again is left alone; one that did not come back after a full cycle is created again with its values, the same unique key and the flag', async () => {
  const { h, fake, ids } = await archivedPortal();

  // Jitterbit's next cycle sends one line again: HubSpot creates a new record with the same line_item_id.
  fake.advance(20);
  const again = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false', part_number: 'P-1' });

  // 30 minutes after the archive: too early to tell, nothing is looked up or created.
  fake.advance(10);
  const early = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(early, 'lines').restore.archived, target(early, 'lines').restore.open, target(early, 'lines').restore.waiting, target(early, 'lines').restore.restored, target(early, 'tasks').restore.waiting], [2, 2, 2, 0, 1]);
  assert.deepEqual(creates(fake, P.line), []);
  assert.match(summaryLines(early).join('\n'), /Archived before archiving was stopped: 2\. 0 came back from Jitterbit as a new record, 0 created again by the service with the flag set, 2 archived less than 60 minutes ago and left for Jitterbit to send again\./);

  // A dry run after the cycle says what would be created and creates and settles nothing.
  fake.advance(40);
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual([target(dry, 'lines').restore.returned, target(dry, 'lines').restore.wouldRestore, target(dry, 'lines').restore.restored, target(dry, 'tasks').restore.wouldRestore], [1, 1, 0, 1]);
  assert.deepEqual(creates(fake, P.line), []);
  assert.deepEqual((await archiveLog(h)).map((row) => row.outcome), [null, null, null]);
  assert.match(summaryLines(dry).join('\n'), /Archived before archiving was stopped: 2\. 1 came back from Jitterbit as a new record, 0 created again by the service, 1 more would be\./);

  // The live run: the line that came back is settled as returned; the line and the task that did not are created again.
  fake.advance(5);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  const lines = target(live, 'lines').restore;
  assert.deepEqual([lines.archived, lines.returned, lines.restored, lines.failed, lines.held, lines.logged], [2, 1, 1, 0, 0, 1]);
  assert.deepEqual([target(live, 'tasks').restore.restored, target(live, 'tasks').restore.logged], [1, 1]);
  const [madeLine] = creates(fake, P.line);
  assert.equal(creates(fake, P.line).length, 1);
  // Every value the record had that can be written, read from the recycling bin, with the same unique key and the flag set.
  assert.deepEqual(madeLine.properties, { quote_number: '9002', line_item_id: 'L-2', quoted: 'false', part_number: 'P-2', line_description: 'Seal kit', amount: '12.5', quote_line: '3', [FLAG]: 'true' });
  const [madeTask] = creates(fake, P.task);
  assert.deepEqual(madeTask.properties, { quote_id: '9002', key1: '6100', task_id: 'T-2', customer_id: 'C-7', task_description: 'Follow up', [FLAG]: 'true' });
  // HubSpot's own values are never sent, and neither is an association.
  for (const input of [madeLine, madeTask]) {
    assert.ok(Object.keys(input.properties).every((name) => !name.startsWith('hs_')));
    assert.deepEqual(input.associations ?? [], []);
  }
  const newLine = lines.items.find((item) => item.result === 'restored');
  assert.deepEqual([newLine.archivedId, newLine.recordKey, newLine.source], [ids.lost, 'L-2', 'recycling_bin']);
  assert.notEqual(newLine.liveId, ids.lost);
  assert.equal(fake.record(P.line, newLine.liveId).properties.line_item_id, 'L-2');
  assert.equal(flagOf(fake, P.line, newLine.liveId), 'true');
  // The record that came back is not touched, and the copies in the recycling bin stay where they are.
  assert.equal(flagOf(fake, P.line, again), null);
  assert.equal(fake.archived.length, 3);
  assert.ok(fake.writes.every((w) => w.kind !== 'archive-records' || w.inputs.every((i) => ![again, newLine.liveId].includes(i.id))));

  // The log says what became of each archive, and the flag set at creation is logged like any other.
  assert.deepEqual((await archiveLog(h)).map((row) => [row.object_key, row.hubspot_id, row.record_key, row.outcome, row.live_hubspot_id, row.outcome_run_id]), [
    ['quoteLine', ids.returning, 'L-1', 'returned', again, live.runId],
    ['quoteLine', ids.lost, 'L-2', 'restored', newLine.liveId, live.runId],
    ['quoteTask', ids.lostTask, 'T-2', 'restored', target(live, 'tasks').restore.items[0].liveId, live.runId],
  ]);
  assert.deepEqual((await archiveLog(h))[1].restored_properties, madeLine.properties);
  assert.deepEqual((await flagLog(h)).map((row) => [row.object_key, row.record_key, row.value, row.reason]), [['quoteLine', 'L-2', 'true', 'restored'], ['quoteTask', 'T-2', 'true', 'restored']]);
  assert.equal(h.logs.filter((entry) => entry.msg === 'record restored' && entry.runId === live.runId).length, 2);
  assert.match(summaryLines(live).join('\n'), /Archived before archiving was stopped: 2\. 1 came back from Jitterbit as a new record, 1 created again by the service with the flag set \(1 in this run\)\./);
  const markdown = renderRunMarkdown(live);
  assert.match(markdown, /HubSpot has no API that takes a record out of the recycling bin, so a record that did not come back is created again with the values it had and the same unique Epicor key; the new record has a new ID\./);
  assert.ok(markdown.includes(`| ${ids.lost} | L-2 | 9002 |`));

  // The next run: nothing is created twice. The new records are orphans inside the grace period that carry the flag,
  // so they count as waiting (expected), and the record Jitterbit sent waits out its grace period unflagged.
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(next.status, 'ok');
  assert.equal(creates(fake, P.line).length, 1);
  assert.equal(creates(fake, P.task).length, 1);
  const after = target(next, 'lines');
  assert.deepEqual([after.restore.open, after.restore.returnedBefore, after.restore.restoredBefore, after.restore.restored], [0, 1, 1, 0]);
  assert.deepEqual([after.flag.carried, after.flag.set, after.inGrace], [1, 0, 2]);
  assert.equal(reasonOf(next, LINES, newLine.liveId), 'orphan_waiting_for_header');
  assert.equal(reasonOf(next, LINES, again), 'orphan_in_grace');
  assert.match(summaryLines(next).join('\n'), /Archived before archiving was stopped: 2\. 1 came back from Jitterbit as a new record, 1 created again by the service with the flag set\./);
  await h.cleanup();
});

test('restore: values come from the log when the recycling bin no longer has the record; a record that carried a value bound for Epicor is not created; a key Jitterbit sends in the meantime is not created twice', async () => {
  const { h, fake, ids } = await archivedPortal();
  // A second task, archived by hand into the log and the bin, that carried a reason code: a workflow copies that to its quote.
  fake.addRecord(P.task, { quote_id: '9003', key1: '6200', task_id: 'T-3', reason_code: 'L3' }, old(fake));
  fake.addRecord(P.line, { quote_number: '9004', line_item_id: 'L-4', quoted: 'false', percent_confidence: '0.4' }, old(fake));
  h.settings.ruleModes = { orphanLines: 'apply', orphanTasks: 'apply' };
  fake.advance(1);
  await executeRun(h.ctx(), { mode: 'full' });
  h.settings.ruleModes = {};
  assert.equal(fake.archived.length, 5);
  // HubSpot emptied part of the recycling bin: the archived line L-2 is gone from it.
  fake.archived.splice(fake.archived.findIndex((a) => a.id === ids.lost), 1);

  fake.advance(70);
  // Between the search and the create Jitterbit sends the task T-2: HubSpot refuses a second record with that key.
  const original = fake.fetch;
  let sent = null;
  const racing = async (input, init) => {
    if (sent === null && String(input).includes(`/${P.task}/batch/create`)) sent = fake.addRecord(P.task, { quote_id: '9002', key1: '6100', task_id: 'T-2' });
    return original(input, init);
  };
  const run = await executeRun(h.ctx({ clientOptions: { fetchImpl: racing } }), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  const lines = target(run, 'lines').restore;
  const tasks = target(run, 'tasks').restore;
  // L-1 and L-2 did not come back: both are created again, L-2 from the values in the log. L-4 carried a percent confidence: held.
  assert.deepEqual([lines.archived, lines.returned, lines.restored, lines.held, lines.failed], [3, 0, 2, 1, 0]);
  const fromLog = lines.items.find((item) => item.recordKey === 'L-2');
  assert.deepEqual([fromLog.result, fromLog.source], ['restored', 'log']);
  // The log holds what the service had read: the mapped properties, which is less than the recycling bin had.
  assert.deepEqual(creates(fake, P.line).find((input) => input.properties.line_item_id === 'L-2').properties, { quote_number: '9002', line_item_id: 'L-2', quoted: 'false', amount: '12.5', [FLAG]: 'true' });
  assert.match(renderRunMarkdown(run), /created again, flagged \(values from the log\)/);
  const held = lines.items.find((item) => item.recordKey === 'L-4');
  assert.deepEqual([held.result, held.detail], ['held', 'carries percent_confidence']);
  assert.equal(creates(fake, P.line).some((input) => input.properties.line_item_id === 'L-4'), false);
  // T-3 carried a reason code: held. T-2 was sent by Jitterbit while the service looked: not created twice, and settled by the next run.
  assert.deepEqual([tasks.archived, tasks.restored, tasks.held, tasks.raced, tasks.failed], [2, 0, 1, 1, 0]);
  assert.equal([...fake.types.get(P.task).records.values()].filter((r) => r.properties.task_id === 'T-2').length, 1);
  assert.match(summaryLines(run).join('\n'), /1 not created again because the archived record carries a value that would reach Epicor, 1 sent by Jitterbit while the service looked/);

  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  const settled = Object.fromEntries((await archiveLog(h)).map((row) => [row.record_key, [row.outcome, row.live_hubspot_id]]));
  assert.deepEqual(settled['T-2'], ['returned', sent]);
  assert.deepEqual(settled['T-3'], [null, null]);
  assert.deepEqual(settled['L-4'], [null, null]);
  assert.deepEqual([target(next, 'tasks').restore.returned, target(next, 'tasks').restore.held, target(next, 'lines').restore.held, target(next, 'lines').restore.restored], [1, 1, 1, 0]);
  assert.equal(creates(fake, P.line).length, 2);
  assert.equal(creates(fake, P.task).length, 0);
  await h.cleanup();
});

test('restore: a key archived more than once is restored once; the cap spreads the work over runs; a failed create is reported and tried again; a target that archives restores nothing', async () => {
  // No grace period, so the record Jitterbit sent again was archived a second time, as happened on 2026-12-16.
  const { h, fake, ids } = await archivedPortal({ graceHours: 0, mutateMapping: (m) => { m.orphanArchive.restore.maxPerRun = 1; } });
  h.settings.ruleModes = { orphanLines: 'apply', orphanTasks: 'apply' };
  fake.advance(20);
  const second = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-1', quoted: 'false', part_number: 'P-1b' });
  fake.advance(10);
  const twice = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(target(twice, 'lines').archived, 1);
  // While a target archives, nothing is restored and nothing is flagged for it.
  assert.deepEqual([target(twice, 'lines').restore, target(twice, 'lines').flag], [null, null]);
  h.settings.ruleModes = {};
  h.settings.graceHours = { orphanArchive: 24 };

  fake.advance(90);
  // The first create fails with a server error: it is not sent again in that run.
  fake.failNext({ pathIncludes: `/${P.line}/batch/create`, status: 502, times: 5 });
  const failed = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(failed.status, 'completed_with_errors');
  const first = target(failed, 'lines').restore;
  assert.deepEqual([first.archived, first.open, first.restored, first.failed, first.notAttempted], [3, 3, 0, 1, 1]);
  assert.equal(fake.requests.filter((r) => r.path.endsWith(`/${P.line}/batch/create`)).length, 1);
  // The cap of one a run is shared by lines and tasks: the task waits.
  assert.deepEqual([target(failed, 'tasks').restore.restored, target(failed, 'tasks').restore.notAttempted], [0, 1]);
  // The older archive of the same key is settled as superseded: the newest archive stands for the record.
  const rows = await archiveLog(h);
  assert.deepEqual(rows.filter((row) => row.record_key === 'L-1').map((row) => [row.hubspot_id, row.outcome]), [[ids.returning, 'superseded'], [second, null]]);
  fake.failures.length = 0;

  // One a run after that, each record once, with the values of its newest archive.
  const done = [];
  for (let i = 0; i < 4; i += 1) {
    fake.advance(30);
    const run = await executeRun(h.ctx(), { mode: 'incremental' });
    assert.equal(run.status, 'ok');
    done.push(target(run, 'lines').restore.restored + target(run, 'tasks').restore.restored);
  }
  assert.deepEqual(done, [1, 1, 1, 0]);
  const made = creates(fake, P.line).map((input) => [input.properties.line_item_id, input.properties.part_number]).sort();
  assert.deepEqual(made, [['L-1', 'P-1b'], ['L-2', 'P-2']]);
  assert.equal(creates(fake, P.task).length, 1);
  assert.deepEqual((await archiveLog(h)).map((row) => row.outcome), ['superseded', 'restored', 'restored', 'restored']);
  for (const key of ['L-1', 'L-2']) assert.equal([...fake.types.get(P.line).records.values()].filter((r) => r.properties.line_item_id === key).length, 1, key);
  await h.cleanup();
});

test('restore: switched off in the mapping, or without the flag property in HubSpot, nothing is created', async () => {
  const off = await archivedPortal({ mutateMapping: (m) => { m.orphanArchive.restore.enabled = false; } });
  off.fake.advance(90);
  const run = await executeRun(off.h.ctx(), { mode: 'incremental' });
  assert.equal(target(run, 'lines').restore, null);
  assert.deepEqual(creates(off.fake, P.line), []);
  assert.doesNotMatch(summaryLines(run).join('\n'), /Archived before archiving was stopped/);
  await off.h.cleanup();

  // "With the flag set": when the flag property cannot be used, a live run creates nothing and leaves the archive open.
  const noFlag = await archivedPortal();
  noFlag.fake.removeProperty(P.line, FLAG);
  noFlag.fake.defineProperty(P.line, { name: FLAG, label: 'Something else', type: 'string', fieldType: 'text' });
  noFlag.fake.advance(90);
  const held = await executeRun(noFlag.h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(held, 'lines').restore.restored, target(held, 'lines').restore.notAttempted], [0, 2]);
  assert.deepEqual(creates(noFlag.fake, P.line), []);
  assert.deepEqual([target(held, 'tasks').restore.restored], [1]);
  await noFlag.h.cleanup();
});
