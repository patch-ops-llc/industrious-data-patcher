import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUCKETS, DEFAULT_RULE_REASONS, LINKED, normalizeLinkHealth, RULE_REASON_KEYS } from './linkReasons.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PLACEHOLDER_PREFIX = 'REPLACE_ME';
const ASSOCIATION_CATEGORIES = new Set(['HUBSPOT_DEFINED', 'USER_DEFINED', 'INTEGRATOR_DEFINED']);
const MULTI_TARGET_MODES = new Set(['skip', 'associate_all']);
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
// The names the lists of the other steps are kept under in review_items (src/lists.js).
export const PARTS_DEAL_LIST = 'parts_deal';
export const LINE_CONFIDENCE_LIST = 'line_confidence';
export const QUOTE_CONFIDENCE_LIST = 'quote_confidence';
export const DEAL_AMOUNT_LIST = 'deal_amount';
export const RESERVED_RULE_IDS = [RESERVED_RULE_ID, PARTS_DEAL_LIST, LINE_CONFIDENCE_LIST, QUOTE_CONFIDENCE_LIST, DEAL_AMOUNT_LIST];
// A step that writes more than associations has a mode of its own. "report" lists what it would do and writes
// nothing, whatever DRY_RUN says; "apply" lets a live run write; "off" switches the step off.
export const RULE_MODES = ['off', 'report', 'apply'];
export const DEFAULT_RULE_MODE = 'report';
export const DEFAULT_GRACE_HOURS = 24;
export const PARTS_DEAL_CLASSES = ['parts_flag', 'parts_line', 'neither'];
const DISPLAY_ROLES = ['name', 'firstName', 'lastName', 'email'];
// Merged records: how many IDs that match no staged record a run looks up in HubSpot (rule option resolveMerged).
export const DEFAULT_MERGED_LOOKUPS = 2000;
// What the deal amount and deal quote number steps call the reason a deal is held (linkHealth.reasons).
const DEFAULT_DEAL_AMOUNT_REASONS = {
  proposed: 'deal_amount_differs',
  pending: 'deal_amount_pending',
  multiple_quotes: 'deal_amount_multiple_quotes',
  multiple_deals: 'deal_amount_multiple_deals',
  quote_amount_zero: 'deal_amount_quote_zero',
  failed: 'deal_amount_failed',
};
const DEFAULT_ORPHAN_REASONS = {
  proposed: 'orphan_archive_proposed',
  in_grace: 'orphan_in_grace',
  pending: 'orphan_archive_pending',
  failed: 'orphan_archive_failed',
  // The flag that takes the place of archiving: the record carries it, gets it on a coming live run, could not get it, or must not get it.
  flagged: 'orphan_waiting_for_header',
  flag_pending: 'orphan_flag_pending',
  flag_failed: 'orphan_flag_failed',
  flag_held: 'orphan_flag_held',
};
// How a property the service owns is created in HubSpot: a single checkbox, Yes or No.
export const OWNED_PROPERTY_SHAPE = {
  type: 'enumeration',
  fieldType: 'booleancheckbox',
  options: [{ label: 'Yes', value: 'true', displayOrder: 0, hidden: false }, { label: 'No', value: 'false', displayOrder: 1, hidden: false }],
};
const DEFAULT_PARTS_DEAL_REASONS = {
  proposed: 'parts_deal_proposed',
  in_grace: 'parts_deal_in_grace',
  not_backlog: 'quote_without_deal',
  pending: 'parts_deal_pending',
  created: 'parts_deal_created',
  exists: 'parts_deal_exists',
  not_selected: 'quote_without_deal',
  skipped: 'parts_deal_skipped',
  failed: 'parts_deal_failed',
};
const DEFAULT_CONFIDENCE_REASONS = {
  differs: 'line_confidence_differs',
  line_blank: 'line_confidence_blank',
  deal_blank: 'deal_confidence_blank',
  deals_disagree: 'deal_confidences_disagree',
  quote_differs: 'quote_confidence_differs',
  quote_blank: 'quote_confidence_blank',
};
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

function parseMode(name, value) {
  const mode = String(value ?? '').trim().toLowerCase();
  if (mode === '') return null;
  if (!RULE_MODES.includes(mode)) throw new ConfigError(`${name} must be one of ${RULE_MODES.join(', ')}`);
  return mode;
}

