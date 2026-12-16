import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMapping, loadSettings, mappingProblems, normalizeMapping, quoteContactPolicy } from '../src/config.js';
import { runContactCleanup } from '../src/engine/contactCleanup.js';
import { displayLabel, resolveDisplay } from '../src/engine/display.js';
import { clean, contactIndex, contactNumberKey, customerKey, quoteDay, resolveQuoteContact, shipToKey } from '../src/engine/quoteContact.js';
import { executeRun } from '../src/engine/run.js';
import { describeReason } from '../src/linkReasons.js';
import { migrate, migrationFiles } from '../src/db/index.js';
import { getCursor, getDisplayProperties, openReviewItems, saveCursor, saveReviewItems } from '../src/db/store.js';
import { runPreflight } from '../src/preflight.js';
import { renderRunMarkdown, summaryLines, writeRunReport } from '../src/report.js';
import { startAdmin } from './admin-helpers.js';
import { makeTestDb } from './db.js';
import { makePortalHarness, P, seedPortalSchema, SHIPPED_MAPPING_FILE } from './helpers.js';

// Epicor Quote to Epicor Contact (Item B2, add-only). The pure decision first,
// then whole runs against the stand-in HubSpot with the shipped mapping.

const RULE = 'quote_to_epicor_contact';
const NORM = { caseInsensitive: true, treatAsBlank: ['0', 'null'] };
const DEFAULTS = { cutoverDate: '2025-01-01', tiePolicy: 'hold', norm: NORM };

/** contacts: [[id, customer, shipTo, contactNumber]] */
const indexOf = (contacts) => contactIndex(contacts.map(([id, customer, shipTo, contactNumber]) => ({ id, customer, shipTo, contactNumber, label: `Contact ${id}` })), NORM);
const decide = (quote, contacts, options = {}) => {
  const { outcome, reason, targetId, candidates, day } = resolveQuoteContact(quote, indexOf(contacts), { ...DEFAULTS, ...options });
  return { outcome, reason, targetId, candidates: candidates.map((c) => `${c.role}:${c.id}`), day };
};
const q = (customer, shipTo, contactNumber, dateQuoted) => ({ customer, shipTo, contactNumber, dateQuoted });

test('quote contacts: values are trimmed, blank means "", ship-to ignores case, and "0" is blank for the contact number only', () => {
  for (const blank of [null, undefined, '', '   ', '\t\n', '\u00a0']) {
    assert.equal(clean(blank), '', JSON.stringify(blank));
    assert.equal(contactNumberKey(blank), '');
    assert.equal(shipToKey(blank), '');
    assert.equal(customerKey(blank, NORM), '');
  }
  assert.equal(clean('  12 '), '12');
  assert.equal(clean(7), '7');

  // "0" names no contact.
  for (const zero of ['0', ' 0 ', 0]) assert.equal(contactNumberKey(zero), '', JSON.stringify(zero));
  assert.equal(contactNumberKey(' 12 '), '12');
  assert.equal(contactNumberKey('10'), '10');
  assert.equal(contactNumberKey('00'), '00', 'only the value 0 itself is blank');

  // "0" is a ship-to number like any other, and so is the word null.
  assert.equal(shipToKey('0'), '0');
  assert.equal(shipToKey(' 0 '), '0');
  assert.equal(shipToKey('null'), 'null');
  assert.equal(shipToKey(' Pershing '), 'pershing');
  assert.equal(shipToKey('PERSHING'), shipToKey('pershing'));

  // The customer number is normalized like every other Epicor ID in the mapping (as for quote to company).
  assert.equal(customerKey(' 1234 ', NORM), '1234');
  assert.equal(customerKey('AbC', NORM), 'abc');
  assert.equal(customerKey('0', NORM), '');
  assert.equal(customerKey('NULL', NORM), '');
  assert.equal(customerKey('AbC', { caseInsensitive: false, treatAsBlank: [] }), 'AbC');
});

test('quote contacts: the quote date is read from an ISO date, an ISO date and time, or a timestamp in milliseconds', () => {
  assert.equal(quoteDay('2025-01-01'), '2025-01-01');
  assert.equal(quoteDay(' 2024-12-31 '), '2024-12-31');
  assert.equal(quoteDay('2025-01-01T00:00:00Z'), '2025-01-01');
  assert.equal(quoteDay('2025-01-01T00:00:00.000Z'), '2025-01-01');
  assert.equal(quoteDay('2024-12-31T23:59:59Z'), '2024-12-31');
  assert.equal(quoteDay('2025-06-15T10:30:00'), '2025-06-15', 'without a time zone the day is as written');
  assert.equal(quoteDay('2025-06-15 10:30:00'), '2025-06-15');
  assert.equal(quoteDay('2024-12-31T20:00:00-05:00'), '2025-01-01', 'with a time zone the instant decides, in UTC as HubSpot stores dates');
  assert.equal(quoteDay(String(Date.UTC(2025, 0, 1))), '2025-01-01');
  assert.equal(quoteDay(String(Date.UTC(2024, 11, 31, 23, 59))), '2024-12-31');
  assert.equal(quoteDay(Date.UTC(2026, 4, 9)), '2026-05-09');
  for (const bad of [null, undefined, '', '   ', 'not a date', '01/02/2025', '2025-13-01', '2025-02-30', '2025-01-01Tgarbage', '2025-01-01 nope', '20250101', '0', '12345']) {
    assert.equal(quoteDay(bad), null, JSON.stringify(bad));
  }
});

test('quote contacts: a quote without a contact number (blank or "0") or without a customer number is skipped', () => {
  const contacts = [['c1', '100', '', '1'], ['c0', '100', '', '0'], ['cBlank', '100', '', '']];
  for (const number of ['', '0', ' 0 ', '   ', null, undefined]) {
    assert.deepEqual(decide(q('100', '1', number, '2025-05-05'), contacts), { outcome: 'skip', reason: 'blank_contact_number', targetId: null, candidates: [], day: null }, JSON.stringify(number));
  }
  for (const customer of ['', '  ', null, undefined, '0']) {
    assert.deepEqual(decide(q(customer, '1', '1', '2025-05-05'), contacts), { outcome: 'skip', reason: 'blank_customer', targetId: null, candidates: [], day: null }, JSON.stringify(customer));
  }
  // An Epicor Contact whose own contact number is blank or "0" is never a match for anything.
  assert.equal(decide(q('100', '', '1', ''), [['c0', '100', '', '0'], ['cBlank', '100', '', '  ']]).reason, 'contact_number_not_found');
});

test('quote contacts: only the customer-level contact exists, or only the ship-to contact exists: that one is linked', () => {
  const contacts = [
    ['C2', '100', '', '2'],
    ['E3', '100', '2', '3'],
    ['otherCustomer', '200', '', '2'],
    ['otherShipTo', '100', '9', '3'],
  ];
  // C only, also when the quote carries a ship-to: there is no contact 2 on ship-to 1.
  assert.deepEqual(decide(q('100', '1', '2', '2020-01-01'), contacts), { outcome: 'link', reason: 'customer_level_only', targetId: 'C2', candidates: ['customer_level:C2'], day: '2020-01-01' });
  assert.deepEqual(decide(q('100', '', '2', ''), contacts), { outcome: 'link', reason: 'customer_level_only', targetId: 'C2', candidates: ['customer_level:C2'], day: null });
  assert.equal(decide(q(' 100 ', ' 1 ', ' 2 ', null), contacts).targetId, 'C2', 'values are trimmed before they are compared');
  // E only: no date is needed when there is one candidate.
  assert.deepEqual(decide(q('100', '2', '3', ''), contacts), { outcome: 'link', reason: 'ship_to_only', targetId: 'E3', candidates: ['ship_to:E3'], day: null });
  assert.deepEqual(decide(q('100', '2', '3', '2019-03-03'), contacts).targetId, 'E3');
  // The customer number is part of the key.
  assert.equal(decide(q('200', '', '2', ''), contacts).targetId, 'otherCustomer');
});

test('quote contacts: ship-to numbers match without regard to case, and a ship-to "0" is a real ship-to', () => {
  const contacts = [
    ['pershing', '100', 'Pershing', '4'],
    ['zeroShipTo', '100', '0', '6'],
    ['customerLevel6', '100', '', '6'],
    ['onlyOnZero', '100', '0', '7'],
  ];
  for (const shipTo of ['Pershing', 'pershing', 'PERSHING', '  pErShInG  ']) {
    assert.deepEqual(decide(q('100', shipTo, '4', ''), contacts), { outcome: 'link', reason: 'ship_to_only', targetId: 'pershing', candidates: ['ship_to:pershing'], day: null }, shipTo);
  }
  // Quote ship-to "0": the contact on ship-to "0" is the exact one, so both it and the customer-level contact are candidates.
  assert.deepEqual(decide(q('100', '0', '6', '2024-06-01'), contacts), {
    outcome: 'hold', reason: 'both_before_cutover', targetId: null, candidates: ['customer_level:customerLevel6', 'ship_to:zeroShipTo'], day: '2024-06-01',
  });
  // A contact on ship-to "0" is not a customer-level contact: a quote without a ship-to does not match it.
  assert.deepEqual(decide(q('100', '', '7', '2025-06-01'), contacts), {
    outcome: 'unmatched', reason: 'on_other_ship_to', targetId: null, candidates: ['other_ship_to:onlyOnZero'], day: '2025-06-01',
  });
  assert.equal(decide(q('100', '0', '7', '2025-06-01'), contacts).targetId, 'onlyOnZero');
});

test('quote contacts: both exist: on or after the cutover date the customer-level contact is linked; before it, or without a date, the quote is held (tie policy hold, as shipped)', () => {
  const contacts = [['C', '100', '', '1'], ['E', '100', '1', '1']];
  const both = ['customer_level:C', 'ship_to:E'];
  for (const date of ['2025-01-01', '2025-01-02', '2026-11-24', '2025-01-01T00:00:00Z', String(Date.UTC(2025, 0, 1)), String(Date.UTC(2026, 5, 1))]) {
    const result = decide(q('100', '1', '1', date), contacts);
    assert.deepEqual([result.outcome, result.reason, result.targetId, result.candidates], ['link', 'both_on_or_after_cutover', 'C', both], date);
  }
  for (const date of ['2024-12-31', '2019-05-05', '2024-12-31T23:59:59Z', String(Date.UTC(2024, 11, 31))]) {
    const result = decide(q('100', '1', '1', date), contacts);
    assert.deepEqual([result.outcome, result.reason, result.targetId, result.candidates], ['hold', 'both_before_cutover', null, both], date);
  }
  for (const date of ['', '   ', null, undefined, 'soon', '13/13/2025', '2025-02-31']) {
    const result = decide(q('100', '1', '1', date), contacts);
    assert.deepEqual([result.outcome, result.reason, result.targetId, result.candidates, result.day], ['hold', 'both_no_quote_date', null, both, null], JSON.stringify(date));
  }
});

test('quote contacts: the tie policy and the cutover date can be changed; the policy decides a quote without a usable date like one dated before the cutover', () => {
  const contacts = [['C', '100', '', '1'], ['E', '100', '1', '1']];
  const both = ['customer_level:C', 'ship_to:E'];
  const before = q('100', '1', '1', '2024-06-30');
  assert.deepEqual(decide(before, contacts, { tiePolicy: 'prefer_ship_to' }), { outcome: 'link', reason: 'both_before_cutover_ship_to', targetId: 'E', candidates: both, day: '2024-06-30' });
  assert.deepEqual(decide(before, contacts, { tiePolicy: 'prefer_customer_level' }), { outcome: 'link', reason: 'both_before_cutover_customer_level', targetId: 'C', candidates: both, day: '2024-06-30' });
  assert.equal(decide(before, contacts, { tiePolicy: 'hold' }).outcome, 'hold');
  // On or after the cutover the customer-level contact is linked whatever the policy.
  for (const tiePolicy of ['hold', 'prefer_ship_to', 'prefer_customer_level']) {
    assert.equal(decide(q('100', '1', '1', '2025-03-01'), contacts, { tiePolicy }).targetId, 'C', tiePolicy);
  }
  // Blank, or something that is not a date: only hold holds it. The reason says the quote had no date.
  for (const date of ['', '   ', null, undefined, 'n/a', '13/13/2025', '2025-02-31']) {
    assert.deepEqual(decide(q('100', '1', '1', date), contacts, { tiePolicy: 'hold' }), { outcome: 'hold', reason: 'both_no_quote_date', targetId: null, candidates: both, day: null }, JSON.stringify(date));
    assert.deepEqual(decide(q('100', '1', '1', date), contacts, { tiePolicy: 'prefer_ship_to' }), { outcome: 'link', reason: 'both_no_quote_date_ship_to', targetId: 'E', candidates: both, day: null }, JSON.stringify(date));
    assert.deepEqual(decide(q('100', '1', '1', date), contacts, { tiePolicy: 'prefer_customer_level' }), { outcome: 'link', reason: 'both_no_quote_date_customer_level', targetId: 'C', candidates: both, day: null }, JSON.stringify(date));
    // The cutover date has no say over a quote without a date.
    for (const cutoverDate of ['1990-01-01', '2099-01-01']) {
      assert.equal(decide(q('100', '1', '1', date), contacts, { tiePolicy: 'prefer_ship_to', cutoverDate }).targetId, 'E');
      assert.equal(decide(q('100', '1', '1', date), contacts, { tiePolicy: 'prefer_customer_level', cutoverDate }).targetId, 'C');
      assert.equal(decide(q('100', '1', '1', date), contacts, { tiePolicy: 'hold', cutoverDate }).reason, 'both_no_quote_date');
    }
  }
  // With one contact only, the date and the policy play no part.
  for (const tiePolicy of ['hold', 'prefer_ship_to', 'prefer_customer_level']) {
    assert.deepEqual([decide(q('100', '1', '1', ''), [['C', '100', '', '1']], { tiePolicy }).reason, decide(q('100', '1', '1', ''), [['E', '100', '1', '1']], { tiePolicy }).reason], ['customer_level_only', 'ship_to_only'], tiePolicy);
  }
  // A different cutover date moves the line.
  assert.equal(decide(before, contacts, { cutoverDate: '2024-06-30' }).reason, 'both_on_or_after_cutover');
  assert.equal(decide(before, contacts, { cutoverDate: '2024-07-01' }).reason, 'both_before_cutover');
  assert.equal(decide(q('100', '1', '1', '2025-03-01'), contacts, { cutoverDate: '2026-01-01' }).outcome, 'hold');
});

