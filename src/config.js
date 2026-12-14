import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUCKETS, DEFAULT_RULE_REASONS, LINKED, normalizeLinkHealth, RULE_REASON_KEYS } from './linkReasons.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PLACEHOLDER_PREFIX = 'REPLACE_ME';
const ASSOCIATION_CATEGORIES = new Set(['HUBSPOT_DEFINED', 'USER_DEFINED', 'INTEGRATOR_DEFINED']);
const MULTI_TARGET_MODES = new Set(['skip', 'associate_all']);
const DEAL_TRIGGERS = new Set(['header_amount_changed', 'any_difference']);
const BACKLOG_MODES = new Set(['record_only', 'update_deals']);
const STANDARD_OBJECT_TYPES = /^(contacts?|compan(y|ies)|deals?|tickets?|0-\d+)$/i;

// Epicor Quote to Epicor Contact (Item B2, add-only). See src/engine/quoteContact.js.
export const QUOTE_CONTACT_MATCHER = 'quote_contact';
export const TIE_POLICIES = ['hold', 'prefer_ship_to', 'prefer_customer_level'];
export const DEFAULT_CUTOVER_DATE = '2025-01-01';
export const DEFAULT_TIE_POLICY = 'hold';
// Epicor Task to Epicor Quote: tasks whose Key1 is a number below this are not evaluated (rule option skipBelow).
export const DEFAULT_SKIP_BELOW_CUTOFF = 6000;
// The name the deals held by the deal quote number step are kept under in review_items.
export const RESERVED_RULE_ID = 'deal_quote_number';
const DISPLAY_ROLES = ['name', 'firstName', 'lastName', 'email'];
// Merged records: how many IDs that match no staged record a run looks up in HubSpot (rule option resolveMerged).
export const DEFAULT_MERGED_LOOKUPS = 2000;
// What the deal amount and deal quote number steps call the reason a deal is held (linkHealth.reasons).
const DEFAULT_DEAL_AMOUNT_REASONS = { held: 'deal_amount_held', released: 'deal_amount_released' };
const DEFAULT_DEAL_QUOTE_NUMBER_REASONS = { multiple_quotes: 'deal_has_multiple_quotes', different_value: 'deal_quote_number_differs', not_a_number: 'quote_number_not_numeric' };

/** True for a real calendar day written YYYY-MM-DD. */
export function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export class ConfigError extends Error {
  constructor(message, problems = []) {
    super(problems.length ? `${message}\n  - ${problems.join('\n  - ')}` : message);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  throw new ConfigError(`Cannot read "${value}" as true or false`);
}

function parseNumber(name, value, fallback, { min = 0 } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) throw new ConfigError(`${name} must be a number of at least ${min}`);
  return n;
}

const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
export const MAX_EMAIL_RECIPIENTS = 50;

/** Splits a list of email addresses (commas, semicolons, spaces or new lines). Returns { addresses, invalid }. */
export function parseEmailList(value) {
  const parts = String(value || '').split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean);
  const addresses = [];
  const invalid = [];
  for (const part of parts) {
    if (!EMAIL.test(part) || part.length > 254) invalid.push(part);
    else if (!addresses.some((a) => a.toLowerCase() === part.toLowerCase())) addresses.push(part);
  }
  return { addresses, invalid };
}

/**
 * Reads runtime settings from environment variables. Dry run is the default:
 * writes happen only when DRY_RUN is explicitly false (or --apply on the CLI).
 */
