import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeMapping } from '../src/config.js';
import { HubSpotApi } from '../src/hubspot/api.js';
import { HubSpotClient } from '../src/hubspot/client.js';
import { createLogger } from '../src/logger.js';
import { ensureAlertSettings, openReviewItems } from '../src/db/store.js';
import { makeTestDb } from './db.js';
import { FakeHubSpot } from './fake-hubspot.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEST_MAPPING_FILE = path.join(HERE, 'fixtures', 'mapping.json');
export const SHIPPED_MAPPING_FILE = path.join(HERE, '..', 'config', 'mapping.json');

// Generic fixture: invented object types and property names, used to test the
// engine independently of any one portal. The portal-shaped fixture further
// down (P, seedPortalSchema) mirrors the Industrious portal and is used with
// the shipped config/mapping.json.
export const T = { header: '2-1001', line: '2-1002', task: '2-1003', ic: '2-1004', contact: 'contacts', company: 'companies', deal: 'deals' };

export function seedSchema(fake) {
  fake.defineObject(T.header, { name: 'quote_header', properties: ['epicor_quote_num', 'epicor_cust_id', 'epicor_quote_contact_num', 'quote_amount'] });
  fake.defineObject(T.line, { name: 'quote_line', properties: ['epicor_quote_num'] });
  fake.defineObject(T.task, { name: 'quote_task', properties: ['epicor_quote_num'] });
  fake.defineObject(T.ic, { name: 'ic_code', properties: ['epicor_cust_id'] });
  fake.defineObject('contacts', { custom: false, properties: ['epicor_contact_num', 'epicor_cust_id'] });
  fake.defineObject('companies', { custom: false, properties: ['epicor_cust_id'] });
  fake.defineObject('deals', { custom: false, properties: ['epicor_quote_num', 'amount', 'hs_is_closed'] });

  fake.defineAssociation(T.line, T.header, { aToB: 101, bToA: 102, unlabeled: true });
  fake.defineAssociation(T.task, T.header, { aToB: 103, bToA: 104, unlabeled: true });
  fake.defineAssociation(T.header, T.deal, { aToB: 105, bToA: 106, unlabeled: true });
  fake.defineAssociation(T.header, T.company, { aToB: 107, bToA: 108, unlabeled: true });
  fake.defineAssociation(T.ic, T.company, { aToB: 109, bToA: 110, unlabeled: true });
  fake.defineAssociation(T.header, T.contact, { aToB: 111, bToA: 112, unlabeled: true });
  fake.defineAssociation(T.header, T.contact, { aToB: 113, bToA: 114, label: 'Decision maker' });
}

export async function makeHarness({ fakeOptions = {}, settings = {}, mutateMapping, mappingFile = TEST_MAPPING_FILE, seed = seedSchema } = {}) {
  const fake = new FakeHubSpot(fakeOptions);
  seed(fake);
  const db = await makeTestDb();
  await ensureAlertSettings(db, { emailRecipients: [], repeatMinutes: 60, now: new Date(fake.clock) });
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assoc-cleanup-test-'));
  const raw = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
  if (mutateMapping) mutateMapping(raw);
  const mapping = normalizeMapping(raw);
  const logs = [];
  const logger = createLogger({ level: 'debug', write: (line) => logs.push(JSON.parse(line)) });
  const allSettings = {
    changeOverlapMinutes: 5,
    fullRefreshHours: 24,
    keepRunsDays: 90,
    runLockStaleMinutes: 15,
    hubspotApiVersion: '2026-09',
    ...settings,
  };

  function ctx({ dryRun = false, clientOptions = {} } = {}) {
    const client = new HubSpotClient({
      token: 'test-token',
      baseUrl: 'https://fake.hubspot.test',
      dryRun,
      fetchImpl: fake.fetch,
      sleep: async () => {},
      minIntervalMs: 0,
      searchMinIntervalMs: 0,
      logger,
      ...clientOptions,
    });
    const api = new HubSpotApi(client, { apiVersion: allSettings.hubspotApiVersion, logger });
    return { api, db, mapping, settings: allSettings, logger, now: () => new Date(fake.clock) };
  }

  return {
    fake,
    db,
    mapping,
    settings: allSettings,
    outputDir,
    logs,
    ctx,
    rule: (summary, id) => summary.rules.find((r) => r.id === id),
    /** Open review items of a rule, as { recordId: status }. */
    review: async (ruleId) => Object.fromEntries((await openReviewItems(db, ruleId)).map((item) => [item.id, item.status])),
    count: async (table, where = 'true') => (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0].n,
    async cleanup() {
      fs.rmSync(outputDir, { recursive: true, force: true });
      await db.close();
    },
  };
}