test('quote contacts: more than one Epicor Contact for the same key is never guessed at: the quote is held', () => {
  // Two customer-level records.
  assert.deepEqual(decide(q('100', '', '1', '2026-01-01'), [['C1', '100', '', '1'], ['C2', '100', ' ', '1']]), {
    outcome: 'hold', reason: 'duplicate_contacts', targetId: null, candidates: ['customer_level:C1', 'customer_level:C2'], day: '2026-01-01',
  });
  // Two records on the ship-to (they differ only in case and spacing).
  assert.deepEqual(decide(q('100', 'Pershing', '4', '2026-01-01'), [['E1', '100', 'Pershing', '4'], ['E2', '100', ' pershing', '4']]), {
    outcome: 'hold', reason: 'duplicate_contacts', targetId: null, candidates: ['ship_to:E1', 'ship_to:E2'], day: '2026-01-01',
  });
  // A duplicate on one side holds the quote even when the other side is a single record, on either side of the cutover and under every policy.
  for (const tiePolicy of ['hold', 'prefer_ship_to', 'prefer_customer_level']) {
    for (const date of ['2026-01-01', '2020-01-01', '']) {
      assert.deepEqual(
        decide(q('100', '1', '1', date), [['C', '100', '', '1'], ['E1', '100', '1', '1'], ['E2', '100', '1', '1']], { tiePolicy }).candidates,
        ['customer_level:C', 'ship_to:E1', 'ship_to:E2'],
      );
      assert.equal(decide(q('100', '1', '1', date), [['C', '100', '', '1'], ['E1', '100', '1', '1'], ['E2', '100', '1', '1']], { tiePolicy }).reason, 'duplicate_contacts');
      assert.equal(decide(q('100', '1', '1', date), [['C1', '100', '', '1'], ['C2', '100', '', '1'], ['E', '100', '1', '1']], { tiePolicy }).reason, 'duplicate_contacts');
    }
  }
  // Duplicate customer-level records hold a quote that has no ship-to as well.
  assert.equal(decide(q('100', '', '1', ''), [['C1', '100', '', '1'], ['C2', '100', '', '1'], ['E', '100', '1', '1']]).outcome, 'hold');
});

test('quote contacts: a quote that matches nothing is left unmatched, with the reason', () => {
  const contacts = [['onShipTo2', '100', '2', '5'], ['onShipTo3', '100', '3', '5'], ['other', '100', '', '1'], ['elsewhere', '200', '', '9']];
  // The number exists for that customer, on other ship-tos only.
  assert.deepEqual(decide(q('100', '1', '5', '2025-02-02'), contacts), {
    outcome: 'unmatched', reason: 'on_other_ship_to', targetId: null, candidates: ['other_ship_to:onShipTo2', 'other_ship_to:onShipTo3'], day: '2025-02-02',
  });
  assert.equal(decide(q('100', '', '5', ''), contacts).reason, 'on_other_ship_to');
  // The customer has contacts, none with that number (contact 9 belongs to another customer).
  assert.deepEqual(decide(q('100', '1', '9', ''), contacts), { outcome: 'unmatched', reason: 'contact_number_not_found', targetId: null, candidates: [], day: null });
  // The customer has no Epicor Contact at all.
  assert.deepEqual(decide(q('300', '1', '1', ''), contacts), { outcome: 'unmatched', reason: 'customer_has_no_contacts', targetId: null, candidates: [], day: null });
});

test('quote contacts: the mapping and the environment variables are checked, and a variable takes the place of the mapping value', () => {
  const shipped = loadMapping(SHIPPED_MAPPING_FILE);
  const rule = shipped.rules.find((r) => r.id === RULE);
  assert.deepEqual(mappingProblems(shipped), []);
  // The three parts of the key, as listed wherever a rule's key is shown.
  assert.deepEqual(rule.match, [
    { from: 'customerNumber', to: 'customerNumber' },
    { from: 'shipTo', to: 'shipToNumber' },
    { from: 'quoteContactNumber', to: 'contactNumber' },
  ]);

  assert.deepEqual(loadSettings({}).contactQuote, { cutoverDate: null, tiePolicy: null });
  assert.deepEqual(quoteContactPolicy(rule, loadSettings({})), { cutoverDate: '2025-01-01', tiePolicy: 'hold' });
  assert.deepEqual(quoteContactPolicy(rule, undefined), { cutoverDate: '2025-01-01', tiePolicy: 'hold' });
  const env = loadSettings({ CONTACT_QUOTE_CUTOVER_DATE: ' 2024-07-01 ', CONTACT_QUOTE_TIE_POLICY: 'Prefer_Ship_To' });
  assert.deepEqual(env.contactQuote, { cutoverDate: '2024-07-01', tiePolicy: 'prefer_ship_to' });
  assert.deepEqual(quoteContactPolicy(rule, env), { cutoverDate: '2024-07-01', tiePolicy: 'prefer_ship_to' });
  assert.deepEqual(quoteContactPolicy(rule, loadSettings({ CONTACT_QUOTE_TIE_POLICY: 'prefer_customer_level' })), { cutoverDate: '2025-01-01', tiePolicy: 'prefer_customer_level' });
  for (const bad of ['2025-1-1', '01/01/2025', '2025-02-30', 'tomorrow']) {
    assert.throws(() => loadSettings({ CONTACT_QUOTE_CUTOVER_DATE: bad }), /CONTACT_QUOTE_CUTOVER_DATE must be a date written YYYY-MM-DD/, bad);
  }
  assert.throws(() => loadSettings({ CONTACT_QUOTE_TIE_POLICY: 'newest' }), /CONTACT_QUOTE_TIE_POLICY must be one of hold, prefer_ship_to, prefer_customer_level/);

  // A mapping that leaves the two settings out gets the defaults.
  const raw = () => JSON.parse(fs.readFileSync(SHIPPED_MAPPING_FILE, 'utf8'));
  const contactRule = (m) => m.rules.find((r) => r.id === RULE);
  const bare = raw();
  delete contactRule(bare).quoteContact;
  assert.deepEqual(quoteContactPolicy(contactRule(normalizeMapping(bare)), null), { cutoverDate: '2025-01-01', tiePolicy: 'hold' });
  assert.deepEqual(mappingProblems(normalizeMapping(bare)), []);

  const problemsOf = (change) => {
    const m = raw();
    change(contactRule(m), m);
    return mappingProblems(normalizeMapping(m)).join('\n');
  };
  assert.match(problemsOf((r) => { r.quoteContact.tiePolicy = 'newest'; }), /quoteContact\.tiePolicy must be one of hold, prefer_ship_to, prefer_customer_level/);
  assert.match(problemsOf((r) => { r.quoteContact.cutoverDate = '2025-13-01'; }), /quoteContact\.cutoverDate must be a date written YYYY-MM-DD/);
  assert.match(problemsOf((r) => { r.quoteContact.quoteDate = 'quotedOn'; }), /objects\.quoteHeader\.properties\.quotedOn is not defined/);
  assert.match(problemsOf((r, m) => { m.objects.contact.properties.shipToNumber = 'REPLACE_ME: name'; }), /objects\.contact\.properties\.shipToNumber is not filled in/);
  assert.match(problemsOf((r, m) => { delete m.objects.quoteHeader.properties.shipTo; }), /objects\.quoteHeader\.properties\.shipTo is not defined/);
  assert.match(problemsOf((r) => { r.matcher = 'fuzzy'; }), /matcher must be "quote_contact" when it is given/);
  // Add-only, and never link a quote to every candidate.
  assert.match(problemsOf((r) => { r.onMultipleTargets = 'associate_all'; }), /onMultipleTargets must be "skip" for the quote_contact matcher/);
  assert.match(problemsOf((r) => { r.ifAssociatedElsewhere = 'skip'; }), /ifAssociatedElsewhere must be "add" for the quote_contact matcher/);
  assert.match(problemsOf((r) => { r.ifNoMatch = 'ignore_if_associated'; }), /ifNoMatch must be "report" for the quote_contact matcher/);
  assert.match(problemsOf((r, m) => { m.objects.contact.display.email = [7]; }), /objects\.contact\.display\.email must be a list of HubSpot property names/);
});

// ---- whole runs ------------------------------------------------------------

const CUSTOMER = '100';
const addContact = (fake, shipTo, number, extra = {}) => fake.addRecord(P.epicorContact, { custnum: CUSTOMER, ship_to_number: shipTo, contact_number: number, ...extra });
const addQuote = (fake, number, { shipTo = '', contactNumber = '', date = '', customer = CUSTOMER, ...extra } = {}) => fake.addRecord(P.quote, {
  quote_number: number, shipping_customer_id: customer, ship_to: shipTo, person_contact_number: contactNumber, date_quoted: date, amount: '100', ...extra,
});
const contactsOf = (fake, quote) => fake.associated(P.quote, quote, P.epicorContact).sort();
const contactWrites = (fake) => fake.writes.filter((w) => w.to === P.epicorContact || w.from === P.epicorContact);

/** One customer with every case the rules name. Returns the record IDs. */
function seedCases(fake) {
  const c = {
    c1: addContact(fake, '', '1', { name: 'Jane Doe', firstname: 'Jane', lastname: 'Doe', email: 'jane@example.com' }),
    e1: addContact(fake, '1', '1', { name: 'Receiving Dock', lastname: 'Receiving Dock', email: 'dock@example.com' }),
    c2: addContact(fake, '', '2'),
    e3: addContact(fake, '2', '3'),
    dupA: addContact(fake, 'Pershing', '4'),
    dupB: addContact(fake, 'pershing ', '4'),
    e5: addContact(fake, '2', '5'),
    dock: addContact(fake, 'Dock', '8'),
    c6: addContact(fake, '', '6'),
    zero6: addContact(fake, '0', '6'),
    noNumber: addContact(fake, '', '0'),
    otherCustomer: fake.addRecord(P.epicorContact, { custnum: '200', ship_to_number: '', contact_number: '2' }),
  };
  const quotes = {
    skipZero: addQuote(fake, 'S1', { shipTo: '1', contactNumber: '0', date: '2025-05-05' }),
    skipBlank: addQuote(fake, 'S2', { shipTo: '1', contactNumber: '', date: '2025-05-05' }),
    skipSpace: addQuote(fake, 'S3', { contactNumber: '   ' }),
    skipNoCustomer: addQuote(fake, 'S4', { contactNumber: '1', customer: '' }),
    cOnly: addQuote(fake, 'L1', { shipTo: '1', contactNumber: '2', date: '2020-02-02' }),
    eOnly: addQuote(fake, 'L2', { shipTo: '2', contactNumber: '3' }),
    caseInsensitive: addQuote(fake, 'L3', { shipTo: ' DOCK ', contactNumber: ' 8 ' }),
    tieOnCutover: addQuote(fake, 'L4', { shipTo: '1', contactNumber: '1', date: '2025-01-01' }),
    tieAfterTimestamp: addQuote(fake, 'L5', { shipTo: '1', contactNumber: '1', date: String(Date.UTC(2026, 2, 3)) }),
    overLinked: addQuote(fake, 'L6', { shipTo: '1', contactNumber: '2' }),
    already: addQuote(fake, 'A1', { shipTo: '1', contactNumber: '2' }),
    tieBefore: addQuote(fake, 'H1', { shipTo: '1', contactNumber: '1', date: '2024-12-31' }),
    tieNoDate: addQuote(fake, 'H2', { shipTo: '1', contactNumber: '1', date: '' }),
    tieBadDate: addQuote(fake, 'H3', { shipTo: '1', contactNumber: '1', date: 'not a date' }),
    duplicates: addQuote(fake, 'H4', { shipTo: 'PERSHING', contactNumber: '4', date: '2026-01-01' }),
    zeroShipTo: addQuote(fake, 'H5', { shipTo: '0', contactNumber: '6', date: '2024-03-03' }),
    otherShipTo: addQuote(fake, 'U1', { shipTo: '1', contactNumber: '5', date: '2025-08-08' }),
    notFound: addQuote(fake, 'U2', { shipTo: '1', contactNumber: '99' }),
    noContacts: addQuote(fake, 'U3', { contactNumber: '1', customer: '300' }),
  };
  // As the retired workflow left them: quotes carrying contacts of their customer, right or wrong.
  for (const id of [c.c1, c.e1, c.e3]) fake.associate(P.quote, quotes.overLinked, P.epicorContact, id, 148);
  for (const id of [c.c2, c.c1]) fake.associate(P.quote, quotes.already, P.epicorContact, id, 148);
  for (const id of [c.c1, c.e1, c.c2]) fake.associate(P.quote, quotes.tieBefore, P.epicorContact, id, 148);
  fake.associate(P.quote, quotes.duplicates, P.epicorContact, c.dupA, 148);
  fake.associate(P.quote, quotes.skipZero, P.epicorContact, c.c1, 148);
  return { c, quotes };
}

