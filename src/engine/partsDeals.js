import { enabledRules, PARTS_DEAL_CLASSES, PARTS_DEAL_LIST, partsDealPolicy, stageRuleFits } from '../config.js';
import { insertPartsDealsCreated, replaceAssociations, saveReviewItems, stagedRecordInfo, stagedValuesWhere } from '../db/store.js';
import { reasonCode } from '../linkReasons.js';
import { compareIds, isBlank, plainNumber } from '../util.js';
import { overrideReason } from './health.js';
import { ownedState, ownedUsable } from './ownedProperties.js';
import { checkMarkerExclusions } from './workflowGuard.js';

const MAX_ROWS = 50_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
// The deal's text property of this name is never written; the quote number goes into the mapped number property.
const NEVER_WRITTEN = 'quote_number';

const classCounts = () => Object.fromEntries(PARTS_DEAL_CLASSES.map((name) => [name, 0]));
const stageCounts = (policy) => Object.fromEntries(policy.stages.map((entry) => [entry.id, 0]));

/** The condition of a stage rule in words, with the HubSpot name of the property. */
function describeWhen(when, headerObj) {
  if (!when) return null;
  const name = headerObj?.properties?.[when.property] ?? when.property;
  const parts = [];
  if (Array.isArray(when.values) && when.values.length) parts.push(`is ${when.values.join(' or ')}`);
  if (Array.isArray(when.startsWith) && when.startsWith.length) parts.push(`starts with ${when.startsWith.join(' or ')}`);
  return `${name} ${parts.join(', or ')}`;
}

/** The calendar day at the start of a text such as 2024-09-26T00:00:00, or null. */
function dayOf(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(String(value ?? '').trim());
  if (!match) return null;
  const day = `${match[1]}-${match[2]}-${match[3]}`;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day ? day : null;
}

export function newPartsDealStats(mapping, settings) {
  const policy = partsDealPolicy(mapping, settings);
  if (!policy) return null;
  const cfg = mapping.partsDeal;
  return {
    mode: policy.mode,
    graceHours: policy.graceHours,
    maxPerRun: policy.maxPerRun,
    createFor: policy.createFor,
    quoteLabel: mapping.objects[cfg.header]?.label || cfg.header,
    dealLabel: mapping.objects[cfg.deal]?.label || cfg.deal,
    backlogBefore: policy.backlogBefore,
    pipeline: policy.pipeline,
    dealstage: policy.dealstage,
    closeDateDays: cfg.dealProperties.closeDateDays,
    sideEffects: cfg.sideEffects,
    // undecided: no pipeline or no stage is set, so nothing is created whatever the mode.
    undecided: policy.undecided,
    // held: the mapping holds the step (partsDeal.hold), so nothing is created whatever the mode. askedMode is the mode asked for.
    held: policy.held,
    hold: policy.hold,
    askedMode: policy.asked,
    // marker: the mark every created deal carries, whether its property is in HubSpot, and whether each workflow that must
    // leave marked deals out does so. blocked: one of them is not in place, so nothing is created whatever the mode.
    marker: policy.marker ? { property: policy.marker.property, label: policy.marker.label, value: policy.marker.value, propertyState: null, exclusions: [], ok: false } : null,
    blocked: false,
    // sample: how many quotes the sample names (PARTS_DEAL_ONLY_QUOTE_IDS), or null when every quote is in scope.
    // outsideSample: quotes that would get a deal and are not named.
    sample: policy.mode === 'apply' && policy.only ? policy.only.size : null,
    outsideSample: 0,
    pipelineFound: null,
    stageFound: null,
    pipelineLabel: null,
    stageLabel: null,
    // The stage rules in force: which stage a deal goes into, by what the quote says. One entry when one stage is set for all.
    stageRules: policy.stages.map((entry) => ({
      id: entry.id,
      label: entry.label,
      dealstage: entry.dealstage,
      found: null,
      when: describeWhen(entry.when, mapping.objects[cfg.header]),
      static: entry.static,
      closeDateFrom: entry.closeDateFrom.map((key) => mapping.objects[cfg.header]?.properties?.[key] ?? key),
    })),
    // The stages of the pipeline, as HubSpot has them: the choices for dealstage.
    stages: [],
    // Quotes with no deal, and how they are classed.
    quotesWithoutDeal: 0,
    byClass: classCounts(),
    // Of those, the ones created on or after the backlog day: never given a deal by the service.
    notBacklog: 0,
    backlogByClass: classCounts(),
    inGrace: 0,
    notSelected: 0,
    skipped: { quote_number_blank: 0, quote_number_not_numeric: 0, quote_number_on_multiple_quotes: 0 },
    existing: { byAssociation: 0, byQuoteNumber: 0 },
    // Quotes that would get a deal (report mode, or a dry run), by class.
    proposed: 0,
    proposedByClass: classCounts(),
    // The same quotes by the stage their deal would go into: { stage rule id: quotes }.
    proposedByStage: stageCounts(policy),
    planned: 0,
    created: 0,
    createdByClass: classCounts(),
    createdByStage: stageCounts(policy),
    createdUnmatched: 0,
    failed: 0,
    notAttempted: 0,
    items: [],
    itemsTruncated: false,
    changes: [],
    failures: [],
  };
}

