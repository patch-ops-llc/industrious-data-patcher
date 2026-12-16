import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ConfigError, loadMapping, loadSettings, mappingProblems, normalizeMapping, skipBelowPolicy } from '../src/config.js';
import { getCursor } from '../src/db/store.js';
import { isBelowCutoff } from '../src/engine/associate.js';
import { executeRun } from '../src/engine/run.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { plainNumber } from '../src/util.js';
import { startAdmin } from './admin-helpers.js';
import { makeHarness, makePortalHarness, P, SHIPPED_MAPPING_FILE, T } from './helpers.js';

const RULE = 'tasks_to_header';
const taskGroup = (summary) => summary.health.find((g) => g.from === 'quoteTask' && g.to === 'quoteHeader');
const addsUp = (g) => {
  assert.equal(g.linked + g.pending + g.failed + g.held + g.noMatch, g.withKey);
  assert.equal(g.withKey + g.noKey + g.skipped, g.records);
};

/** Tasks on both sides of the cutoff, with and without a quote to match. Returns the task IDs by name. */
function seedTasks(fake) {
  const quote = (number) => fake.addRecord(P.quote, { quote_number: number, customer_uid: '', amount: '10' });
  const quotes = { a: quote('8801'), b: quote('8802'), c: quote('8803') };
  const task = (properties) => fake.addRecord(P.task, properties);
  const t = {
    // Key1 a number below 6000: not evaluated, whatever else is on the task.
    below: task({ quote_id: '8801', key1: '5999' }),
    belowLinked: task({ quote_id: '8802', key1: '5999' }),
    belowNoMatch: task({ quote_id: '4444', key1: '100' }),
    belowNoId: task({ quote_id: '0', key1: '42' }),
    belowZero: task({ quote_id: '8801', key1: '0' }),
    belowDecimal: task({ quote_id: '8801', key1: '5999.9' }),
    belowSpaced: task({ quote_id: '8801', key1: ' 5999 ' }),
    // Key1 6000 or more: evaluated.
    at: task({ quote_id: '8801', key1: '6000' }),
    above: task({ quote_id: '8803', key1: '8809127' }),
    aboveNoMatch: task({ quote_id: '5555', key1: '7000' }),
    aboveNoId: task({ quote_id: '0', key1: '6001' }),
    // Key1 blank or not a number: evaluated, so a real problem is not hidden.
    blank: task({ quote_id: '8801', key1: '' }),
    missing: task({ quote_id: '8802' }),
    blankNoMatch: task({ quote_id: '6666', key1: '' }),
    blankNoId: task({ quote_id: '', key1: '' }),
    text: task({ quote_id: '8803', key1: 'WL-10-8809127' }),
    textNoMatch: task({ quote_id: '7777', key1: 'ABC' }),
    grouped: task({ quote_id: '8801', key1: '5,999' }),
  };
  // One skipped task already has its quote, and one has a quote its ID does not point to.
  fake.associate(P.task, t.belowLinked, P.quote, quotes.b, 123);
  fake.associate(P.task, t.belowNoMatch, P.quote, quotes.c, 123);
  return { t, quotes };
}

const markdown0 = (run) => renderRunMarkdown(run);
const gap = (run, id) => run.gaps.find((g) => g.line === 'quoteTask-quoteHeader' && g.id === id);

const SKIPPED = ['below', 'belowLinked', 'belowNoMatch', 'belowNoId', 'belowZero', 'belowDecimal', 'belowSpaced'];

// The cutoff of the rule itself. The orphan archive step, which gives a task without a quote a reason of its own, is off here
// (test/orphan-archive.test.js covers the two together).
const withoutOrphanStep = (m) => { m.orphanArchive.enabled = false; };

test('Key1 cutoff: what counts as a number below the cutoff', () => {
  assert.equal(isBelowCutoff('5999', 6000), true);
  assert.equal(isBelowCutoff('6000', 6000), false);
  assert.equal(isBelowCutoff('6001', 6000), false);
  for (const value of ['0', '1', ' 5999 ', '5999.99', '05999', '-3', '+12']) assert.equal(isBelowCutoff(value, 6000), true, value);
  // Blank and anything that is not a plain number is never below the cutoff: those tasks are evaluated.
  for (const value of ['', '   ', null, undefined, 'WL-10', '5999A', 'A5999', '5,999', '1e3', '0x10', '59 99', 'NaN', '-', '.']) {
    assert.equal(isBelowCutoff(value, 6000), false, String(value));
    assert.equal(plainNumber(value), null, String(value));
  }
  assert.equal(plainNumber('6000.0'), 6000);
});

