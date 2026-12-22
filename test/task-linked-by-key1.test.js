import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { linkedWithoutKeyPolicy, loadMapping, mappingProblems, normalizeMapping } from '../src/config.js';
import { executeRun } from '../src/engine/run.js';
import { describeReason } from '../src/linkReasons.js';
import { renderRunMarkdown } from '../src/report.js';
import { startAdmin } from './admin-helpers.js';
import { makePortalHarness, P, SHIPPED_MAPPING_FILE } from './helpers.js';

const RULE = 'tasks_to_header';
const LINE = 'quoteTask-quoteHeader';
const taskGroup = (summary) => summary.health.find((g) => g.from === 'quoteTask' && g.to === 'quoteHeader');
const gap = (run, id) => run.gaps.find((g) => g.line === LINE && g.id === id);
// The orphan step gives a task whose quote is missing a reason of its own; it takes no part here.
const withoutOrphanStep = (m) => { m.orphanArchive.enabled = false; };

/**
 * "Win or Lose" tasks as the portal has them: Epicor sends 0 as the quote
 * number, Key1 is the quote number, and HubSpot already has most of them on
 * that quote. Returns the task IDs by name.
 */
function seedTasks(fake) {
  const quote = (number) => fake.addRecord(P.quote, { quote_number: number, customer_uid: '', amount: '10' });
  const quotes = { a: quote('8735566'), b: quote('8735600'), c: quote('8809127') };
  const task = (properties) => fake.addRecord(P.task, properties);
  const t = {
    // No quote number, and on the quote Key1 names: linked.
    onItsQuote: task({ quote_id: '0', key1: '8735566', task_id: 'WL-10-8735566' }),
    onItsQuoteBlank: task({ quote_id: '', key1: ' 8735566 ', task_id: 'WL-20-8735566' }),
    // No quote number, and not on the quote Key1 names: still a task with no quote number. Nothing is linked by Key1.
    notLinked: task({ quote_id: '0', key1: '8735600', task_id: 'WL-10-8735600' }),
    onAnotherQuote: task({ quote_id: '0', key1: '8735600', task_id: 'WL-20-8735600' }),
    blankKey1: task({ quote_id: '0', key1: '', task_id: 'WL-10-8736454' }),
    blankKey1Linked: task({ quote_id: '0', key1: '', task_id: 'WL-10-8735687' }),
    key1NamesNoQuote: task({ quote_id: '0', key1: '9999999', task_id: 'WL-10-9999999' }),
    // A task with a quote number is matched on it, as before.
    withNumber: task({ quote_id: '8809127', key1: '8809127', task_id: 'WL-10-8809127' }),
    // Key1 below the cutoff: left out, as before.
    below: task({ quote_id: '0', key1: '5999', task_id: 'WL-10-5999' }),
  };
  fake.associate(P.task, t.onItsQuote, P.quote, quotes.a, 123);
  fake.associate(P.task, t.onItsQuoteBlank, P.quote, quotes.a, 123);
  fake.associate(P.task, t.onAnotherQuote, P.quote, quotes.c, 123);
  fake.associate(P.task, t.blankKey1Linked, P.quote, quotes.a, 123);
  fake.associate(P.task, t.key1NamesNoQuote, P.quote, quotes.a, 123);
  return { t, quotes };
}

const STILL_LISTED = ['notLinked', 'onAnotherQuote', 'blankKey1', 'blankKey1Linked', 'key1NamesNoQuote'];