/**
 * Parts deals for quotes with no deal.
 *
 * A quote the association rules found without any deal (its Link Health
 * reason is one of partsDeal.forReasons, "quote_without_deal") gets a deal
 * like the one the portal's workflow "Epicor Quote Parts Inquiry = Yes >
 * Create Parts Inquiry Deal" creates: same pipeline and stage, the quote's
 * name, amount and owner, the workflow's fixed values, and the quote number
 * in the deal's number property, associated with the quote and with the
 * quote's companies and contacts. Everything the deal gets is listed in
 * partsDeal in the mapping.
 *
 * Every such quote is classed three ways for the report: its parts flag says
 * yes (parts_flag), it has a parts line (parts_line), or neither. createFor
 * says which classes get a deal.
 *
 * This is a pass over the backlog, not a second way of creating deals: only
 * a quote created before partsDeal.backlogCreatedBefore can get a deal. The
 * portal's workflow takes a quote once, when it is flagged, and never again;
 * the quotes it missed in the first load are the backlog. New quotes are
 * left to the workflow, so the two cannot both create a deal for one quote.
 *
 * A deal is created only when the quote is in the backlog and older than the
 * grace period, its quote number is a number that is on no other Epicor
 * Quote, and HubSpot, read again at that moment, has no deal associated with
 * the quote and no deal that carries its quote number.
 *
 * Which stage a deal goes into is decided per quote by the stage rules
 * (partsDeal.dealProperties.stages): the first rule whose condition fits the
 * quote. As shipped a quote whose Closed Reason is a won code gets a deal in
 * Closed Won and every other quote one in Closed Lost with the loss reason
 * the portal's 90-day workflow sets, so the backlog does not show up as open
 * pipeline. A rule can also say where the close date comes from (the quote's
 * closed date, then its quote date). One stage for every deal
 * (PARTS_DEAL_STAGE) takes the place of the rules.
 *
 * Mode "report" (the default) only lists what would be created, whatever
 * DRY_RUN says. Mode "apply" creates on a live run. A create is never sent
 * twice; every created deal is logged in parts_deals_created. A hold in the
 * mapping (partsDeal.hold) keeps the step in report mode whatever mode is
 * asked for; the reports say why.
 *
 * Every created deal carries the service's mark (partsDeal.marker, the
 * checkbox "Created by cleanup service"), set in the same request that
 * creates the deal, so a workflow never sees the deal without it. Two
 * workflows of the portal would carry a new deal on to Epicor through
 * Jitterbit; each must leave marked deals out. Every run reads them and
 * checks that (workflowGuard.js); until the mark's property exists and every
 * exclusion is in place, nothing is created, whatever the mode.
 *
 * A sample (PARTS_DEAL_ONLY_QUOTE_IDS) narrows what mode "apply" creates to
 * the quotes it names; the others are reported as in report mode.
 */