test('Key1 cutoff: the shipped mapping skips Epicor Tasks whose key1 is a number below 6000, and the cutoff can be changed', () => {
  const mapping = loadMapping(SHIPPED_MAPPING_FILE);
  assert.deepEqual(mappingProblems(mapping), []);
  assert.equal(mapping.objects.quoteTask.properties.taskKey, 'key1');
  const rule = mapping.rules.find((r) => r.id === RULE);
  assert.deepEqual(rule.skipBelow, { property: 'taskKey', cutoff: 6000 });
  assert.deepEqual(skipBelowPolicy(mapping, rule, loadSettings({})), { property: 'key1', cutoff: 6000 });
  // Only that rule has it.
  assert.deepEqual(mapping.rules.filter((r) => r.skipBelow).map((r) => r.id), [RULE]);

  // The environment variable takes the place of the cutoff in the mapping file.
  assert.equal(loadSettings({}).taskKey1Cutoff, null);
  assert.equal(loadSettings({ TASK_KEY1_CUTOFF: '' }).taskKey1Cutoff, null);
  assert.equal(loadSettings({ TASK_KEY1_CUTOFF: ' 7500 ' }).taskKey1Cutoff, 7500);
  assert.deepEqual(skipBelowPolicy(mapping, rule, loadSettings({ TASK_KEY1_CUTOFF: '7500' })), { property: 'key1', cutoff: 7500 });
  assert.deepEqual(skipBelowPolicy(mapping, rule, loadSettings({ TASK_KEY1_CUTOFF: '0' })), { property: 'key1', cutoff: 0 });
  for (const bad of ['abc', '-1', '6000x']) assert.throws(() => loadSettings({ TASK_KEY1_CUTOFF: bad }), ConfigError, bad);
  // It does not give a rule the option that the mapping does not give it.
  assert.equal(skipBelowPolicy(mapping, mapping.rules.find((r) => r.id === 'lines_to_header'), loadSettings({ TASK_KEY1_CUTOFF: '7500' })), null);

  // The cutoff is 6000 when the mapping names only the property.
  const raw = JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
  delete raw.rules.find((r) => r.id === RULE).skipBelow.cutoff;
  assert.equal(normalizeMapping(raw).rules.find((r) => r.id === RULE).skipBelow.cutoff, 6000);

  // Mistakes in the mapping are refused.
  const problemsWith = (skipBelow) => {
    const copy = JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
    copy.rules.find((r) => r.id === RULE).skipBelow = skipBelow;
    return mappingProblems(normalizeMapping(copy)).join('\n');
  };
  assert.match(problemsWith({ property: 'nope', cutoff: 6000 }), /rules\.tasks_to_header\.skipBelow: objects\.quoteTask\.properties\.nope is not defined/);
  assert.match(problemsWith({ property: 'taskKey', cutoff: '6000' }), /skipBelow\.cutoff must be a number, 0 or more/);
  assert.match(problemsWith({ property: 'taskKey', cutoff: -5 }), /skipBelow\.cutoff must be a number, 0 or more/);
  assert.match(problemsWith(6000), /skipBelow must be \{ property, cutoff \}/);
  assert.equal(problemsWith(undefined), '');
});