test('Task linked by Key1: the shipped mapping names Key1 as the second key of the task rule, and mistakes are refused', () => {
  const mapping = loadMapping(SHIPPED_MAPPING_FILE);
  assert.deepEqual(mappingProblems(mapping), []);
  const rule = mapping.rules.find((r) => r.id === RULE);
  assert.deepEqual(rule.linkedWithoutKey, { from: 'taskKey', to: 'quoteNumber' });
  assert.deepEqual(linkedWithoutKeyPolicy(mapping, rule), { from: 'key1', to: 'quote_number' });
  // Only that rule has it.
  assert.deepEqual(mapping.rules.filter((r) => r.linkedWithoutKey).map((r) => r.id), [RULE]);
  assert.equal(linkedWithoutKeyPolicy(mapping, mapping.rules.find((r) => r.id === 'lines_to_header')), null);

  const problemsWith = (value) => {
    const copy = JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
    copy.rules.find((r) => r.id === RULE).linkedWithoutKey = value;
    return mappingProblems(normalizeMapping(copy)).join('\n');
  };
  assert.match(problemsWith({ from: 'nope', to: 'quoteNumber' }), /rules\.tasks_to_header\.linkedWithoutKey: objects\.quoteTask\.properties\.nope is not defined/);
  assert.match(problemsWith({ from: 'taskKey', to: 'nope' }), /rules\.tasks_to_header\.linkedWithoutKey: objects\.quoteHeader\.properties\.nope is not defined/);
  assert.match(problemsWith({ from: 'taskKey' }), /linkedWithoutKey must be \{ from, to \}/);
  assert.match(problemsWith('key1'), /linkedWithoutKey must be \{ from, to \}/);
  assert.equal(problemsWith(undefined), '');

  // The sentence for the tasks that stay no longer reads as if every one of them needed a quote number in Epicor.
  const reason = describeReason(mapping.linkHealth, 'task_quote_number_blank');
  assert.equal(reason.bucket, 'needs_decision');
  assert.equal(reason.title, 'Task has no quote number and is not on the quote its Key1 names');
});

