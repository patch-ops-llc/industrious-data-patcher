import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { executeRun } from '../src/engine/run.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { makePortalHarness, P, seedPortalSchema } from './helpers.js';

// Orphan lines and tasks: a line or task whose quote number is on no Epicor
// Quote and that has no Epicor Quote associated. These tests run the shipped
// mapping against a fake account laid out like the Industrious portal.

const HOUR = 3_600_000;
const LINES = 'quoteLine-quoteHeader';
const TASKS = 'quoteTask-quoteHeader';
const apply = { ruleModes: { orphanLines: 'apply', orphanTasks: 'apply' } };
const target = (run, id) => run.orphanArchive.targets.find((t) => t.id === id);
const reasonOf = (run, line, id) => run.gaps.find((g) => g.line === line && g.id === String(id))?.reason;
const archiveWrites = (fake) => fake.writes.filter((w) => w.kind === 'archive-records');
const archivedIds = (fake, type) => fake.archived.filter((a) => a.type === type).map((a) => a.id).sort();
const logRows = async (h) => (await h.db.query('SELECT object_key, hubspot_id, record_key, quote_number, reason, properties FROM record_archives ORDER BY id')).rows;

/** One quote with a line and a task, and around it every kind of line and task that has no quote. */
function seed(fake) {
  const old = { at: fake.clock - 48 * HOUR };
  fake.addRecord(P.company, { customer_uid: 'U1', epicor_customer_id: 'U1', epicor_customer_number: '11' });
  const quote = fake.addRecord(P.quote, { quote_number: '8001', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0' }, old);
  const line = (properties, when = old) => fake.addRecord(P.line, properties, when);
  const task = (properties, when = old) => fake.addRecord(P.task, properties, when);
  const l = {
    linked: line({ quote_number: '8001', line_item_id: 'L-1', quoted: 'true' }),
    notQuoted: line({ quote_number: '9001', line_item_id: 'L-2', quoted: 'false' }),
    blankFlag: line({ quote_number: '9002', line_item_id: 'L-3' }),
    quoted: line({ quote_number: '9003', line_item_id: 'L-4', quoted: 'true' }),
    fresh: line({ quote_number: '9004', line_item_id: 'L-5', quoted: 'false' }, {}),
    noNumber: line({ quote_number: '', line_item_id: 'L-6', quoted: 'false' }),
  };
  const t = {
    linked: task({ quote_id: '8001', key1: '7000', task_id: 'T-1' }),
    atCutoff: task({ quote_id: '9001', key1: '6000', task_id: 'T-2' }),
    below: task({ quote_id: '9001', key1: '5999', task_id: 'T-3' }),
    belowWithQuote: task({ quote_id: '8001', key1: '100', task_id: 'T-4' }),
    notANumber: task({ quote_id: '9001', key1: 'ABC', task_id: 'T-5' }),
    fresh: task({ quote_id: '9005', key1: '6500', task_id: 'T-6' }, {}),
  };
  return { quote, l, t };
}

test('orphan archive: as shipped a live run archives nothing; it flags the orphans past the grace period instead, counts blank Quoted apart from false, and says how many tasks are below the Key1 cutoff', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { l, t } = seed(fake);
  fake.advance(10);

  // DRY_RUN=false and no mode set anywhere but the mapping: nothing is archived, in a live run as well.
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  assert.equal(run.dryRun, false);
  assert.deepEqual(archiveWrites(fake), []);
  assert.deepEqual(fake.archived, []);
  assert.equal(await h.count('record_archives'), 0);
  // The only writes are the flag on the three orphans that are past the grace period.
  assert.deepEqual(fake.writes.filter((w) => w.kind !== 'associate').map((w) => [w.kind, w.type, w.inputs.map((i) => [i.id, i.properties])]), [
    ['update', P.line, [[l.notQuoted, { waiting_for_quote_header: 'true' }], [l.blankFlag, { waiting_for_quote_header: 'true' }]]],
    ['update', P.task, [[t.atCutoff, { waiting_for_quote_header: 'true' }]]],
  ]);

  const lines = target(run, 'lines');
  assert.equal(lines.mode, 'report');
  assert.deepEqual(
    [lines.withoutParent, lines.candidates, lines.flagFalse, lines.flagBlank, lines.inGrace, lines.proposed, lines.archived],
    [4, 3, 2, 1, 1, 2, 0],
  );
  assert.deepEqual([lines.flag.property, lines.flag.set, lines.flag.alreadySet, lines.flag.cleared, lines.flag.failed, lines.flag.logged], ['waiting_for_quote_header', 2, 0, 0, 0, { set: 2, cleared: 0 }]);
  assert.deepEqual(lines.kept, { flagNotFalse: 1, flagNotRead: 0, belowCutoff: 0, keyNotANumber: 0, blankQuoteNumber: 1 });
  const tasks = target(run, 'tasks');
  assert.equal(tasks.mode, 'report');
  assert.equal(tasks.cutoff, 6000);
  assert.deepEqual([tasks.withoutParent, tasks.candidates, tasks.inGrace, tasks.proposed, tasks.archived, tasks.flag.set], [3, 2, 1, 1, 0, 1]);
  // The task below the cutoff that has no quote is counted; the one below the cutoff whose quote exists is not.
  assert.deepEqual(tasks.kept, { flagNotFalse: 0, flagNotRead: 0, belowCutoff: 1, keyNotANumber: 1, blankQuoteNumber: 0 });

  // Link Health says what the step decided for each record: a flagged orphan is waiting, which is expected.
  assert.equal(reasonOf(run, LINES, l.notQuoted), 'orphan_waiting_for_header');
  assert.equal(reasonOf(run, LINES, l.blankFlag), 'orphan_waiting_for_header');
  assert.equal(reasonOf(run, LINES, l.fresh), 'orphan_in_grace');
  assert.equal(reasonOf(run, LINES, l.quoted), 'line_quote_missing');
  assert.equal(reasonOf(run, LINES, l.noNumber), 'line_quote_number_blank');
  assert.equal(reasonOf(run, LINES, l.linked), undefined);
  assert.equal(reasonOf(run, TASKS, t.atCutoff), 'orphan_waiting_for_header');
  assert.equal(reasonOf(run, TASKS, t.fresh), 'orphan_in_grace');
  assert.equal(reasonOf(run, TASKS, t.below), 'task_key1_below_cutoff');
  assert.equal(reasonOf(run, TASKS, t.notANumber), 'task_quote_missing');
  const group = run.health.find((g) => g.from === 'quoteLine');
  assert.deepEqual([group.reasons.orphan_waiting_for_header, group.reasons.orphan_in_grace, group.reasons.orphan_archive_proposed], [2, 1, undefined]);
  assert.equal(group.buckets.expected, 2);

  // The run report, the summary lines and the CSV carry the same counts and the list.
  const text = summaryLines(run).join('\n');
  assert.match(text, /Orphan lines \(flagged, not archived\): 4 Epicor Quote Line Item records have a quote number that matches no Epicor Quote and no Epicor Quote linked\. 3 qualify \(2 with Quoted false, 1 with a blank Quoted flag, which counts as not quoted\): 2 past the grace period, 1 inside the 24-hour grace period\. Flag "Waiting for quote header" \(waiting_for_quote_header\): 2 carry it \(2 set in this run, 0 from before\), 0 cleared because the record is linked to its quote or no longer qualifies\. Left alone: 1 quoted, 1 with no quote number\./);
  assert.match(text, /Orphan tasks \(flagged, not archived\): 3 Epicor Task records have a quote number that matches no Epicor Quote and no Epicor Quote linked\. 2 qualify \(Key1 at or above 6000\): 1 past the grace period, 1 inside the 24-hour grace period\. Flag "Waiting for quote header" \(waiting_for_quote_header\): 1 carry it \(1 set in this run, 0 from before\), 0 cleared because the record is linked to its quote or no longer qualifies\. Left alone: 1 whose Key1 is blank or not a number\. 1 more with no Epicor Quote is below the Key1 cutoff of 6000 and never flagged\./);
  const markdown = renderRunMarkdown(run);
  assert.match(markdown, /## Orphan lines and tasks/);
  assert.match(markdown, /### Orphan lines: flagged, not archived/);
  assert.match(markdown, /Orphans are no longer archived \(Zach's decision of 2026-12-16\)/);
  const files = writeRunReport(h.outputDir, run);
  const csv = fs.readFileSync(files.orphans, 'utf8').trim().split('\n');
  assert.equal(csv.length, 1 + 5);
  assert.ok(csv.some((row) => row.includes(l.notQuoted) && row.includes('L-2') && row.includes('9001') && row.endsWith(',report,flagged,')), csv.join('\n'));
  assert.ok(csv.some((row) => row.includes(t.atCutoff) && row.includes('T-2')), csv.join('\n'));
  await h.cleanup();
});

test('orphan archive: a mapping without a flag still reports what it would archive, and a live run in report mode writes nothing but links', async () => {
  const h = await makePortalHarness({ mutateMapping: (m) => { delete m.orphanArchive.lines.flagProperty; delete m.orphanArchive.lines.neverFlagWhenKnown; delete m.orphanArchive.tasks.flagProperty; } });
  const { fake } = h;
  const { l, t } = seed(fake);
  fake.advance(10);
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  assert.deepEqual(fake.writes.filter((w) => w.kind !== 'associate'), []);
  assert.deepEqual([target(run, 'lines').flag, target(run, 'lines').proposed, target(run, 'tasks').proposed], [null, 2, 1]);
  assert.equal(reasonOf(run, LINES, l.notQuoted), 'orphan_archive_proposed');
  assert.equal(reasonOf(run, TASKS, t.atCutoff), 'orphan_archive_proposed');
  const text = summaryLines(run).join('\n');
  assert.match(text, /Orphan lines \(report only, nothing is written\): .* 3 qualify \(2 with Quoted false, 1 with a blank Quoted flag, which counts as not quoted\): 2 would be archived, 1 inside the 24-hour grace period\./);
  assert.match(text, /Orphan tasks \(report only, nothing is written\): .* 1 more with no Epicor Quote is below the Key1 cutoff of 6000 and never archived\./);
  await h.cleanup();
});

test('orphan archive: switched on, a dry run still archives nothing; a live run archives the orphans older than the grace period and logs each one with its key and values', async () => {
  const h = await makePortalHarness({ settings: apply });
  const { fake } = h;
  const { l, t } = seed(fake);
  fake.advance(10);

  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual([target(dry, 'lines').planned, target(dry, 'tasks').planned], [2, 1]);
  assert.deepEqual(fake.writes, []);
  assert.equal(await h.count('record_archives'), 0);
  assert.equal(reasonOf(dry, LINES, l.notQuoted), 'orphan_archive_pending');
  assert.match(summaryLines(dry).join('\n'), /Orphan lines \(switched on, and this was a dry run, so nothing was written\): .* 2 would be archived/);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  assert.deepEqual([target(live, 'lines').archived, target(live, 'lines').inGrace, target(live, 'lines').failed], [2, 1, 0]);
  assert.deepEqual([target(live, 'tasks').archived, target(live, 'tasks').inGrace], [1, 1]);
  assert.deepEqual(archivedIds(fake, P.line), [l.notQuoted, l.blankFlag].sort());
  assert.deepEqual(archivedIds(fake, P.task), [t.atCutoff]);
  // Everything else is still there: quoted, inside the grace period, without a quote number, below the cutoff, Key1 not a number.
  for (const id of [l.linked, l.quoted, l.fresh, l.noNumber]) assert.ok(fake.record(P.line, id), id);
  for (const id of [t.linked, t.below, t.belowWithQuote, t.notANumber, t.fresh]) assert.ok(fake.record(P.task, id), id);

  // The log: the record ID, its Epicor key, its quote number, why, and the values it had.
  const log = await logRows(h);
  assert.deepEqual(log.map((row) => [row.object_key, row.hubspot_id, row.record_key, row.quote_number, row.reason]), [
    ['quoteLine', l.notQuoted, 'L-2', '9001', 'orphan_lines'],
    ['quoteLine', l.blankFlag, 'L-3', '9002', 'orphan_lines'],
    ['quoteTask', t.atCutoff, 'T-2', '9001', 'orphan_tasks'],
  ]);
  assert.equal(log[0].properties.quoted, 'false');
  assert.equal(log[0].properties.line_item_id, 'L-2');
  assert.equal(log[2].properties.key1, '6000');
  assert.ok(!JSON.stringify(log).includes('test-token'));

  // An archived record is no longer a record of the line, and the summary says what was done.
  assert.equal(reasonOf(live, LINES, l.notQuoted), undefined);
  assert.equal(live.health.find((g) => g.from === 'quoteLine').records, 4);
  assert.match(summaryLines(live).join('\n'), /Orphan lines \(switched on\): .* 3 qualify \(2 with Quoted false, 1 with a blank Quoted flag, which counts as not quoted\): 2 archived, 1 inside the 24-hour grace period\./);

  // The next run has nothing left to archive, and archives nothing twice.
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(next, 'lines').archived, target(next, 'tasks').archived], [0, 0]);
  assert.equal(await h.count('record_archives'), 3);
  await h.cleanup();
});

test('orphan archive: the grace period keeps a header that arrives later from being raced, and a record Jitterbit sends again is a new record', async () => {
  const h = await makePortalHarness({ settings: apply });
  const { fake } = h;
  const { l } = seed(fake);
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  assert.ok(fake.record(P.line, l.fresh), 'inside the grace period: not archived');

  // The header of the fresh line arrives an hour later: the line is linked and never archived.
  fake.advance(60);
  const header = fake.addRecord(P.quote, { quote_number: '9004', customer_uid: 'U1', shipping_customer_id: '11', person_contact_number: '0' });
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual(fake.associated(P.line, l.fresh, P.quote), [header]);
  fake.advance(30 * 60);
  const later = await executeRun(h.ctx(), { mode: 'full' });
  assert.ok(fake.record(P.line, l.fresh));
  assert.equal(target(later, 'lines').archived, 0);

  // Jitterbit sends the archived line again: HubSpot creates a new record. It waits out the grace period, then is archived again.
  const again = fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-2', quoted: 'false' });
  fake.advance(10);
  const soon = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(target(soon, 'lines').inGrace, 1);
  assert.ok(fake.record(P.line, again));
  fake.advance(25 * 60);
  const afterGrace = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(target(afterGrace, 'lines').archived, 1);
  assert.equal(fake.record(P.line, again), undefined);
  assert.deepEqual((await logRows(h)).filter((row) => row.record_key === 'L-2').map((row) => row.hubspot_id), [l.notQuoted, again]);
  await h.cleanup();
});

test('orphan archive: lines and tasks have a mode each, the grace period is a setting, and HubSpot is read again before anything is archived', async () => {
  // Lines switched on, tasks left as shipped.
  const h = await makePortalHarness({ settings: { ruleModes: { orphanLines: 'apply' } } });
  const { l, t } = seed(h.fake);
  // A line that staging believes is an orphan, but that someone linked to a quote by hand in HubSpot in the meantime.
  const byHand = h.fake.addRecord(P.line, { quote_number: '9010', line_item_id: 'L-9', quoted: 'false' }, { at: h.fake.clock - 48 * HOUR });
  h.fake.advance(10);
  await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  h.fake.associate(P.line, byHand, P.quote, h.fake.types.get(P.quote).records.keys().next().value, 98);
  h.fake.advance(30);
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(run, 'lines').archived, target(run, 'lines').noLongerOrphan], [2, 1]);
  assert.ok(h.fake.record(P.line, byHand), 'linked in HubSpot by now: not archived');
  assert.deepEqual([target(run, 'tasks').mode, target(run, 'tasks').proposed, target(run, 'tasks').archived], ['report', 1, 0]);
  assert.ok(h.fake.record(P.task, t.atCutoff));
  assert.deepEqual(archivedIds(h.fake, P.line), [l.notQuoted, l.blankFlag].sort());
  assert.deepEqual(archivedIds(h.fake, P.task), []);
  await h.cleanup();

  // No grace period: a record created minutes ago is archived as well. Tasks off: not looked at.
  const g = await makePortalHarness({ settings: { ruleModes: { orphanLines: 'apply', orphanTasks: 'off' }, graceHours: { orphanArchive: 0 } } });
  const second = seed(g.fake);
  g.fake.advance(10);
  const noGrace = await executeRun(g.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(noGrace, 'lines').archived, target(noGrace, 'lines').inGrace], [3, 0]);
  assert.equal(g.fake.record(P.line, second.l.fresh), undefined);
  assert.equal(target(noGrace, 'tasks'), undefined);
  assert.deepEqual(archivedIds(g.fake, P.task), []);
  await g.cleanup();

  // A blank Quoted flag only counts as not quoted while the mapping says so.
  const strict = await makePortalHarness({ settings: apply, mutateMapping: (m) => { m.orphanArchive.lines.archiveWhen.includeBlank = false; } });
  const third = seed(strict.fake);
  strict.fake.advance(10);
  const falseOnly = await executeRun(strict.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(falseOnly, 'lines').candidates, target(falseOnly, 'lines').flagBlank, target(falseOnly, 'lines').archived, target(falseOnly, 'lines').kept.flagNotFalse], [2, 0, 1, 2]);
  assert.ok(strict.fake.record(P.line, third.l.blankFlag));
  await strict.cleanup();

  // A portal without the Quoted property: the flag was not read, so no line qualifies and none is archived.
  const noFlag = await makePortalHarness({
    settings: apply,
    seed: (fake) => {
      seedPortalSchema(fake);
      fake.types.get(P.line).props.delete('quoted');
    },
  });
  noFlag.fake.addRecord(P.line, { quote_number: '9001', line_item_id: 'L-2' }, { at: noFlag.fake.clock - 48 * HOUR });
  noFlag.fake.advance(10);
  const unread = await executeRun(noFlag.ctx(), { mode: 'incremental' });
  assert.equal(unread.status, 'ok');
  assert.deepEqual([target(unread, 'lines').candidates, target(unread, 'lines').archived, target(unread, 'lines').kept.flagNotRead], [0, 0, 1]);
  assert.deepEqual(noFlag.fake.archived, []);
  await noFlag.cleanup();
});