test('Key1 cutoff: 5999 is skipped and 6000 is evaluated; blank and non-numeric Key1 are evaluated; skipped tasks are not no match, no ID or held', async () => {
  const h = await makePortalHarness({ mutateMapping: withoutOrphanStep });
  const { fake } = h;
  const { t, quotes } = seedTasks(fake);
  const skipped = SKIPPED.map((name) => t[name]);
  fake.advance(10);

  for (const dryRun of [true, false]) {
    const run = await executeRun(h.ctx({ dryRun }), { mode: 'incremental' });
    assert.equal(run.status, 'ok');
    const rule = h.rule(run, RULE);
    assert.deepEqual(rule.skip, { property: 'key1', cutoff: 6000 });
    assert.equal(rule.sources, 18);
    assert.equal(rule.skipped, 7);
    // The 11 evaluated tasks: 6 match a quote, 3 match none, 2 have no quote ID.
    assert.equal(dryRun ? rule.planned : rule.created, 6);
    assert.equal(rule.noTarget, 3);
    assert.equal(rule.missingKey, 2);
    assert.equal(rule.multipleTargets, 0);
    assert.equal(rule.associatedElsewhere, 0);
    assert.equal(rule.alreadyAssociated, 0);
    assert.equal(rule.failed, 0);
    assert.equal(rule.skipped + (dryRun ? rule.planned : rule.created) + rule.noTarget + rule.missingKey, rule.sources);
    // No skipped task is listed anywhere: not as unmatched, not as without an ID, not as linked.
    assert.deepEqual(rule.unresolved.map((u) => [u.id, u.status]).sort(), [
      [t.aboveNoMatch, 'no_target'], [t.blankNoMatch, 'no_target'], [t.textNoMatch, 'no_target'],
      [t.aboveNoId, 'missing_key'], [t.blankNoId, 'missing_key'],
    ].sort());
    assert.deepEqual(rule.links.map((l) => [l.fromId, l.toId]).sort(), [
      [t.at, quotes.a], [t.blank, quotes.a], [t.grouped, quotes.a], [t.missing, quotes.b], [t.above, quotes.c], [t.text, quotes.c],
    ].sort());
    for (const id of skipped) {
      assert.ok(!rule.unresolved.some((u) => u.id === id));
      assert.ok(!rule.links.some((l) => l.fromId === id));
    }

    // Link health: the skipped tasks are counted on their own and left out of the percentage.
    const g = taskGroup(run);
    assert.deepEqual(g.skip, { property: 'key1', cutoff: 6000 });
    assert.deepEqual(
      [g.records, g.skipped, g.noKey, g.withKey, g.linked, g.pending, g.noMatch, g.held, g.failed],
      [18, 7, 2, 9, dryRun ? 0 : 6, dryRun ? 6 : 0, 3, 0, 0],
    );
    addsUp(g);
    // By bucket: the skipped tasks are expected and left out of the percentage, which is healthy over the other 11.
    assert.deepEqual(g.buckets, { healthy: dryRun ? 0 : 6, expected: 7, fix_in_epicor: 3, fix_in_hubspot: 0, needs_decision: 2, next_run: dryRun ? 6 : 0 });
    assert.deepEqual(g.reasons, { ...(dryRun ? { link_pending: 6 } : { linked: 6 }), task_key1_below_cutoff: 7, task_quote_missing: 3, task_quote_number_blank: 2 });
    assert.deepEqual([g.healthy, g.counted], [dryRun ? 0 : 6, 11]);
    assert.match(markdown0(run), new RegExp(`\\| Epicor Task to Epicor Quote \\| 18 \\| ${dryRun ? 0 : 6} \\| 7 \\| 3 \\| 0 \\| 2 \\| ${dryRun ? 6 : 0} \\| ${dryRun ? '0%' : '54\\.5%'} \\|`));
    for (const id of skipped) assert.deepEqual([gap(run, id).reason, gap(run, id).bucket, gap(run, id).status], ['task_key1_below_cutoff', 'expected', 'skipped'], id);
    // Only the pair with such a rule carries the count.
    assert.deepEqual(run.health.filter((x) => 'skipped' in x || 'skip' in x).map((x) => x.rules), [[RULE]]);

    // The run summary says how many were skipped and why.
    const markdown = renderRunMarkdown(run);
    assert.match(markdown, /Tasks to header: 7 of the 18 record\(s\) checked were skipped and not evaluated, because key1 is a number below 6000; 11 were evaluated\. Skipped records are not counted under "No match found", "More than one match" or "Blank Epicor ID", are expected in Link health \(left out of the percentage\), and keep the associations they have\. Records where key1 is blank or not a number are evaluated as usual\./);
    assert.match(markdown, new RegExp(`\\| B1 \\| Tasks to header \\| 18 \\| 0 \\| 6 \\| 6 \\| 3 \\| 0 \\| 2 \\| 0 \\| 0 \\|`));
    assert.ok(summaryLines(run).includes(`Tasks to header: checked 18, 7 skipped, not evaluated (key1 is a number below 6000), 11 evaluated, ${dryRun ? 'would fill' : 'filled'} 6, no match 3, held for review 0, failed 0`));
    assert.ok(h.logs.some((l) => l.msg === 'rule processed' && l.runId === run.runId && l.id === RULE && l.skipped === 7 && l.skip.cutoff === 6000 && l.skip.property === 'key1'));
    assert.ok(h.logs.some((l) => l.msg === 'link health' && l.runId === run.runId && l.from === 'quoteTask' && l.skipped === 7 && l.withKey === 9));
    const unresolved = fs.readFileSync(writeRunReport(h.outputDir, run).unresolved, 'utf8');
    for (const id of skipped) assert.ok(!unresolved.includes(`${RULE},${id},`), id);

    if (dryRun) assert.equal(fake.writes.length, 0);
    fake.advance(30);
  }

  // Nothing was done to a skipped task: the unlinked ones stay unlinked, and the linked ones keep what they had.
  for (const name of ['below', 'belowNoId', 'belowZero', 'belowDecimal', 'belowSpaced']) assert.deepEqual(fake.associated(P.task, t[name], P.quote), [], name);
  assert.deepEqual(fake.associated(P.task, t.belowLinked, P.quote), [quotes.b]);
  assert.deepEqual(fake.associated(P.task, t.belowNoMatch, P.quote), [quotes.c]);
  // The evaluated ones were linked, 6000 among them.
  assert.deepEqual(fake.associated(P.task, t.at, P.quote), [quotes.a]);
  assert.deepEqual(fake.associated(P.task, t.blank, P.quote), [quotes.a]);
  assert.deepEqual(fake.associated(P.task, t.missing, P.quote), [quotes.b]);
  assert.deepEqual(fake.associated(P.task, t.text, P.quote), [quotes.c]);
  assert.deepEqual(fake.associated(P.task, t.grouped, P.quote), [quotes.a]);
  // Nothing was ever removed, and nothing was written for a skipped task.
  assert.ok(fake.writes.every((w) => w.kind !== 'archive'));
  const linkedTasks = fake.writes.filter((w) => w.kind === 'associate' && w.from === P.task).flatMap((w) => w.inputs.map((input) => String(input.from.id)));
  for (const id of skipped) assert.ok(!linkedTasks.includes(id));
  // The review list of the live run: the evaluated tasks under what was found, and the skipped ones as left out (bucket Expected).
  assert.deepEqual(await h.review(RULE), {
    [t.aboveNoMatch]: 'no_target', [t.blankNoMatch]: 'no_target', [t.textNoMatch]: 'no_target', [t.aboveNoId]: 'missing_key', [t.blankNoId]: 'missing_key',
    ...Object.fromEntries(skipped.map((id) => [id, 'skipped'])),
  });

  // The next run finds the same, and reads nothing for the skipped tasks.
  const next = await executeRun(h.ctx(), { mode: 'full' });
  const rule = h.rule(next, RULE);
  assert.deepEqual([rule.skipped, rule.alreadyAssociated, rule.created, rule.noTarget, rule.missingKey], [7, 6, 0, 3, 2]);
  assert.equal(rule.associationsRead, 6);
  addsUp(taskGroup(next));
  assert.deepEqual(fake.associated(P.task, t.belowLinked, P.quote), [quotes.b]);
  assert.ok(fake.writes.every((w) => w.kind !== 'archive'));
  await h.cleanup();
});