const EXPECTED_REASONS = {
  blank_contact_number: 3,
  blank_customer: 1,
  customer_level_only: 3,
  ship_to_only: 2,
  both_on_or_after_cutover: 2,
  both_before_cutover_ship_to: 0,
  both_before_cutover_customer_level: 0,
  both_no_quote_date_ship_to: 0,
  both_no_quote_date_customer_level: 0,
  duplicate_contacts: 1,
  both_before_cutover: 2,
  both_no_quote_date: 2,
  on_other_ship_to: 1,
  contact_number_not_found: 1,
  customer_has_no_contacts: 1,
};

test('quote contacts: a run links each quote to the one contact it names, adds next to what is there, removes nothing, and counts every outcome; a dry run only plans', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { c, quotes } = seedCases(fake);
  const before = Object.fromEntries(Object.entries(quotes).map(([name, id]) => [name, contactsOf(fake, id)]));
  fake.advance(10);

  // ---- dry run: counted and planned, nothing written, nothing put on the review list ----
  const dry = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(dry.status, 'ok');
  assert.equal(fake.writes.length, 0);
  const dryRule = h.rule(dry, RULE);
  assert.deepEqual(dryRule.quoteContact, {
    cutoverDate: '2025-01-01',
    tiePolicy: 'hold',
    evaluated: 15,
    skipped: 4,
    alreadyLinked: 1,
    linked: 0,
    wouldLink: 6,
    held: 5,
    heldWithCandidateLinked: 2,
    unmatched: 3,
    reasons: EXPECTED_REASONS,
  });
  assert.equal(dryRule.sources, 19);
  assert.deepEqual([dryRule.planned, dryRule.created, dryRule.failed, dryRule.addedAlongsideOther], [6, 0, 0, 1]);
  assert.deepEqual(await h.review(RULE), {}, 'a dry run does not touch the review list');
  for (const [name, id] of Object.entries(quotes)) assert.deepEqual(contactsOf(fake, id), before[name], name);
  assert.match(summaryLines(dry).join('\n'), /Epicor Quote to Epicor Contact: 15 evaluated, 4 skipped \(contact number blank or 0\), 1 already linked, 6 would be linked, 5 held for review, 3 unmatched, failed 0/);
  // Link health: every quote once, under one reason. The quotes that name no contact are to be corrected in Epicor,
  // the pre-cutover and undated ties wait for a decision, and what a live run would link is under Next run.
  const health = (summary) => summary.health.find((g) => g.from === 'quoteHeader' && g.to === 'contact');
  const GAP_REASONS = {
    contact_duplicate: 1, contact_not_in_hubspot: 1, contact_on_other_ship_to: 1, contact_tie_before_cutover: 2, contact_tie_no_quote_date: 2,
    customer_has_no_epicor_contacts: 1, quote_contact_number_blank: 3, quote_customer_number_blank: 1,
  };
  assert.deepEqual(health(dry), {
    from: 'quoteHeader', to: 'contact', fromLabel: 'Epicor Quote', toLabel: 'Epicor Contact', rules: [RULE],
    keys: ['shipping_customer_id + ship_to + person_contact_number'], keyNoun: 'contact number',
    records: 19, withKey: 15, linked: 1, pending: 6, failed: 0, held: 5, noMatch: 3, noKey: 4,
    reasons: { ...GAP_REASONS, link_pending: 6, linked: 1 },
    buckets: { healthy: 1, expected: 0, fix_in_epicor: 7, fix_in_hubspot: 1, needs_decision: 4, next_run: 6 },
    healthy: 1,
    counted: 19,
  });
  // Every gap carries its reason and the values its action names; a dry run reports them and stores nothing.
  const gapOf = (summary, id) => summary.gaps.find((g) => g.line === 'quoteHeader-contact' && g.id === id);
  assert.equal(dry.gaps.filter((g) => g.line === 'quoteHeader-contact').length, 18);
  assert.deepEqual([gapOf(dry, quotes.skipZero).reason, gapOf(dry, quotes.skipZero).bucket], ['quote_contact_number_blank', 'fix_in_epicor']);
  assert.deepEqual([gapOf(dry, quotes.skipNoCustomer).reason, gapOf(dry, quotes.skipNoCustomer).bucket], ['quote_customer_number_blank', 'fix_in_epicor']);
  assert.deepEqual([gapOf(dry, quotes.tieBefore).reason, gapOf(dry, quotes.tieBefore).bucket], ['contact_tie_before_cutover', 'needs_decision']);
  assert.deepEqual([gapOf(dry, quotes.tieNoDate).reason, gapOf(dry, quotes.tieNoDate).bucket], ['contact_tie_no_quote_date', 'needs_decision']);
  assert.deepEqual([gapOf(dry, quotes.duplicates).reason, gapOf(dry, quotes.duplicates).bucket], ['contact_duplicate', 'fix_in_hubspot']);
  assert.deepEqual([gapOf(dry, quotes.cOnly).reason, gapOf(dry, quotes.cOnly).bucket], ['link_pending', 'next_run']);
  assert.equal(gapOf(dry, quotes.already), undefined);
  assert.equal(gapOf(dry, quotes.skipZero).vars.quoteNumber, 'S1');

  // ---- live run ----
  fake.advance(30);
  const live = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(live.status, 'ok');
  const rule = h.rule(live, RULE);
  assert.deepEqual(rule.quoteContact, { ...dryRule.quoteContact, linked: 6, wouldLink: 0 });
  assert.deepEqual([rule.created, rule.createdUnverified, rule.planned, rule.failed], [6, 0, 0, 0]);
  assert.deepEqual({ ...health(live), keys: null, rules: null }, {
    from: 'quoteHeader', to: 'contact', fromLabel: 'Epicor Quote', toLabel: 'Epicor Contact', rules: null, keys: null, keyNoun: 'contact number',
    records: 19, withKey: 15, linked: 7, pending: 0, failed: 0, held: 5, noMatch: 3, noKey: 4,
    reasons: { ...GAP_REASONS, linked: 7 },
    buckets: { healthy: 7, expected: 0, fix_in_epicor: 7, fix_in_hubspot: 1, needs_decision: 4, next_run: 0 },
    healthy: 7,
    counted: 19,
  });

  // Each quote got exactly the contact it names, with the portal's association type.
  const linked = {
    cOnly: c.c2, // customer-level only, although the quote carries ship-to 1
    eOnly: c.e3,
    caseInsensitive: c.dock,
    tieOnCutover: c.c1, // both exist, dated on the cutover date
    tieAfterTimestamp: c.c1, // both exist, date given as a timestamp
    overLinked: c.c2,
  };
  for (const [name, contact] of Object.entries(linked)) {
    assert.deepEqual(contactsOf(fake, quotes[name]), [...before[name], contact].sort(), name);
    assert.deepEqual(fake.associationTypes(P.quote, quotes[name], P.epicorContact, contact), [148], name);
    assert.deepEqual(fake.associated(P.epicorContact, contact, P.quote).includes(quotes[name]), true, name);
  }
  // Add-only: the contacts the over-linked quote already carried are all still there.
  assert.deepEqual(contactsOf(fake, quotes.overLinked), [c.c1, c.e1, c.e3, c.c2].sort());
  // Everything else is exactly as it was: skipped, already linked, held and unmatched quotes are not touched.
  for (const name of Object.keys(quotes).filter((n) => !(n in linked))) assert.deepEqual(contactsOf(fake, quotes[name]), before[name], name);
  assert.deepEqual(contactsOf(fake, quotes.skipZero), [c.c1], 'a quote whose contact number is 0 keeps what it has and gains nothing');

  // What went to HubSpot for contacts: creations of type 148 from quote to Epicor Contact, and nothing else.
  const writes = contactWrites(fake);
  assert.ok(writes.length >= 1 && writes.every((w) => w.kind === 'associate' && w.from === P.quote && w.to === P.epicorContact));
  assert.deepEqual(writes.flatMap((w) => w.inputs).map((i) => [String(i.from.id), String(i.to.id), i.types]).sort(), Object.entries(linked).map(([name, contact]) => [
    quotes[name], contact, [{ associationCategory: 'USER_DEFINED', associationTypeId: 148 }],
  ]).sort());
  assert.equal(fake.writes.filter((w) => w.kind === 'archive').length, 0, 'no association is ever removed');
  assert.deepEqual((await h.db.query(`SELECT result, count(*)::int AS n FROM association_actions WHERE rule_id = $1 AND run_id = $2 GROUP BY 1`, [RULE, live.runId])).rows, [{ result: 'created', n: 6 }]);

  // ---- the review list: every quote that is not linked, once. Held and unmatched quotes carry the candidate
  // contacts; the quotes that name no contact are listed as such, so someone can add the contact in Epicor ----
  assert.deepEqual(await h.review(RULE), {
    [quotes.skipZero]: 'missing_key',
    [quotes.skipBlank]: 'missing_key',
    [quotes.skipSpace]: 'missing_key',
    [quotes.skipNoCustomer]: 'missing_key',
    [quotes.tieBefore]: 'multiple_targets',
    [quotes.tieNoDate]: 'multiple_targets',
    [quotes.tieBadDate]: 'multiple_targets',
    [quotes.duplicates]: 'multiple_targets',
    [quotes.zeroShipTo]: 'multiple_targets',
    [quotes.otherShipTo]: 'no_target',
    [quotes.notFound]: 'no_target',
    [quotes.noContacts]: 'no_target',
  });
  const items = Object.fromEntries((await openReviewItems(h.db, RULE)).map((item) => [item.id, item]));
  assert.deepEqual(Object.fromEntries(Object.values(items).map((item) => [item.id, item.reason])), {
    [quotes.skipZero]: 'quote_contact_number_blank',
    [quotes.skipBlank]: 'quote_contact_number_blank',
    [quotes.skipSpace]: 'quote_contact_number_blank',
    [quotes.skipNoCustomer]: 'quote_customer_number_blank',
    [quotes.tieBefore]: 'contact_tie_before_cutover',
    [quotes.zeroShipTo]: 'contact_tie_before_cutover',
    [quotes.tieNoDate]: 'contact_tie_no_quote_date',
    [quotes.tieBadDate]: 'contact_tie_no_quote_date',
    [quotes.duplicates]: 'contact_duplicate',
    [quotes.otherShipTo]: 'contact_on_other_ship_to',
    [quotes.notFound]: 'contact_not_in_hubspot',
    [quotes.noContacts]: 'customer_has_no_epicor_contacts',
  });
  assert.deepEqual(items[quotes.tieBefore].context, {
    reason: 'both_before_cutover',
    cutoverDate: '2025-01-01',
    quote: { quoteNumber: 'H1', customerNumber: '100', shipTo: '1', contactNumber: '1', dateQuoted: '2024-12-31', day: '2024-12-31' },
    candidates: [
      { id: c.c1, role: 'customer_level', shipTo: '', label: 'Jane Doe (jane@example.com)', linked: true },
      { id: c.e1, role: 'ship_to', shipTo: '1', label: 'Receiving Dock (dock@example.com)', linked: true },
    ],
  });
  assert.equal(items[quotes.tieBefore].key, 'shipping_customer_id=100, ship_to=1, person_contact_number=1');
  assert.equal(items[quotes.tieBefore].detail, `contact number 1 exists at customer level (Epicor Contact ${c.c1}) and on ship to "1" (Epicor Contact ${c.e1}); the quote is dated 2024-12-31, before 2025-01-01`);
  assert.deepEqual([items[quotes.tieNoDate].context.reason, items[quotes.tieNoDate].context.quote.day, items[quotes.tieNoDate].context.candidates.map((x) => [x.id, x.role, x.linked])], [
    'both_no_quote_date', null, [[c.c1, 'customer_level', false], [c.e1, 'ship_to', false]],
  ]);
  assert.match(items[quotes.tieNoDate].detail, /the quote has no usable quote date$/);
  assert.match(items[quotes.tieBadDate].detail, /the quote has no usable quote date \("not a date"\)$/);
  assert.deepEqual([items[quotes.duplicates].context.reason, items[quotes.duplicates].context.candidates.map((x) => [x.id, x.role, x.linked])], [
    'duplicate_contacts', [[c.dupA, 'ship_to', true], [c.dupB, 'ship_to', false]],
  ]);
  assert.equal(items[quotes.duplicates].detail, `more than one Epicor Contact carries contact number 4 for customer 100: ship to "PERSHING" Epicor Contact ${c.dupA}, ${c.dupB}`);
  // Ship-to "0" is kept as a ship-to: both the customer-level contact and the one on ship-to 0 are candidates.
  assert.deepEqual(items[quotes.zeroShipTo].context.candidates.map((x) => [x.id, x.role, x.shipTo]), [[c.c6, 'customer_level', ''], [c.zero6, 'ship_to', '0']]);
  assert.deepEqual([items[quotes.otherShipTo].context.reason, items[quotes.otherShipTo].context.candidates], [
    'on_other_ship_to', [{ id: c.e5, role: 'other_ship_to', shipTo: '2', label: '', linked: false }],
  ]);
  assert.equal(items[quotes.otherShipTo].detail, `no Epicor Contact with contact number 5 at customer level or on ship to "1" for customer 100; the number exists on ship to "2" (Epicor Contact ${c.e5})`);
  assert.deepEqual([items[quotes.notFound].context.reason, items[quotes.notFound].context.candidates, items[quotes.notFound].detail], ['contact_number_not_found', [], 'customer 100 has no Epicor Contact with contact number 99']);
  assert.deepEqual([items[quotes.noContacts].context.reason, items[quotes.noContacts].detail], ['customer_has_no_contacts', 'no Epicor Contact in HubSpot for customer 300']);
  // The quotes that name no contact: listed with what is missing and the values the action names, without candidates.
  assert.deepEqual({ ...items[quotes.skipZero], firstSeenAt: null }, {
    id: quotes.skipZero, ruleId: RULE, status: 'missing_key', key: 'shipping_customer_id=100, ship_to=1, person_contact_number=0',
    detail: 'the quote names no contact: its contact number is blank or 0', context: null, reason: 'quote_contact_number_blank',
    vars: { amount: '100', customerNumber: '100', dateQuoted: '2025-05-05', quoteContactNumber: '0', quoteNumber: 'S1', shipTo: '1' },
    firstSeenAt: null,
  });
  assert.equal(items[quotes.skipNoCustomer].detail, 'the quote has no customer number, so the contact it names cannot be found');

  // ---- the report ----
  const markdown = renderRunMarkdown(live);
  assert.match(markdown, /## Epicor Quote to Epicor Contact \(Item B2\)/);
  assert.match(markdown, /quotes dated on or after 2025-01-01 get the customer-level contact; quotes dated before it, and quotes without a usable quote date, are held for review \(tie policy hold\)\./);
  assert.match(markdown, /\| Quotes checked \| Skipped \(contact number blank or 0, or no customer number\) \| Evaluated \| Already linked \| Linked \| Held for review \| Unmatched \| Failed \|\n\| --- \| --- \| --- \| --- \| --- \| --- \| --- \| --- \|\n\| 19 \| 4 \| 15 \| 1 \| 6 \| 5 \| 3 \| 0 \|/);
  assert.match(markdown, /\| Held: both exist and the quote is dated before the cutover date \| 2 \|/);
  assert.match(markdown, /\| Unmatched: the contact number exists on another ship-to of that customer \| 1 \|/);
  assert.match(markdown, /2 of the 5 held quote\(s\) already carry at least one of their candidate contacts in HubSpot\./);
  assert.match(renderRunMarkdown(dry), /\| Would be linked \|/);
  const files = writeRunReport(h.outputDir, live);
  const csv = fs.readFileSync(files.unresolved, 'utf8').trim().split('\n');
  assert.equal(csv[0], 'rule,record_id,status,epicor_key,detail,reason,quote_number,customer_level_contact_ids,ship_to_contact_ids,other_ship_to_contact_ids,candidates_already_linked');
  const csvRow = (id) => csv.find((line) => line.startsWith(`${RULE},${id},`));
  assert.ok(csvRow(quotes.tieBefore).endsWith(`,both_before_cutover,H1,${c.c1},${c.e1},,${c.c1}; ${c.e1}`), csvRow(quotes.tieBefore));
  assert.ok(csvRow(quotes.otherShipTo).endsWith(`,on_other_ship_to,U1,,,${c.e5},`), csvRow(quotes.otherShipTo));
  assert.ok(csvRow(quotes.notFound).endsWith(',contact_number_not_found,U2,,,,'));
  assert.equal(csv.filter((line) => line.startsWith(`${RULE},`)).length, 8, 'skipped quotes are not in the unresolved CSV');
  const links = fs.readFileSync(files.associations, 'utf8');
  assert.ok(links.includes(`${RULE},${quotes.cOnly},${c.c2},created`));

  // ---- the next runs change nothing: every link is found in place ----
  fake.advance(30);
  const writesBefore = fake.writes.length;
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(fake.writes.length, writesBefore);
  assert.deepEqual(h.rule(next, RULE).quoteContact, { ...rule.quoteContact, alreadyLinked: 7, linked: 0 });
  const full = await executeRun(h.ctx(), { mode: 'full' });
  assert.equal(fake.writes.length, writesBefore);
  assert.deepEqual(h.rule(full, RULE).quoteContact, { ...rule.quoteContact, alreadyLinked: 7, linked: 0 });
  assert.equal(health(full).linked, 7);
  assert.deepEqual(Object.keys(await h.review(RULE)).length, 12);
  assert.ok(h.logs.some((l) => l.msg === 'quote contacts processed' && l.runId === live.runId && l.evaluated === 15 && l.skippedBlankOrZero === 4 && l.alreadyLinked === 1 && l.linked === 6 && l.heldForReview === 5 && l.unmatched === 3 && l.tiePolicy === 'hold' && l.cutoverDate === '2025-01-01'));
  await h.cleanup();
});

