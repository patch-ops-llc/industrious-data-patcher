import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeRun } from '../src/engine/run.js';
import { describeReason } from '../src/linkReasons.js';
import { runPreflight } from '../src/preflight.js';
import { makePortalHarness, P } from './helpers.js';

// Epicor Tasks and Epicor Contacts to their company (2026-12-16): two add-only
// link rules of the shipped mapping, run against a fake account laid out like
// the Industrious portal. A task names its customer by customer ID
// (customer_id = company customer_uid); an Epicor Contact by customer number
// (custnum = company epicor_customer_number).

const TASKS = 'tasks_to_company';
const CONTACTS = 'contacts_to_company';
const reasonOf = (run, line, id) => run.gaps.find((g) => g.line === line && g.id === String(id))?.reason;
const gapOf = (run, line, id) => run.gaps.find((g) => g.line === line && g.id === String(id));
const associationWrites = (fake) => fake.writes.filter((w) => w.kind !== 'create' && w.kind !== 'update' && w.kind !== 'archive');

function seed(fake) {
  const company = (properties) => fake.addRecord(P.company, properties);
  const c = {
    acme: company({ customer_uid: 'ACME', epicor_customer_id: 'ACME', epicor_customer_number: '100' }),
    // A parent account and its customer carry the same customer number, and their own customer IDs.
    parent: company({ customer_uid: '4536PAR', epicor_customer_id: '4536PAR', epicor_customer_number: '289' }),
    child: company({ customer_uid: '4536', epicor_customer_id: '4536', epicor_customer_number: '289' }),
    other: company({ customer_uid: 'OTHER', epicor_customer_id: 'OTHER', epicor_customer_number: '300' }),
    // A company that did not come from Epicor carries neither key.
    plain: company({}),
  };
  const task = (properties) => fake.addRecord(P.task, { quote_id: '0', key1: '100', ...properties });
  const t = {
    free: task({ task_id: 'T-1', customer_id: 'acme' }),
    linked: task({ task_id: 'T-2', customer_id: 'ACME' }),
    elsewhere: task({ task_id: 'T-3', customer_id: '4536' }),
    both: task({ task_id: 'T-4', customer_id: '4536' }),
    noCustomer: task({ task_id: 'T-5', customer_id: '' }),
    unknown: task({ task_id: 'T-6', customer_id: 'NOPE' }),
  };
  fake.associate(P.task, t.linked, P.company, c.acme, 121);
  fake.associate(P.task, t.elsewhere, P.company, c.parent, 121);
  fake.associate(P.task, t.both, P.company, c.parent, 121);
  fake.associate(P.task, t.both, P.company, c.child, 121);
  const contact = (properties) => fake.addRecord(P.epicorContact, { name: 'Pat Example', contact_number: '1', ship_to_number: '', ...properties });
  const e = {
    free: contact({ custnum: '100' }),
    linked: contact({ custnum: '100', contact_number: '2' }),
    twoCompanies: contact({ custnum: '289' }),
    elsewhere: contact({ custnum: '300' }),
    noNumber: contact({ custnum: '' }),
    zero: contact({ custnum: '0', contact_number: '3' }),
    unknown: contact({ custnum: '999' }),
  };
  fake.associate(P.epicorContact, e.linked, P.company, c.acme, 143);
  fake.associate(P.epicorContact, e.elsewhere, P.company, c.acme, 143);
  return { c, t, e };
}