test('Key1 cutoff: the cutoff is configurable, and tasks that were on the review list as a problem are listed as expected once they are skipped', async () => {
  const h = await makePortalHarness({ settings: { taskKey1Cutoff: 0 }, mutateMapping: withoutOrphanStep });
  const { fake } = h;
  const { t } = seedTasks(fake);
  fake.advance(10);

  // Cutoff 0 (TASK_KEY1_CUTOFF=0): nothing is below it, so every task is evaluated, as before the cutoff existed.
  const all = await executeRun(h.ctx(), { mode: 'incremental' });
  const before = h.rule(all, RULE);
  assert.deepEqual(before.skip, { property: 'key1', cutoff: 0 });
  assert.equal(before.skipped, 0);
  assert.deepEqual([before.sources, before.created, before.alreadyAssociated, before.noTarget, before.missingKey, before.associatedElsewhere], [18, 10, 1, 4, 3, 0]);
  const listed = await h.review(RULE);
  assert.equal(listed[t.belowNoId], 'missing_key');
  assert.equal(listed[t.belowNoMatch], 'no_target');
  assert.equal(Object.keys(listed).length, 7);

  // Cutoff 6000: the tasks below it are skipped and are no longer listed as unmatched or without an ID. What was linked stays linked.
  h.settings.taskKey1Cutoff = 6000;
  fake.advance(30);
  const cut = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(cut, RULE).skipped, 7);
  assert.equal(h.rule(cut, RULE).missingKey, 2);
  assert.equal(h.rule(cut, RULE).noTarget, 3);
  // They stay on the Review list, now as expected: left out by agreement, with no action. The five evaluated ones keep their reason.
  const after = await h.review(RULE);
  assert.equal(after[t.belowNoId], 'skipped');
  assert.equal(after[t.belowNoMatch], 'skipped');
  assert.equal(Object.values(after).filter((status) => status === 'skipped').length, 7);
  assert.equal(Object.keys(after).length, 12);
  const codes = Object.fromEntries((await h.db.query(`SELECT hubspot_id, reason FROM review_items WHERE rule_id = $1 AND resolved_at IS NULL`, [RULE])).rows.map((r) => [r.hubspot_id, r.reason]));
  assert.equal(codes[t.belowNoId], 'task_key1_below_cutoff');
  assert.equal(codes[t.aboveNoId], 'task_quote_number_blank');
  assert.equal(codes[t.aboveNoMatch], 'task_quote_missing');
  assert.equal(fake.associated(P.task, t.below, P.quote).length, 1);
  assert.ok(fake.writes.every((w) => w.kind !== 'archive'));

  // A higher cutoff skips more.
  h.settings.taskKey1Cutoff = 6001;
  fake.advance(30);
  const higher = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(higher, RULE).skipped, 8);
  assert.deepEqual(taskGroup(higher).skip, { property: 'key1', cutoff: 6001 });
  addsUp(taskGroup(higher));
  await h.cleanup();
});