test('Task linked by Key1: a task with no quote number counts as linked when it is on the quote its Key1 names; the others stay in Needs decision', async () => {
  const h = await makePortalHarness({ mutateMapping: withoutOrphanStep });
  const { fake } = h;
  const { t, quotes } = seedTasks(fake);
  const stay = STILL_LISTED.map((name) => t[name]);
  fake.advance(10);

  for (const dryRun of [true, false]) {
    const run = await executeRun(h.ctx({ dryRun }), { mode: 'incremental' });
    assert.equal(run.status, 'ok');
    const rule = h.rule(run, RULE);
    assert.deepEqual(rule.linkedWithoutKey, { from: 'key1', to: 'quote_number', linked: 2 });
    assert.equal(rule.sources, 9);
    assert.equal(rule.skipped, 1);
    assert.equal(rule.missingKey, 5);
    assert.equal(rule.alreadyAssociated, 2);
    assert.equal(dryRun ? rule.planned : rule.created, 1);
    assert.equal(rule.skipped + rule.missingKey + rule.alreadyAssociated + (dryRun ? rule.planned : rule.created), rule.sources);
    // The two linked tasks are on no list; the five others are listed as tasks without a quote number.
    assert.deepEqual(rule.unresolved.map((u) => [u.id, u.status]).sort(), stay.map((id) => [id, 'missing_key']).sort());
    // The only association the rule creates is the one by quote number.
    assert.deepEqual(rule.links.map((l) => [l.fromId, l.toId]), [[t.withNumber, quotes.c]]);

    // Link Health: healthy, and out of Needs decision.
    const g = taskGroup(run);
    assert.deepEqual(g.reasons, { ...(dryRun ? { link_pending: 1, linked: 2 } : { linked: 3 }), task_key1_below_cutoff: 1, task_quote_number_blank: 5 });
    assert.deepEqual(g.buckets, { healthy: dryRun ? 2 : 3, expected: 1, fix_in_epicor: 0, fix_in_hubspot: 0, needs_decision: 5, next_run: dryRun ? 1 : 0 });
    assert.deepEqual([g.records, g.noKey, g.skipped, g.linked, g.healthy, g.counted], [9, 5, 1, dryRun ? 2 : 3, dryRun ? 2 : 3, 8]);
    assert.equal(g.linked + g.pending + g.failed + g.held + g.noMatch, g.withKey);
    for (const name of ['onItsQuote', 'onItsQuoteBlank']) assert.equal(gap(run, t[name]), undefined, name);
    for (const id of stay) assert.deepEqual([gap(run, id).reason, gap(run, id).bucket, gap(run, id).status], ['task_quote_number_blank', 'needs_decision', 'missing_key']);
    // A task that is on some quote, only not the one its Key1 names, is listed with the quote it has.
    assert.deepEqual(gap(run, t.onAnotherQuote).vars.parents, [quotes.c]);
    assert.equal(gap(run, t.notLinked).vars.parents, undefined);

    assert.match(renderRunMarkdown(run), /Tasks to header: 2 record\(s\) with a blank Epicor ID count as linked, because HubSpot already has each of them associated with the record whose quote_number equals its key1\. They are counted under "already associated", are healthy in Link health and are not counted under "Blank Epicor ID"\. No association is created by key1\./);
    assert.ok(h.logs.some((l) => l.msg === 'rule processed' && l.runId === run.runId && l.id === RULE && l.linkedWithoutKey.linked === 2 && l.missingKey === 5));
    if (dryRun) assert.equal(fake.writes.length, 0);
    fake.advance(30);
  }

  // Nothing was linked by Key1, and nothing was removed: every task has the quotes it had, and the one with a quote number got its quote.
  assert.deepEqual(fake.associated(P.task, t.notLinked, P.quote), []);
  assert.deepEqual(fake.associated(P.task, t.blankKey1, P.quote), []);
  assert.deepEqual(fake.associated(P.task, t.onAnotherQuote, P.quote), [quotes.c]);
  assert.deepEqual(fake.associated(P.task, t.onItsQuote, P.quote), [quotes.a]);
  assert.deepEqual(fake.associated(P.task, t.withNumber, P.quote), [quotes.c]);
  const written = fake.writes.filter((w) => w.kind === 'associate' && w.from === P.task && w.to === P.quote).flatMap((w) => w.inputs.map((input) => String(input.from.id)));
  assert.deepEqual(written, [t.withNumber]);
  assert.ok(fake.writes.every((w) => w.kind !== 'archive'));

  // The Review list of the live run: the five that stay, and the task below the cutoff as expected.
  assert.deepEqual(await h.review(RULE), { ...Object.fromEntries(stay.map((id) => [id, 'missing_key'])), [t.below]: 'skipped' });

  // The admin page: the count with the last run, and Needs decision down to the five.
  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock) });
  const { cookie } = await a.login();
  const page = await a.request('GET', '/', { cookie });
  assert.ok(page.text.includes('<p class="deal-line">Tasks to header: 2 with no ID count as linked: HubSpot already has each on the record whose <code>quote_number</code> equals its <code>key1</code>.</p>'));
  const row = page.text.split('<li class="health-row">').find((part) => part.includes('Epicor Task <span class="health-to">to</span> Epicor Quote'));
  assert.ok(row.includes('<p class="health-count"><strong>3</strong> of 8 healthy</p>'), row);
  assert.ok(row.includes('<strong>5</strong> Needs decision'), row);
  const csv = await a.request('GET', `/review/records.csv?line=${LINE}&bucket=needs_decision`, { cookie });
  const lines = csv.text.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines.length, 6);
  for (const line of lines.slice(1)) {
    assert.ok(line.includes('Task has no quote number and is not on the quote its Key1 names,task_quote_number_blank,Needs decision'), line);
    assert.ok(!line.includes(t.onItsQuote) && !line.includes(t.onItsQuoteBlank), line);
  }
  await a.close();
  await h.cleanup();
});