export async function syncPartsDeals(ctx, run, stats) {
  const { api, db, mapping, settings } = ctx;
  const policy = partsDealPolicy(mapping, settings);
  if (!policy || !stats) return stats;
  const cfg = mapping.partsDeal;
  const headerObj = mapping.objects[cfg.header];
  const dealObj = mapping.objects[cfg.deal];
  const lineObj = mapping.objects[cfg.line];
  const pair = `${cfg.header}>${cfg.deal}`;
  const rules = new Map(enabledRules(mapping).map((rule) => [rule.id, rule]));
  const quoteProp = headerObj.properties.quoteNumber;
  const dealQuoteProp = dealObj.properties.quoteNumber;
  const treatAsBlank = mapping.keyNormalization?.treatAsBlank || [];
  const norm = (value) => String(value ?? '').trim().toLowerCase();
  const noNumber = (value) => isBlank(value) || treatAsBlank.includes(norm(value));
  const sameNumber = (a, b) => (plainNumber(a) !== null && plainNumber(b) !== null ? plainNumber(a) === plainNumber(b) : norm(a) === norm(b));

  const candidates = [];
  for (const [id, entry] of run.outcomes.get(pair) || new Map()) {
    if (entry.outcome === 'gone' || entry.primary === 'linked') continue;
    const code = reasonCode(rules.get(entry.rule), entry.primary, { fact: entry.fact, hasParent: entry.hasParent });
    if (cfg.forReasons.includes(code)) candidates.push(id);
  }
  candidates.sort(compareIds);
  stats.quotesWithoutDeal = candidates.length;

  // The mark and the exclusions it waits for are checked on every run, so every report says whether a deal could be created.
  let applying = policy.mode === 'apply';
  if (policy.marker) {
    stats.marker.propertyState = ownedState(run.owned, cfg.deal, policy.marker.property)?.status ?? null;
    stats.marker.exclusions = await checkMarkerExclusions(api, policy.marker);
    stats.marker.ok = ownedUsable(run.owned, cfg.deal, policy.marker.property) && stats.marker.exclusions.every((w) => w.ok);
    if (!stats.marker.ok) {
      stats.blocked = true;
      if (applying) {
        applying = false;
        stats.mode = 'report';
        stats.sample = null;
      }
    }
  }
  if (candidates.length === 0) return finish(ctx, run, stats);

  const info = await stagedRecordInfo(db, { objectKey: cfg.header, ids: candidates });
  const flagProp = headerObj.properties[cfg.partsFlag.property];
  const flagValues = cfg.partsFlag.values.map(norm);
  const lineFlagProp = lineObj.properties[cfg.partsLine.property];
  const withPartsLine = lineFlagProp
    ? await stagedValuesWhere(db, { objectKey: cfg.line, property: lineObj.properties.quoteNumber, whereProperty: lineFlagProp, whereValues: cfg.partsLine.values })
    : new Set();
  const nameProp = cfg.dealProperties.nameFrom ? headerObj.properties[cfg.dealProperties.nameFrom] : null;
  const amountProp = cfg.dealProperties.amountFrom ? headerObj.properties[cfg.dealProperties.amountFrom] : null;
  const ownerProp = cfg.dealProperties.ownerFrom ? headerObj.properties[cfg.dealProperties.ownerFrom] : null;

  // The stage rule that fits a quote, by the values given (staging, or HubSpot read again).
  const stageFor = (properties) => policy.stages.find((entry) => stageRuleFits(entry.when, (key) => properties?.[headerObj.properties[key]])) || null;
  // The close date of a deal: the first usable date the stage rule names on the quote (at noon UTC, so the day reads the
  // same in every US time zone), otherwise the day the deal is created; without closeDateFrom, closeDateDays after that day.
  const closeDateFor = (entry, properties) => {
    if (!entry?.closeDateFrom?.length) return new Date(run.startedAt.getTime() + cfg.dealProperties.closeDateDays * MS_PER_DAY).toISOString();
    for (const key of entry.closeDateFrom) {
      const day = dayOf(properties?.[headerObj.properties[key]]);
      if (day) return `${day}T12:00:00.000Z`;
    }
    return run.startedAt.toISOString();
  };
  const stageLabels = new Map(policy.stages.map((entry) => [entry.id, entry.label]));
  const withStage = (properties) => {
    const entry = stageFor(properties);
    return entry ? { stage: entry.id, stageLabel: stageLabels.get(entry.id) ?? entry.dealstage, closeDate: closeDateFor(entry, properties) } : { stage: null, stageLabel: null, closeDate: null };
  };

  const numberCount = new Map();
  for (const id of candidates) {
    const number = info.get(id)?.properties?.[quoteProp];
    if (!noNumber(number)) numberCount.set(norm(number), (numberCount.get(norm(number)) || 0) + 1);
  }

  const rows = new Map();
  const settle = (id, result, extra = {}) => {
    const row = { ...rows.get(id), result, ...extra };
    rows.set(id, row);
    if (result !== 'not_selected' && result !== 'not_backlog') overrideReason(run.overrides, pair, id, cfg.reasons[result]);
  };

  const graceEnds = run.startedAt.getTime() - policy.graceHours * MS_PER_HOUR;
  const backlogEnds = policy.backlogBefore ? Date.parse(`${policy.backlogBefore}T00:00:00Z`) : -Infinity;
  let due = [];
  for (const id of candidates) {
    const record = info.get(id);
    if (!record) continue;
    const p = record.properties;
    const number = noNumber(p[quoteProp]) ? '' : String(p[quoteProp]).trim();
    const partsClass = flagProp && flagValues.includes(norm(p[flagProp])) ? 'parts_flag' : number !== '' && withPartsLine.has(norm(number)) ? 'parts_line' : 'neither';
    stats.byClass[partsClass] += 1;
    rows.set(id, {
      id,
      quoteNumber: number,
      name: nameProp ? String(p[nameProp] ?? '').trim() : '',
      amount: amountProp ? String(p[amountProp] ?? '').trim() : '',
      partsClass,
      createdAt: record.createdAt,
      ...withStage(p),
    });
    const created = record.createdAt ? Date.parse(record.createdAt) : NaN;
    if (!(created < backlogEnds)) {
      stats.notBacklog += 1;
      settle(id, 'not_backlog');
      continue;
    }
    stats.backlogByClass[partsClass] += 1;
    if (number === '') {
      stats.skipped.quote_number_blank += 1;
      settle(id, 'skipped', { detail: 'the quote has no quote number' });
    } else if (cfg.numbersOnly && plainNumber(number) === null) {
      stats.skipped.quote_number_not_numeric += 1;
      settle(id, 'skipped', { detail: `the quote number ${number} is not a number` });
    } else if (numberCount.get(norm(number)) > 1) {
      stats.skipped.quote_number_on_multiple_quotes += 1;
      settle(id, 'skipped', { detail: `quote number ${number} is on more than one ${stats.quoteLabel} without a deal` });
    } else if (!policy.createFor.includes(partsClass)) {
      stats.notSelected += 1;
      settle(id, 'not_selected');
    } else if (!(created <= graceEnds)) {
      stats.inGrace += 1;
      settle(id, 'in_grace');
    } else {
      due.push(id);
    }
  }

  // HubSpot is asked again, in every mode: is a deal associated by now, and does a deal carry the quote number?
  if (due.length) {
    const linked = await api.readAssociations(headerObj.objectType, dealObj.objectType, due);
    await replaceAssociations(db, { fromType: headerObj.objectType, toType: dealObj.objectType, fromIds: due, map: linked, now: run.startedAt });
    const numbers = due.map((id) => rows.get(id).quoteNumber);
    const carrying = await api.findByPropertyIn(dealObj.objectType, dealQuoteProp, numbers, [dealQuoteProp]);
    const left = [];
    for (const id of due) {
      const dealIds = (linked.get(id) || []).map((a) => a.id);
      const byNumber = carrying.filter((deal) => sameNumber(deal.properties?.[dealQuoteProp], rows.get(id).quoteNumber)).map((deal) => String(deal.id));
      if (dealIds.length) {
        stats.existing.byAssociation += 1;
        settle(id, 'exists', { detail: `${stats.dealLabel} ${dealIds.join(', ')} is associated with the quote in HubSpot`, dealIds });
      } else if (byNumber.length) {
        stats.existing.byQuoteNumber += 1;
        settle(id, 'exists', { detail: `${stats.dealLabel} ${byNumber.join(', ')} carries the quote number`, dealIds: byNumber });
      } else {
        left.push(id);
      }
    }
    due = left;
  }

  if (due.length) {
    const pipelines = await api.pipelines(dealObj.objectType);
    const pipeline = pipelines.find((p) => String(p.id) === String(policy.pipeline));
    const stage = pipeline?.stages?.find((s) => String(s.id) === String(policy.dealstage));
    const byId = new Map((pipeline?.stages || []).map((s) => [String(s.id), s]));
    for (const entry of stats.stageRules) {
      entry.found = byId.has(String(entry.dealstage));
      entry.label ??= byId.get(String(entry.dealstage))?.label ?? null;
      if (entry.label) stageLabels.set(entry.id, entry.label);
    }
    stats.pipelineFound = Boolean(pipeline);
    stats.stageFound = stats.stageRules.length > 0 && stats.stageRules.every((entry) => entry.found);
    stats.pipelineLabel = pipeline?.label ?? null;
    stats.stageLabel = stage?.label ?? null;
    stats.stages = (pipeline?.stages || []).map((s) => ({ id: String(s.id), label: String(s.label ?? '') }));
    for (const id of due) {
      const row = rows.get(id);
      if (row.stage) row.stageLabel = stageLabels.get(row.stage) ?? row.stageLabel;
    }
  }
  const canCreate = stats.pipelineFound && stats.stageFound;

  // With a sample in force, only the quotes it names get a deal; the rest are reported.
  if (applying && policy.only) {
    const outside = due.filter((id) => !policy.only.has(id));
    for (const id of outside) {
      stats.outsideSample += 1;
      stats.proposed += 1;
      stats.proposedByClass[rows.get(id).partsClass] += 1;
      if (rows.get(id).stage) stats.proposedByStage[rows.get(id).stage] += 1;
      settle(id, 'proposed');
    }
    due = due.filter((id) => policy.only.has(id));
  }

  if (!applying || api.dryRun) {
    for (const id of due) {
      if (applying) stats.planned += 1;
      else stats.proposed += 1;
      stats.proposedByClass[rows.get(id).partsClass] += 1;
      if (rows.get(id).stage) stats.proposedByStage[rows.get(id).stage] += 1;
      settle(id, applying ? 'pending' : 'proposed');
    }
    return finish(ctx, run, stats, rows);
  }

  let budget = policy.maxPerRun ?? Infinity;
  if (run.limit) budget = Math.min(budget, run.limit);
  const selected = canCreate ? due.slice(0, budget) : [];
  for (const id of due.slice(selected.length)) {
    if (canCreate) {
      stats.notAttempted += 1;
      settle(id, 'pending');
    } else {
      stats.failed += 1;
      settle(id, 'failed', { error: `the ${stats.pipelineFound ? 'stage' : 'pipeline'} set for parts deals does not exist in HubSpot` });
    }
  }
  if (selected.length === 0) return finish(ctx, run, stats, rows);

  // The values a deal gets are read from the quote again, with the quote's companies and contacts.
  const ruleProps = policy.stages.flatMap((entry) => [entry.when?.property, ...entry.closeDateFrom]).filter(Boolean).map((key) => headerObj.properties[key]);
  const wanted = [...new Set([quoteProp, nameProp, amountProp, ownerProp, ...ruleProps].filter(Boolean))];
  const fresh = new Map((await api.batchRead(headerObj.objectType, selected, wanted)).map((record) => [String(record.id), record]));
  const related = {};
  for (const name of ['company', 'contact']) {
    const assoc = cfg.associations[name];
    if (!assoc) continue;
    const map = await api.readAssociations(headerObj.objectType, mapping.objects[assoc.object].objectType, selected);
    const only = Array.isArray(assoc.onlyFromTypeIds) && assoc.onlyFromTypeIds.length ? new Set(assoc.onlyFromTypeIds) : null;
    related[name] = new Map([...map].map(([id, list]) => [id, list.filter((a) => !only || (a.types || []).some((t) => only.has(t.typeId))).map((a) => a.id)]));
  }

  const inputs = [];
  for (const id of selected) {
    const quote = fresh.get(id);
    const number = quote?.properties?.[quoteProp];
    if (!quote || !sameNumber(number, rows.get(id).quoteNumber)) {
      // The quote went away or changed its number since it was copied into staging: looked at again next run.
      stats.notAttempted += 1;
      settle(id, 'pending');
      continue;
    }
    const p = quote.properties || {};
    // The stage is decided from what the quote says now, not from the staging copy.
    const entry = stageFor(p);
    Object.assign(rows.get(id), withStage(p));
    const properties = { ...cfg.dealProperties.static, ...entry.static, pipeline: policy.pipeline, dealstage: entry.dealstage, closedate: closeDateFor(entry, p) };
    properties.dealname = !nameProp || isBlank(p[nameProp]) ? `Quote ${String(number).trim()}` : String(p[nameProp]).trim();
    if (amountProp && !isBlank(p[amountProp])) properties.amount = String(p[amountProp]).trim();
    if (ownerProp && !isBlank(p[ownerProp])) properties.hubspot_owner_id = String(p[ownerProp]).trim();
    properties[dealQuoteProp] = String(number).trim();
    // The mark goes into the request that creates the deal, so no workflow sees the deal without it.
    if (policy.marker) properties[policy.marker.property] = policy.marker.value;
    delete properties[NEVER_WRITTEN];
    const associations = [{ toId: id, category: cfg.associations.quote.category, typeId: cfg.associations.quote.typeId }];
    for (const name of Object.keys(related)) {
      for (const toId of related[name].get(id) || []) associations.push({ toId, category: cfg.associations[name].category, typeId: cfg.associations[name].typeId });
    }
    inputs.push({ ref: id, properties, associations, stage: entry.id });
  }

  const outcome = await api.createObjects(dealObj.objectType, inputs, { matchProperty: dealQuoteProp });
  const byRef = new Map(inputs.map((input) => [String(input.ref), input]));
  const log = [];
  for (const made of outcome.created) {
    const input = byRef.get(String(made.ref));
    const row = rows.get(String(made.ref));
    stats.created += 1;
    stats.createdByClass[row.partsClass] += 1;
    stats.createdByStage[input.stage] += 1;
    settle(row.id, 'created', { dealIds: [made.id] });
    log.push({ dealId: made.id, headerId: row.id, quoteNumber: row.quoteNumber, partsClass: row.partsClass, properties: input.properties, associations: input.associations });
    if (stats.changes.length < MAX_ROWS) stats.changes.push({ dealId: made.id, headerId: row.id, quoteNumber: row.quoteNumber, partsClass: row.partsClass, name: input.properties.dealname, amount: input.properties.amount ?? '', stage: input.stage, stageLabel: row.stageLabel, closeDate: input.properties.closedate });
  }
  // A deal HubSpot reports without saying which input it was is logged all the same, so it is never lost.
  for (const made of outcome.unmatched) {
    stats.createdUnmatched += 1;
    log.push({ dealId: made.id, headerId: '', quoteNumber: String(made.properties?.[dealQuoteProp] ?? ''), partsClass: '', properties: made.properties, associations: [] });
  }
  for (const failure of outcome.failed) {
    stats.failed += 1;
    const row = rows.get(String(failure.ref));
    settle(row.id, 'failed', { error: failure.error });
    if (stats.failures.length < MAX_ROWS) stats.failures.push({ headerId: row.id, quoteNumber: row.quoteNumber, error: failure.error });
  }
  if (log.length) await insertPartsDealsCreated(db, { runId: run.runId, rows: log, now: run.startedAt });
  return finish(ctx, run, stats, rows);
}