test('quote contacts: a quote that starts naming a contact, or whose contact arrives later, is linked by the next run; a held or unmatched quote leaves the list when its reason is gone', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const later = addQuote(fake, 'N1', { contactNumber: '0' });
  const waiting = addQuote(fake, 'N2', { shipTo: '3', contactNumber: '7' });
  const held = addQuote(fake, 'N3', { shipTo: '1', contactNumber: '1', date: '2024-01-01' });
  const c1 = addContact(fake, '', '1');
  const e1 = addContact(fake, '1', '1');
  const existing = addContact(fake, '', '9');
  fake.associate(P.quote, later, P.epicorContact, existing, 148);
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  // The quote that names no contact is listed with that reason; the contact it already carries stays.
  assert.deepEqual(await h.review(RULE), { [later]: 'missing_key', [waiting]: 'no_target', [held]: 'multiple_targets' });
  assert.deepEqual(contactsOf(fake, later), [existing]);

  // Jitterbit fills in the contact number; the contact for the waiting quote arrives; the ship-to duplicate of contact 1 is removed.
  fake.advance(30);
  fake.updateRecord(P.quote, later, { person_contact_number: '1' });
  const e7 = addContact(fake, '3', '7');
  fake.deleteRecord(P.epicorContact, e1);
  fake.advance(10);
  const second = await executeRun(h.ctx(), { mode: 'full' });
  assert.equal(second.status, 'ok');
  assert.deepEqual(contactsOf(fake, later), [existing, c1].sort(), 'the contact is added; the one that was there stays');
  assert.deepEqual(contactsOf(fake, waiting), [e7]);
  assert.deepEqual(contactsOf(fake, held), [c1]);
  assert.deepEqual(await h.review(RULE), {});
  assert.equal(h.rule(second, RULE).quoteContact.linked, 3);
  assert.equal(fake.writes.filter((w) => w.kind === 'archive').length, 0);
  await h.cleanup();
});

test('quote contacts: CONTACT_QUOTE_TIE_POLICY and CONTACT_QUOTE_CUTOVER_DATE change what a run does with a quote that has both contacts; only hold holds an early or undated quote', async () => {
  const seed = (fake) => {
    const ids = {
      c: addContact(fake, '', '1'),
      e: addContact(fake, '1', '1'),
      before: addQuote(fake, 'T1', { shipTo: '1', contactNumber: '1', date: '2024-06-30T00:00:00' }),
      after: addQuote(fake, 'T2', { shipTo: '1', contactNumber: '1', date: '2025-06-30T00:00:00' }),
      undated: addQuote(fake, 'T3', { shipTo: '1', contactNumber: '1' }),
      unreadable: addQuote(fake, 'T4', { shipTo: '1', contactNumber: '1', date: 'not a date' }),
    };
    fake.advance(10);
    return ids;
  };
  const run = async (options) => {
    const h = await makePortalHarness(options);
    const ids = seed(h.fake);
    const summary = await executeRun(h.ctx(), { mode: 'incremental' });
    const linked = (quote) => contactsOf(h.fake, quote).map((id) => (id === ids.c ? 'C' : 'E'));
    const result = {
      linked: [linked(ids.before), linked(ids.after), linked(ids.undated), linked(ids.unreadable)],
      stats: h.rule(summary, RULE).quoteContact,
      review: await h.review(RULE),
      markdown: renderRunMarkdown(summary),
      archives: h.fake.writes.filter((w) => w.kind === 'archive').length,
      ids,
    };
    await h.cleanup();
    return result;
  };
  const reasons = (stats) => Object.fromEntries(Object.entries(stats.reasons).filter(([, n]) => n > 0));

  // As shipped (hold): the earlier quote and the two without a usable date are held.
  const byDefault = await run({});
  assert.deepEqual(byDefault.linked, [[], ['C'], [], []]);
  assert.deepEqual(byDefault.review, { [byDefault.ids.before]: 'multiple_targets', [byDefault.ids.undated]: 'multiple_targets', [byDefault.ids.unreadable]: 'multiple_targets' });
  assert.deepEqual(reasons(byDefault.stats), { both_on_or_after_cutover: 1, both_before_cutover: 1, both_no_quote_date: 2 });
  assert.deepEqual([byDefault.stats.linked, byDefault.stats.held], [1, 3]);

  // prefer_ship_to: the earlier quote and the quotes without a usable date get the ship-to contact. Nothing is left held.
  const shipTo = await run({ settings: { contactQuote: loadSettings({ CONTACT_QUOTE_TIE_POLICY: 'prefer_ship_to' }).contactQuote } });
  assert.deepEqual(shipTo.linked, [['E'], ['C'], ['E'], ['E']]);
  assert.deepEqual(reasons(shipTo.stats), { both_on_or_after_cutover: 1, both_before_cutover_ship_to: 1, both_no_quote_date_ship_to: 2 });
  assert.deepEqual([shipTo.stats.tiePolicy, shipTo.stats.linked, shipTo.stats.held], ['prefer_ship_to', 4, 0]);
  assert.deepEqual(shipTo.review, {});
  assert.match(shipTo.markdown, /quotes dated on or after 2025-01-01 get the customer-level contact; quotes dated before it, and quotes without a usable quote date, get the ship-to contact \(tie policy prefer_ship_to\)\./);
  assert.match(shipTo.markdown, /\| Both exist, quote has no usable quote date: ship-to contact \(tie policy prefer_ship_to\) \| 2 \|/);
  assert.match(shipTo.markdown, /\| Both exist, quote dated before the cutover date: ship-to contact \(tie policy prefer_ship_to\) \| 1 \|/);

  // prefer_customer_level, set in the mapping file instead of the variable: all of them get the customer-level contact.
  const customerLevel = await run({ mutateMapping: (m) => { m.rules.find((r) => r.id === RULE).quoteContact.tiePolicy = 'prefer_customer_level'; } });
  assert.deepEqual(customerLevel.linked, [['C'], ['C'], ['C'], ['C']]);
  assert.deepEqual(reasons(customerLevel.stats), { both_on_or_after_cutover: 1, both_before_cutover_customer_level: 1, both_no_quote_date_customer_level: 2 });
  assert.deepEqual([customerLevel.stats.linked, customerLevel.stats.held], [4, 0]);
  assert.deepEqual(customerLevel.review, {});
  assert.match(customerLevel.markdown, /quotes dated before it, and quotes without a usable quote date, get the customer-level contact \(tie policy prefer_customer_level\)\./);
  assert.match(customerLevel.markdown, /\| Both exist, quote has no usable quote date: customer-level contact \(tie policy prefer_customer_level\) \| 2 \|/);

  // The cutover date moves the dated quotes only; under hold the quotes without a date stay held wherever it is.
  const earlier = await run({ settings: { contactQuote: loadSettings({ CONTACT_QUOTE_CUTOVER_DATE: '2024-06-30' }).contactQuote } });
  assert.deepEqual(earlier.linked, [['C'], ['C'], [], []]);
  assert.equal(earlier.stats.cutoverDate, '2024-06-30');
  assert.deepEqual(earlier.review, { [earlier.ids.undated]: 'multiple_targets', [earlier.ids.unreadable]: 'multiple_targets' });

  const laterCutover = await run({ settings: { contactQuote: loadSettings({ CONTACT_QUOTE_CUTOVER_DATE: '2026-01-01' }).contactQuote } });
  assert.deepEqual(laterCutover.linked, [[], [], [], []]);
  assert.equal(laterCutover.stats.held, 4);

  // Both variables together: a later cutover with prefer_ship_to sends every tie before it, and every undated one, to the ship-to contact.
  const combined = await run({ settings: { contactQuote: loadSettings({ CONTACT_QUOTE_CUTOVER_DATE: '2026-01-01', CONTACT_QUOTE_TIE_POLICY: 'prefer_ship_to' }).contactQuote } });
  assert.deepEqual(combined.linked, [['E'], ['E'], ['E'], ['E']]);

  for (const result of [byDefault, shipTo, customerLevel, earlier, laterCutover, combined]) assert.equal(result.archives, 0);
});