test('Task linked by Key1: HubSpot is the authority. A link that is added takes the task out of Needs decision on the next run, and one that is removed puts it back on the full refresh', async () => {
  const h = await makePortalHarness({ mutateMapping: withoutOrphanStep });
  const { fake } = h;
  const { t, quotes } = seedTasks(fake);
  fake.advance(10);
  const first = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(first, RULE).linkedWithoutKey.linked, 2);

  // Someone puts a task on the quote its Key1 names. The task itself does not change, and the next scheduled run sees the link:
  // a task that is not known to be on that quote is read from HubSpot in every run. The two linked ones are not read again.
  fake.associate(P.task, t.notLinked, P.quote, quotes.b, 123);
  fake.advance(30);
  const second = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(second.ingest.quoteTask.mode, 'changes');
  assert.equal(h.rule(second, RULE).linkedWithoutKey.linked, 3);
  assert.equal(h.rule(second, RULE).missingKey, 4);
  // Read: the two with a Key1 that names a quote they were not on (notLinked, onAnotherQuote).
  assert.equal(h.rule(second, RULE).associationsRead, 2);
  assert.equal(gap(second, t.notLinked), undefined);

  // Someone takes a linked task off its quote. That shows on the full refresh, which reads these tasks again.
  fake.dissociate(P.task, t.onItsQuote, P.quote, quotes.a);
  fake.advance(30);
  const unchanged = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(unchanged, RULE).linkedWithoutKey.linked, 3);
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'full' });
  const rule = h.rule(next, RULE);
  assert.equal(rule.linkedWithoutKey.linked, 2);
  assert.equal(rule.missingKey, 5);
  assert.deepEqual([gap(next, t.onItsQuote).reason, gap(next, t.onItsQuote).bucket], ['task_quote_number_blank', 'needs_decision']);
  assert.equal(gap(next, t.notLinked), undefined);
  assert.equal(gap(next, t.onItsQuoteBlank), undefined);
  // The service did not put the link back.
  assert.deepEqual(fake.associated(P.task, t.onItsQuote, P.quote), []);
  const review = await h.review(RULE);
  assert.equal(review[t.onItsQuote], 'missing_key');
  assert.ok(!(t.notLinked in review));
  await h.cleanup();
});

test('Task linked by Key1: a mapping without the option lists every task with no quote number, as before', async () => {
  const h = await makePortalHarness({ mutateMapping: (m) => { withoutOrphanStep(m); delete m.rules.find((r) => r.id === RULE).linkedWithoutKey; } });
  const { fake } = h;
  const { t } = seedTasks(fake);
  fake.advance(10);
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  const rule = h.rule(run, RULE);
  assert.ok(!('linkedWithoutKey' in rule));
  assert.equal(rule.missingKey, 7);
  assert.equal(taskGroup(run).buckets.needs_decision, 7);
  assert.equal(gap(run, t.onItsQuote).reason, 'task_quote_number_blank');
  assert.doesNotMatch(renderRunMarkdown(run), /count as linked/);
  await h.cleanup();
});

test('Task linked by Key1: a staging database from before the change does not know these links, and the first run after it reads them from HubSpot', async () => {
  const h = await makePortalHarness({ mutateMapping: withoutOrphanStep });
  const { fake } = h;
  const { t } = seedTasks(fake);
  fake.advance(10);

  // The service as it was: the associations of a task with no quote number were never read.
  const rule = h.mapping.rules.find((r) => r.id === RULE);
  const { linkedWithoutKey } = rule;
  delete rule.linkedWithoutKey;
  const old = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(old, RULE).missingKey, 7);
  const known = async () => (await h.db.query(`SELECT count(*)::int AS n FROM staging_associations WHERE from_object_type = $1 AND to_object_type = $2 AND from_id = ANY($3)`, [P.task, P.quote, [t.onItsQuote, t.onItsQuoteBlank]])).rows[0].n;
  assert.equal(await known(), 0);

  // The new version, on an ordinary scheduled run: no task has changed, and the links are read and counted.
  rule.linkedWithoutKey = linkedWithoutKey;
  fake.advance(30);
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.ingest.quoteTask.mode, 'changes');
  assert.deepEqual(h.rule(run, RULE).linkedWithoutKey, { from: 'key1', to: 'quote_number', linked: 2 });
  assert.equal(h.rule(run, RULE).missingKey, 5);
  assert.equal(h.rule(run, RULE).associationsRead, 4);
  assert.equal(await known(), 2);
  assert.equal(taskGroup(run).buckets.needs_decision, 5);
  assert.deepEqual(await h.review(RULE), { ...Object.fromEntries(STILL_LISTED.map((name) => [t[name], 'missing_key'])), [t.below]: 'skipped' });

  // From then on the linked ones are not read again.
  fake.advance(30);
  const later = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(h.rule(later, RULE).linkedWithoutKey.linked, 2);
  assert.equal(h.rule(later, RULE).associationsRead, 2);
  // Nothing was linked by Key1: the one association written is the one by quote number.
  assert.deepEqual(fake.writes.filter((w) => w.kind === 'associate' && w.from === P.task && w.to === P.quote).flatMap((w) => w.inputs.map((input) => String(input.from.id))), [t.withNumber]);
  await h.cleanup();
});