test('Key1 cutoff: a staging database from before the change reads every task again once, so Key1 is known before anything is skipped', async () => {
  const h = await makePortalHarness({ mutateMapping: withoutOrphanStep });
  const { fake } = h;
  const { t } = seedTasks(fake);
  fake.advance(10);

  // The service as it was: Key1 not read, no cutoff.
  const rule = h.mapping.rules.find((r) => r.id === RULE);
  const { skipBelow } = rule;
  delete rule.skipBelow;
  delete h.mapping.objects.quoteTask.properties.taskKey;
  const old = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(h.rule(old, RULE).skip, undefined);
  assert.equal(h.rule(old, RULE).skipped, undefined);
  assert.ok(!('skipped' in taskGroup(old)));
  assert.deepEqual((await getCursor(h.db, 'quoteTask')).propertiesRead, ['quote_id', 'task_id', 'customer_id', 'waiting_for_quote_header']);
  assert.equal((await h.db.query(`SELECT properties ? 'key1' AS has FROM staging_records WHERE object_key = 'quoteTask' AND hubspot_id = $1`, [t.below])).rows[0].has, false);

  // The new version: no task has changed in HubSpot, and all of them are read again because Key1 is new.
  rule.skipBelow = skipBelow;
  h.mapping.objects.quoteTask.properties.taskKey = 'key1';
  fake.advance(30);
  const run = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(run.ingest.quoteTask.mode, 'full');
  assert.equal(run.ingest.quoteTask.records, 18);
  assert.deepEqual((await getCursor(h.db, 'quoteTask')).propertiesRead, ['quote_id', 'task_id', 'customer_id', 'waiting_for_quote_header', 'key1']);
  assert.equal(h.rule(run, RULE).skipped, 7);
  // After that only changed tasks are read.
  fake.advance(30);
  const later = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(later.ingest.quoteTask.mode, 'changes');
  assert.equal(h.rule(later, RULE).skipped, 7);
  assert.equal(fake.writes.length, 0);
  await h.cleanup();
});