test('quote contacts: switching the tie policy releases the held ties, undated ones included, on the next run; duplicates stay held and nothing is removed', async () => {
  const release = async (tiePolicy, expected) => {
    const h = await makePortalHarness();
    const { fake } = h;
    const c = addContact(fake, '', '1', { name: 'Jane Doe' });
    const e = addContact(fake, '1', '1', { name: 'Dock Office' });
    const dupA = addContact(fake, '2', '7');
    const dupB = addContact(fake, '2', '7');
    const cDup = addContact(fake, '', '7');
    const other = addContact(fake, '', '9');
    const quotes = {
      before: addQuote(fake, 'R1', { shipTo: '1', contactNumber: '1', date: '2023-03-01T00:00:00' }),
      undated: addQuote(fake, 'R2', { shipTo: '1', contactNumber: '1' }),
      unreadable: addQuote(fake, 'R3', { shipTo: '1', contactNumber: '1', date: 'TBD' }),
      // Undated, and already carrying the other candidate and an unrelated contact from the retired workflow.
      overLinked: addQuote(fake, 'R4', { shipTo: '1', contactNumber: '1' }),
      undatedDuplicate: addQuote(fake, 'R5', { shipTo: '2', contactNumber: '7' }),
    };
    fake.associate(P.quote, quotes.overLinked, P.epicorContact, tiePolicy === 'prefer_ship_to' ? c : e, 148);
    fake.associate(P.quote, quotes.overLinked, P.epicorContact, other, 148);
    const name = (id) => ({ [c]: 'C', [e]: 'E', [other]: 'other', [dupA]: 'dupA', [dupB]: 'dupB', [cDup]: 'cDup' })[id];
    const linked = () => Object.fromEntries(Object.entries(quotes).map(([key, id]) => [key, contactsOf(fake, id).map(name).sort()]));
    fake.advance(10);

    // As shipped: all five are held.
    const held = await executeRun(h.ctx(), { mode: 'incremental' });
    assert.deepEqual([h.rule(held, RULE).quoteContact.held, h.rule(held, RULE).quoteContact.linked], [5, 0]);
    assert.deepEqual(Object.keys(await h.review(RULE)).length, 5);
    const start = linked();
    assert.deepEqual(start.undated, []);

    // The operator sets CONTACT_QUOTE_TIE_POLICY. Nothing changed in HubSpot, so the next scheduled run reads no quote again.
    h.settings.contactQuote = loadSettings({ CONTACT_QUOTE_TIE_POLICY: tiePolicy }).contactQuote;
    fake.advance(30);
    const writesBefore = fake.writes.length;
    const released = await executeRun(h.ctx(), { mode: 'incremental' });
    assert.equal(released.status, 'ok');
    const stats = h.rule(released, RULE).quoteContact;
    assert.deepEqual([stats.tiePolicy, stats.linked, stats.held, stats.reasons.duplicate_contacts, stats.reasons.both_no_quote_date, stats.reasons.both_before_cutover], [tiePolicy, 4, 1, 1, 0, 0]);
    assert.equal(stats.reasons[`both_no_quote_date_${expected.suffix}`], 3);
    assert.equal(stats.reasons[`both_before_cutover_${expected.suffix}`], 1);
    assert.deepEqual(linked(), {
      before: [expected.contact],
      undated: [expected.contact],
      unreadable: [expected.contact],
      overLinked: ['C', 'E', 'other'],
      undatedDuplicate: [],
    });
    // Only the duplicate is still on the review list. Every write added a link of type 148; none removed one.
    assert.deepEqual(await h.review(RULE), { [quotes.undatedDuplicate]: 'multiple_targets' });
    const writes = fake.writes.slice(writesBefore);
    assert.equal(writes.filter((w) => w.kind === 'archive').length, 0);
    assert.ok(writes.length > 0 && writes.every((w) => w.kind === 'associate' && w.from === P.quote && w.to === P.epicorContact
      && w.inputs.every((input) => input.types.length === 1 && input.types[0].associationTypeId === 148 && input.types[0].associationCategory === 'USER_DEFINED')), JSON.stringify(writes));
    assert.equal(writes.reduce((n, w) => n + w.inputs.length, 0), 4);

    // The run after that has nothing left to do.
    fake.advance(30);
    const settled = await executeRun(h.ctx(), { mode: 'incremental' });
    assert.equal(fake.writes.length, writesBefore + writes.length);
    assert.deepEqual([h.rule(settled, RULE).quoteContact.linked, h.rule(settled, RULE).quoteContact.alreadyLinked, h.rule(settled, RULE).quoteContact.held], [0, 4, 1]);

    // Back to hold: the quotes keep what they were given and go back on the list as ties, each showing its contact as already on the quote.
    h.settings.contactQuote = loadSettings({ CONTACT_QUOTE_TIE_POLICY: 'hold' }).contactQuote;
    fake.advance(30);
    const back = await executeRun(h.ctx(), { mode: 'incremental' });
    assert.equal(fake.writes.length, writesBefore + writes.length);
    assert.deepEqual([h.rule(back, RULE).quoteContact.held, h.rule(back, RULE).quoteContact.heldWithCandidateLinked], [5, 4]);
    assert.deepEqual(linked().undated, [expected.contact]);
    await h.cleanup();
  };
  await release('prefer_ship_to', { contact: 'E', suffix: 'ship_to' });
  await release('prefer_customer_level', { contact: 'C', suffix: 'customer_level' });
});

test('quote contacts: a failing association is reported and retried; a contact deleted in HubSpot is not an error; --limit holds the rest back', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const c2 = addContact(fake, '', '2');
  const quotes = [1, 2, 3].map((n) => addQuote(fake, `F${n}`, { contactNumber: '2' }));
  fake.advance(10);

  const limited = await executeRun(h.ctx(), { mode: 'incremental', limit: 1 });
  assert.deepEqual([h.rule(limited, RULE).created, h.rule(limited, RULE).notAttempted], [1, 2]);
  assert.equal(quotes.filter((id) => contactsOf(fake, id).length === 1).length, 1);

  fake.advance(30);
  fake.rejectInputsOnce({ pathIncludes: `/${P.quote}/${P.epicorContact}/batch/create`, predicate: () => true });
  const failed = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(failed.status, 'completed_with_errors');
  assert.deepEqual([h.rule(failed, RULE).failed, h.rule(failed, RULE).quoteContact.linked], [2, 0]);
  assert.deepEqual(Object.values(await h.review(RULE)), ['failed', 'failed']);
  assert.equal(failed.health.find((g) => g.to === 'contact').failed, 2);

  fake.advance(30);
  const retried = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(retried.status, 'ok');
  assert.deepEqual([h.rule(retried, RULE).quoteContact.linked, h.rule(retried, RULE).quoteContact.alreadyLinked], [2, 1]);
  for (const id of quotes) assert.deepEqual(contactsOf(fake, id), [c2]);
  assert.deepEqual(await h.review(RULE), {});

  // A contact deleted in HubSpot after it was copied into the staging database: nothing to link, and not an error.
  fake.advance(30);
  const c3 = addContact(fake, '', '3');
  const orphan = addQuote(fake, 'F4', { contactNumber: '3' });
  fake.advance(10);
  await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  fake.deleteRecord(P.epicorContact, c3);
  fake.advance(30);
  const gone = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(gone.status, 'ok');
  assert.deepEqual([h.rule(gone, RULE).failed, h.rule(gone, RULE).quoteContact.linked, h.rule(gone, RULE).quoteContact.unmatched], [0, 0, 1]);
  assert.deepEqual(contactsOf(fake, orphan), []);
  const item = (await openReviewItems(h.db, RULE)).find((x) => x.id === orphan);
  assert.deepEqual([item.status, item.detail], ['no_target', 'the matching Epicor Contact no longer exists in HubSpot']);
  await h.cleanup();
});

test('quote contacts: quotes staged before the new properties were mapped are read again in full, once, so every quote is evaluated', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const c2 = addContact(fake, '', '2');
  const quote = addQuote(fake, 'OLD', { contactNumber: '2' });
  fake.advance(10);
  const first = await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  assert.equal(first.ingest.quoteHeader.mode, 'full');
  const cursor = async (key) => (await h.db.query('SELECT properties_read, display_properties FROM ingest_cursors WHERE object_key = $1', [key])).rows[0];
  assert.deepEqual((await cursor('quoteHeader')).properties_read, ['quote_number', 'customer_uid', 'shipping_customer_id', 'hubspot_deal_id', 'amount', 'ship_to', 'person_contact_number', 'date_quoted', 'parts_inquiry_y_n', 'name', 'hubspot_owner_id', 'percent_confidence', 'closed_reason', 'closed_date']);
  assert.deepEqual((await cursor('contact')).properties_read, ['custnum', 'ship_to_number', 'contact_number', 'name', 'firstname', 'lastname', 'email']);

  // A staging database as it was before this change: no record of what was read, and quotes staged without the three properties.
  await h.db.query('UPDATE ingest_cursors SET properties_read = NULL, display_properties = NULL');
  await h.db.query(`UPDATE staging_records SET properties = properties - 'ship_to' - 'person_contact_number' - 'date_quoted' WHERE object_key = 'quoteHeader'`);
  fake.advance(30);
  const upgraded = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(upgraded.status, 'ok');
  for (const key of Object.keys(upgraded.ingest)) assert.equal(upgraded.ingest[key].mode, 'full', key);
  assert.deepEqual(contactsOf(fake, quote), [c2], 'the quote was not modified in HubSpot, and is still evaluated');
  assert.equal(h.rule(upgraded, RULE).quoteContact.linked, 1);

  // After that, runs are incremental again.
  fake.advance(30);
  const next = await executeRun(h.ctx(), { mode: 'incremental' });
  for (const key of Object.keys(next.ingest)) assert.equal(next.ingest[key].mode, 'changes', key);

  // Another property added to the mapping later does the same for its object only.
  h.mapping.objects.quoteLine.properties.lineNumber = 'quote_line';
  fake.advance(30);
  const added = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(added.ingest.quoteLine.mode, 'full');
  assert.equal(added.ingest.quoteHeader.mode, 'changes');
  assert.ok((await cursor('quoteLine')).properties_read.includes('quote_line'));
  await h.cleanup();
});

test('quote contacts: the name shown next to a contact comes from the properties that exist in HubSpot: the schema display property, a name, first and last name, an email address', async () => {
  // Pure: how a label is put together.
  const display = { primary: null, secondary: [], name: null, firstName: 'first_name', lastName: 'last_name', email: 'email' };
  assert.equal(displayLabel(display, { first_name: ' Jane ', last_name: 'Doe', email: 'jane@example.com' }), 'Jane Doe (jane@example.com)');
  assert.equal(displayLabel(display, { first_name: 'Jane', last_name: '', email: '' }), 'Jane');
  assert.equal(displayLabel(display, { email: 'jane@example.com' }), 'jane@example.com');
  assert.equal(displayLabel(display, {}), '');
  assert.equal(displayLabel({ ...display, primary: 'contact_name' }, { contact_name: 'J. Doe', first_name: 'Jane', last_name: 'Doe' }), 'J. Doe');
  assert.equal(displayLabel({ ...display, name: 'name' }, { name: 'Jane   D.\nDoe', email: 'JANE@example.com' }), 'Jane D. Doe (JANE@example.com)');
  assert.equal(displayLabel({ ...display, primary: 'email' }, { email: 'jane@example.com' }), 'jane@example.com', 'the email is not repeated');
  assert.equal(displayLabel({ ...display, firstName: null, lastName: null, email: null, secondary: ['title'] }, { title: 'Buyer' }), 'Buyer');
  assert.equal(displayLabel(null, { name: 'x' }), '');

  // The shipped mapping against the portal's Epicor Contact: name is its primary display property, and it has first name, last name and email.
  const h = await makePortalHarness();
  const { fake } = h;
  const { notes, ...listed } = h.mapping.objects.contact.display;
  assert.deepEqual(listed, { fromSchema: true, name: ['name'], firstName: ['firstname'], lastName: ['lastname'], email: ['email'] }, 'only properties the portal has are listed');
  assert.deepEqual(await resolveDisplay(h.ctx().api, h.mapping.objects.contact), { primary: 'name', secondary: [], name: 'name', firstName: 'firstname', lastName: 'lastname', email: 'email' });
  assert.equal(await resolveDisplay(h.ctx().api, h.mapping.objects.quoteHeader), null, 'an object without a display section is left alone');
  const c = addContact(fake, '', '1', { name: 'Jane Doe', firstname: 'Jane', lastname: 'Doe', email: 'jane@example.com' });
  // No name on the record: first and last name are used.
  const e = addContact(fake, '1', '1', { firstname: 'Dock', lastname: 'Office' });
  const quote = addQuote(fake, 'D1', { shipTo: '1', contactNumber: '1', date: '2024-01-01' });
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  const labels = async () => (await openReviewItems(h.db, RULE)).find((item) => item.id === quote).context.candidates.map((x) => [x.id, x.label]);
  assert.deepEqual(await labels(), [[c, 'Jane Doe (jane@example.com)'], [e, 'Dock Office']]);
  assert.deepEqual((await h.db.query(`SELECT properties_read FROM ingest_cursors WHERE object_key = 'contact'`)).rows[0].properties_read, ['custnum', 'ship_to_number', 'contact_number', 'name', 'firstname', 'lastname', 'email']);

  // HubSpot refusing the schema read does not stop the run: the properties resolved before are used.
  fake.advance(30);
  fake.updateRecord(P.epicorContact, e, { lastname: 'Desk' });
  fake.failNext({ method: 'GET', pathIncludes: '/schemas', status: 403, body: { status: 'error', message: 'missing scope' }, times: 5 });
  const run = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(run.status, 'ok');
  assert.ok(h.logs.some((l) => l.level === 'warn' && /could not read the display properties/.test(l.msg)));
  assert.deepEqual(await labels(), [[c, 'Jane Doe (jane@example.com)'], [e, 'Dock Desk']]);
  await h.cleanup();

  // An object laid out differently: its schema display properties are followed, and of the names listed for each part the first one the object has is used.
  const other = await makePortalHarness({
    seed: seedOtherNames,
    mutateMapping: (m) => { m.objects.contact.display = { fromSchema: true, name: ['full_name', 'contact_name'], firstName: ['first_name'], lastName: ['surname', 'last_name'], email: ['email_address', 'email'] }; },
  });
  assert.deepEqual(await resolveDisplay(other.ctx().api, other.mapping.objects.contact), {
    primary: 'contact_name', secondary: ['email'], name: 'contact_name', firstName: 'first_name', lastName: 'last_name', email: 'email',
  });
  // Without the schema: the listed names only.
  assert.deepEqual(await resolveDisplay(other.ctx().api, { ...other.mapping.objects.contact, display: { ...other.mapping.objects.contact.display, fromSchema: false } }), {
    primary: null, secondary: [], name: 'contact_name', firstName: 'first_name', lastName: 'last_name', email: 'email',
  });
  await other.cleanup();

  // The shipped names against an object that has only an email property: the email address is the label.
  const emailOnly = await makePortalHarness({ seed: seedEmailOnly });
  assert.deepEqual(await resolveDisplay(emailOnly.ctx().api, emailOnly.mapping.objects.contact), { primary: null, secondary: [], name: null, firstName: null, lastName: null, email: 'email' });
  await emailOnly.cleanup();
});

