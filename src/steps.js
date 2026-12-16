// The four steps that do more than link records: orphan lines and tasks are
// flagged, parts deals are created for quotes with no deal, line confidence
// is compared with deal confidence, and the deal amount follows the quote
// amount. What is here is shared by the run report, the alerts and the admin
// page: what each step found, in words, and what its Review list looks like.
// Nothing in this file reads HubSpot or the staging database.

import { DEAL_AMOUNT_LIST, dealAmountMode, isPlaceholder, LINE_CONFIDENCE_LIST, orphanArchivePolicy, PARTS_DEAL_LIST, partsDealPolicy, QUOTE_CONFIDENCE_LIST } from './config.js';

const n = (value) => Number(value) || 0;
const plural = (count, one, many) => `${n(count)} ${n(count) === 1 ? one : many}`;
const money = (value) => n(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (value) => `${n(value) < 0 ? '-' : n(value) > 0 ? '+' : ''}${money(Math.abs(n(value)))}`;

export const PARTS_CLASS_TITLES = { parts_flag: 'Flagged: parts flag is Yes', parts_line: 'Not flagged, has a parts line', neither: 'Not flagged, no parts line' };

/** Flagged against not flagged, out of the three classes. */
export const flaggedSplit = (counts) => ({ flagged: n(counts?.parts_flag), notFlagged: n(counts?.parts_line) + n(counts?.neither) });

/** How a step's mode reads next to its name. */
export function modeText(mode, dryRun) {
  if (mode !== 'apply') return 'report only, nothing is written';
  return dryRun ? 'switched on, and this was a dry run, so nothing was written' : 'switched on';
}

const orphanNames = { lines: 'Orphan lines', tasks: 'Orphan tasks' };

/** True when a target flags its orphans instead of archiving them. */
export const orphanFlags = (t) => Boolean(t?.flag) && t.mode !== 'apply';

/** How an orphan target's mode reads next to its name: flagging follows DRY_RUN, archiving has a mode of its own. */
export function orphanModeText(t, dryRun) {
  if (!orphanFlags(t)) return modeText(t.mode, dryRun);
  return dryRun ? 'flagged, not archived; this was a dry run, so nothing was written' : 'flagged, not archived';
}

/** The flag of one orphan target, in words. */
export function orphanFlagText(t, dryRun) {
  const f = t.flag;
  const name = `"${f.label}" (${f.property})`;
  const carry = n(f.alreadySet) + n(f.carried) + n(f.set);
  const missing = f.state === 'missing'
    ? ' The property is not in HubSpot yet; the first live run creates it.'
    : f.state === 'failed' || f.state === 'unusable' || (!f.usable && !dryRun)
      ? ' The property could not be created or used in HubSpot, so no flag was written.'
      : '';
  const held = n(f.held) + n(f.clearHeld)
    ? ` ${n(f.held) + n(f.clearHeld)} left untouched because they carry a percent confidence (${n(f.held)} not flagged, ${n(f.clearHeld)} not cleared): a write to such a record would reach Epicor through Jitterbit.`
    : '';
  const failed = n(f.failed) + n(f.clearFailed) ? ` HubSpot refused ${n(f.failed) + n(f.clearFailed)} (${n(f.failed)} to set, ${n(f.clearFailed)} to clear).` : '';
  const later = n(f.notAttempted) ? ` ${n(f.notAttempted)} left for the next run.` : '';
  if (dryRun || !f.usable) {
    return `Flag ${name}: ${n(f.alreadySet) + n(f.carried)} carry it, ${n(f.wouldSet)} would be flagged, ${n(f.wouldClear)} would be cleared.${missing}${held}`;
  }
  const logged = n(f.set) + n(f.cleared) && (n(f.logged?.set) !== n(f.set) || n(f.logged?.cleared) !== n(f.cleared))
    ? ` (the database log holds ${n(f.logged?.set)} set and ${n(f.logged?.cleared)} cleared)`
    : '';
  return `Flag ${name}: ${carry} carry it (${n(f.set)} set in this run, ${n(f.alreadySet)} from before${n(f.carried) ? `, ${n(f.carried)} created again and still inside the grace period` : ''}), ${n(f.cleared)} cleared because the record is linked to its quote or no longer qualifies${logged}.${failed}${later}${held}`;
}

/** What became of the records archived earlier, for one orphan target, in words; null when none were archived. */
export function orphanRestoreText(t, dryRun) {
  const r = t.restore;
  if (!r || !n(r.archived)) return null;
  const returned = n(r.returnedBefore) + n(r.returned);
  const restored = n(r.restoredBefore) + n(r.restored);
  const acted = dryRun
    ? `${restored} created again by the service, ${n(r.wouldRestore)} more would be`
    : `${restored} created again by the service with the flag set${n(r.restored) ? ` (${n(r.restored)} in this run${n(r.logged) !== n(r.restored) ? `; the database log holds ${n(r.logged)}` : ''})` : ''}`;
  const extra = [
    n(r.waiting) ? `${n(r.waiting)} archived less than ${n(r.afterMinutes)} minutes ago and left for Jitterbit to send again` : '',
    n(r.held) ? `${n(r.held)} not created again because the archived record carries a value that would reach Epicor` : '',
    n(r.raced) ? `${n(r.raced)} sent by Jitterbit while the service looked` : '',
    n(r.failed) ? `${n(r.failed)} failed` : '',
    n(r.notAttempted) ? `${n(r.notAttempted)} left for the next run` : '',
    n(r.noKey) ? `${n(r.noKey)} with no unique key in the log, which cannot be looked up` : '',
  ].filter(Boolean);
  return `Archived before archiving was stopped: ${n(r.archived)}. ${returned} came back from Jitterbit as a new record, ${acted}${extra.length ? `, ${extra.join(', ')}` : ''}.`;
}

/** One sentence block for one kind of orphan record (a target of summary.orphanArchive). */
export function orphanText(t, dryRun) {
  const applying = t.mode === 'apply';
  const flags = orphanFlags(t);
  const sampled = applying && t.sample !== null && t.sample !== undefined;
  const acted = flags
    ? `${n(t.proposed)} past the grace period`
    : applying && !dryRun
      ? `${n(t.archived)} archived${t.logged !== undefined && n(t.logged) !== n(t.archived) ? ` (the database log holds ${n(t.logged)} of them)` : ''}${sampled ? `, ${n(t.outsideSample)} more would be archived` : ''}`
      : `${n(applying ? t.planned + n(t.outsideSample) : t.proposed)} would be archived`;
  const sample = sampled
    ? ` A sample is in force (${t.id === 'lines' ? 'ORPHAN_LINE_ARCHIVE_ONLY_IDS' : 'ORPHAN_TASK_ARCHIVE_ONLY_IDS'}): only the ${plural(t.sample, 'record', 'records')} it names can be archived, and the others are only reported.`
    : '';
  const blankCounts = t.archiveWhen?.includeBlank === true;
  const condition = t.id === 'lines'
    ? (t.flagMissing ? 'the Quoted flag is not mapped, so none qualifies' : `${n(t.flagFalse)} with Quoted false, ${n(t.flagBlank)} with a blank Quoted flag${blankCounts ? ', which counts as not quoted' : ''}`)
    : (t.cutoff === null || t.cutoff === undefined ? 'every one qualifies' : `Key1 at or above ${t.cutoff}`);
  const kept = [];
  if (t.id === 'lines') {
    if (n(t.kept?.flagNotFalse)) kept.push(`${n(t.kept.flagNotFalse)} ${blankCounts ? 'quoted' : 'quoted or with a blank Quoted flag'}`);
    if (n(t.kept?.flagNotRead)) kept.push(`${n(t.kept.flagNotRead)} whose Quoted flag could not be read`);
  } else {
    if (n(t.kept?.keyNotANumber)) kept.push(`${n(t.kept.keyNotANumber)} whose Key1 is blank or not a number`);
  }
  if (n(t.kept?.blankQuoteNumber)) kept.push(`${n(t.kept.blankQuoteNumber)} with no quote number`);
  const below = t.id === 'tasks' && t.cutoff !== null && t.cutoff !== undefined
    ? ` ${n(t.kept?.belowCutoff)} more with no ${t.parentLabel} ${n(t.kept?.belowCutoff) === 1 ? 'is' : 'are'} below the Key1 cutoff of ${t.cutoff} and never ${flags ? 'flagged' : 'archived'}.`
    : '';
  const flagText = flags ? ` ${orphanFlagText(t, dryRun)}` : '';
  const restoreText = orphanRestoreText(t, dryRun) ? ` ${orphanRestoreText(t, dryRun)}` : '';
  const extra = [
    n(t.failed) ? `${n(t.failed)} failed` : '',
    n(t.notAttempted) ? `${n(t.notAttempted)} left for the next run` : '',
    n(t.noLongerOrphan) ? `${n(t.noLongerOrphan)} no longer orphans when read again` : '',
  ].filter(Boolean);
  return `${orphanNames[t.id] ?? t.id} (${orphanModeText(t, dryRun)}): ${plural(t.withoutParent, `${t.label} has`, `${t.label} records have`)} a quote number that matches no ${t.parentLabel} and no ${t.parentLabel} linked. ${n(t.candidates)} qualify (${condition}): ${acted}, ${n(t.inGrace)} inside the ${n(t.graceHours)}-hour grace period${extra.length ? `, ${extra.join(', ')}` : ''}.${flagText}${kept.length ? ` Left alone: ${kept.join(', ')}.` : ''}${below}${sample}${restoreText}`;
}

/** The mark on created parts deals and the exclusions it waits for, in words; '' when the step has no mark. */
export function partsMarkerText(p) {
  const m = p.marker;
  if (!m) return '';
  const name = `"${m.label}" (${m.property})`;
  const property = m.propertyState === 'exists' || m.propertyState === 'created'
    ? `The deal property is in HubSpot${m.propertyState === 'created' ? ' (created in this run)' : ''}.`
    : m.propertyState === 'missing'
      ? 'The deal property is not in HubSpot yet; the first live run creates it.'
      : 'The deal property could not be created or used in HubSpot.';
  const missing = (m.exclusions || []).filter((w) => !w.ok);
  const exclusions = !(m.exclusions || []).length
    ? ''
    : missing.length === 0
      ? ` The exclusion for marked deals is in place in workflow ${m.exclusions.map((w) => w.workflow).join(' and ')}.`
      : ` The exclusion for marked deals is not in place in workflow ${missing.map((w) => `${w.workflow} (${w.detail})`).join(' and ')}.`;
  const blocked = p.blocked ? ` Until the property exists and every exclusion is in place, nothing is created whatever the mode${p.askedMode === 'apply' ? ' (PARTS_DEAL_MODE asks for apply)' : ''}.` : '';
  return ` Every deal the service creates is marked ${name} = Yes. ${property}${exclusions}${blocked}`;
}

export function partsDealText(p, dryRun) {
  const applying = p.mode === 'apply';
  const by = (counts) => {
    const split = flaggedSplit(counts);
    return `${split.flagged} flagged as parts inquiry, ${split.notFlagged} not flagged (${n(counts?.parts_line)} with a parts line, ${n(counts?.neither)} with none)`;
  };
  const sampled = applying && p.sample !== null && p.sample !== undefined;
  const acted = applying && !dryRun
    ? `${n(p.created)} created (${by(p.createdByClass)})${sampled ? `, ${n(p.outsideSample)} more would be created` : ''}`
    : `${n(applying ? p.planned + n(p.outsideSample) : p.proposed)} would be created (${by(p.proposedByClass)})`;
  const sample = sampled
    ? ` A sample is in force (PARTS_DEAL_ONLY_QUOTE_IDS): only the ${plural(p.sample, 'quote', 'quotes')} it names can get a deal, and the others are only reported.`
    : '';
  // With more than one stage rule: how the deals split over the stages.
  const rules = p.stageRules || [];
  const perStage = applying && !dryRun ? p.createdByStage : p.proposedByStage;
  const split = rules.length > 1 && !p.undecided
    ? ` By stage: ${rules.map((rule) => `${n(perStage?.[rule.id])} in ${rule.label ?? rule.dealstage}`).join(', ')}.`
    : '';
  const missing = rules.filter((rule) => rule.found === false).map((rule) => rule.dealstage);
  const hold = p.held
    ? ` Held, so nothing is created whatever the mode${p.askedMode === 'apply' ? ' (PARTS_DEAL_MODE asks for apply)' : ''}: ${String(p.hold?.reason ?? '').trim()}`
    : '';
  const skipped = n(p.skipped?.quote_number_blank) + n(p.skipped?.quote_number_not_numeric) + n(p.skipped?.quote_number_on_multiple_quotes);
  const backlog = n(p.quotesWithoutDeal) - n(p.notBacklog);
  const extra = [
    n(p.inGrace) ? `${n(p.inGrace)} inside the ${n(p.graceHours)}-hour grace period` : '',
    n(p.existing?.byAssociation) + n(p.existing?.byQuoteNumber) ? `${n(p.existing.byAssociation) + n(p.existing.byQuoteNumber)} already have a deal in HubSpot (${n(p.existing.byAssociation)} associated, ${n(p.existing.byQuoteNumber)} by quote number)` : '',
    n(p.notSelected) ? `${n(p.notSelected)} in a class that gets no deal` : '',
    skipped ? `${skipped} that cannot get one (quote number blank, not a number, or on more than one quote)` : '',
    n(p.failed) ? `${n(p.failed)} failed` : '',
    n(p.notAttempted) ? `${n(p.notAttempted)} left for the next run` : '',
  ].filter(Boolean);
  const stage = p.undecided
    ? ` No ${p.pipeline ? 'stage' : 'pipeline'} is chosen for these deals yet (PARTS_DEAL_${p.pipeline ? 'STAGE' : 'PIPELINE'}, or partsDeal.dealProperties in the mapping), so nothing is created whatever the mode.`
    : p.pipelineFound === false || p.stageFound === false
    ? ` The ${p.pipelineFound === false ? `pipeline ${p.pipeline}` : `stage ${missing.length ? missing.join(', ') : p.dealstage}`} set for parts deals does not exist in HubSpot: no deal can be created until it is corrected (partsDeal.dealProperties in the mapping, or PARTS_DEAL_PIPELINE and PARTS_DEAL_STAGE).`
    : '';
  const scope = p.backlogBefore
    ? `Backlog only: ${backlog} of them were created before ${p.backlogBefore} (${by(p.backlogByClass)}); the ${n(p.notBacklog)} created since are left to the portal's workflow and never get a deal from the service.`
    : 'No backlog date is set, so no quote counts as backlog and none gets a deal.';
  return `Parts deals (${modeText(p.mode, dryRun)}): ${plural(p.quotesWithoutDeal, 'quote has', 'quotes have')} no deal (${by(p.byClass)}). ${scope} ${acted}${extra.length ? `, ${extra.join(', ')}` : ''}.${split}${stage}${hold}${partsMarkerText(p)}${sample}`;
}

export function confidenceText(c) {
  const q = c.quotes || {};
  const l = c.lines || {};
  const quoteHop = c.quoteProperty
    ? `${plural(q.compared, 'quote', 'quotes')} on a deal with a confidence: ${n(q.agree)} carry the same value, ${n(q.blank)} carry none (gap), ${n(q.differs)} carry a different one (mismatch). `
    : '';
  return `Confidence against the deal (monitoring only): ${quoteHop}${plural(l.compared, 'line', 'lines')} compared: ${n(l.agree)} agree, ${n(l.blank)} carry none where the deal has one (gap), ${n(l.differs)} differ (mismatch), ${n(l.dealBlank)} carry one where the deal has none, ${n(l.dealsDisagree)} whose quote is on deals that disagree. In all ${n(c.gaps)} gaps and ${n(c.mismatches)} mismatches; ${n(c.onClosedDeals)} of the exceptions are on closed deals.`;
}

export function dealAmountText(d, dryRun) {
  const applying = d.mode === 'apply';
  const side = (t) => `${n(t?.count)} (${n(t?.up)} up ${signed(t?.upTotal)}, ${n(t?.down)} down ${signed(t?.downTotal)}, net ${signed(t?.net)})`;
  const sampled = applying && d.sample !== null && d.sample !== undefined;
  const acted = applying && !dryRun
    ? `${n(d.updated)} set to the quote amount${d.logged !== undefined && n(d.logged) !== n(d.updated) ? ` (the database log holds ${n(d.logged)} of them)` : ''}${sampled ? `, ${n(d.outsideSample)} more would be set` : ''}`
    : `${n(applying ? d.planned + n(d.outsideSample) : d.proposed)} would be set to the quote amount`;
  const sample = sampled
    ? ` A sample is in force (DEAL_AMOUNT_ONLY_DEAL_IDS): only the ${plural(d.sample, 'deal', 'deals')} it names can be changed, and the others are only reported.`
    : '';
  const extra = [
    n(d.failed) ? `${n(d.failed)} failed` : '',
    n(d.notAttempted) ? `${n(d.notAttempted)} left for the next run` : '',
    n(d.noLongerDiffers) ? `${n(d.noLongerDiffers)} no longer differed when read again` : '',
  ].filter(Boolean);
  return `Deal amounts (${modeText(d.mode, dryRun)}): ${plural(d.dealsWithQuote, 'deal has', 'deals have')} a quote; ${n(d.inSync)} carry the quote amount, ${n(d.differs)} differ: ${acted}${extra.length ? `, ${extra.join(', ')}` : ''}. Open deals ${side(d.open)}; closed deals ${side(d.closed)}; total change ${signed(d.all?.net)}. Held, not changed: ${n(d.heldByReason?.multiple_quotes)} with more than one quote, ${n(d.heldByReason?.multiple_deals)} whose quote is on more than one deal, ${n(d.heldByReason?.quote_amount_zero)} whose quote amount is 0. ${n(d.skipped?.quote_amount_blank)} left alone because the quote has no amount.${sample}`;
}

/**
 * What each step found in a run, in words: [{ id, title, mode, text, list }].
 * steps is { orphanArchive, partsDeal, confidenceCheck, dealAmount } as a run
 * summary carries them; a step that did not run is left out. list is the
 * Review list of the step, when it has one of its own.
 */
export function stepTexts(steps, dryRun) {
  const out = [];
  for (const target of steps?.orphanArchive?.targets || []) {
    out.push({ id: `orphan_${target.id}`, title: orphanNames[target.id] ?? target.id, mode: target.mode, flagging: orphanFlags(target), text: orphanText(target, dryRun), list: null, rule: target.rule });
  }
  if (steps?.partsDeal) out.push({ id: 'parts_deal', title: 'Parts deals', mode: steps.partsDeal.mode, text: partsDealText(steps.partsDeal, dryRun), list: PARTS_DEAL_LIST });
  if (steps?.confidenceCheck) out.push({ id: 'line_confidence', title: 'Confidence', mode: null, text: confidenceText(steps.confidenceCheck), list: LINE_CONFIDENCE_LIST });
  if (steps?.dealAmount && steps.dealAmount.mode) out.push({ id: 'deal_amount', title: 'Deal amounts', mode: steps.dealAmount.mode, text: dealAmountText(steps.dealAmount, dryRun), list: DEAL_AMOUNT_LIST });
  return out;
}

/**
 * The Review lists of the steps, for the admin page: [{ id, title, about,
 * record, mode, statuses, reasons, columns, log }]. record is the kind of
 * record a row is; statuses maps what a row can say to its title; reasons
 * maps it to a Link Health reason; columns describe the cells after the
 * record: { label, kind, value(item), object }, with kind text, money, when,
 * change ([before, after]) or records (record IDs, linked to object). step
 * is the id of the step's text in stepTexts; other is the kind of record on
 * the other side.
 */
export function stepLists(mapping, settings = null) {
  const object = (key) => {
    const obj = mapping.objects[key] || {};
    return { key, label: obj.label || key, objectType: obj.objectType ?? null };
  };
  const lists = [];
  const parts = partsDealPolicy(mapping, settings);
  if (parts) {
    const cfg = mapping.partsDeal;
    lists.push({
      id: PARTS_DEAL_LIST,
      title: 'Parts deals for quotes with no deal',
      about: `A pass over the backlog: an ${object(cfg.header).label} created before ${parts.backlogBefore ?? '(no date set)'} that has no ${object(cfg.deal).label} gets a parts deal like the one the portal's parts inquiry workflow creates, when HubSpot has no deal for it by association or by quote number. Quotes created since are left to that workflow and never get a deal from the service.`,
      sideEffects: cfg.sideEffects || [],
      hold: parts.hold,
      step: 'parts_deal',
      record: object(cfg.header),
      other: object(cfg.deal),
      mode: parts.mode,
      statuses: { proposed: 'Would be created', pending: 'Being created', in_grace: 'Inside the grace period', exists: 'A deal was found', not_selected: 'Class gets no deal', skipped: 'Cannot be created', failed: 'Failed' },
      reasons: cfg.reasons,
      columns: [
        { label: 'Quote number', kind: 'text', value: (item) => item.key },
        { label: 'Quote name', kind: 'text', value: (item) => item.context?.name },
        { label: 'Quote amount', kind: 'money', value: (item) => item.context?.amount },
        { label: 'Parts inquiry', kind: 'text', value: (item) => PARTS_CLASS_TITLES[item.context?.partsClass] ?? item.context?.partsClass },
        { label: 'Quote created', kind: 'when', value: (item) => item.context?.createdAt },
        { label: 'Deal stage', kind: 'text', value: (item) => item.context?.stageLabel },
        { label: 'Close date', kind: 'text', value: (item) => String(item.context?.closeDate ?? '').slice(0, 10) },
        { label: object(cfg.deal).label, kind: 'records', object: object(cfg.deal), value: (item) => item.context?.dealIds },
      ],
      log: { id: 'parts-deals', title: 'Download the deals created' },
    });
  }
  const confidence = mapping.confidenceCheck;
  if (confidence?.enabled) {
    const quoteMapped = Boolean(confidence.quoteProperty && mapping.objects[confidence.header]?.properties?.[confidence.quoteProperty]);
    const shared = [
      { label: 'Deal confidence', kind: 'text', value: (item) => item.context?.dealConfidence },
      { label: object(confidence.deal).label, kind: 'records', object: object(confidence.deal), value: (item) => item.context?.dealIds },
    ];
    const state = { label: 'Deal is', kind: 'text', value: (item) => (item.context?.dealClosed ? 'closed' : 'open') };
    if (quoteMapped) {
      lists.push({
        id: QUOTE_CONFIDENCE_LIST,
        title: 'Quote confidence against deal confidence',
        about: `Monitoring only: nothing is changed. An ${object(confidence.header).label} is compared with the ${object(confidence.deal).label} it is on. A quote with no confidence is a gap; a quote with a different one is a mismatch. Only the exceptions are listed. Values are shown as percentages.`,
        step: 'line_confidence',
        record: object(confidence.header),
        other: object(confidence.deal),
        mode: null,
        statuses: { quote_blank: 'Gap: quote has none', quote_differs: 'Mismatch' },
        reasons: confidence.reasons,
        columns: [
          { label: 'Quote number', kind: 'text', value: (item) => item.key },
          { label: 'Quote confidence', kind: 'text', value: (item) => item.context?.quoteConfidence },
          ...shared,
          state,
        ],
        log: null,
      });
    }
    lists.push({
      id: LINE_CONFIDENCE_LIST,
      title: 'Line confidence against deal confidence',
      about: `Monitoring only: nothing is changed. A line is compared with the ${object(confidence.deal).label} its quote is on. A line with no confidence is a gap; a line with a different one is a mismatch. Only the exceptions are listed. Values are shown as percentages.`,
      step: 'line_confidence',
      record: object(confidence.line),
      other: object(confidence.deal),
      mode: null,
      statuses: { line_blank: 'Gap: line has none', differs: 'Mismatch', deal_blank: 'Deal has none', deals_disagree: "The quote's deals differ" },
      reasons: confidence.reasons,
      columns: [
        { label: 'Quote number', kind: 'text', value: (item) => item.key },
        { label: 'Line confidence', kind: 'text', value: (item) => item.context?.lineConfidence },
        ...(quoteMapped ? [{ label: 'Quote confidence', kind: 'text', value: (item) => item.context?.quoteConfidence }] : []),
        ...shared,
        { label: object(confidence.header).label, kind: 'records', object: object(confidence.header), value: (item) => (item.context?.headerId ? [item.context.headerId] : []) },
        state,
      ],
      log: null,
    });
  }
  const amountMode = dealAmountMode(mapping, settings);
  if (amountMode) {
    const cfg = mapping.dealAmount;
    lists.push({
      id: DEAL_AMOUNT_LIST,
      title: 'Deal amounts that differ from the quote',
      about: `The ${object(cfg.header).label} amount is the source of truth: a ${object(cfg.deal).label} amount that differs from it is set to it, open and closed deals alike. A deal with more than one quote, a quote on more than one deal, and a quote amount of 0 are held instead.`,
      step: 'deal_amount',
      record: object(cfg.deal),
      other: object(cfg.header),
      mode: amountMode,
      // The statuses that wait for a decision by a person, counted with the records on the Review overview.
      decisions: ['multiple_quotes', 'multiple_deals', 'quote_amount_zero'],
      statuses: { proposed: 'Would be set', pending: 'Being set', multiple_quotes: 'Held: more than one quote', multiple_deals: 'Held: quote on more than one deal', quote_amount_zero: 'Held: quote amount is 0', failed: 'Failed' },
      reasons: cfg.reasons,
      columns: [
        { label: 'Quote number', kind: 'text', value: (item) => item.key },
        { label: object(cfg.header).label, kind: 'records', object: object(cfg.header), value: (item) => (item.context?.quotes || []).map((q) => q.id) },
        { label: 'Deal amount now', kind: 'money', value: (item) => item.context?.from },
        { label: 'Quote amount', kind: 'money', value: (item) => (item.status === 'multiple_quotes' ? (item.context?.quotes || []).map((q) => q.amount) : item.context?.to) },
        { label: 'Change', kind: 'change', value: (item) => (item.status === 'multiple_quotes' || item.status === 'quote_amount_zero' ? null : [item.context?.from, item.context?.to]) },
        { label: 'Deal is', kind: 'text', value: (item) => (item.context?.dealClosed ? 'closed' : 'open') },
      ],
      log: { id: 'deal-amounts', title: 'Download the amounts changed' },
    });
  }
  return lists;
}

/** Orphan archive as the admin page shows it: [{ id, title, mode, graceHours, rule, pair, label, flag }], or [] when it is off. */
export function orphanTargets(mapping, settings = null) {
  const policy = orphanArchivePolicy(mapping, settings);
  if (!policy) return [];
  return policy.targets.map((target) => ({
    id: target.id,
    title: orphanNames[target.id] ?? target.id,
    mode: target.mode,
    // The flag a record past the grace period gets instead of being archived; null when the target archives or has none.
    flagging: target.flag && target.mode !== 'apply' ? { property: target.flag.property, label: target.flag.label } : null,
    graceHours: policy.graceHours,
    rule: target.rule.id,
    pair: `${target.rule.from}-${target.rule.to}`.replace(/[^A-Za-z0-9_-]/g, ''),
    objectKey: target.objectKey,
    label: mapping.objects[target.objectKey]?.label || target.objectKey,
    objectType: mapping.objects[target.objectKey]?.objectType ?? null,
    reasons: policy.reasons,
    flag: target.archiveWhen && !isPlaceholder(target.archiveWhen.property) ? target.archiveWhen.property : null,
    includeBlank: target.archiveWhen?.includeBlank === true,
    log: { id: `archived-${target.id}`, title: `Download the ${orphanNames[target.id].toLowerCase()} archived` },
  }));
}