test('orphan archive: a sample narrows switched-on archiving to the records it names; the others are reported and not archived until the sample is removed', async () => {
  const h = await makePortalHarness({ settings: apply });
  const { fake } = h;
  const { l, t } = seed(fake);
  const second = fake.addRecord(P.task, { quote_id: '9002', key1: '6100', task_id: 'T-7' }, { at: fake.clock - 48 * HOUR });
  // The sample names one orphan line, a line that does not qualify, a line inside the grace period, and one orphan task.
  h.settings.onlyIds = { orphanLines: [l.blankFlag, l.quoted, l.fresh], orphanTasks: [second] };
  fake.advance(10);

  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.deepEqual([target(dry, 'lines').sample, target(dry, 'lines').planned, target(dry, 'lines').outsideSample], [3, 1, 1]);
  assert.deepEqual([target(dry, 'tasks').sample, target(dry, 'tasks').planned, target(dry, 'tasks').outsideSample], [1, 1, 1]);
  assert.deepEqual(fake.writes, []);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  const lines = target(live, 'lines');
  const tasks = target(live, 'tasks');
  assert.deepEqual([lines.candidates, lines.archived, lines.logged, lines.outsideSample, lines.proposed, lines.inGrace, lines.failed], [3, 1, 1, 1, 1, 1, 0]);
  assert.deepEqual([tasks.candidates, tasks.archived, tasks.logged, tasks.outsideSample, tasks.proposed, tasks.inGrace], [3, 1, 1, 1, 1, 1]);
  // Only the named orphans are archived. Being named does not make a record qualify: the quoted line and the one in the grace period stay.
  assert.deepEqual(archivedIds(fake, P.line), [l.blankFlag]);
  assert.deepEqual(archivedIds(fake, P.task), [second]);
  for (const id of [l.linked, l.notQuoted, l.quoted, l.fresh, l.noNumber]) assert.ok(fake.record(P.line, id), id);
  for (const id of [t.linked, t.atCutoff, t.below, t.belowWithQuote, t.notANumber, t.fresh]) assert.ok(fake.record(P.task, id), id);
  assert.deepEqual((await logRows(h)).map((row) => [row.object_key, row.hubspot_id, row.record_key, row.quote_number]), [
    ['quoteLine', l.blankFlag, 'L-3', '9002'],
    ['quoteTask', second, 'T-7', '9002'],
  ]);
  // What the database holds for the run is read back and written to the service log, one line per archive.
  assert.deepEqual(h.logs.filter((line) => line.msg === 'archive logged').map((line) => [line.runId, line.kind, line.recordId, line.recordKey, line.quoteNumber, line.why]), [
    [live.runId, 'lines', l.blankFlag, 'L-3', '9002', 'orphan_lines'],
    [live.runId, 'tasks', second, 'T-7', '9002', 'orphan_tasks'],
  ]);
  // The orphans outside the sample are reported as they are in report mode.
  assert.equal(reasonOf(live, LINES, l.notQuoted), 'orphan_archive_proposed');
  assert.equal(reasonOf(live, TASKS, t.atCutoff), 'orphan_archive_proposed');
  const text = summaryLines(live).join('\n');
  assert.match(text, /Orphan lines \(switched on\): .* 3 qualify \(2 with Quoted false, 1 with a blank Quoted flag, which counts as not quoted\): 1 archived, 1 more would be archived, 1 inside the 24-hour grace period\..* A sample is in force \(ORPHAN_LINE_ARCHIVE_ONLY_IDS\): only the 3 records it names can be archived, and the others are only reported\./);
  assert.match(text, /Orphan tasks \(switched on\): .* 1 archived, 1 more would be archived, .* A sample is in force \(ORPHAN_TASK_ARCHIVE_ONLY_IDS\): only the 1 record it names can be archived/);
  const markdown = renderRunMarkdown(live);
  assert.match(markdown, /A sample is in force \(ORPHAN_LINE_ARCHIVE_ONLY_IDS names 3 record\(s\)\): only those can be archived, and the other 1 that qualify are reported and not archived until the variable is removed/);
  const csv = fs.readFileSync(writeRunReport(h.outputDir, live).orphans, 'utf8').trim().split('\n');
  assert.ok(csv.some((row) => row.includes(l.blankFlag) && row.includes(',archived,')), csv.join('\n'));
  assert.ok(csv.some((row) => row.includes(l.notQuoted) && row.includes(',proposed,')), csv.join('\n'));

  // The sample stays in force run after run: nothing more is archived.
  fake.advance(30);
  const again = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(again, 'lines').archived, target(again, 'lines').outsideSample, target(again, 'tasks').archived, target(again, 'tasks').outsideSample], [0, 1, 0, 1]);
  assert.equal(await h.count('record_archives'), 2);

  // With the sample removed the rest follow.
  h.settings.onlyIds = { orphanLines: null, orphanTasks: null };
  fake.advance(30);
  const rest = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(rest, 'lines').sample, target(rest, 'lines').archived, target(rest, 'lines').logged, target(rest, 'tasks').archived], [null, 1, 1, 1]);
  assert.deepEqual(archivedIds(fake, P.line), [l.blankFlag, l.notQuoted].sort());
  assert.deepEqual(archivedIds(fake, P.task), [t.atCutoff, second].sort());
  await h.cleanup();
});

test('orphan archive: in report mode a sample changes nothing', async () => {
  const h = await makePortalHarness({ settings: { onlyIds: { orphanLines: ['1'], orphanTasks: ['2'] } } });
  const { fake } = h;
  seed(fake);
  fake.advance(10);
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([target(run, 'lines').mode, target(run, 'lines').sample, target(run, 'lines').proposed, target(run, 'tasks').proposed], ['report', null, 2, 1]);
  assert.deepEqual(fake.archived, []);
  assert.doesNotMatch(summaryLines(run).join('\n'), /sample/i);
  await h.cleanup();
});