export function loadSettings(env = process.env, overrides = {}) {
  const recipients = parseEmailList(env.ALERT_EMAIL_TO);
  if (recipients.invalid.length) throw new ConfigError(`ALERT_EMAIL_TO has an address that does not look like an email address: ${recipients.invalid.join(', ')}`);
  const databaseSsl = (env.DATABASE_SSL || 'disable').trim().toLowerCase();
  if (!['disable', 'require', 'verify'].includes(databaseSsl)) throw new ConfigError('DATABASE_SSL must be disable, require or verify');
  const settings = {
    hubspotToken: env.HUBSPOT_PRIVATE_APP_TOKEN || '',
    hubspotBaseUrl: (env.HUBSPOT_API_BASE || 'https://api.hubapi.com').replace(/\/+$/, ''),
    hubspotApiVersion: env.HUBSPOT_API_VERSION || '2026-09',
    mappingFile: path.resolve(ROOT, env.MAPPING_FILE || 'config/mapping.json'),
    dryRun: parseBool(env.DRY_RUN, true),
    runIntervalMinutes: parseNumber('RUN_INTERVAL_MINUTES', env.RUN_INTERVAL_MINUTES, 30, { min: 1 }),
    databaseUrl: env.DATABASE_URL || '',
    databaseSsl,
    reportsDir: path.resolve(ROOT, env.REPORTS_DIR || 'reports'),
    changeOverlapMinutes: parseNumber('CHANGE_OVERLAP_MINUTES', env.CHANGE_OVERLAP_MINUTES, 5),
    fullRefreshHours: parseNumber('FULL_REFRESH_HOURS', env.FULL_REFRESH_HOURS, 24),
    keepRunsDays: parseNumber('KEEP_RUNS_DAYS', env.KEEP_RUNS_DAYS, 90),
    runLockStaleMinutes: parseNumber('RUN_LOCK_STALE_MINUTES', env.RUN_LOCK_STALE_MINUTES, 15, { min: 2 }),
    logLevel: env.LOG_LEVEL || 'info',
    port: parseNumber('PORT', env.PORT, 3000, { min: 0 }),
    adminPassword: env.ADMIN_PASSWORD || '',
    adminSessionHours: parseNumber('ADMIN_SESSION_HOURS', env.ADMIN_SESSION_HOURS, 12, { min: 1 }),
    adminInsecureCookie: parseBool(env.ADMIN_INSECURE_COOKIE, false),
    // Each one, when set, takes the place of the value in the mapping file.
    contactQuote: {
      cutoverDate: (env.CONTACT_QUOTE_CUTOVER_DATE || '').trim() || null,
      tiePolicy: (env.CONTACT_QUOTE_TIE_POLICY || '').trim().toLowerCase() || null,
    },
    // When set, takes the place of skipBelow.cutoff on the rule that has one (Epicor Task to Epicor Quote, Key1).
    taskKey1Cutoff: parseNumber('TASK_KEY1_CUTOFF', (env.TASK_KEY1_CUTOFF || '').trim(), null),
    alerts: {
      slackWebhookUrl: env.ALERT_SLACK_WEBHOOK_URL || '',
      emailTo: recipients.addresses,
      emailFrom: (env.ALERT_EMAIL_FROM || '').trim(),
      resendApiKey: env.RESEND_API_KEY || '',
      resendApiBase: (env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/+$/, ''),
      minRepeatMinutes: parseNumber('ALERT_MIN_REPEAT_MINUTES', env.ALERT_MIN_REPEAT_MINUTES, 60),
    },
    ...overrides,
  };
  const { cutoverDate, tiePolicy } = settings.contactQuote || {};
  if (cutoverDate && !isDay(cutoverDate)) throw new ConfigError('CONTACT_QUOTE_CUTOVER_DATE must be a date written YYYY-MM-DD, such as 2025-01-01');
  if (tiePolicy && !TIE_POLICIES.includes(tiePolicy)) throw new ConfigError(`CONTACT_QUOTE_TIE_POLICY must be one of ${TIE_POLICIES.join(', ')}`);
  if (!/^(legacy|\d{4}-\d{2})$/.test(settings.hubspotApiVersion)) {
    throw new ConfigError('HUBSPOT_API_VERSION must be "legacy" or a date version such as 2026-09');
  }
  return settings;
}

export function isPlaceholder(value) {
  return typeof value === 'string' && value.trim().startsWith(PLACEHOLDER_PREFIX);
}