/** The portal, with an Epicor Contact object whose display property and name properties have other names. */
function seedOtherNames(fake) {
  seedPortalSchema(fake);
  fake.defineObject(P.epicorContact, {
    name: 'epicor_contacts',
    properties: ['custnum', 'epicor_id', 'ship_to_number', 'contact_number', 'contact_name', 'first_name', 'last_name', 'email'],
    primaryDisplayProperty: 'contact_name',
    // A display property the object no longer has is ignored.
    secondaryDisplayProperties: ['email', 'retired_property'],
  });
}

/** The portal, with an Epicor Contact object that has no display property and, of the properties that name a contact, only email. */
function seedEmailOnly(fake) {
  seedPortalSchema(fake);
  fake.defineObject(P.epicorContact, { name: 'epicor_contacts', properties: ['custnum', 'epicor_id', 'email', 'ship_to_number', 'contact_number'] });
}

test('quote contacts: preflight checks the properties and association type 148 against the portal, lists the display properties, and only reads', async () => {
  const h = await makePortalHarness();
  const ok = await runPreflight(h.ctx({ dryRun: true }));
  assert.equal(ok.ok, true, JSON.stringify(ok.checks.filter((check) => !check.ok)));
  const names = ok.checks.map((check) => check.name);
  for (const name of [
    'object contact (2-55947981) exists',
    'property quoteHeader.shipTo (ship_to)', 'property quoteHeader.quoteContactNumber (person_contact_number)', 'property quoteHeader.dateQuoted (date_quoted)',
    'property contact.customerNumber (custnum)', 'property contact.shipToNumber (ship_to_number)', 'property contact.contactNumber (contact_number)',
    `association for ${RULE}: type 148`,
  ]) assert.ok(names.includes(name), name);
  // The four properties that name a contact, as the portal has them.
  assert.deepEqual(ok.checks.find((check) => check.name === 'display properties of contact'), { name: 'display properties of contact', ok: true, detail: 'using name, firstname, lastname, email' });
  assert.ok(h.fake.requests.length > 0 && h.fake.requests.every((r) => r.method === 'GET'));
  assert.equal(h.fake.writes.length, 0);
  await h.cleanup();

  // A display name the object does not have is reported, never a failure.
  const emailOnly = await makePortalHarness({ seed: seedEmailOnly });
  const fewer = await runPreflight(emailOnly.ctx({ dryRun: true }));
  assert.equal(fewer.ok, true);
  assert.equal(fewer.checks.find((check) => check.name === 'display properties of contact').detail, 'using email');
  await emailOnly.cleanup();

  // A portal without the quote's ship-to property, and with the association only in the other direction's type.
  const broken = await makePortalHarness({
    seed: (fake) => {
      seedPortalSchema(fake);
      fake.defineObject(P.quote, { name: 'epicor_quotes', properties: ['quote_number', 'customer_uid', 'shipping_customer_id', 'hubspot_deal_id', { name: 'amount', type: 'number' }, 'person_contact_number', 'date_quoted', 'name', 'hubspot_owner_id', 'closed_reason', 'closed_date'] });
    },
    mutateMapping: (m) => { m.rules.find((r) => r.id === RULE).association.typeId = 147; },
  });
  const bad = await runPreflight(broken.ctx({ dryRun: true }));
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.checks.filter((check) => !check.ok).map((check) => [check.name, check.detail.replace(/Available: .*/, 'Available: ...')]), [
    ['property quoteHeader.shipTo (ship_to)', 'no such property on this object'],
    [`association for ${RULE}: type 147`, 'not found in this direction. Available: ...'],
  ]);
  assert.match(bad.checks.find((check) => check.name === `association for ${RULE}: type 147`).detail, /148 \(USER_DEFINED, unlabeled\)/);
  await broken.cleanup();
});

test('quote contacts: the one-time cleanup, if a mapping ever switches it on, follows the same match and leaves held, unmatched and skipped quotes alone', async () => {
  const h = await makePortalHarness({ mutateMapping: (m) => { m.contactCleanup.enabled = true; } });
  const { fake } = h;
  const { c, quotes } = seedCases(fake);
  const before = Object.fromEntries(Object.entries(quotes).map(([name, id]) => [name, contactsOf(fake, id)]));
  fake.advance(10);
  await executeRun(h.ctx(), { mode: 'incremental' });
  fake.advance(30);
  const cleanup = await runContactCleanup(h.ctx(), { outputDir: h.outputDir });
  assert.equal(cleanup.status, 'ok');
  // Only quotes with one named contact are cleaned: the over-linked quote and the already linked one keep that contact only.
  assert.deepEqual(contactsOf(fake, quotes.overLinked), [c.c2]);
  assert.deepEqual(contactsOf(fake, quotes.already), [c.c2]);
  assert.equal(cleanup.associationsRemoved, 4);
  // Held (a tie, duplicates), unmatched and skipped quotes keep every contact they had.
  for (const name of ['tieBefore', 'duplicates', 'skipZero', 'otherShipTo', 'notFound']) assert.deepEqual(contactsOf(fake, quotes[name]), before[name], name);
  assert.deepEqual(cleanup.headersSkipped, { missing_quote_contact_number: 1, named_contact_not_found: 0, named_contact_ambiguous: 2 });
  await h.cleanup();
});

// ---- the admin page ---------------------------------------------------------

const PORTAL = '44686929';
const link = (type, id) => `<a class="ext" href="https://app.hubspot.com/contacts/${PORTAL}/record/${type}/${id}" target="_blank" rel="noopener noreferrer">${id}</a>`;
const url = (type, id) => `https://app.hubspot.com/contacts/${PORTAL}/record/${type}/${id}`;
const rowsOf = (text) => text.split('<tbody>')[1].split('</tbody>')[0].trim().split('\n');
const LIST = `/review/records?rule=${RULE}&status=`;
const CSV = `/review/records.csv?rule=${RULE}&status=`;