/** Why a quote is on the list, in words. */
export function partsDealText(row, stats) {
  const quote = stats.quoteLabel || 'Epicor Quote';
  const texts = {
    proposed: `The ${quote} has no deal; a parts deal would be created${row.stageLabel ? ` in ${row.stageLabel}` : ''}`,
    pending: `The ${quote} has no deal; a parts deal is created${row.stageLabel ? ` in ${row.stageLabel}` : ''} on a coming live run`,
    in_grace: `The ${quote} has no deal and is newer than the grace period of ${stats.graceHours} hours`,
    not_selected: `The ${quote} has no deal; no parts deal is created for its class`,
    not_backlog: `The ${quote} has no deal and was created on or after ${stats.backlogBefore}; new quotes are left to the portal's workflow`,
    created: 'A parts deal was created in this run',
  };
  if (row.result === 'failed') return `HubSpot refused the parts deal: ${row.error || ''}`.trim();
  if (row.result === 'exists' || row.result === 'skipped') return `No parts deal is created: ${row.detail}`;
  return texts[row.result] ?? String(row.result ?? '');
}

/** Keeps the list for the report and, on a live run, brings the Review list in line with it. A dry run records none of it. */
async function finish(ctx, run, stats, rows = new Map()) {
  const { api, db } = ctx;
  // Quotes outside the backlog are counted, not listed: they are the workflow's, and Link Health lists them already.
  const all = [...rows.values()].filter((row) => row.result && row.result !== 'not_backlog');
  stats.itemsTruncated = all.length > MAX_ROWS;
  stats.items = all.slice(0, MAX_ROWS);
  if (!run.persist || api.dryRun || stats.itemsTruncated) return stats;
  const cfg = ctx.mapping.partsDeal;
  await saveReviewItems(db, {
    ruleId: PARTS_DEAL_LIST,
    items: all.filter((row) => row.result !== 'created').map((row) => ({
      id: row.id,
      status: row.result,
      key: row.quoteNumber,
      detail: partsDealText(row, stats),
      reason: cfg.reasons[row.result] ?? null,
      context: { name: row.name, amount: row.amount, partsClass: row.partsClass, createdAt: row.createdAt, ...(row.stage ? { stage: row.stage, stageLabel: row.stageLabel, closeDate: row.closeDate } : {}), ...(row.dealIds ? { dealIds: row.dealIds } : {}) },
      vars: { quoteNumber: row.quoteNumber },
    })),
    now: run.startedAt,
  });
  return stats;
}