/** A list of HubSpot record IDs (commas, semicolons, spaces or new lines). Null when nothing is listed. */
function parseIdList(name, value) {
  const parts = String(value ?? '').split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const bad = parts.find((part) => !/^\d{1,20}$/.test(part));
  if (bad !== undefined) throw new ConfigError(`${name} must be a list of HubSpot record IDs (digits only), separated by commas; "${bad.slice(0, 40)}" is not one`);
  return [...new Set(parts)];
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
    // The mode of each step that archives, creates or changes records. When set, it takes the place of the mode
    // in the mapping file. Without either, a step only reports.
    ruleModes: {
      orphanLines: parseMode('ORPHAN_LINE_ARCHIVE_MODE', env.ORPHAN_LINE_ARCHIVE_MODE),
      orphanTasks: parseMode('ORPHAN_TASK_ARCHIVE_MODE', env.ORPHAN_TASK_ARCHIVE_MODE),
      partsDeal: parseMode('PARTS_DEAL_MODE', env.PARTS_DEAL_MODE),
      dealAmount: parseMode('DEAL_AMOUNT_MODE', env.DEAL_AMOUNT_MODE),
    },
    // A sample: when one is set, the step in mode "apply" writes only the records listed, and reports the others as
    // in report mode. Without it every record is in scope. Used to switch a step on for a few records first.
    onlyIds: {
      orphanLines: parseIdList('ORPHAN_LINE_ARCHIVE_ONLY_IDS', env.ORPHAN_LINE_ARCHIVE_ONLY_IDS),
      orphanTasks: parseIdList('ORPHAN_TASK_ARCHIVE_ONLY_IDS', env.ORPHAN_TASK_ARCHIVE_ONLY_IDS),
      dealAmount: parseIdList('DEAL_AMOUNT_ONLY_DEAL_IDS', env.DEAL_AMOUNT_ONLY_DEAL_IDS),
      // Parts deals are named by the Epicor Quote a deal is created for.
      partsDeal: parseIdList('PARTS_DEAL_ONLY_QUOTE_IDS', env.PARTS_DEAL_ONLY_QUOTE_IDS),
    },
    // Hours a record must have existed before it is archived, or a deal is created for it.
    graceHours: {
      orphanArchive: parseNumber('ORPHAN_ARCHIVE_GRACE_HOURS', (env.ORPHAN_ARCHIVE_GRACE_HOURS || '').trim(), null),
      partsDeal: parseNumber('PARTS_DEAL_GRACE_HOURS', (env.PARTS_DEAL_GRACE_HOURS || '').trim(), null),
    },
    // Parts deals are a pass over the backlog: only quotes created before this day ever get one.
    partsDealBacklogBefore: (env.PARTS_DEAL_BACKLOG_BEFORE || '').trim() || null,
    partsDealPipeline: (env.PARTS_DEAL_PIPELINE || '').trim() || null,
    partsDealStage: (env.PARTS_DEAL_STAGE || '').trim() || null,
    partsDealCreateFor: (env.PARTS_DEAL_CREATE_FOR || '').trim() ? env.PARTS_DEAL_CREATE_FOR.split(/[\s,;]+/).map((v) => v.trim().toLowerCase()).filter(Boolean) : null,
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
  if (settings.partsDealBacklogBefore && !isDay(settings.partsDealBacklogBefore)) throw new ConfigError('PARTS_DEAL_BACKLOG_BEFORE must be a date written YYYY-MM-DD, such as 2026-12-15');
  const unknownClass = (settings.partsDealCreateFor || []).find((name) => !PARTS_DEAL_CLASSES.includes(name));
  if (unknownClass) throw new ConfigError(`PARTS_DEAL_CREATE_FOR lists "${unknownClass}"; use any of ${PARTS_DEAL_CLASSES.join(', ')}`);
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
  const section = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
  // Deal amount true-up: the deal amount follows the quote amount. Its old options (trigger, guard, requireNewLines
  // and the like) are no longer read.
  const amountCfg = section(mapping.dealAmount);
  mapping.dealAmount = {
    item: amountCfg.item ?? 'B3',
    enabled: amountCfg.enabled === true,
    mode: amountCfg.mode ?? DEFAULT_RULE_MODE,
    header: amountCfg.header ?? 'quoteHeader',
    deal: amountCfg.deal ?? 'deal',
    maxPerRun: amountCfg.maxPerRun ?? null,
    reasons: reasonMap(amountCfg.reasons, DEFAULT_DEAL_AMOUNT_REASONS),
    ...(amountCfg.notes ? { notes: amountCfg.notes } : {}),
  };
  // Properties the service creates in HubSpot and that nothing else writes: [{ object, name, label, groupName, description }].
  mapping.ownedProperties = Array.isArray(mapping.ownedProperties) ? mapping.ownedProperties : [];
  const orphanCfg = section(mapping.orphanArchive);
  // flagProperty: the property a record past the grace period is flagged with instead of being archived (null: no flag).
  // neverFlagWhenKnown: the flag is neither set nor cleared on a record that carries one of these.
  // restoreHoldWhenKnown: an archived record that carried one of these HubSpot properties is not created again.
  const orphanTarget = (given, defaults) => ({ mode: DEFAULT_RULE_MODE, archiveWhen: null, keyProperty: null, flagProperty: null, neverFlagWhenKnown: [], restoreHoldWhenKnown: [], ...defaults, ...section(given) });
  mapping.orphanArchive = {
    // Off unless the mapping switches it on: it archives records.
    enabled: false,
    graceHours: DEFAULT_GRACE_HOURS,
    maxPerRun: 5000,
    ...orphanCfg,
    lines: orphanTarget(orphanCfg.lines, { rule: 'lines_to_header' }),
    tasks: orphanTarget(orphanCfg.tasks, { rule: 'tasks_to_header' }),
    // Records the service archived that Jitterbit did not send again are created again, flagged. Off unless the mapping says so.
    restore: { enabled: false, afterMinutes: 60, maxPerRun: 50, ...section(orphanCfg.restore) },
    reasons: reasonMap(orphanCfg.reasons, DEFAULT_ORPHAN_REASONS),
  };
  const partsCfg = section(mapping.partsDeal);
  mapping.partsDeal = {
    // Off unless the mapping switches it on: it creates deals.
    enabled: false,
    mode: DEFAULT_RULE_MODE,
    graceHours: DEFAULT_GRACE_HOURS,
    maxPerRun: 500,
    header: 'quoteHeader',
    deal: 'deal',
    line: 'quoteLine',
    forReasons: ['quote_without_deal'],
    // Backlog only: a quote created on or after this day never gets a deal from the service. Required when enabled.
    backlogCreatedBefore: null,
    createFor: [...PARTS_DEAL_CLASSES],
    // The workflows of the portal a created deal would set off; only shown in reports.
    sideEffects: [],
    numbersOnly: true,
    partsFlag: { property: 'partsInquiry', values: ['true'] },
    partsLine: { property: 'partsInquiry', values: ['true'] },
    ...partsCfg,
    dealProperties: { pipeline: null, dealstage: null, stages: [], closeDateDays: 60, nameFrom: 'name', amountFrom: 'amount', ownerFrom: 'owner', static: {}, ...section(partsCfg.dealProperties) },
    // A hold keeps the step in report mode whatever PARTS_DEAL_MODE says, with the reason shown in every report.
    hold: { active: false, reason: '', findings: [], ...section(partsCfg.hold) },
    // The mark every created deal carries, and the workflows that must leave marked deals out before any deal is created.
    marker: partsCfg.marker && typeof partsCfg.marker === 'object' && !Array.isArray(partsCfg.marker)
      ? { property: null, value: 'true', dealObjectTypeId: '0-3', exclusions: [], ...partsCfg.marker }
      : null,
    associations: { quote: null, company: null, contact: null, ...section(partsCfg.associations) },
    reasons: reasonMap(partsCfg.reasons, DEFAULT_PARTS_DEAL_REASONS),
  };
  const confidenceCfg = section(mapping.confidenceCheck);
  mapping.confidenceCheck = {
    enabled: false,
    line: 'quoteLine',
    header: 'quoteHeader',
    deal: 'deal',
    // Each value is multiplied by its scale before it is compared, so all are percentages.
    lineProperty: 'confidence',
    lineScale: 1,
    quoteProperty: null,
    quoteScale: 100,
    dealProperty: 'confidence',
    dealScale: 1,
    dealFallbackProperty: null,
    dealFallbackScale: 1,
    ...confidenceCfg,
    reasons: reasonMap(confidenceCfg.reasons, DEFAULT_CONFIDENCE_REASONS),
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
  if (rule.linkedWithoutKey !== undefined && rule.linkedWithoutKey !== null) {
    const other = rule.linkedWithoutKey;
    if (typeof other !== 'object' || Array.isArray(other) || !other.from || !other.to) {
      problems.push(`${where}.linkedWithoutKey must be { from, to }, where from is named under objects.${rule.from}.properties and to under objects.${rule.to}.properties`);
    } else {
      checkProperty(mapping, rule.from, other.from, `${where}.linkedWithoutKey`, problems);
      checkProperty(mapping, rule.to, other.to, `${where}.linkedWithoutKey`, problems);
    }
    if (rule.matcher !== undefined) problems.push(`${where}.linkedWithoutKey cannot be used together with a matcher`);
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
 * The second key of a rule (rule option linkedWithoutKey): { from, to }, the
 * HubSpot property names on the rule's source and target records. A source
 * record whose match key is blank counts as linked when it is already
 * associated with a target record whose "to" value equals its "from" value
 * (an Epicor Task with no quote number that is on the quote its Key1 names).
 * The second key is never used to create an association. Null for a rule
 * without the option.
 */
export function linkedWithoutKeyPolicy(mapping, rule) {
  const cfg = rule?.linkedWithoutKey;
  if (!cfg || typeof cfg !== 'object' || rule.matcher) return null;
  const from = mapping.objects[rule.from]?.properties?.[cfg.from];
  const to = mapping.objects[rule.to]?.properties?.[cfg.to];
  if (!from || !to || isPlaceholder(from) || isPlaceholder(to)) return null;
  return { from, to };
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

/** The mode a step runs in: the environment variable when it is set, otherwise the mapping, otherwise report only. */
export function ruleMode(configured, fromEnv = null) {
  const mode = fromEnv || configured || DEFAULT_RULE_MODE;
  return RULE_MODES.includes(mode) ? mode : DEFAULT_RULE_MODE;
}

/**
 * Orphan archive as a run reads it: { graceHours, maxPerRun, reasons, targets }.
 * A target is one kind of record: { id ('lines' or 'tasks'), mode, rule,
 * objectKey, archiveWhen ({ property, values } as HubSpot names, or null),
 * keyProperty (HubSpot name or null) }. Targets that are off are left out.
 */
export function orphanArchivePolicy(mapping, settings = null) {
  const cfg = mapping.orphanArchive;
  if (!cfg?.enabled) return null;
  const envModes = { lines: settings?.ruleModes?.orphanLines, tasks: settings?.ruleModes?.orphanTasks };
  const targets = [];
  for (const id of ['lines', 'tasks']) {
    const target = cfg[id];
    const mode = ruleMode(target.mode, envModes[id]);
    const rule = mapping.rules.find((r) => r.id === target.rule && r.enabled);
    if (mode === 'off' || !rule) continue;
    const name = (key) => {
      const value = key ? mapping.objects[rule.from]?.properties?.[key] : null;
      return value && !isPlaceholder(value) ? value : null;
    };
    const when = target.archiveWhen && name(target.archiveWhen.property)
      ? { property: name(target.archiveWhen.property), values: target.archiveWhen.values.map((v) => String(v).trim().toLowerCase()), includeBlank: target.archiveWhen.includeBlank === true }
      : null;
    // The flag that takes the place of archiving. A target in mode "apply" archives and does not flag.
    const flagName = name(target.flagProperty);
    const owned = flagName ? mapping.ownedProperties.find((p) => p.object === rule.from && p.name === flagName) : null;
    const flag = flagName
      ? { property: flagName, label: owned?.label ?? flagName, neverWhenKnown: (Array.isArray(target.neverFlagWhenKnown) ? target.neverFlagWhenKnown : []).map(name).filter(Boolean) }
      : null;
    const restoreHold = (Array.isArray(target.restoreHoldWhenKnown) ? target.restoreHoldWhenKnown : []).map(String);
    // A target that names a flag the mapping cannot resolve archives nothing rather than everything.
    targets.push({ id, mode, rule, objectKey: rule.from, archiveWhen: when, flagMissing: Boolean(target.archiveWhen) && !when, keyProperty: name(target.keyProperty), flag, restoreHoldWhenKnown: restoreHold, only: sampleIds(settings, id === 'lines' ? 'orphanLines' : 'orphanTasks') });
  }
  const restore = cfg.restore?.enabled === true ? { afterMinutes: Number(cfg.restore.afterMinutes) || 0, maxPerRun: cfg.restore.maxPerRun ?? null } : null;
  return { graceHours: settings?.graceHours?.orphanArchive ?? cfg.graceHours, maxPerRun: cfg.maxPerRun ?? null, reasons: cfg.reasons, restore, targets };
}

/** Parts deals as a run reads them: the mode, grace period and classes in force. Null when the step is off. */
export function partsDealPolicy(mapping, settings = null) {
  const cfg = mapping.partsDeal;
  if (!cfg?.enabled) return null;
  const asked = ruleMode(cfg.mode, settings?.ruleModes?.partsDeal);
  if (asked === 'off') return null;
  const day = settings?.partsDealBacklogBefore || cfg.backlogCreatedBefore;
  const pipeline = settings?.partsDealPipeline || cfg.dealProperties.pipeline;
  // One stage for every deal (PARTS_DEAL_STAGE, or dealProperties.dealstage) takes the place of the stage rules.
  const dealstage = settings?.partsDealStage || cfg.dealProperties.dealstage;
  const stages = dealstage
    ? [{ id: 'single', label: null, dealstage: String(dealstage), when: null, static: {}, closeDateFrom: [] }]
    : (Array.isArray(cfg.dealProperties.stages) ? cfg.dealProperties.stages : []).map((entry) => ({
      id: String(entry.id),
      label: entry.label ?? null,
      dealstage: String(entry.dealstage),
      when: entry.when ?? null,
      static: entry.static && typeof entry.static === 'object' ? entry.static : {},
      closeDateFrom: Array.isArray(entry.closeDateFrom) ? entry.closeDateFrom : [],
    }));
  // Where a created deal goes is a choice the configuration makes. Until it is made, the step only reports.
  const undecided = !pipeline || stages.length === 0;
  // A hold in the mapping (partsDeal.hold) keeps the step from creating anything, whatever the mode asked for.
  const held = cfg.hold?.active === true;
  return {
    mode: asked === 'apply' && (undecided || held) ? 'report' : asked,
    asked,
    undecided,
    held,
    hold: held ? { reason: String(cfg.hold.reason ?? ''), findings: Array.isArray(cfg.hold.findings) ? cfg.hold.findings.map(String) : [] } : null,
    // marker: what every created deal is marked with, and the workflows that must leave marked deals out. Without all of
    // them in place nothing is created, whatever the mode (see workflowGuard.js).
    marker: cfg.marker?.property
      ? {
        property: String(cfg.marker.property),
        value: String(cfg.marker.value ?? 'true'),
        label: mapping.ownedProperties.find((p) => p.object === cfg.deal && p.name === cfg.marker.property)?.label ?? String(cfg.marker.property),
        dealObjectTypeId: String(cfg.marker.dealObjectTypeId ?? '0-3'),
        exclusions: (Array.isArray(cfg.marker.exclusions) ? cfg.marker.exclusions : []).map((w) => ({ workflow: String(w.workflow), name: String(w.name ?? ''), why: String(w.why ?? '') })),
      }
      : null,
    // A sample (PARTS_DEAL_ONLY_QUOTE_IDS): in mode "apply" only the quotes it names get a deal.
    only: sampleIds(settings, 'partsDeal'),
    graceHours: settings?.graceHours?.partsDeal ?? cfg.graceHours,
    maxPerRun: cfg.maxPerRun ?? null,
    createFor: settings?.partsDealCreateFor || cfg.createFor,
    // The start of that day, UTC. Without a usable day nothing counts as backlog.
    backlogBefore: isDay(day) ? day : null,
    pipeline: pipeline || null,
    dealstage: dealstage || null,
    stages,
  };
}

/** True when a quote's values fit the condition of a parts deal stage rule: { property, values } or { property, startsWith }. */
export function stageRuleFits(when, valueOf) {
  if (!when) return true;
  const value = String(valueOf(when.property) ?? '').trim().toLowerCase();
  if (value === '') return false;
  const list = (items) => (Array.isArray(items) ? items : []).map((item) => String(item).trim().toLowerCase()).filter((item) => item !== '');
  return list(when.values).includes(value) || list(when.startsWith).some((prefix) => value.startsWith(prefix));
}

/** The mode of the deal amount true-up, or null when it is off. */
/** The record IDs a step is narrowed to (settings.onlyIds), as a Set, or null when every record is in scope. */
export function sampleIds(settings, name) {
  const list = settings?.onlyIds?.[name];
  return Array.isArray(list) && list.length ? new Set(list.map(String)) : null;
}

export function dealAmountMode(mapping, settings = null) {
  const cfg = mapping.dealAmount;
  if (!cfg?.enabled) return null;
  const mode = ruleMode(cfg.mode, settings?.ruleModes?.dealAmount);
  return mode === 'off' ? null : mode;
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
    if (RESERVED_RULE_IDS.includes(rule.id)) problems.push(`rule id "${rule.id}" is kept for ${rule.id === RESERVED_RULE_ID ? 'the deal quote number list' : 'a list of the service'}; give the rule another id`);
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


  const modeProblem = (mode, where) => {
    if (!RULE_MODES.includes(mode)) problems.push(`${where} must be one of ${RULE_MODES.join(', ')}`);
  };
  const hoursProblem = (hours, where) => {
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0) problems.push(`${where} must be a number of hours, 0 or more`);
  };
  const capProblem = (cap, where) => {
    if (cap !== null && (!Number.isInteger(cap) || cap < 1)) problems.push(`${where} must be null (no cap) or a whole number of 1 or more`);
  };
  const valueList = (list) => Array.isArray(list) && list.length > 0 && list.every((v) => typeof v === 'string' && v.trim() !== '');

  const deal = mapping.dealAmount;
  if (deal.enabled) {
    checkObject(mapping, deal.header, 'dealAmount', problems);
    checkObject(mapping, deal.deal, 'dealAmount', problems);
    checkProperty(mapping, deal.header, 'amount', 'dealAmount', problems);
    checkProperty(mapping, deal.header, 'quoteNumber', 'dealAmount', problems);
    checkProperty(mapping, deal.deal, 'amount', 'dealAmount', problems);
    checkProperty(mapping, deal.deal, 'isClosed', 'dealAmount', problems);
    modeProblem(deal.mode, 'dealAmount.mode');
    capProblem(deal.maxPerRun, 'dealAmount.maxPerRun');
    checkReasonMap(mapping, deal.reasons, 'dealAmount.reasons', Object.keys(DEFAULT_DEAL_AMOUNT_REASONS), problems);
  }

  const ownedList = mapping.ownedProperties;
  const ownedSeen = new Set();
  ownedList.forEach((entry, index) => {
    const where = `ownedProperties[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${where} must be { object, name, label, groupName, description }`);
      return;
    }
    checkObject(mapping, entry.object, where, problems);
    if (typeof entry.name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(entry.name)) problems.push(`${where}.name must be a HubSpot property name: lower-case letters, digits and underscores, starting with a letter`);
    for (const key of ['label', 'groupName']) {
      if (typeof entry[key] !== 'string' || entry[key].trim() === '') problems.push(`${where}.${key} must be filled in`);
    }
    if (entry.description !== undefined && typeof entry.description !== 'string') problems.push(`${where}.description must be text`);
    if (ownedSeen.has(`${entry.object}.${entry.name}`)) problems.push(`${where} lists ${entry.object}.${entry.name} a second time`);
    ownedSeen.add(`${entry.object}.${entry.name}`);
  });
  const isOwned = (objectKey, name) => ownedList.some((entry) => entry && entry.object === objectKey && entry.name === name);

  const orphan = mapping.orphanArchive;
  if (typeof orphan.enabled !== 'boolean') problems.push('orphanArchive.enabled must be true or false');
  if (orphan.enabled === true) {
    hoursProblem(orphan.graceHours, 'orphanArchive.graceHours');
    capProblem(orphan.maxPerRun, 'orphanArchive.maxPerRun');
    const restore = orphan.restore;
    if (typeof restore.enabled !== 'boolean') problems.push('orphanArchive.restore.enabled must be true or false');
    if (typeof restore.afterMinutes !== 'number' || !Number.isFinite(restore.afterMinutes) || restore.afterMinutes < 0) problems.push('orphanArchive.restore.afterMinutes must be a number of minutes, 0 or more');
    capProblem(restore.maxPerRun, 'orphanArchive.restore.maxPerRun');
    checkReasonMap(mapping, orphan.reasons, 'orphanArchive.reasons', Object.keys(DEFAULT_ORPHAN_REASONS), problems);
    for (const name of ['lines', 'tasks']) {
      const target = orphan[name];
      const where = `orphanArchive.${name}`;
      modeProblem(target.mode, `${where}.mode`);
      if (target.mode === 'off') continue;
      const rule = mapping.rules.find((r) => r.id === target.rule);
      if (!rule) {
        problems.push(`${where}.rule "${target.rule}" does not match any rule id`);
        continue;
      }
      if (!rule.enabled) problems.push(`${where}.rule "${target.rule}" must be enabled: the rule finds the records that have no ${mapping.objects[rule.to]?.label || rule.to}`);
      if (rule.matcher) problems.push(`${where}.rule must be a rule that matches on Epicor IDs`);
      if (target.keyProperty !== null) checkProperty(mapping, rule.from, target.keyProperty, where, problems);
      if (target.flagProperty !== null) {
        checkProperty(mapping, rule.from, target.flagProperty, where, problems);
        const flagName = mapping.objects[rule.from]?.properties?.[target.flagProperty];
        // The flag is the service's own: a property something else writes would be cleared and set against that writer.
        if (flagName && !isOwned(rule.from, flagName)) problems.push(`${where}.flagProperty must be a property the service owns: list ${rule.from}.${flagName} under ownedProperties`);
        if (!(mapping.objects[rule.from]?.optional || []).includes(target.flagProperty)) problems.push(`${where}.flagProperty must be listed in objects.${rule.from}.optional: the property does not exist until the service has created it`);
      }
      if (!Array.isArray(target.neverFlagWhenKnown) || target.neverFlagWhenKnown.some((key) => typeof key !== 'string')) problems.push(`${where}.neverFlagWhenKnown must be a list of property keys of the record`);
      else for (const key of target.neverFlagWhenKnown) checkProperty(mapping, rule.from, key, `${where}.neverFlagWhenKnown`, problems);
      if (!Array.isArray(target.restoreHoldWhenKnown) || target.restoreHoldWhenKnown.some((name) => typeof name !== 'string' || name.trim() === '')) problems.push(`${where}.restoreHoldWhenKnown must be a list of HubSpot property names`);
      if (restore.enabled === true && target.keyProperty === null) problems.push(`${where}.keyProperty is needed by orphanArchive.restore: a record is created again by its unique Epicor key`);
      if (target.archiveWhen !== null) {
        if (!target.archiveWhen || typeof target.archiveWhen !== 'object' || !valueList(target.archiveWhen.values) || !['boolean', 'undefined'].includes(typeof target.archiveWhen.includeBlank)) {
          problems.push(`${where}.archiveWhen must be null or { property, values, includeBlank }`);
        } else {
          checkProperty(mapping, rule.from, target.archiveWhen.property, `${where}.archiveWhen`, problems);
        }
      }
    }
  }

  const parts = mapping.partsDeal;
  if (typeof parts.enabled !== 'boolean') problems.push('partsDeal.enabled must be true or false');
  if (parts.enabled === true) {
    modeProblem(parts.mode, 'partsDeal.mode');
    hoursProblem(parts.graceHours, 'partsDeal.graceHours');
    capProblem(parts.maxPerRun, 'partsDeal.maxPerRun');
    for (const key of ['header', 'deal', 'line']) checkObject(mapping, parts[key], 'partsDeal', problems);
    checkProperty(mapping, parts.header, 'quoteNumber', 'partsDeal', problems);
    checkProperty(mapping, parts.deal, 'quoteNumber', 'partsDeal', problems);
    checkProperty(mapping, parts.line, 'quoteNumber', 'partsDeal', problems);
    if (!mapping.rules.some((r) => r.enabled && r.from === parts.header && r.to === parts.deal)) {
      problems.push('partsDeal needs an enabled rule that links the quote header to the deal: it finds the quotes that have no deal');
    }
    if (!isDay(parts.backlogCreatedBefore)) problems.push('partsDeal.backlogCreatedBefore must be a date written YYYY-MM-DD: only quotes created before it get a deal, so the service never creates one for a new quote');
    if (!Array.isArray(parts.sideEffects) || parts.sideEffects.some((w) => !w || typeof w !== 'object' || typeof w.effect !== 'string')) problems.push('partsDeal.sideEffects must be a list of { workflow, name, effect }');
    if (!valueList(parts.forReasons)) problems.push('partsDeal.forReasons must list the Link Health reasons of the quotes that get a deal');
    if (!Array.isArray(parts.createFor) || parts.createFor.some((name) => !PARTS_DEAL_CLASSES.includes(name))) {
      problems.push(`partsDeal.createFor must list any of ${PARTS_DEAL_CLASSES.join(', ')}`);
    }
    if (typeof parts.numbersOnly !== 'boolean') problems.push('partsDeal.numbersOnly must be true or false');
    for (const [key, object] of [['partsFlag', parts.header], ['partsLine', parts.line]]) {
      if (!parts[key] || typeof parts[key] !== 'object' || !valueList(parts[key].values)) problems.push(`partsDeal.${key} must be { property, values }`);
      else checkProperty(mapping, object, parts[key].property, `partsDeal.${key}`, problems);
    }
    const props = parts.dealProperties;
    for (const key of ['pipeline', 'dealstage']) {
      // null means not chosen yet: the step then only reports, whatever its mode.
      if (props[key] !== null && (typeof props[key] !== 'string' || props[key].trim() === '' || isPlaceholder(props[key]))) problems.push(`partsDeal.dealProperties.${key} must be the ID of the ${key === 'pipeline' ? 'pipeline' : 'stage'} a created deal goes into`);
    }
    if (!Number.isFinite(props.closeDateDays) || props.closeDateDays < 0) problems.push('partsDeal.dealProperties.closeDateDays must be a number of days, 0 or more');
    // The stage rules: the first one whose condition fits a quote says which stage its deal goes into.
    const stageRules = props.stages;
    if (!Array.isArray(stageRules)) {
      problems.push('partsDeal.dealProperties.stages must be a list of { id, dealstage, when, static, closeDateFrom }');
    } else {
      const seen = new Set();
      stageRules.forEach((entry, index) => {
        const where = `partsDeal.dealProperties.stages[${index}]`;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          problems.push(`${where} must be { id, dealstage, when, static, closeDateFrom }`);
          return;
        }
        if (typeof entry.id !== 'string' || entry.id.trim() === '' || seen.has(entry.id)) problems.push(`${where}.id must be a name that no other stage rule uses`);
        seen.add(entry.id);
        if (typeof entry.dealstage !== 'string' || entry.dealstage.trim() === '' || isPlaceholder(entry.dealstage)) problems.push(`${where}.dealstage must be the ID of the stage a created deal goes into`);
        const when = entry.when ?? null;
        if (when !== null) {
          const usable = when && typeof when === 'object' && !Array.isArray(when) && (valueList(when.values) || valueList(when.startsWith))
            && (when.values === undefined || valueList(when.values)) && (when.startsWith === undefined || valueList(when.startsWith));
          if (!usable) problems.push(`${where}.when must be null or { property, values } or { property, startsWith }`);
          else checkProperty(mapping, parts.header, when.property, `${where}.when`, problems);
        }
        if (when === null && index !== stageRules.length - 1) problems.push(`${where} has no condition, so the stage rules after it are never used; put it last`);
        if (entry.static !== undefined && (!entry.static || typeof entry.static !== 'object' || Array.isArray(entry.static) || Object.values(entry.static).some((v) => typeof v !== 'string'))) {
          problems.push(`${where}.static must be an object of deal property names and text values`);
        }
        if (entry.closeDateFrom !== undefined && entry.closeDateFrom !== null) {
          if (!Array.isArray(entry.closeDateFrom) || entry.closeDateFrom.some((key) => typeof key !== 'string')) problems.push(`${where}.closeDateFrom must be a list of property keys of the quote`);
          else for (const key of entry.closeDateFrom) checkProperty(mapping, parts.header, key, `${where}.closeDateFrom`, problems);
        }
      });
      if (stageRules.length && (stageRules[stageRules.length - 1]?.when ?? null) !== null) {
        problems.push('partsDeal.dealProperties.stages: the last stage rule must have no condition, so that every quote gets a stage');
      }
    }
    const hold = parts.hold;
    if (typeof hold.active !== 'boolean' || typeof hold.reason !== 'string' || !Array.isArray(hold.findings) || hold.findings.some((f) => typeof f !== 'string')) {
      problems.push('partsDeal.hold must be { active (true or false), reason, findings (a list of sentences) }');
    } else if (hold.active && hold.reason.trim() === '') {
      problems.push('partsDeal.hold.reason must say why the step is held');
    }
    const marker = parts.marker;
    if (marker !== null) {
      const usable = typeof marker.property === 'string' && /^[a-z][a-z0-9_]*$/.test(marker.property) && typeof marker.value === 'string' && marker.value.trim() !== ''
        && typeof marker.dealObjectTypeId === 'string' && Array.isArray(marker.exclusions)
        && marker.exclusions.every((w) => w && typeof w === 'object' && typeof w.workflow === 'string' && /^\d+$/.test(w.workflow));
      if (!usable) problems.push('partsDeal.marker must be null or { property, value, dealObjectTypeId, exclusions: [{ workflow (its ID, digits), name, why }] }');
      else if (!isOwned(parts.deal, marker.property)) problems.push(`partsDeal.marker.property must be a property the service owns: list ${parts.deal}.${marker.property} under ownedProperties`);
    }
    for (const key of ['nameFrom', 'amountFrom', 'ownerFrom']) {
      if (props[key] !== null) checkProperty(mapping, parts.header, props[key], 'partsDeal.dealProperties', problems);
    }
    if (!props.static || typeof props.static !== 'object' || Array.isArray(props.static) || Object.values(props.static).some((v) => typeof v !== 'string')) {
      problems.push('partsDeal.dealProperties.static must be an object of deal property names and text values');
    }
    // The deal has a text property quote_number that is never written; the quote number goes into the mapped number property.
    const written = [...Object.keys(props.static || {}), ...(Array.isArray(props.stages) ? props.stages : []).flatMap((entry) => Object.keys(entry?.static || {})), mapping.objects[parts.deal]?.properties?.quoteNumber];
    if (written.includes('quote_number')) problems.push('partsDeal must not write the deal property quote_number; the quote number is written to quote_num');
    const assoc = parts.associations;
    if (!assoc.quote || typeof assoc.quote !== 'object') problems.push('partsDeal.associations.quote must be { category, typeId }: the association from the deal to its quote');
    for (const [name, value] of Object.entries(assoc)) {
      if (name === 'notes' || value === null) continue;
      const where = `partsDeal.associations.${name}`;
      if (!value || typeof value !== 'object' || !ASSOCIATION_CATEGORIES.has(value.category) || !Number.isInteger(value.typeId)) {
        problems.push(`${where} must be { category, typeId }`);
        continue;
      }
      if (name !== 'quote') checkObject(mapping, value.object, where, problems);
      if (value.onlyFromTypeIds !== undefined && value.onlyFromTypeIds !== null && !(Array.isArray(value.onlyFromTypeIds) && value.onlyFromTypeIds.every(Number.isInteger))) {
        problems.push(`${where}.onlyFromTypeIds must be null or a list of association type IDs`);
      }
    }
    checkReasonMap(mapping, parts.reasons, 'partsDeal.reasons', Object.keys(DEFAULT_PARTS_DEAL_REASONS), problems);
  }

  const confidence = mapping.confidenceCheck;
  if (typeof confidence.enabled !== 'boolean') problems.push('confidenceCheck.enabled must be true or false');
  if (confidence.enabled === true) {
    for (const key of ['line', 'header', 'deal']) checkObject(mapping, confidence[key], 'confidenceCheck', problems);
    checkProperty(mapping, confidence.line, confidence.lineProperty, 'confidenceCheck', problems);
    checkProperty(mapping, confidence.deal, confidence.dealProperty, 'confidenceCheck', problems);
    if (confidence.dealFallbackProperty !== null) checkProperty(mapping, confidence.deal, confidence.dealFallbackProperty, 'confidenceCheck', problems);
    if (confidence.quoteProperty !== null) checkProperty(mapping, confidence.header, confidence.quoteProperty, 'confidenceCheck', problems);
    for (const key of ['lineScale', 'quoteScale', 'dealScale', 'dealFallbackScale']) {
      if (typeof confidence[key] !== 'number' || !Number.isFinite(confidence[key]) || confidence[key] <= 0) problems.push(`confidenceCheck.${key} must be a number above 0`);
    }
    checkReasonMap(mapping, confidence.reasons, 'confidenceCheck.reasons', Object.keys(DEFAULT_CONFIDENCE_REASONS), problems);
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