test('quote contacts: the admin page shows the counts of the last run, link health, and the held and unmatched quotes with their candidate contacts as links into HubSpot; the CSV has the candidates side by side', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { c, quotes } = seedCases(fake);
  // Text from HubSpot that looks like markup, and like a spreadsheet formula.
  const markup = addContact(fake, '', '7', { email: '<img src=x onerror=alert(1)>@example.com' });
  const formula = addContact(fake, '3', '7', { email: '=HYPERLINK("http://evil.example","x")' });
  const odd = addQuote(fake, '<b>Q</b>', { shipTo: '3', contactNumber: '7', date: '2024-02-02' });
  fake.advance(10);

  const a = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock), env: { DRY_RUN: 'false' } });
  const { cookie } = await a.login();
  const card = (text, from, to) => text.slice(text.indexOf(`<h2>${from}</h2>`), text.indexOf(`<h2>${to}</h2>`));
  const healthRow = (text) => card(text, 'Link health', 'Last run').split('<li class="health-row">').find((part) => part.includes('<p class="health-name">Epicor Quote <span class="health-to">to</span> Epicor Contact</p>'));
  const chips = (text) => [...healthRow(text).matchAll(/<li class="chip (\w+)">(.*?)<\/li>/g)].map((m) => [m[1], m[2]]);

  // ---- after a dry run: what a live run would do; the review lists stay empty ----
  await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  let home = await a.request('GET', '/', { cookie });
  assert.equal(home.status, 200);
  assert.match(home.text, /<p class="deal-line">Epicor Quote to Epicor Contact: 16 evaluated, 4 skipped \(contact number blank or 0\), 1 already linked, 6 would be linked, 6 held for review, 3 unmatched\.<\/p>/);
  assert.match(healthRow(home.text), /<p class="hint">20 records\. Matched on <code>shipping_customer_id \+ ship_to \+ person_contact_number<\/code>\.<\/p>/);
  assert.match(healthRow(home.text), /<p class="health-share">5\.0%<\/p>\n<p class="health-count"><strong>1<\/strong> of 20 healthy<\/p>/);
  // Every quote that is not linked is in one bucket: the 4 that name no contact and the 3 unmatched are to be
  // corrected in Epicor, the duplicate in HubSpot, the 5 ties wait for a decision, and 6 are linked by a live run.
  const bucketChip = (tone, bucket, n, label) => [tone, `<a href="/review/records?line=quoteHeader-contact&amp;bucket=${bucket}"><strong>${n}</strong> ${label}</a>`];
  assert.deepEqual(chips(home.text), [
    bucketChip('warn', 'fix_in_epicor', 7, 'Fix in Epicor'),
    bucketChip('warn', 'fix_in_hubspot', 1, 'Fix in HubSpot'),
    bucketChip('warn', 'needs_decision', 5, 'Needs decision'),
    bucketChip('quiet', 'next_run', 6, 'Next run'),
  ]);
  let overview = await a.request('GET', '/review', { cookie });
  assert.doesNotMatch(overview.text, /href="\/review\/records/);

  // ---- after a live run ----
  fake.advance(30);
  assert.equal((await executeRun(h.ctx(), { mode: 'incremental' })).status, 'ok');
  const requestsBefore = fake.requests.length;
  home = await a.request('GET', '/', { cookie });
  assert.match(home.text, /<p class="deal-line">Epicor Quote to Epicor Contact: 16 evaluated, 4 skipped \(contact number blank or 0\), 1 already linked, 6 linked, 6 held for review, 3 unmatched\.<\/p>/);
  assert.match(healthRow(home.text), /<p class="health-share">35\.0%<\/p>\n<p class="health-count"><strong>7<\/strong> of 20 healthy<\/p>/);
  assert.deepEqual(chips(home.text), [
    bucketChip('warn', 'fix_in_epicor', 7, 'Fix in Epicor'),
    bucketChip('warn', 'fix_in_hubspot', 1, 'Fix in HubSpot'),
    bucketChip('warn', 'needs_decision', 5, 'Needs decision'),
  ]);

  // The Review overview: the pair has its own block, one row per reason with its bucket and owner, the counts as links, and the rule in a sentence.
  overview = await a.request('GET', '/review', { cookie });
  const block = overview.text.split('<section class="review-pair"').find((part) => part.startsWith(' id="quoteHeader-contact"'));
  assert.match(block, /<h3>Epicor Quote <span class="health-to">to<\/span> Epicor Contact<\/h3>/);
  assert.match(block, /<p class="hint">Matched on <code>shipping_customer_id<\/code> and <code>ship_to<\/code> and <code>person_contact_number<\/code>\.<\/p>/);
  const reasonRows = [...block.matchAll(/<tr><td>(.*?)<span class="sub"><code>(\w+)<\/code><\/span><\/td><td data-label="Bucket">(.*?)<\/td><td data-label="Owner">(.*?)<\/td><td class="num" data-label="Records"><a href="\/review\/records\?line=quoteHeader-contact&amp;reason=(\w+)">(\d+)<\/a><\/td><\/tr>/g)].map((m) => [m[2], m[3], m[4], m[6], m[2] === m[5]]);
  assert.deepEqual(reasonRows, [
    ['quote_contact_number_blank', 'Fix in Epicor', 'Industrious (Epicor)', '3', true],
    ['contact_not_in_hubspot', 'Fix in Epicor', 'Industrious (Epicor)', '1', true],
    ['contact_on_other_ship_to', 'Fix in Epicor', 'Industrious (Epicor)', '1', true],
    ['customer_has_no_epicor_contacts', 'Fix in Epicor', 'Industrious (Epicor)', '1', true],
    ['quote_customer_number_blank', 'Fix in Epicor', 'Industrious (Epicor)', '1', true],
    ['contact_duplicate', 'Fix in HubSpot', 'Industrious (HubSpot)', '1', true],
    ['contact_tie_before_cutover', 'Needs decision', 'Industrious, with PatchOps', '3', true],
    ['contact_tie_no_quote_date', 'Needs decision', 'Industrious, with PatchOps', '2', true],
  ]);
  assert.ok(block.includes('<p class="filters"><span class="filters-label">Show</span> <strong aria-current="true">All 13</strong> <a href="/review/records?line=quoteHeader-contact&amp;bucket=fix_in_epicor">Fix in Epicor 7</a> <a href="/review/records?line=quoteHeader-contact&amp;bucket=fix_in_hubspot">Fix in HubSpot 1</a> <a href="/review/records?line=quoteHeader-contact&amp;bucket=needs_decision">Needs decision 5</a></p>'));
  assert.ok(block.includes(`<p class="hint">Add-only: a contact is added to a quote and none is removed. When a contact number exists both at customer level and on the quote's ship-to, quotes dated on or after 2025-01-01 are linked to the customer-level contact, and earlier quotes and quotes without a usable quote date are held for review. Quotes whose contact number is blank or 0 name no contact: nothing is linked for them, and they are listed with that reason. The held and unmatched quotes are also listed with their candidate contacts side by side: <a href="/review/records?rule=${RULE}&amp;status=multiple_targets">held</a>, <a href="/review/records?rule=${RULE}&amp;status=no_target">no match</a>.</p>`));

  // ---- the list of a bucket: the pre-cutover and undated ties, each with what to decide ----
  const decisions = await a.request('GET', '/review/records?line=quoteHeader-contact&bucket=needs_decision', { cookie });
  assert.equal(decisions.status, 200);
  assert.match(decisions.text, /<h2>Needs decision<\/h2>\n<p class="muted">5 Epicor Quote records\. Owner unless a reason names another: Industrious, with PatchOps\.<\/p>/);
  assert.match(decisions.text, /<thead><tr><th>Epicor Quote<\/th><th>ID on the record \(<code>shipping_customer_id<\/code>\)<\/th><th>Detail<\/th><th>Parts inquiry<\/th><th>Reason<\/th><th>Owner<\/th><th>Action<\/th><th>On the list since<\/th><\/tr><\/thead>|<thead><tr><th>Epicor Quote<\/th><th>ID on the record<\/th><th>Detail<\/th><th>Parts inquiry<\/th><th>Reason<\/th><th>Owner<\/th><th>Action<\/th><th>On the list since<\/th><\/tr><\/thead>/);
  const decisionRows = rowsOf(decisions.text);
  assert.equal(decisionRows.length, 5);
  const tieRow = decisionRows.find((row) => row.includes(`/record/${P.quote}/${quotes.tieBefore}"`));
  assert.ok(tieRow.startsWith(`<tr><td data-label="Epicor Quote">${link(P.quote, quotes.tieBefore)}<span class="sub">Quote H1</span></td>`));
  assert.ok(tieRow.includes(`<td data-label="Parts inquiry"><span class="muted">blank</span></td><td data-label="Reason" class="detail">Contact exists at customer level and on the ship-to; quote is before the cutover<span class="sub">Needs decision</span></td><td data-label="Owner">Industrious, with PatchOps</td><td data-label="Action" class="detail">Decide which Epicor Contact quote H1 should carry, the customer-level one or the ship-to one (${c.c1}, ${c.e1}), then link it to the quote in HubSpot.</td>`), tieRow);
  // The candidates in the detail are links into HubSpot here too.
  assert.ok(tieRow.includes(`(Epicor Contact ${link(P.epicorContact, c.c1)})`), tieRow);
  // The quotes that name no contact: to be corrected in Epicor, with the action Zach asked for.
  const blanks = await a.request('GET', '/review/records?line=quoteHeader-contact&reason=quote_contact_number_blank', { cookie });
  assert.match(blanks.text, /<h2>Quote names no contact \(contact number blank or 0\)<\/h2>\n<p class="muted">3 Epicor Quote records\. Fix in Epicor\. Owner: Industrious \(Epicor\)\.<\/p>/);
  assert.equal(rowsOf(blanks.text).length, 3);
  for (const row of rowsOf(blanks.text)) assert.ok(row.includes('<td data-label="Owner">Industrious (Epicor)</td><td data-label="Action" class="detail">Add the contact to the quote in Epicor.</td>'), row);
  assert.ok(rowsOf(blanks.text).some((row) => row.startsWith(`<tr><td data-label="Epicor Quote">${link(P.quote, quotes.skipZero)}<span class="sub">Quote S1</span></td>`)));

  // ---- held quotes: both candidates, each a link into HubSpot, with its name and whether the quote carries it ----
  const held = await a.request('GET', `${LIST}multiple_targets`, { cookie });
  assert.equal(held.status, 200);
  assert.match(held.text, /<h2>Held for review: more than one match<\/h2>/);
  assert.match(held.text, /6 Epicor Quote records\. Each of these quotes names a contact number that fits more than one Epicor Contact, so the service did not choose\./);
  assert.match(held.text, /<thead><tr><th>Epicor Quote<\/th><th>Customer<\/th><th>Ship to<\/th><th>Contact number<\/th><th>Date quoted<\/th><th>Why<\/th><th>Customer-level contact<\/th><th>Ship-to contact<\/th><th>Parts inquiry<\/th><th>Reason<\/th><th>Owner<\/th><th>Action<\/th><th>On the list since<\/th><\/tr><\/thead>/);
  const heldRows = rowsOf(held.text);
  assert.equal(heldRows.length, 6);
  const rowOf = (rows, id, type = P.quote) => rows.find((row) => row.includes(`/record/${type}/${id}"`) && row.startsWith(`<tr><td data-label="Epicor Quote">${link(P.quote, id)}`));
  const since = '2026-11-01 00:40 UTC';
  // What every row ends with: the line's extra column, then why, who and what to do, then since when.
  const reasonOf = (code, vars) => describeReason(h.mapping.linkHealth, code, vars);
  const tail = (code, vars) => {
    const reason = reasonOf(code, vars);
    return `<td data-label="Parts inquiry"><span class="muted">blank</span></td><td data-label="Reason" class="detail">${reason.title}<span class="sub">${reason.bucketLabel}</span></td><td data-label="Owner">${reason.owner}</td><td data-label="Action" class="detail">${reason.action}</td><td data-label="On the list since" class="nowrap">${since}</td></tr>`;
  };
  assert.equal(rowOf(heldRows, quotes.tieBefore), `<tr><td data-label="Epicor Quote">${link(P.quote, quotes.tieBefore)}<span class="sub">Quote H1</span></td><td data-label="Customer">100</td><td data-label="Ship to">1</td><td data-label="Contact number">1</td><td data-label="Date quoted" class="nowrap">2024-12-31</td><td data-label="Why" class="detail">The contact number exists at customer level and on the quote&#39;s ship-to, and the quote is dated before 2025-01-01</td><td data-label="Customer-level contact"><span class="cand">${link(P.epicorContact, c.c1)}<span class="sub">Jane Doe (jane@example.com) &middot; On the quote already</span></span></td><td data-label="Ship-to contact"><span class="cand">${link(P.epicorContact, c.e1)}<span class="sub">Receiving Dock (dock@example.com) &middot; Ship to 1 &middot; On the quote already</span></span></td>${tail('contact_tie_before_cutover', { quoteNumber: 'H1', targets: [c.c1, c.e1] })}`);
  // No quote date: said so, and neither candidate is on the quote.
  assert.equal(rowOf(heldRows, quotes.tieNoDate), `<tr><td data-label="Epicor Quote">${link(P.quote, quotes.tieNoDate)}<span class="sub">Quote H2</span></td><td data-label="Customer">100</td><td data-label="Ship to">1</td><td data-label="Contact number">1</td><td data-label="Date quoted" class="nowrap"><span class="muted">blank</span></td><td data-label="Why" class="detail">The contact number exists at customer level and on the quote&#39;s ship-to, and the quote has no usable quote date</td><td data-label="Customer-level contact"><span class="cand">${link(P.epicorContact, c.c1)}<span class="sub">Jane Doe (jane@example.com) &middot; Not on the quote</span></span></td><td data-label="Ship-to contact"><span class="cand">${link(P.epicorContact, c.e1)}<span class="sub">Receiving Dock (dock@example.com) &middot; Ship to 1 &middot; Not on the quote</span></span></td>${tail('contact_tie_no_quote_date', { quoteNumber: 'H2', targets: [c.c1, c.e1] })}`);
  // A date that cannot be read is shown as it is written on the quote.
  assert.match(rowOf(heldRows, quotes.tieBadDate), /<td data-label="Date quoted" class="nowrap">not a date<\/td>/);
  // Duplicate contacts: both records in the same column.
  assert.match(rowOf(heldRows, quotes.duplicates), new RegExp(`<td data-label="Why" class="detail">More than one Epicor Contact carries the same customer, ship-to and contact number</td><td data-label="Customer-level contact"><span class="muted">none</span></td><td data-label="Ship-to contact"><span class="cand">${link(P.epicorContact, c.dupA)}<span class="sub">Ship to Pershing &middot; On the quote already</span></span><span class="cand">${link(P.epicorContact, c.dupB)}<span class="sub">Ship to pershing &middot; Not on the quote</span></span></td>`.replace(/[?]/g, '\\?')));
  // Ship-to 0 is shown as a ship-to.
  assert.match(rowOf(heldRows, quotes.zeroShipTo), new RegExp(`<td data-label="Ship to">0</td>.*${link(P.epicorContact, c.zero6).replace(/[?]/g, '\\?')}<span class="sub">Ship to 0 &middot; Not on the quote</span>`));
  // Text from HubSpot is escaped.
  assert.ok(rowOf(heldRows, odd).includes('<span class="sub">Quote &lt;b&gt;Q&lt;/b&gt;</span>'));
  assert.ok(rowOf(heldRows, odd).includes(`${link(P.epicorContact, markup)}<span class="sub">&lt;img src=x onerror=alert(1)&gt;@example.com &middot; Not on the quote</span>`));
  assert.doesNotMatch(held.text, /<img src=x|<b>Q/);
  // Quotes that name no contact, linked quotes and unmatched quotes are not on this list.
  for (const name of ['skipZero', 'skipBlank', 'cOnly', 'already', 'overLinked', 'otherShipTo']) assert.equal(rowOf(heldRows, quotes[name]), undefined, name);

  // ---- unmatched quotes: the reason, and where else the number exists ----
  const unmatched = await a.request('GET', `${LIST}no_target`, { cookie });
  assert.match(unmatched.text, /<h2>No match<\/h2>/);
  assert.match(unmatched.text, /3 Epicor Quote records\. Each of these quotes names a contact number that no Epicor Contact carries for its customer at customer level or on the quote&#39;s ship-to\..*Quotes whose contact number is blank or 0 name no contact; they are listed under their own reason\./);
  assert.match(unmatched.text, /<th>Why<\/th><th>Same number on another ship-to<\/th><th>Parts inquiry<\/th><th>Reason<\/th><th>Owner<\/th><th>Action<\/th><th>On the list since<\/th>/);
  const unmatchedRows = rowsOf(unmatched.text);
  assert.equal(unmatchedRows.length, 3);
  assert.equal(rowOf(unmatchedRows, quotes.otherShipTo), `<tr><td data-label="Epicor Quote">${link(P.quote, quotes.otherShipTo)}<span class="sub">Quote U1</span></td><td data-label="Customer">100</td><td data-label="Ship to">1</td><td data-label="Contact number">5</td><td data-label="Date quoted" class="nowrap">2025-08-08</td><td data-label="Why" class="detail">The contact number exists for this customer, but only on another ship-to</td><td data-label="Same number on another ship-to"><span class="cand">${link(P.epicorContact, c.e5)}<span class="sub">Ship to 2 &middot; Not on the quote</span></span></td>${tail('contact_on_other_ship_to', { quoteNumber: 'U1', quoteContactNumber: '5', customerNumber: '100', shipTo: '1' })}`);
  assert.ok(rowOf(unmatchedRows, quotes.notFound).includes('<td data-label="Why" class="detail">This customer has no Epicor Contact with this contact number</td><td data-label="Same number on another ship-to"><span class="muted">none</span></td>'));
  assert.ok(rowOf(unmatchedRows, quotes.noContacts).includes('<td data-label="Customer">300</td><td data-label="Ship to"><span class="muted">blank</span></td><td data-label="Contact number">1</td>'));
  assert.ok(rowOf(unmatchedRows, quotes.noContacts).includes('<td data-label="Why" class="detail">This customer has no Epicor Contact in HubSpot</td>'));
  // Under "No ID" for this pair: the quotes that name no contact, with what is missing.
  const noId = await a.request('GET', `${LIST}missing_key`, { cookie });
  assert.match(noId.text, /4 Epicor Quote records\. Each of these quotes names no contact: its contact number is blank or 0, or its customer number is blank\./);
  assert.equal(rowsOf(noId.text).length, 4);
  assert.ok(rowsOf(noId.text).find((row) => row.includes(`/record/${P.quote}/${quotes.skipNoCustomer}"`)).includes('<td data-label="Action" class="detail">Add the customer to quote S4 in Epicor.</td>'));

  // ---- the CSV downloads ----
  const csvOf = (response) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
    return response.text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
  };
  const heldCsv = csvOf(await a.request('GET', `${CSV}multiple_targets`, { cookie }));
  assert.equal(heldCsv[0], [
    'Epicor Quote record ID', 'HubSpot link', 'Quote number', 'List', 'Why', 'Customer number', 'Ship to', 'Person contact number', 'Date quoted',
    'Customer-level contact record ID', 'Customer-level contact link', 'Customer-level contact name', 'Customer-level contact already on the quote',
    'Ship-to contact record ID', 'Ship-to contact link', 'Ship-to contact name', 'Ship-to contact ship to', 'Ship-to contact already on the quote',
    'Other ship-to contact record ID', 'Other ship-to contact link', 'Other ship-to contact name', 'Other ship-to contact ship to', 'Other ship-to contact already on the quote',
    'Cutover date', 'Detail', 'On the list since',
    // New: why the quote is on the list, who acts, what to do, and whether it is a parts inquiry.
    'Gap reason', 'Reason code', 'Bucket', 'Owner', 'Action', 'Parts inquiry',
  ].join(','));
  assert.equal(heldCsv.length, 7);
  const csvRow = (lines, id) => lines.find((line) => line.startsWith(`${id},`));
  const listedAt = (line) => line.match(/,(2026-11-01T00:40:00[^,]*),/)[1];
  const csvTail = (code, vars) => {
    const reason = reasonOf(code, vars);
    return [reason.title, reason.code, reason.bucketLabel, reason.owner, reason.action, ''].map((cell) => (/[",]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell));
  };
  assert.equal(csvRow(heldCsv, quotes.tieBefore), [
    quotes.tieBefore, url(P.quote, quotes.tieBefore), 'H1', 'Held for review: more than one match',
    `"The contact number exists at customer level and on the quote's ship-to, and the quote is dated before 2025-01-01"`,
    '100', '1', '1', '2024-12-31',
    c.c1, url(P.epicorContact, c.c1), 'Jane Doe (jane@example.com)', 'yes',
    c.e1, url(P.epicorContact, c.e1), 'Receiving Dock (dock@example.com)', '1', 'yes',
    '', '', '', '', '',
    '2025-01-01', `"contact number 1 exists at customer level (Epicor Contact ${c.c1}) and on ship to ""1"" (Epicor Contact ${c.e1}); the quote is dated 2024-12-31, before 2025-01-01"`,
    listedAt(csvRow(heldCsv, quotes.tieBefore)),
    ...csvTail('contact_tie_before_cutover', { quoteNumber: 'H1', targets: [c.c1, c.e1] }),
  ].join(','));
  assert.ok(csvRow(heldCsv, quotes.tieBefore).includes(`,contact_tie_before_cutover,Needs decision,"Industrious, with PatchOps","Decide which Epicor Contact quote H1 should carry, the customer-level one or the ship-to one (${c.c1}, ${c.e1}), then link it to the quote in HubSpot.",`));
  assert.ok(csvRow(heldCsv, quotes.duplicates).includes(',contact_duplicate,Fix in HubSpot,Industrious (HubSpot),'));
  assert.match(listedAt(csvRow(heldCsv, quotes.tieBefore)), /^2026-11-01T00:40:00/);
  // Two records in one cell are separated by "; ".
  assert.ok(csvRow(heldCsv, quotes.duplicates).includes(`,,,,,${c.dupA}; ${c.dupB},${url(P.epicorContact, c.dupA)}; ${url(P.epicorContact, c.dupB)},; ,Pershing; pershing,yes; no,`), csvRow(heldCsv, quotes.duplicates));
  assert.ok(csvRow(heldCsv, quotes.tieNoDate).includes(`,100,1,1,,${c.c1},${url(P.epicorContact, c.c1)},Jane Doe (jane@example.com),no,${c.e1},${url(P.epicorContact, c.e1)},Receiving Dock (dock@example.com),1,no,`));
  // A name that a spreadsheet would run as a formula is written as text.
  assert.ok(csvRow(heldCsv, odd).includes(`,${formula},${url(P.epicorContact, formula)},"'=HYPERLINK(""http://evil.example"",""x"")",3,no,`), csvRow(heldCsv, odd));
  assert.ok(csvRow(heldCsv, odd).includes(`,<b>Q</b>,Held for review: more than one match,`));

  const unmatchedCsv = csvOf(await a.request('GET', `${CSV}no_target`, { cookie }));
  assert.equal(unmatchedCsv.length, 4);
  assert.equal(unmatchedCsv[0], heldCsv[0]);
  assert.ok(csvRow(unmatchedCsv, quotes.otherShipTo).startsWith(`${quotes.otherShipTo},${url(P.quote, quotes.otherShipTo)},U1,No match,"The contact number exists for this customer, but only on another ship-to",100,1,5,2025-08-08,,,,,,,,,,${c.e5},${url(P.epicorContact, c.e5)},,2,no,2025-01-01,`), csvRow(unmatchedCsv, quotes.otherShipTo));
  assert.ok(csvRow(unmatchedCsv, quotes.notFound).startsWith(`${quotes.notFound},${url(P.quote, quotes.notFound)},U2,No match,This customer has no Epicor Contact with this contact number,100,1,99,,,,,,,,,,,,,,,,2025-01-01,customer 100 has no Epicor Contact with contact number 99,`), csvRow(unmatchedCsv, quotes.notFound));

  // Signed out there is nothing to see, and none of these pages called HubSpot.
  for (const path of ['/review', `${LIST}multiple_targets`, `${CSV}multiple_targets`, `${CSV}no_target`]) {
    const signedOut = await a.request('GET', path);
    assert.equal(signedOut.status, 401, path);
    assert.doesNotMatch(signedOut.text, /hubspot\.com|example\.com/);
  }
  assert.equal(fake.requests.length, requestsBefore);
  await a.close();

  // With CONTACT_QUOTE_CUTOVER_DATE and CONTACT_QUOTE_TIE_POLICY set on the service, the page describes the rule as it runs.
  const b = await startAdmin(h, { mapping: h.mapping, now: () => new Date(fake.clock), env: { DRY_RUN: 'false', CONTACT_QUOTE_CUTOVER_DATE: '2024-07-01', CONTACT_QUOTE_TIE_POLICY: 'prefer_ship_to' } });
  const other = await b.request('GET', '/review', { cookie: (await b.login()).cookie });
  assert.match(other.text, /quotes dated on or after 2024-07-01 are linked to the customer-level contact, and earlier quotes and quotes without a usable quote date are linked to the ship-to contact\./);
  await b.close();
  await h.cleanup();
});

// ---- the staging database ---------------------------------------------------

const MIGRATION = '007_quote_contact_matching.sql';
const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const NEW_COLUMNS = [
  ['ingest_cursors', 'display_properties', 'jsonb', 'YES'],
  ['ingest_cursors', 'properties_read', 'jsonb', 'YES'],
  ['review_items', 'context', 'jsonb', 'YES'],
];
const newColumns = async (db) => (await db.query(
  `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
   WHERE table_schema = current_schema() AND column_name IN ('context', 'properties_read', 'display_properties') ORDER BY 1, 2`,
)).rows.map((r) => [r.table_name, r.column_name, r.data_type, r.is_nullable]);

test('quote contacts: migration 007 runs on an empty database and on a database at migration 006 that has rows in it, keeps them, and can be run again', async () => {
  assert.ok(migrationFiles().includes(MIGRATION));

  // An empty database: every migration, in order.
  const fresh = await makeTestDb({ migrated: false });
  assert.deepEqual(await migrate(fresh), migrationFiles());
  assert.deepEqual(await newColumns(fresh), NEW_COLUMNS);
  // No table of its own: quotes, Epicor Contacts and their associations are in the generic staging tables.
  const tables = (await fresh.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1`)).rows.map((r) => r.table_name);
  assert.ok(tables.includes('staging_records') && tables.includes('staging_associations'));
  assert.deepEqual(tables.filter((name) => /contact/.test(name)), ['contact_cleanup_removals']);
  await fresh.close();

  // A database as the service left it at migration 006.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-006-'));
  const before = migrationFiles().filter((name) => name < MIGRATION);
  assert.equal(before.length, 6);
  for (const name of before) fs.copyFileSync(path.join(MIGRATIONS_DIR, name), path.join(dir, name));
  const old = await makeTestDb({ migrated: false });
  assert.deepEqual(await migrate(old, { dir }), before);
  assert.deepEqual(await newColumns(old), []);
  await old.query(`INSERT INTO ingest_cursors (object_key, changes_since, full_ingest_at, arrivals_since) VALUES ('quoteHeader', '2026-11-24T18:00:00Z', '2026-11-24T06:00:00Z', '2026-11-24T17:30:00Z')`);
  await old.query(`INSERT INTO review_items (rule_id, hubspot_id, status, match_key, detail, first_seen_at, updated_at)
    VALUES ('lines_to_header', '501', 'no_target', 'quote_number=Q-1', 'no Epicor Quote found', '2026-11-20T00:00:00Z', '2026-11-24T18:00:00Z')`);
  await old.query(`INSERT INTO staging_records (object_key, hubspot_object_type, hubspot_id, source, properties) VALUES ('quoteHeader', '2-45361208', '900', 'hubspot', '{"quote_number":"Q-1","shipping_customer_id":"100"}'::jsonb)`);
  await old.query(`INSERT INTO staging_associations (from_object_type, from_id, to_object_type, to_id, read_at) VALUES ('2-45361208', '900', '2-55947981', '700', '2026-11-24T18:00:00Z')`);

  // Migration 007 and the ones that came after it.
  assert.deepEqual(await migrate(old), migrationFiles().filter((name) => name >= MIGRATION));
  assert.deepEqual(await newColumns(old), NEW_COLUMNS);
  const rowsKept = async () => {
    const cursor = await getCursor(old, 'quoteHeader');
    assert.deepEqual([new Date(cursor.changesSince).toISOString(), new Date(cursor.fullIngestAt).toISOString()], ['2026-11-24T18:00:00.000Z', '2026-11-24T06:00:00.000Z']);
    assert.equal(new Date((await old.query(`SELECT arrivals_since FROM ingest_cursors WHERE object_key = 'quoteHeader'`)).rows[0].arrivals_since).toISOString(), '2026-11-24T17:30:00.000Z');
    const items = await openReviewItems(old, 'lines_to_header');
    assert.deepEqual(items.map((item) => [item.id, item.status, item.key, item.detail, item.context]), [['501', 'no_target', 'quote_number=Q-1', 'no Epicor Quote found', null]]);
    assert.deepEqual((await old.query(`SELECT hubspot_id, properties FROM staging_records`)).rows, [{ hubspot_id: '900', properties: { quote_number: 'Q-1', shipping_customer_id: '100' } }]);
    assert.deepEqual((await old.query(`SELECT from_id, to_id FROM staging_associations`)).rows, [{ from_id: '900', to_id: '700' }]);
    return cursor;
  };
  // What was read before is not on record, which is what makes the next ingest read every record again.
  assert.equal((await rowsKept()).propertiesRead, null);
  assert.equal(await getDisplayProperties(old, 'quoteHeader'), null);

  // Applied once; and the statements themselves can be run again without effect.
  assert.deepEqual(await migrate(old), []);
  await old.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION), 'utf8'));
  await old.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION), 'utf8'));
  assert.deepEqual(await newColumns(old), NEW_COLUMNS);
  await rowsKept();

  // The new columns take what the service writes to them, next to the rows that were there.
  await saveCursor(old, 'contact', { changesSince: new Date('2026-11-24T19:00:00Z'), fullIngestAt: new Date('2026-11-24T19:00:00Z'), propertiesRead: ['custnum', 'email'], display: { primary: null, secondary: [], name: null, firstName: null, lastName: null, email: 'email' } });
  assert.deepEqual((await getCursor(old, 'contact')).propertiesRead, ['custnum', 'email']);
  assert.equal((await getDisplayProperties(old, 'contact')).email, 'email');
  // An ingest of changes only leaves the record of what the last full ingest read.
  await saveCursor(old, 'contact', { changesSince: new Date('2026-11-24T19:30:00Z') });
  assert.deepEqual((await getCursor(old, 'contact')).propertiesRead, ['custnum', 'email']);
  const context = { reason: 'contact_number_not_found', quote: { quoteNumber: 'Q-1' }, cutoverDate: '2025-01-01', candidates: [] };
  await saveReviewItems(old, { ruleId: RULE, items: [{ id: '900', status: 'no_target', key: 'k', detail: 'd', context }], now: new Date('2026-11-24T19:00:00Z') });
  assert.deepEqual((await openReviewItems(old, RULE)).map((item) => item.context), [context]);
  assert.equal((await openReviewItems(old, 'lines_to_header')).length, 1);

  fs.rmSync(dir, { recursive: true, force: true });
  await old.close();
});

test('quote contacts: a service upgraded from migration 006 evaluates every quote on its first run, links what is missing and leaves the rest of the database as it was', async () => {
  const h = await makePortalHarness();
  const { fake } = h;
  const { c, quotes } = seedCases(fake);
  fake.advance(10);
  // The staging database as the previous version kept it: filled by a run, without the columns of migration 007,
  // and with quotes and Epicor Contacts staged without the properties the new rule reads.
  await executeRun(h.ctx({ dryRun: true }), { mode: 'incremental' });
  await h.db.exec(`ALTER TABLE review_items DROP COLUMN context;
    ALTER TABLE ingest_cursors DROP COLUMN properties_read;
    ALTER TABLE ingest_cursors DROP COLUMN display_properties;
    DELETE FROM schema_migrations WHERE name = '${MIGRATION}';
    DELETE FROM staging_records WHERE object_key = 'contact';
    DELETE FROM ingest_cursors WHERE object_key = 'contact';
    UPDATE staging_records SET properties = properties - 'ship_to' - 'person_contact_number' - 'date_quoted' WHERE object_key = 'quoteHeader';`);
  assert.deepEqual(await newColumns(h.db), []);
  const staged = await h.count('staging_records', `object_key = 'quoteHeader'`);
  assert.equal(staged, 19);

  // Start-up applies the migration; the first run reads every object in full once.
  assert.deepEqual(await migrate(h.db), [MIGRATION]);
  fake.advance(30);
  const first = await executeRun(h.ctx(), { mode: 'incremental' });
  assert.equal(first.status, 'ok');
  for (const key of Object.keys(first.ingest)) assert.equal(first.ingest[key].mode, 'full', key);
  assert.deepEqual(h.rule(first, RULE).quoteContact, {
    cutoverDate: '2025-01-01', tiePolicy: 'hold', evaluated: 15, skipped: 4, alreadyLinked: 1, linked: 6, wouldLink: 0, held: 5, heldWithCandidateLinked: 2, unmatched: 3, reasons: EXPECTED_REASONS,
  });
  assert.deepEqual(contactsOf(fake, quotes.cOnly), [c.c2]);
  assert.deepEqual(contactsOf(fake, quotes.overLinked), [c.c1, c.e1, c.e3, c.c2].sort());
  assert.equal(fake.writes.filter((w) => w.kind === 'archive').length, 0);
  assert.equal(await h.count('staging_records', `object_key = 'quoteHeader'`), staged);
  assert.equal(await h.count('staging_records', `object_key = 'contact'`), 12);

  fake.advance(30);
  const second = await executeRun(h.ctx(), { mode: 'incremental' });
  for (const key of Object.keys(second.ingest)) assert.equal(second.ingest[key].mode, 'changes', key);
  assert.equal(h.rule(second, RULE).quoteContact.linked, 0);
  await h.cleanup();
});