/** Adds one complete quote family and returns the record IDs. */
export function addQuoteFamily(fake, { quote, customer, contactNumber, amount = '1000', lines = 2, tasks = 1, withDeal = true, withCompany = true, withContact = true, dealAmount = amount }) {
  const ids = { lines: [], tasks: [] };
  if (withCompany) ids.company = fake.addRecord(T.company, { epicor_cust_id: customer });
  if (withContact) ids.contact = fake.addRecord(T.contact, { epicor_contact_num: contactNumber, epicor_cust_id: customer });
  if (withDeal) ids.deal = fake.addRecord(T.deal, { epicor_quote_num: quote, amount: dealAmount });
  ids.header = fake.addRecord(T.header, { epicor_quote_num: quote, epicor_cust_id: customer, epicor_quote_contact_num: contactNumber, quote_amount: amount });
  for (let i = 0; i < lines; i += 1) ids.lines.push(fake.addRecord(T.line, { epicor_quote_num: quote }));
  for (let i = 0; i < tasks; i += 1) ids.tasks.push(fake.addRecord(T.task, { epicor_quote_num: quote }));
  return ids;
}

// ---- portal-shaped fixture ------------------------------------------------
// Object type IDs, property names and association type IDs as read from the
// Industrious HubSpot portal on 2026-11-12. Records are invented.
export const P = {
  quote: '2-45361208',
  line: '2-45402132',
  task: '2-48899315',
  ic: '2-45358916',
  epicorContact: '2-55947981',
  contact: 'contacts',
  company: 'companies',
  deal: 'deals',
};

/** A single checkbox as the portal has them, and as the service creates its own. */
export const CHECKBOX = { type: 'enumeration', fieldType: 'booleancheckbox', options: [{ label: 'Yes', value: 'true' }, { label: 'No', value: 'false' }] };

/** The properties the service owns, as they are in the portal once its first live run has created them. */
export function seedOwnedProperties(fake) {
  fake.defineProperty(P.line, { name: 'waiting_for_quote_header', label: 'Waiting for quote header', groupName: 'epicor_quote_line_items_information', ...CHECKBOX });
  fake.defineProperty(P.task, { name: 'waiting_for_quote_header', label: 'Waiting for quote header', groupName: 'epicor_tasks_information', ...CHECKBOX });
  fake.defineProperty('deals', { name: 'created_by_cleanup_service', label: 'Created by cleanup service', groupName: 'dealinformation', ...CHECKBOX });
}

/** The portal with the service's own properties in place. seedPortalSchemaBare is the portal before the service created them. */
export function seedPortalSchema(fake) {
  seedPortalSchemaBare(fake);
  seedOwnedProperties(fake);
}

/**
 * The enrollment trigger of the two workflows that would carry a created deal
 * into Epicor, as the portal has them: an Epicor Quote enrols when a deal
 * associated with it (association type 99) meets the filters. With excluded,
 * the filter Zach adds is in place: the deal's "Created by cleanup service"
 * is unknown.
 */
export function partsDealFlow({ excluded = true, filters = [], enabled = true, name = 'workflow' } = {}) {
  const exclusion = { property: 'created_by_cleanup_service', operation: { operator: 'IS_UNKNOWN', operationType: 'ALL_PROPERTY', includeObjectsWithNoValueSet: false } };
  return {
    name,
    isEnabled: enabled,
    revisionId: '7',
    objectTypeId: P.quote,
    enrollmentCriteria: {
      type: 'LIST_BASED',
      shouldReEnroll: false,
      listFilterBranch: {
        filterBranchType: 'OR',
        filterBranchOperator: 'OR',
        filters: [],
        filterBranches: [{
          filterBranchType: 'AND',
          filterBranchOperator: 'AND',
          filters: [],
          filterBranches: [{
            filterBranchType: 'ASSOCIATION',
            filterBranchOperator: 'AND',
            objectTypeId: '0-3',
            operator: 'IN_LIST',
            associationTypeId: 99,
            associationCategory: 'USER_DEFINED',
            filterBranches: [],
            filters: [...filters, ...(excluded ? [exclusion] : [])],
          }],
        }],
      },
    },
  };
}

/** Both workflows with (or without) the exclusion, as the parts deal step reads them every run. */
export function seedPartsDealFlows(fake, { excluded = true } = {}) {
  fake.defineFlow('1713001647', partsDealFlow({ excluded, name: 'Epicor Quote Creates Deal > Write Deal ID Back to Epicor Quote', filters: [{ property: 'hs_object_id', operation: { operator: 'IS_KNOWN', operationType: 'ALL_PROPERTY' } }] }));
  fake.defineFlow('1744251267', partsDealFlow({ excluded, name: 'Deal = Closed Lost > Update Epicor Quote Status to Lost', filters: [{ property: 'dealstage', operation: { operator: 'IS_ANY_OF', operationType: 'ENUMERATION', values: ['1033270571', 'closedlost'] } }] }));
}