test('Key1 cutoff: a mapping without the option skips nothing', async () => {
  const h = await makeHarness();
  const { fake } = h;
  fake.addRecord(T.header, { epicor_quote_num: 'Q1' });
  const task = fake.addRecord(T.task, { epicor_quote_num: 'Q1', key1: '1' });
  fake.advance(10);
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  const rule = h.rule(run, RULE);
  assert.equal(rule.created, 1);
  assert.ok(!('skipped' in rule) && !('skip' in rule));
  assert.ok(run.health.every((g) => !('skipped' in g)));
  assert.equal(fake.associated(T.task, task, T.header).length, 1);
  assert.doesNotMatch(renderRunMarkdown(run), /skipped and not evaluated/);
  await h.cleanup();
});

test('Key1 cutoff: the admin page shows the skipped count with the last run and in Link health', async () => {
  const h = await makePortalHarness({ mutateMapping: withoutOrphanStep });
  const { fake } = h;
  seedTasks(fake);
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();
  const page = await a.request('GET', '/', { cookie });
  assert.equal(page.status, 200);
  // Last run.
  assert.ok(page.text.includes('<p class="deal-line">Tasks to header: 7 skipped, not evaluated (<code>key1</code> is a number below 6000), 11 evaluated.</p>'));
  // Link health: the count, the reason, and the figures it is left out of.
  const row = page.text.split('<li class="health-row">').find((part) => part.includes('Epicor Task <span class="health-to">to</span> Epicor Quote'));
  assert.ok(row.includes('<p class="hint">18 records, 7 expected and left out of the percentage. Matched on <code>quote_id</code>.</p>'), row);
  assert.ok(row.includes('<p class="health-share">54.5%</p>\n<p class="health-count"><strong>6</strong> of 11 healthy</p>'));
  assert.deepEqual([...row.matchAll(/<li class="chip (\w+)"><a href="([^"]+)"><strong>(\d+)<\/strong> (.*?)<\/a><\/li>/g)].map((m) => m.slice(1)), [
    ['quiet', '/review/records?line=quoteTask-quoteHeader&amp;bucket=expected', '7', 'Expected'],
    ['warn', '/review/records?line=quoteTask-quoteHeader&amp;bucket=fix_in_epicor', '3', 'Fix in Epicor'],
    ['warn', '/review/records?line=quoteTask-quoteHeader&amp;bucket=needs_decision', '2', 'Needs decision'],
  ]);
  assert.ok(page.text.includes('The percentage is healthy records over all records except the expected ones.'));
  // Of the other pairs only tasks to company has expected records: these tasks name no customer.
  assert.equal(page.text.split('expected and left out of the percentage').length - 1, 2);
  // The skipped tasks are not among the unmatched ones; they are on the list of the Expected bucket, with the cutoff in the action.
  const review = await a.request('GET', '/review/records.csv?rule=tasks_to_header&status=no_target', { cookie });
  assert.equal(review.text.trim().split('\r\n').length, 4);
  const expected = await a.request('GET', '/review/records.csv?line=quoteTask-quoteHeader&bucket=expected', { cookie });
  const expectedLines = expected.text.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(expectedLines.length, 8);
  assert.equal(expectedLines[0], 'Epicor Task record ID,HubSpot link,Reason,ID on the record,Detail,On the list since,Gap reason,Reason code,Bucket,Owner,Action');
  for (const line of expectedLines.slice(1)) assert.ok(line.endsWith(',Task Key1 is below the cutoff,task_key1_below_cutoff,Expected,No one,No action. Tasks whose Key1 is below 6000 are left out by agreement.'), line);
  const expectedPage = await a.request('GET', '/review/records?line=quoteTask-quoteHeader&bucket=expected', { cookie });
  assert.match(expectedPage.text, /<h2>Expected<\/h2>\n<p class="muted">7 Epicor Task records\./);
  await a.close();
  await h.cleanup();
});