export function loadMapping(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError(`Cannot read mapping file ${file}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`Mapping file ${file} is not valid JSON: ${err.message}`);
  }
  return normalizeMapping(parsed);
}

export function normalizeMapping(input) {
  const mapping = structuredClone(input);
  mapping.objects ??= {};
  mapping.rules ??= [];
  // The HubSpot portal (account) ID. Only used to link to records from the admin page.
  mapping.portalId = mapping.portalId === undefined || mapping.portalId === null || mapping.portalId === '' ? null : String(mapping.portalId).trim();
  mapping.keyNormalization = { caseInsensitive: true, treatAsBlank: [], ...(mapping.keyNormalization || {}) };
  mapping.keyNormalization.treatAsBlank = (mapping.keyNormalization.treatAsBlank || []).map((v) => String(v).trim().toLowerCase());
  for (const obj of Object.values(mapping.objects)) {
    obj.properties ??= {};
    // HubSpot's own objects use createdate; custom objects use hs_createdate.
    obj.createdProperty ??= STANDARD_OBJECT_TYPES.test(String(obj.objectType || '')) ? 'createdate' : 'hs_createdate';
    obj.modifiedProperty ??= 'hs_lastmodifieddate';
    // Property keys that are left out of the read, instead of failing the run, when the portal does not have them.
    obj.optional = Array.isArray(obj.optional) ? obj.optional : [];
    if (obj.display && typeof obj.display === 'object') {
      const list = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
      obj.display = { ...obj.display, fromSchema: obj.display.fromSchema !== false };
      for (const role of DISPLAY_ROLES) obj.display[role] = list(obj.display[role]);
    }
  }
  for (const rule of mapping.rules) {
    rule.enabled = rule.enabled !== false;
    rule.onMultipleTargets ??= 'skip';
    rule.ifAssociatedElsewhere ??= 'add';
    rule.ifNoMatch ??= 'report';
    rule.label ??= rule.id;
    // Which reason (linkHealth.reasons) each outcome of this rule stands for.
    rule.reasons = { ...DEFAULT_RULE_REASONS, ...(rule.reasons && typeof rule.reasons === 'object' && !Array.isArray(rule.reasons) ? rule.reasons : {}) };
    if (rule.resolveMerged && typeof rule.resolveMerged === 'object' && !Array.isArray(rule.resolveMerged)) {
      rule.resolveMerged = { maxLookups: DEFAULT_MERGED_LOOKUPS, ...rule.resolveMerged };
    }
    if (rule.skipBelow && typeof rule.skipBelow === 'object' && !Array.isArray(rule.skipBelow)) {
      rule.skipBelow = { cutoff: DEFAULT_SKIP_BELOW_CUTOFF, ...rule.skipBelow };
    }
    if (rule.matcher === QUOTE_CONTACT_MATCHER) {
      rule.quoteContact = {
        customer: { from: 'customerNumber', to: 'customerNumber' },
        shipTo: { from: 'shipTo', to: 'shipToNumber' },
        contactNumber: { from: 'quoteContactNumber', to: 'contactNumber' },
        quoteDate: 'dateQuoted',
        cutoverDate: DEFAULT_CUTOVER_DATE,
        tiePolicy: DEFAULT_TIE_POLICY,
        ...(rule.quoteContact || {}),
      };
      // The three parts of the key, in the order they are shown wherever a rule's key is listed.
      rule.match = [rule.quoteContact.customer, rule.quoteContact.shipTo, rule.quoteContact.contactNumber];
    }
  }
  mapping.linkHealth = normalizeLinkHealth(mapping.linkHealth);
  const reasonMap = (given, defaults) => ({ ...defaults, ...(given && typeof given === 'object' && !Array.isArray(given) ? given : {}) });
  mapping.dealAmount = {
    enabled: false,
    header: 'quoteHeader',
    deal: 'deal',
    trigger: 'header_amount_changed',
    requireOneToOne: true,
    skipClosedDeals: true,
    requireNewLines: true,
    newLinesWindowMinutes: 120,
    backfillInFullRun: false,
    amountDependsOnRule: null,
    backlogLinkedLines: 'update_deals',
    backlogSettleMinutes: 120,
    ...(mapping.dealAmount || {}),
    guard: {
      holdZeroAmount: true,
      holdLargeChange: true,
      largeChangeThreshold: 1_000_000,
      holdPercentChange: true,
      percentChangeThreshold: 50,
      releaseDealIds: [],
      ...(mapping.dealAmount?.guard || {}),
    },
    projection: {
      enabled: true,
      lineAmount: 'amount',
      ...(mapping.dealAmount?.projection || {}),
    },
    reasons: reasonMap(mapping.dealAmount?.reasons, DEFAULT_DEAL_AMOUNT_REASONS),
  };
  mapping.dealQuoteNumber = {
    // Off unless the mapping switches it on: it writes a property on deals.
    enabled: false,
    header: 'quoteHeader',
    deal: 'deal',
    numbersOnly: true,
    ...(mapping.dealQuoteNumber || {}),
    reasons: reasonMap(mapping.dealQuoteNumber?.reasons, DEFAULT_DEAL_QUOTE_NUMBER_REASONS),
  };
  const cleanup = mapping.contactCleanup || {};
  mapping.contactCleanup = {
    // Off unless the mapping switches it on: the agreed scope is add-only.
    enabled: false,
    rule: 'contacts_to_header',
    requireNamedContactFound: true,
    removeOnlyTypeIds: null,
    ...cleanup,
    standardContacts: {
      enabled: false,
      object: 'standardContact',
      keepLinkedToNamedContact: true,
      removeOnlyTypeIds: null,
      ...(cleanup.standardContacts || {}),
    },
  };
  return mapping;
}

export function enabledRules(mapping) {
  return mapping.rules.filter((rule) => rule.enabled);
}

function checkObject(mapping, key, where, problems) {
  const obj = mapping.objects[key];
  if (!obj) {
    problems.push(`${where}: object "${key}" is not defined under objects`);
    return null;
  }
  if (!obj.objectType || isPlaceholder(obj.objectType)) {
    problems.push(`objects.${key}.objectType is not filled in`);
  }
  return obj;
}

function checkProperty(mapping, objectKey, propKey, where, problems) {
  const obj = mapping.objects[objectKey];
  if (!obj) return;
  const name = obj.properties?.[propKey];
  if (!name) {
    problems.push(`${where}: objects.${objectKey}.properties.${propKey} is not defined`);
  } else if (isPlaceholder(name)) {
    problems.push(`objects.${objectKey}.properties.${propKey} is not filled in`);
  }
}

function checkAssociation(rule, problems) {
  const a = rule.association;
  if (a === 'default') return;
  if (!a || typeof a !== 'object') {
    problems.push(`rules.${rule.id}.association must be "default" or { category, typeId }`);
    return;
  }
  if (!ASSOCIATION_CATEGORIES.has(a.category)) {
    problems.push(`rules.${rule.id}.association.category must be one of ${[...ASSOCIATION_CATEGORIES].join(', ')}`);
  }
  if (isPlaceholder(a.typeId)) {
    problems.push(`rules.${rule.id}.association.typeId is not filled in`);
  } else if (!Number.isInteger(a.typeId)) {
    problems.push(`rules.${rule.id}.association.typeId must be an integer`);
  }
}

function checkQuoteContact(mapping, rule, problems) {
  const where = `rules.${rule.id}`;
  const cfg = rule.quoteContact;
  for (const part of ['customer', 'shipTo', 'contactNumber']) {
    const pair = cfg[part];
    if (!pair || typeof pair !== 'object' || !pair.from || !pair.to) {
      problems.push(`${where}.quoteContact.${part} must be a { from, to } property pair`);
    }
  }
  if (!cfg.quoteDate) problems.push(`${where}.quoteContact.quoteDate must name the quote date under objects.${rule.from}.properties`);
  else checkProperty(mapping, rule.from, cfg.quoteDate, where, problems);
  if (!isDay(cfg.cutoverDate)) problems.push(`${where}.quoteContact.cutoverDate must be a date written YYYY-MM-DD`);
  if (!TIE_POLICIES.includes(cfg.tiePolicy)) problems.push(`${where}.quoteContact.tiePolicy must be one of ${TIE_POLICIES.join(', ')}`);
  // A quote with more than one candidate contact is held, never linked to all of them.
  if (rule.onMultipleTargets !== 'skip') problems.push(`${where}.onMultipleTargets must be "skip" for the ${QUOTE_CONTACT_MATCHER} matcher`);
  // Add-only: the matching contact is added next to the contacts a quote already has.
  if (rule.ifAssociatedElsewhere !== 'add') problems.push(`${where}.ifAssociatedElsewhere must be "add" for the ${QUOTE_CONTACT_MATCHER} matcher`);
  if (rule.ifNoMatch !== 'report') problems.push(`${where}.ifNoMatch must be "report" for the ${QUOTE_CONTACT_MATCHER} matcher`);
}

function checkDisplay(mapping, key, problems) {
  const display = mapping.objects[key]?.display;
  if (display === undefined || display === null) return;
  if (typeof display !== 'object' || Array.isArray(display)) {
    problems.push(`objects.${key}.display must be an object`);
    return;
  }
  for (const role of DISPLAY_ROLES) {
    if (!display[role].every((name) => typeof name === 'string' && name.trim() !== '' && !isPlaceholder(name))) {
      problems.push(`objects.${key}.display.${role} must be a list of HubSpot property names`);
    }
  }
}

function checkRule(mapping, rule, problems) {
  const where = `rules.${rule.id}`;
  checkObject(mapping, rule.from, where, problems);
  checkObject(mapping, rule.to, where, problems);
  if (rule.matcher !== undefined && rule.matcher !== QUOTE_CONTACT_MATCHER) {
    problems.push(`${where}.matcher must be "${QUOTE_CONTACT_MATCHER}" when it is given`);
  }
  if (!Array.isArray(rule.match) || rule.match.length === 0 || rule.match.some((pair) => !pair || typeof pair !== 'object')) {
    problems.push(`${where}.match must list at least one { from, to } property pair`);
  } else {
    for (const pair of rule.match) {
      checkProperty(mapping, rule.from, pair.from, where, problems);
      checkProperty(mapping, rule.to, pair.to, where, problems);
    }
  }
  checkDisplay(mapping, rule.from, problems);
  checkDisplay(mapping, rule.to, problems);
  checkAssociation(rule, problems);
  if (!MULTI_TARGET_MODES.has(rule.onMultipleTargets)) {
    problems.push(`${where}.onMultipleTargets must be one of ${[...MULTI_TARGET_MODES].join(', ')}`);
  }
  if (!['add', 'skip'].includes(rule.ifAssociatedElsewhere)) {
    problems.push(`${where}.ifAssociatedElsewhere must be "add" or "skip"`);
  }
  if (!['report', 'ignore_if_associated'].includes(rule.ifNoMatch)) {
    problems.push(`${where}.ifNoMatch must be "report" or "ignore_if_associated"`);
  }
  if (rule.skipBelow !== undefined && rule.skipBelow !== null) {
    const skip = rule.skipBelow;
    if (typeof skip !== 'object' || Array.isArray(skip) || !skip.property) {
      problems.push(`${where}.skipBelow must be { property, cutoff }, where property is named under objects.${rule.from}.properties`);
    } else {
      checkProperty(mapping, rule.from, skip.property, `${where}.skipBelow`, problems);
      if (typeof skip.cutoff !== 'number' || !Number.isFinite(skip.cutoff) || skip.cutoff < 0) problems.push(`${where}.skipBelow.cutoff must be a number, 0 or more`);
    }
    if (rule.matcher !== undefined) problems.push(`${where}.skipBelow cannot be used together with a matcher`);
  }
  if (rule.listQuoteNumber !== undefined && typeof rule.listQuoteNumber !== 'boolean') {
    problems.push(`${where}.listQuoteNumber must be true or false`);
  } else if (rule.listQuoteNumber) {
    checkProperty(mapping, rule.from, 'quoteNumber', `${where}.listQuoteNumber`, problems);
  }
  if (rule.matcher === QUOTE_CONTACT_MATCHER) checkQuoteContact(mapping, rule, problems);
  if (rule.resolveMerged !== undefined && rule.resolveMerged !== null && rule.resolveMerged !== false) {
    const merged = rule.resolveMerged;
    if (typeof merged !== 'object' || Array.isArray(merged) || !merged.property) {
      problems.push(`${where}.resolveMerged must be { property }, where property is named under objects.${rule.to}.properties and holds the IDs of the records merged into a record`);
    } else {
      checkProperty(mapping, rule.to, merged.property, `${where}.resolveMerged`, problems);
      if (!Number.isInteger(merged.maxLookups) || merged.maxLookups < 0) problems.push(`${where}.resolveMerged.maxLookups must be a whole number, 0 or more`);
    }
    if (!matchesRecordId(mapping, rule)) problems.push(`${where}.resolveMerged needs a rule that matches one property onto the record ID (hs_object_id) of the ${rule.to} records`);
  }
  checkReasonMap(mapping, rule.reasons, `${where}.reasons`, RULE_REASON_KEYS, problems);
}

/** True for a rule whose one match key is the HubSpot record ID of the target (a quote's hubspot_deal_id onto the deal). */
export function matchesRecordId(mapping, rule) {
  if (rule?.matcher || !Array.isArray(rule?.match) || rule.match.length !== 1) return false;
  return mapping.objects[rule.to]?.properties?.[rule.match[0]?.to] === 'hs_object_id';
}

/**
 * The property that lists the IDs merged into a target record, for a rule
 * that follows merges (rule option resolveMerged): { property, maxLookups }.
 * Null for a rule without the option.
 */
export function mergedPolicy(mapping, rule) {
  const cfg = rule?.resolveMerged;
  if (!cfg || typeof cfg !== 'object' || !matchesRecordId(mapping, rule)) return null;
  const property = mapping.objects[rule.to]?.properties?.[cfg.property];
  if (!property || isPlaceholder(property)) return null;
  return { property, maxLookups: Number.isInteger(cfg.maxLookups) ? cfg.maxLookups : DEFAULT_MERGED_LOOKUPS };
}

function checkReasonMap(mapping, map, where, keys, problems) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    problems.push(`${where} must be an object of reason codes`);
    return;
  }
  for (const [key, code] of Object.entries(map)) {
    if (key === 'notes') continue;
    if (keys && !keys.includes(key)) problems.push(`${where}.${key} is not an outcome this rule can report; use one of ${keys.join(', ')}`);
    else if (typeof code !== 'string' || !mapping.linkHealth.reasons[code] || typeof mapping.linkHealth.reasons[code] !== 'object') {
      problems.push(`${where}.${key} names the reason "${code}", which is not defined under linkHealth.reasons`);
    }
  }
}

function checkLinkHealth(mapping, problems) {
  const cfg = mapping.linkHealth;
  for (const [name, bucket] of Object.entries(cfg.buckets)) {
    if (!BUCKETS.includes(name)) problems.push(`linkHealth.buckets.${name} is not a bucket; the buckets are ${BUCKETS.join(', ')}`);
    else if (!bucket || typeof bucket !== 'object' || typeof bucket.label !== 'string' || bucket.label.trim() === '' || typeof bucket.owner !== 'string') {
      problems.push(`linkHealth.buckets.${name} must be { label, owner }`);
    }
  }
  for (const [code, reason] of Object.entries(cfg.reasons)) {
    if (code === 'notes') continue;
    const where = `linkHealth.reasons.${code}`;
    if (!/^[a-z][a-z0-9_]*$/.test(code)) problems.push(`${where}: a reason code is written in lower case with underscores`);
    if (!reason || typeof reason !== 'object' || Array.isArray(reason)) {
      problems.push(`${where} must be { bucket, title, action }`);
      continue;
    }
    if (!BUCKETS.includes(reason.bucket)) problems.push(`${where}.bucket must be one of ${BUCKETS.join(', ')}`);
    if (typeof reason.title !== 'string' || reason.title.trim() === '') problems.push(`${where}.title must say what the reason is`);
    if (typeof reason.action !== 'string' || reason.action.trim() === '') problems.push(`${where}.action must say what to do`);
    if (reason.owner !== undefined && typeof reason.owner !== 'string') problems.push(`${where}.owner must be text`);
  }
  if (cfg.reasons[LINKED]?.bucket !== 'healthy') problems.push(`linkHealth.reasons.${LINKED}.bucket must be healthy: a linked record is healthy`);
  for (const [objectKey, columns] of Object.entries(cfg.columns)) {
    if (objectKey === 'notes') continue;
    if (!mapping.objects[objectKey]) {
      problems.push(`linkHealth.columns: object "${objectKey}" is not defined under objects`);
      continue;
    }
    if (!Array.isArray(columns) || columns.some((c) => !c || typeof c !== 'object' || !c.property)) {
      problems.push(`linkHealth.columns.${objectKey} must be a list of { property, label }`);
      continue;
    }
    for (const column of columns) checkProperty(mapping, objectKey, column.property, `linkHealth.columns.${objectKey}`, problems);
  }
  for (const [key, obj] of Object.entries(mapping.objects)) {
    for (const propKey of obj.optional) {
      if (typeof propKey !== 'string' || !obj.properties[propKey]) problems.push(`objects.${key}.optional: "${propKey}" is not defined under objects.${key}.properties`);
    }
  }
}

/**
 * The records a rule leaves out without evaluating them (rule option
 * skipBelow): { property, cutoff }, where property is the HubSpot property
 * name on the rule's source records. A record is skipped when that property
 * holds a plain number below the cutoff. The cutoff is the environment
 * variable TASK_KEY1_CUTOFF when it is set, otherwise the rule in the mapping
 * file. Null for a rule without the option.
 */
export function skipBelowPolicy(mapping, rule, settings) {
  const cfg = rule?.skipBelow;
  if (!cfg || typeof cfg !== 'object') return null;
  const property = mapping.objects[rule.from]?.properties?.[cfg.property];
  if (!property || isPlaceholder(property)) return null;
  const fromEnv = settings?.taskKey1Cutoff;
  return { property, cutoff: fromEnv === null || fromEnv === undefined ? cfg.cutoff : fromEnv };
}

/**
 * The HubSpot property that holds the quote number on a rule's source
 * records, when the rule lists it with every record it could not link (rule
 * option listQuoteNumber). Null otherwise.
 */
export function listedQuoteNumberProperty(mapping, rule) {
  if (!rule?.listQuoteNumber || rule.matcher) return null;
  const name = mapping.objects[rule.from]?.properties?.quoteNumber;
  return name && !isPlaceholder(name) ? name : null;
}

/**
 * The cutover date and the tie policy a quote-to-contact rule runs with: the
 * environment variable when it is set, otherwise the rule in the mapping file.
 */
export function quoteContactPolicy(rule, settings) {
  const cfg = rule?.quoteContact || {};
  const env = settings?.contactQuote || {};
  return {
    cutoverDate: env.cutoverDate || cfg.cutoverDate || DEFAULT_CUTOVER_DATE,
    tiePolicy: env.tiePolicy || cfg.tiePolicy || DEFAULT_TIE_POLICY,
  };
}

/**
 * Returns the list of problems that stop the mapping from being used.
 * Only the parts that are switched on are checked, so Item B2 or B3 can stay
 * disabled (with their placeholders unfilled) while Item B1 runs.
 */
export function mappingProblems(mapping, { forCleanup = false } = {}) {
  const problems = [];
  const ids = new Set();
  for (const rule of mapping.rules) {
    if (!rule.id) problems.push('every rule needs an id');
    if (ids.has(rule.id)) problems.push(`rule id "${rule.id}" is used more than once`);
    if (rule.id === RESERVED_RULE_ID) problems.push(`rule id "${RESERVED_RULE_ID}" is kept for the deal quote number list; give the rule another id`);
    ids.add(rule.id);
  }
  if (mapping.portalId !== null && !/^\d{1,15}$/.test(mapping.portalId)) problems.push('portalId must be the HubSpot portal (account) ID: digits only');
  const active = enabledRules(mapping);
  if (active.length === 0 && !forCleanup) problems.push('no rules are enabled');
  for (const rule of active) checkRule(mapping, rule, problems);
  checkLinkHealth(mapping, problems);
  if (active.some((rule) => rule.match?.some((pair) => (mapping.objects[rule.from]?.optional || []).includes(pair.from) || (mapping.objects[rule.to]?.optional || []).includes(pair.to)))) {
    problems.push('a property a rule matches on cannot be listed as optional');
  }


  const deal = mapping.dealAmount;
  if (deal.enabled) {
    checkObject(mapping, deal.header, 'dealAmount', problems);
    checkObject(mapping, deal.deal, 'dealAmount', problems);
    checkProperty(mapping, deal.header, 'amount', 'dealAmount', problems);
    checkProperty(mapping, deal.deal, 'amount', 'dealAmount', problems);
    if (deal.skipClosedDeals) checkProperty(mapping, deal.deal, 'isClosed', 'dealAmount', problems);
    for (const flag of ['requireOneToOne', 'skipClosedDeals', 'requireNewLines', 'backfillInFullRun']) {
      if (typeof deal[flag] !== 'boolean') problems.push(`dealAmount.${flag} must be true or false`);
    }
    if (!DEAL_TRIGGERS.has(deal.trigger)) {
      problems.push(`dealAmount.trigger must be one of ${[...DEAL_TRIGGERS].join(', ')}`);
    }
    if (!BACKLOG_MODES.has(deal.backlogLinkedLines)) {
      problems.push(`dealAmount.backlogLinkedLines must be one of ${[...BACKLOG_MODES].join(', ')}`);
    }
    checkReasonMap(mapping, deal.reasons, 'dealAmount.reasons', ['held', 'released'], problems);
    if (!Number.isFinite(deal.backlogSettleMinutes) || deal.backlogSettleMinutes < 0) {
      problems.push('dealAmount.backlogSettleMinutes must be a number of minutes, 0 or more');
    }
    const dep = deal.amountDependsOnRule ? mapping.rules.find((r) => r.id === deal.amountDependsOnRule) : null;
    if (deal.amountDependsOnRule) {
      if (!dep) problems.push(`dealAmount.amountDependsOnRule "${deal.amountDependsOnRule}" does not match any rule id`);
      else if (dep.to !== deal.header) problems.push('dealAmount.amountDependsOnRule must be a rule that associates records to the quote header');
    }
    if (deal.requireNewLines === true) {
      if (!deal.amountDependsOnRule) problems.push('dealAmount.requireNewLines needs dealAmount.amountDependsOnRule, the rule that associates lines to the quote header');
      else if (dep && !dep.enabled) problems.push(`dealAmount.requireNewLines needs the rule "${deal.amountDependsOnRule}" to be enabled`);
    }
    if (!Number.isFinite(deal.newLinesWindowMinutes) || deal.newLinesWindowMinutes < 0) {
      problems.push('dealAmount.newLinesWindowMinutes must be a number of minutes, 0 or more');
    }
    const guard = deal.guard;
    for (const flag of ['holdZeroAmount', 'holdLargeChange', 'holdPercentChange']) {
      if (typeof guard[flag] !== 'boolean') problems.push(`dealAmount.guard.${flag} must be true or false`);
    }
    if (typeof guard.largeChangeThreshold !== 'number' || !Number.isFinite(guard.largeChangeThreshold) || guard.largeChangeThreshold <= 0) {
      problems.push('dealAmount.guard.largeChangeThreshold must be a number above 0');
    }
    if (typeof guard.percentChangeThreshold !== 'number' || !Number.isFinite(guard.percentChangeThreshold) || guard.percentChangeThreshold <= 0) {
      problems.push('dealAmount.guard.percentChangeThreshold must be a percentage above 0');
    }
    if (!Array.isArray(guard.releaseDealIds) || !guard.releaseDealIds.every((id) => /^\d+$/.test(String(id)))) {
      problems.push('dealAmount.guard.releaseDealIds must be a list of deal record IDs');
    }
    const projection = deal.projection;
    if (typeof projection.enabled !== 'boolean') problems.push('dealAmount.projection.enabled must be true or false');
    if (projection.enabled === true && dep?.enabled) {
      checkProperty(mapping, dep.from, projection.lineAmount, 'dealAmount.projection', problems);
    }
  }

  const quoteNumber = mapping.dealQuoteNumber;
  if (typeof quoteNumber.enabled !== 'boolean') problems.push('dealQuoteNumber.enabled must be true or false');
  if (quoteNumber.enabled === true) {
    checkObject(mapping, quoteNumber.header, 'dealQuoteNumber', problems);
    checkObject(mapping, quoteNumber.deal, 'dealQuoteNumber', problems);
    checkProperty(mapping, quoteNumber.header, 'quoteNumber', 'dealQuoteNumber', problems);
    checkProperty(mapping, quoteNumber.deal, 'quoteNumber', 'dealQuoteNumber', problems);
    if (typeof quoteNumber.numbersOnly !== 'boolean') problems.push('dealQuoteNumber.numbersOnly must be true or false');
    checkReasonMap(mapping, quoteNumber.reasons, 'dealQuoteNumber.reasons', ['multiple_quotes', 'different_value', 'not_a_number'], problems);
  }

  if (forCleanup) {
    const cleanup = mapping.contactCleanup;
    if (typeof cleanup.enabled !== 'boolean') problems.push('contactCleanup.enabled must be true or false');
    const rule = mapping.rules.find((r) => r.id === cleanup.rule);
    if (!rule) {
      problems.push(`contactCleanup.rule "${cleanup.rule}" does not match any rule id`);
    } else if (!rule.enabled) {
      checkRule(mapping, rule, problems);
    }
    const typeIdList = (only) => only === null || (Array.isArray(only) && only.length > 0 && only.every(Number.isInteger));
    if (!typeIdList(cleanup.removeOnlyTypeIds)) {
      problems.push('contactCleanup.removeOnlyTypeIds must be null or a non-empty list of integer type IDs');
    }
    const standard = cleanup.standardContacts;
    if (typeof standard.enabled !== 'boolean') {
      problems.push('contactCleanup.standardContacts.enabled must be true or false');
    } else if (standard.enabled) {
      checkObject(mapping, standard.object, 'contactCleanup.standardContacts', problems);
      const sameObject = rule && (standard.object === rule.to
        || (mapping.objects[standard.object] && mapping.objects[standard.object].objectType === mapping.objects[rule.to]?.objectType));
      if (sameObject) {
        problems.push('contactCleanup.standardContacts.object must be the standard Contact object, not the object the contact rule associates');
      }
      if (typeof standard.keepLinkedToNamedContact !== 'boolean') {
        problems.push('contactCleanup.standardContacts.keepLinkedToNamedContact must be true or false');
      }
      if (!typeIdList(standard.removeOnlyTypeIds)) {
        problems.push('contactCleanup.standardContacts.removeOnlyTypeIds must be null or a non-empty list of integer type IDs');
      }
    }
  }
  return [...new Set(problems)];
}

export function assertValidMapping(mapping, options) {
  const problems = mappingProblems(mapping, options);
  if (problems.length) {
    throw new ConfigError('The mapping file is not ready to use:', problems);
  }
}

/** HubSpot property names to request for an object: every mapped property that has been filled in. */
export function propertiesFor(mapping, objectKey) {
  const obj = mapping.objects[objectKey];
  const names = Object.values(obj?.properties || {}).filter((name) => name && !isPlaceholder(name));
  return [...new Set(names)];
}

export function propertyName(mapping, objectKey, propKey) {
  return mapping.objects[objectKey].properties[propKey];
}

export function objectType(mapping, objectKey) {
  return mapping.objects[objectKey].objectType;
}