export function seedPortalSchemaBare(fake) {
  // date_quoted is a text property in the portal, written like 2025-01-15T00:00:00.
  fake.defineObject(P.quote, { name: 'epicor_quotes', properties: ['quote_number', 'customer_uid', 'shipping_customer_id', 'hubspot_deal_id', { name: 'amount', type: 'number' }, 'ship_to', 'person_contact_number', 'date_quoted', 'parts_inquiry_y_n', 'name', 'hubspot_owner_id', 'percent_confidence', 'closed_reason', 'closed_date'] });
  // line_item_id and task_id hold unique values in the portal: HubSpot refuses a second live record with the same one.
  fake.defineObject(P.line, { name: 'epicor_quote_line_items', properties: ['quote_number', 'quote_line', { name: 'line_item_id', unique: true }, { name: 'amount', type: 'number' }, 'quoted', 'parts_inquiry_y_n', 'percent_confidence', 'part_number', 'line_description'] });
  fake.defineObject(P.task, { name: 'epicor_tasks', properties: ['quote_id', 'key1', { name: 'task_id', unique: true }, 'customer_id', 'reason_code', 'task_description'] });
  fake.definePropertyGroups(P.line, ['epicor_quote_line_items_information']);
  fake.definePropertyGroups(P.task, ['epicor_tasks_information']);
  fake.definePropertyGroups('deals', ['dealinformation', 'deal_custom_properties_group']);
  fake.defineObject(P.ic, { name: 'customer_ic_codes', properties: ['customer_uid', 'ic_code_uid'] });
  // The object's own properties and its display property, as in its schema in the portal on 2026-11-24: name is the
  // primary display property (and required); there are no secondary display properties.
  fake.defineObject(P.epicorContact, {
    name: 'epicor_contacts',
    properties: ['contact_number', 'custid', 'custnum', 'customername', 'email', 'epicor_id', 'firstname', 'lastname', 'name', 'phone', 'ship_to_number'],
    primaryDisplayProperty: 'name',
    secondaryDisplayProperties: [],
  });
  fake.defineObject('companies', { custom: false, properties: ['customer_uid', 'epicor_customer_id', 'epicor_customer_number'] });
  fake.defineObject('deals', {
    custom: false,
    properties: [
      { name: 'amount', type: 'number' }, 'hs_is_closed', 'quote_num', 'confidence_percentage', 'percent_confidence',
      'dealname', 'pipeline', 'dealstage', 'closedate', 'hubspot_owner_id', 'product_group', 'pricing_type', 'trucking', 'enp_intellectual_property_', 'deal_source',
      { name: 'closed_lost_reason_code', type: 'enumeration', options: [{ value: 'L3', label: 'L3' }, { value: 'L18', label: 'L18' }] },
    ],
  });
  fake.defineObject('contacts', { custom: false, properties: ['email'] });

  fake.defineAssociation(P.line, P.quote, { aToB: 98, bToA: 97, unlabeled: true });
  fake.defineAssociation(P.task, P.quote, { aToB: 123, bToA: 124, unlabeled: true });
  fake.defineAssociation(P.quote, P.deal, { aToB: 99, bToA: 100, unlabeled: true });
  fake.defineAssociation(P.quote, P.company, { aToB: 95, bToA: 96, unlabeled: true });
  fake.defineAssociation(P.ic, P.company, { aToB: 93, bToA: 94, unlabeled: true });
  fake.defineAssociation(P.task, P.company, { aToB: 121, bToA: 122, unlabeled: true });
  fake.defineAssociation(P.epicorContact, P.company, { aToB: 143, bToA: 144, unlabeled: true });
  fake.defineAssociation(P.quote, P.epicorContact, { aToB: 148, bToA: 147, unlabeled: true });
  fake.defineAssociation(P.quote, P.contact, { aToB: 103, bToA: 104, unlabeled: true });
  fake.defineAssociation(P.epicorContact, P.contact, { aToB: 141, bToA: 142, unlabeled: true });
  fake.defineAssociation(P.deal, P.company, { aToB: 341, bToA: 342, category: 'HUBSPOT_DEFINED', unlabeled: true });
  fake.defineAssociation(P.deal, P.contact, { aToB: 3, bToA: 4, category: 'HUBSPOT_DEFINED', unlabeled: true });
  fake.definePipeline('deals', { id: 'default', label: 'Sales Pipeline', stages: [{ id: 'appointmentscheduled', label: '10% Suspect' }, { id: 'closedwon', label: 'Closed Won' }] });
  fake.definePipeline('deals', {
    id: '707027574',
    label: 'Parts Pipeline',
    stages: [{ id: '1033591216', label: '25% Prospect' }, { id: '1033262470', label: '90% Contract - Shepard to Close' }, { id: '1033270570', label: 'Closed Won' }, { id: '1033270571', label: 'Closed Lost' }],
  });
}

export function makePortalHarness(options = {}) {
  return makeHarness({ mappingFile: SHIPPED_MAPPING_FILE, seed: seedPortalSchema, ...options });
}