test('company links: a dry run writes nothing and says what would be linked; a live run links each task and Epicor Contact to the one company its customer names, and nothing else', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { c, t, e } = seed(fake);
  fake.advance(10);

  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(dry.status, 'ok');
  assert.deepEqual(fake.writes, []);
  assert.deepEqual([h.rule(dry, TASKS).planned, h.rule(dry, TASKS).created], [1, 0]);
  assert.deepEqual([h.rule(dry, CONTACTS).planned, h.rule(dry, CONTACTS).created], [1, 0]);

  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  const tasks = h.rule(live, TASKS);
  const contacts = h.rule(live, CONTACTS);
  assert.deepEqual([tasks.created, tasks.failed, contacts.created, contacts.failed], [1, 0, 1, 0]);

  // Tasks: matched on the customer ID without regard to case, with association type 121.
  assert.deepEqual(fake.associated(P.task, t.free, P.company), [c.acme]);
  assert.deepEqual(fake.associationTypes(P.task, t.free, P.company, c.acme), [121]);
  // What was there stays exactly as it was: nothing is added to a task that is on another company, and nothing is removed.
  assert.deepEqual(fake.associated(P.task, t.linked, P.company), [c.acme]);
  assert.deepEqual(fake.associated(P.task, t.elsewhere, P.company), [c.parent]);
  assert.deepEqual(fake.associated(P.task, t.both, P.company).sort(), [c.parent, c.child].sort());
  assert.deepEqual(fake.associated(P.task, t.noCustomer, P.company), []);
  assert.deepEqual(fake.associated(P.task, t.unknown, P.company), []);

  // Epicor Contacts: matched on the customer number, with association type 143.
  assert.deepEqual(fake.associated(P.epicorContact, e.free, P.company), [c.acme]);
  assert.deepEqual(fake.associationTypes(P.epicorContact, e.free, P.company, c.acme), [143]);
  assert.deepEqual(fake.associated(P.epicorContact, e.linked, P.company), [c.acme]);
  // A customer number on two companies: nothing is chosen.
  assert.deepEqual(fake.associated(P.epicorContact, e.twoCompanies, P.company), []);
  assert.deepEqual(fake.associated(P.epicorContact, e.elsewhere, P.company), [c.acme]);
  for (const id of [e.noNumber, e.zero, e.unknown]) assert.deepEqual(fake.associated(P.epicorContact, id, P.company), [], id);

  // Only associations were written, and only these two; no record was created, changed or archived.
  assert.ok(fake.writes.length > 0 && fake.writes.every((w) => associationWrites(fake).includes(w)), JSON.stringify(fake.writes.map((w) => w.kind)));
  assert.deepEqual(fake.associated(P.company, c.plain, P.task), []);

  // Every record that was not linked says why, in Link Health.
  const taskLine = 'quoteTask-company';
  assert.equal(reasonOf(live, taskLine, t.elsewhere), 'task_on_other_company');
  assert.equal(reasonOf(live, taskLine, t.noCustomer), 'task_customer_id_blank');
  assert.equal(reasonOf(live, taskLine, t.unknown), 'task_company_missing');
  for (const id of [t.linked, t.both]) assert.equal(reasonOf(live, taskLine, id), undefined, id);
  const contactLine = 'contact-company';
  assert.equal(reasonOf(live, contactLine, e.twoCompanies), 'customer_number_on_multiple_companies');
  assert.equal(reasonOf(live, contactLine, e.elsewhere), 'contact_on_other_company');
  assert.equal(reasonOf(live, contactLine, e.noNumber), 'contact_customer_number_blank');
  assert.equal(reasonOf(live, contactLine, e.zero), 'contact_customer_number_blank');
  assert.equal(reasonOf(live, contactLine, e.unknown), 'contact_company_missing');
  // The held contact names both companies, so the person deciding sees them.
  const say = (line, id) => { const gap = gapOf(live, line, id); return describeReason(h.mapping.linkHealth, gap.reason, { ...gap.vars, id: gap.id, key: gap.key }); };
  const held = say(contactLine, e.twoCompanies);
  assert.equal(held.bucket, 'needs_decision');
  assert.ok(held.action.includes('Customer number 289 is on more than one company'), held.action);
  for (const id of [c.parent, c.child]) assert.ok(held.action.includes(id), held.action);
  const onOther = say(taskLine, t.elsewhere);
  assert.equal(onOther.bucket, 'needs_decision');
  assert.ok(onOther.action.includes(`linked to company ${c.parent}, not to the company its customer ID 4536 names (${c.child})`), onOther.action);
  assert.ok(say(contactLine, e.elsewhere).action.includes(`linked to company ${c.acme}, not to the company its customer number 300 names (${c.other})`), say(contactLine, e.elsewhere).action);
  assert.equal(say(taskLine, t.noCustomer).bucket, 'expected');

  // A second run links nothing more.
  fake.advance(30);
  const before = fake.writes.length;
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual([h.rule(next, TASKS).created, h.rule(next, CONTACTS).created], [0, 0]);
  assert.equal(fake.writes.length, before);
  await h.cleanup();
});

test('company links: once the duplicate is resolved in HubSpot the held contact is linked; preflight checks the keys and association types 121 and 143 and only reads', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { c, e } = seed(fake);
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  assert.deepEqual(fake.associated(P.epicorContact, e.twoCompanies, P.company), []);
  // The customer number is taken off the parent account.
  fake.updateRecord(P.company, c.parent, { epicor_customer_number: '' });
  fake.advance(30);
  const run = await executeRun(h.ctx(), { mode: 'full' });
  assert.equal(h.rule(run, CONTACTS).created, 1);
  assert.deepEqual(fake.associated(P.epicorContact, e.twoCompanies, P.company), [c.child]);
  await h.cleanup();

  const p = await makePortalHarness();
  const ok = await runPreflight(p.ctx({ dryRun: true }));
  assert.equal(ok.ok, true, JSON.stringify(ok.checks.filter((check) => !check.ok)));
  const names = ok.checks.map((check) => check.name);
  for (const name of ['property quoteTask.customerId (customer_id)', 'property company.customerNumber (epicor_customer_number)', `association for ${TASKS}: type 121`, `association for ${CONTACTS}: type 143`]) assert.ok(names.includes(name), name);
  assert.ok(p.fake.requests.every((r) => r.method === 'GET'));
  await p.cleanup();

  // The reverse direction's type is refused before anything is written.
  const wrong = await makePortalHarness({ mutateMapping: (m) => { m.rules.find((r) => r.id === TASKS).association.typeId = 122; } });
  const bad = await runPreflight(wrong.ctx({ dryRun: true }));
  assert.equal(bad.ok, false);
  assert.ok(bad.checks.some((check) => !check.ok && check.name === `association for ${TASKS}: type 122`));
  await wrong.cleanup();
});
