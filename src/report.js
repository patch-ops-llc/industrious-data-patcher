import fs from 'node:fs';
import path from 'node:path';
import { BUCKETS, fillAction, healthShare } from './linkReasons.js';
import { dealQuoteNumberHoldText } from './review.js';
import { flaggedSplit, modeText, orphanFlags, orphanFlagText, orphanModeText, orphanRestoreText, PARTS_CLASS_TITLES, stepTexts } from './steps.js';
import { runStamp } from './util.js';

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function table(headers, rows) {
  const lines = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  return lines.join('\n');
}

const MAX_REPORT_ROWS = 500;

function amountChange(from, to) {
  const delta = Math.round((Number(to || 0) - Number(from || 0)) * 100) / 100;
  return Number.isFinite(delta) ? delta : '';
}

const shown = (value) => (value === '' || value === null || value === undefined ? '(blank)' : value);
const count = (value) => Number(value) || 0;

const ORPHAN_RESULTS = {
  proposed: 'would be archived',
  pending: 'is archived on a coming live run',
  in_grace: 'inside the grace period',
  archived: 'archived',
  failed: 'failed',
  flagged: 'waiting for its quote header: carries the flag',
  flag_pending: 'waiting for its quote header: the flag is set on a coming live run',
  flag_failed: 'HubSpot refused the flag',
  flag_held: 'not flagged: carries a percent confidence',
  flag_cleared: 'flag cleared: linked to its quote, or no longer qualifies',
  flag_clear_pending: 'the flag is cleared on a coming live run',
  flag_clear_failed: 'HubSpot refused to clear the flag',
  flag_clear_held: 'flag not cleared: carries a percent confidence',
};

const RESTORE_RESULTS = {
  restored: 'created again, flagged',
  pending: 'would be created again, flagged',
  held: 'not created again',
  raced: 'sent by Jitterbit while the service looked',
  waiting: 'left for Jitterbit to send again',
  failed: 'failed',
  no_key: 'no unique key in the log',
};

/** The properties the service owns: whether each is in HubSpot, and what the run did about it. */
function ownedPropertiesSection(owned, dry) {
  const lines = ['## Properties the service owns', ''];
  lines.push('The service marks records with checkboxes of its own (ownedProperties in the mapping). Nothing else writes them: not Jitterbit, and no workflow. A live run creates one that is missing; one that exists is never changed.');
  lines.push('');
  const states = {
    exists: 'in HubSpot',
    created: 'created in this run',
    missing: dry ? 'not in HubSpot; a live run creates it' : 'not in HubSpot',
    unusable: 'in HubSpot, and not usable',
    failed: 'could not be read or created',
  };
  lines.push(table(
    ['Object', 'Label', 'Internal name', 'State'],
    owned.map((p) => [`${p.objectLabel} (${p.objectType})`, p.label, p.name, `${states[p.status] ?? p.status}${p.error ? `: ${p.error}` : ''}`]),
  ));
  lines.push('');
  return lines;
}

/** Orphan lines and tasks: what qualifies, what was flagged, archived or would be, and what is left alone. */
function orphanSection(o, dry) {
  const lines = ['## Orphan lines and tasks', ''];
  const flagged = o.targets.filter(orphanFlags);
  lines.push(flagged.length
    ? `A line or task whose quote number is on no Epicor Quote, and that has no Epicor Quote linked, is an orphan: Epicor sends lines and tasks as soon as they exist and the quote only once it is quoted. Once an orphan is older than ${o.graceHours} hours (the grace period, so a header arriving in the same sync is not raced) the service sets the checkbox "${flagged[0].flag.label}" on it, and clears it as soon as the record is linked to its quote. A flagged record counts as expected in Link Health, and a dashboard can leave flagged records out. Orphans are no longer archived (Zach's decision of 2026-12-16). Every flag set or cleared is logged in the staging database (record_flag_changes).`
    : `A line or task whose quote number is on no Epicor Quote, and that has no Epicor Quote linked, is an orphan. It is archived in HubSpot once it is older than ${o.graceHours} hours (the grace period, so a header arriving in the same sync is not raced). When Jitterbit sends the record again, HubSpot creates a new record, which is linked once its header exists. Every archive is logged in the staging database (record_archives) with the values the record had.`);
  lines.push('');
  for (const t of o.targets) {
    const applying = t.mode === 'apply';
    const flags = orphanFlags(t);
    lines.push(`### ${t.id === 'lines' ? 'Orphan lines' : 'Orphan tasks'}: ${orphanModeText(t, dry)}`);
    lines.push('');
    const sampled = applying && t.sample !== null && t.sample !== undefined;
    const acted = flags
      ? ['Past the grace period', t.proposed]
      : applying && !dry ? [`Archived${sampled ? ' (sample)' : ''}`, `${t.archived}${t.archived ? ` (${count(t.logged)} logged in the database)` : ''}${sampled ? `; ${count(t.outsideSample)} more would be` : ''}`] : ['Would be archived', applying ? t.planned + count(t.outsideSample) : t.proposed];
    if (t.id === 'lines') {
      lines.push(table(
        ['Lines with no header', 'Quoted is false', 'Quoted is blank', 'Qualify', acted[0], `Inside the ${t.graceHours}-hour grace period`, 'Left alone: quoted', 'Failed'],
        [[t.withoutParent, t.flagFalse, t.flagBlank, t.candidates, acted[1], t.inGrace, count(t.kept?.flagNotFalse), t.failed]],
      ));
      lines.push('');
      lines.push(t.flagMissing
        ? 'The Quoted flag is not mapped, so no line qualifies.'
        : t.archiveWhen?.includeBlank
          ? 'A blank Quoted flag counts as not quoted (orphanArchive.lines.archiveWhen.includeBlank in the mapping); blank and false are counted apart.'
          : 'A blank Quoted flag does not count as not quoted (orphanArchive.lines.archiveWhen.includeBlank in the mapping).');
      if (count(t.kept?.flagNotRead)) lines.push(`${t.kept.flagNotRead} line(s) were left alone because their Quoted flag could not be read from HubSpot.`);
    } else {
      lines.push(table(
        ['Tasks with no header, Key1 not below the cutoff', 'Qualify', acted[0], `Inside the ${t.graceHours}-hour grace period`, `Below the Key1 cutoff (never ${flags ? 'flagged' : 'archived'})`, 'Key1 blank or not a number (left alone)', 'Failed'],
        [[t.withoutParent, t.candidates, acted[1], t.inGrace, count(t.kept?.belowCutoff), count(t.kept?.keyNotANumber), t.failed]],
      ));
      lines.push('');
      lines.push(t.cutoff === null || t.cutoff === undefined
        ? 'The task rule has no Key1 cutoff, so every orphan task qualifies.'
        : `Only tasks whose Key1 is a number at or above ${t.cutoff} ${flags ? 'are flagged' : 'are archived'}. ${count(t.kept?.belowCutoff)} task(s) below it also carry a quote number that is on no Epicor Quote; they are reported here and never ${flags ? 'flagged' : 'archived'}.`);
    }
    lines.push('');
    if (flags) {
      lines.push(orphanFlagText(t, dry));
      lines.push('');
    }
    const restoreText = orphanRestoreText(t, dry);
    if (restoreText) {
      lines.push(`${restoreText} HubSpot has no API that takes a record out of the recycling bin, so a record that did not come back is created again with the values it had and the same unique Epicor key; the new record has a new ID. The archived copies of records that came back stay in the recycling bin. What became of each archive is kept in record_archives (outcome).`);
      lines.push('');
      const listed = (t.restore.items || []).filter((r) => r.result !== 'returned').slice(0, MAX_REPORT_ROWS);
      if (listed.length) {
        lines.push(table(
          ['Archived record ID', t.id === 'lines' ? 'Line item ID' : 'Task ID', 'Quote number', 'Archived at', 'Result', 'Record now'],
          listed.map((r) => [r.archivedId, shown(r.recordKey), shown(r.quoteNumber), r.archivedAt || '', `${RESTORE_RESULTS[r.result] ?? r.result}${r.source === 'log' ? ' (values from the log)' : ''}${r.detail ? `: ${r.detail}` : ''}${r.error ? `: ${r.error}` : ''}`, r.liveId ?? '']),
        ));
        lines.push('');
      }
    }
    const more = [
      sampled ? `A sample is in force (${t.id === 'lines' ? 'ORPHAN_LINE_ARCHIVE_ONLY_IDS' : 'ORPHAN_TASK_ARCHIVE_ONLY_IDS'} names ${t.sample} record(s)): only those can be archived, and the other ${count(t.outsideSample)} that qualify are reported and not archived until the variable is removed` : '',
      count(t.kept?.blankQuoteNumber) ? `${t.kept.blankQuoteNumber} record(s) with no quote number are not orphans by this rule and are left alone` : '',
      count(t.notAttempted) ? `${t.notAttempted} more were left for the next run (orphanArchive.maxPerRun, or --limit)` : '',
      count(t.noLongerOrphan) ? `${t.noLongerOrphan} were no longer orphans when HubSpot was read again, and were not archived` : '',
    ].filter(Boolean);
    if (more.length) {
      lines.push(`${more.join('. ')}.`);
      lines.push('');
    }
    if (t.items.length) {
      const rows = t.items.slice(0, MAX_REPORT_ROWS);
      lines.push(table(
        [`${t.label} ID`, t.id === 'lines' ? 'Line item ID' : 'Task ID', 'Quote number', t.id === 'lines' ? 'Quoted' : 'Key1', 'Created', 'Result'],
        rows.map((r) => [r.id, shown(r.recordKey), shown(r.quoteNumber), t.id === 'lines' ? shown(r.flag) : shown(r.key1), r.createdAt || '', `${ORPHAN_RESULTS[r.result] ?? r.result}${r.error ? `: ${r.error}` : ''}`]),
      ));
      lines.push('');
      if (t.items.length > MAX_REPORT_ROWS || t.itemsTruncated) {
        lines.push(`The first ${MAX_REPORT_ROWS} are shown; all of them are in the orphans CSV.`);
        lines.push('');
      }
    }
  }
  return lines;
}

const PARTS_RESULTS = {
  proposed: 'would be created',
  pending: 'is created on a coming live run',
  in_grace: 'inside the grace period',
  exists: 'a deal was found',
  not_selected: 'not in scope',
  skipped: 'cannot be created',
  created: 'created',
  failed: 'failed',
};

/** Parts deals: the backlog by flag, what would be created, where, and which workflows a created deal sets off. */
function partsDealSection(p, dry) {
  const applying = p.mode === 'apply';
  const lines = [`## Parts deals for quotes with no deal: ${modeText(p.mode, dry)}`, ''];
  lines.push(`A pass over the backlog. The portal's workflow creates a parts deal when a quote is flagged as a parts inquiry, once per quote; the quotes it never picked up stay without a deal. Only an ${p.quoteLabel} created before ${p.backlogBefore ?? '(no date set)'} can get a deal from the service (partsDeal.backlogCreatedBefore, or PARTS_DEAL_BACKLOG_BEFORE). A quote created on or after that day never does, so the service and the workflow cannot both create a deal for one quote.`);
  lines.push('');
  const row = (name, counts) => {
    const split = flaggedSplit(counts);
    return [name, split.flagged + split.notFlagged, split.flagged, split.notFlagged, count(counts?.parts_line), count(counts?.neither)];
  };
  const acted = applying && !dry ? row('Created', p.createdByClass) : row('Would be created', p.proposedByClass);
  lines.push(table(
    ['', 'Quotes', 'Flagged as parts inquiry', 'Not flagged', 'Not flagged: has a parts line', 'Not flagged: no parts line'],
    [row('No deal', p.byClass), row(`In the backlog (created before ${p.backlogBefore ?? 'n/a'})`, p.backlogByClass), acted],
  ));
  lines.push('');
  const scope = PARTS_DEAL_ORDER.filter((name) => (p.createFor || []).includes(name)).map((name) => PARTS_CLASS_TITLES[name].toLowerCase());
  lines.push(`In scope (partsDeal.createFor, or PARTS_DEAL_CREATE_FOR): ${scope.length ? scope.join('; ') : 'nothing'}. ${count(p.notSelected)} backlog quote(s) are outside it. ${count(p.notBacklog)} quote(s) with no deal were created on or after the backlog day and are left to the workflow.`);
  lines.push('');
  const found = count(p.existing?.byAssociation) + count(p.existing?.byQuoteNumber);
  const skipped = p.skipped || {};
  lines.push(`Before a deal is proposed or created, HubSpot is asked again whether the quote has a deal, by association and by quote number (${p.dealLabel} quote_num): ${found} quote(s) turned out to have one (${count(p.existing?.byAssociation)} associated, ${count(p.existing?.byQuoteNumber)} by quote number). ${count(p.inGrace)} are inside the ${p.graceHours}-hour grace period. Cannot get a deal: ${count(skipped.quote_number_blank)} with no quote number, ${count(skipped.quote_number_not_numeric)} whose quote number is not a number, ${count(skipped.quote_number_on_multiple_quotes)} whose quote number is on more than one quote without a deal.${count(p.failed) ? ` ${p.failed} failed.` : ''}${count(p.notAttempted) ? ` ${p.notAttempted} more were left for the next run (partsDeal.maxPerRun, or --limit).` : ''}`);
  lines.push('');
  const where = (id, label) => (id ? `${id}${label ? ` (${label})` : ''}` : 'not chosen');
  const rules = p.stageRules || [];
  const byRules = rules.length > 0 && !p.dealstage;
  const wrong = !p.undecided && (p.pipelineFound === false || p.stageFound === false) ? ' That pipeline or stage does not exist in HubSpot, so nothing can be created until it is corrected.' : '';
  if (byRules) {
    lines.push(`Where a created deal would go: pipeline ${where(p.pipeline, p.pipelineLabel)}, and a stage by what the quote says: the first stage rule that fits decides (partsDeal.dealProperties.stages in the mapping). This is configuration, not a decision made by the service; PARTS_DEAL_STAGE, when set, is one stage for every deal.${wrong}`);
    lines.push('');
    const perStage = applying && !dry ? p.createdByStage : p.proposedByStage;
    const also = (values) => Object.entries(values || {}).map(([name, value]) => `${name} = ${value}`).join(', ') || 'nothing more';
    lines.push(table(
      ['Stage', 'For a quote whose', 'Also set on the deal', 'Close date', applying && !dry ? 'Created' : 'Would be created'],
      rules.map((rule) => [where(rule.dealstage, rule.label), rule.when ?? 'every other quote', also(rule.static), rule.closeDateFrom?.length ? `${rule.closeDateFrom.join(', else ')}; when blank, the day the deal is created` : `${p.closeDateDays} days after the deal is created`, count(perStage?.[rule.id])]),
    ));
  } else {
    lines.push(`Where a created deal would go: pipeline ${where(p.pipeline, p.pipelineLabel)}, stage ${where(p.dealstage, p.stageLabel ?? rules[0]?.label)}, close date ${p.closeDateDays} days out. This is configuration, not a decision made by the service: partsDeal.dealProperties in the mapping, or PARTS_DEAL_PIPELINE and PARTS_DEAL_STAGE.${p.undecided ? ' Until both are set nothing is created, whatever the mode.' : ''}${wrong}`);
  }
  if ((p.stages || []).length) lines.push(`Stages of that pipeline: ${p.stages.map((s) => `${s.label} (${s.id})`).join('; ')}.`);
  lines.push('');
  if (p.marker) {
    const m = p.marker;
    const states = { exists: 'is in HubSpot', created: 'was created in this run', missing: 'is not in HubSpot yet; the first live run creates it' };
    lines.push(`Every deal the service creates is marked "${m.label}" = Yes (deal property ${m.property}), in the same request that creates the deal, so no workflow sees the deal without the mark. Nothing else writes that property. The property ${states[m.propertyState] ?? 'could not be created or used in HubSpot'}.`);
    lines.push('');
    if ((m.exclusions || []).length) {
      lines.push('Workflows that must leave marked deals out before any deal is created (read from HubSpot in this run, read-only):');
      lines.push('');
      lines.push(table(
        ['Workflow', 'Switched on', 'Revision', 'Exclusion in place', 'Detail'],
        m.exclusions.map((w) => [[w.workflow, w.name].filter(Boolean).join(' '), w.enabled === null ? 'unknown' : w.enabled ? 'yes' : 'no', w.revision ?? '', w.ok ? 'yes' : 'NO', w.detail]),
      ));
      lines.push('');
    }
    if (p.blocked) {
      lines.push(`**Nothing is created, whatever the mode${p.askedMode === 'apply' ? ' (PARTS_DEAL_MODE asks for apply)' : ''}: the mark's property or an exclusion is not in place.** The exclusion to add in each workflow: inside the existing filter on the associated deal, with AND, "${m.label}" is unknown.`);
      lines.push('');
    }
  }
  if (p.sample !== null && p.sample !== undefined) {
    lines.push(`A sample is in force (PARTS_DEAL_ONLY_QUOTE_IDS names ${p.sample} quote(s)): only those can get a deal, and the other ${count(p.outsideSample)} that would get one are reported and not created until the variable is removed.`);
    lines.push('');
  }
  if (p.held) {
    lines.push(`**Held: nothing is created, whatever the mode${p.askedMode === 'apply' ? ' (PARTS_DEAL_MODE asks for apply)' : ''}.** ${String(p.hold?.reason ?? '').trim()} The hold is partsDeal.hold in the mapping.`);
    lines.push('');
    for (const finding of p.hold?.findings || []) lines.push(`- ${finding}`);
    if ((p.hold?.findings || []).length) lines.push('');
  }
  if ((p.sideEffects || []).length) {
    lines.push('Workflows a created deal would set off in HubSpot, or that were checked:');
    lines.push('');
    lines.push(table(['Workflow', 'Effect on a created parts deal'], p.sideEffects.map((w) => [[w.workflow, w.name].filter(Boolean).join(' '), w.effect])));
    lines.push('');
  }
  if (p.items.length) {
    const order = ['failed', 'created', 'proposed', 'pending', 'exists', 'skipped', 'in_grace', 'not_selected'];
    const rows = [...p.items].sort((a, b) => order.indexOf(a.result) - order.indexOf(b.result)).slice(0, MAX_REPORT_ROWS);
    lines.push(table(
      [`${p.quoteLabel} ID`, 'Quote number', 'Quote name', 'Quote amount', 'Parts inquiry', 'Quote created', 'Deal stage', 'Close date', 'Result'],
      rows.map((r) => [r.id, shown(r.quoteNumber), r.name || '', shown(r.amount), PARTS_CLASS_TITLES[r.partsClass] ?? r.partsClass, r.createdAt || '', r.stageLabel || '', String(r.closeDate ?? '').slice(0, 10), `${PARTS_RESULTS[r.result] ?? r.result}${r.detail ? `: ${r.detail}` : ''}${r.error ? `: ${r.error}` : ''}${r.dealIds?.length ? ` (${p.dealLabel} ${r.dealIds.join(', ')})` : ''}`]),
    ));
    lines.push('');
    if (p.items.length > MAX_REPORT_ROWS || p.itemsTruncated) {
      lines.push(`The first ${MAX_REPORT_ROWS} are shown; all of them are in the parts deals CSV.`);
      lines.push('');
    }
  }
  return lines;
}

const PARTS_DEAL_ORDER = ['parts_flag', 'parts_line', 'neither'];

const CONFIDENCE_RESULTS = {
  quote_blank: 'gap: the quote has none',
  quote_differs: 'mismatch',
  line_blank: 'gap: the line has none',
  differs: 'mismatch',
  deal_blank: 'the deal has none',
  deals_disagree: "the quote's deals differ",
};

/** Confidence: monitoring only. Gaps (a blank value) apart from mismatches (a different value). */
function confidenceSection(c) {
  const lines = ['## Confidence against the deal (monitoring only)', ''];
  lines.push(`Nothing is changed by this check. In HubSpot the confidence travels from the ${c.dealLabel} to its quote and from the quote to its lines, each hop a workflow. The first hop only runs when the confidence changes on the ${c.dealLabel}, so a quote linked afterwards never gets it. A missing value is counted as a gap, apart from a value that differs (a mismatch). Values are compared as percentages.`);
  lines.push('');
  const q = c.quotes || {};
  const l = c.lines || {};
  const rows = [];
  if (c.quoteProperty) rows.push([`${c.quoteLabel} on a ${c.dealLabel} that has a confidence`, count(q.compared), count(q.agree), count(q.blank), count(q.differs)]);
  rows.push([`${c.lineLabel} under those quotes, and lines that carry a confidence`, count(l.compared), count(l.agree), count(l.blank), count(l.differs)]);
  lines.push(table(['', 'Compared', 'Agree', 'Gap: blank', 'Mismatch: different value'], rows));
  lines.push('');
  lines.push(`${count(c.dealsWithConfidence)} ${c.dealLabel} record(s) that are on a quote carry a confidence. In all ${count(c.gaps)} gap(s) and ${count(c.mismatches)} mismatch(es). Also listed: ${count(l.dealBlank)} line(s) that carry a confidence where the ${c.dealLabel} has none, and ${count(l.dealsDisagree)} whose quote is on deals with different confidences. ${count(c.onClosedDeals)} of the exceptions are on closed deals.`);
  lines.push('');
  const listed = [...(c.quoteItems || []).filter((r) => r.reason === 'quote_differs'), ...(c.items || []).filter((r) => r.reason !== 'line_blank')].slice(0, MAX_REPORT_ROWS);
  if (listed.length) {
    lines.push('Mismatches and other exceptions (the gaps are in the confidence CSV):');
    lines.push('');
    lines.push(table(
      ['Record', 'Record ID', 'Quote number', 'Line confidence', 'Quote confidence', 'Deal confidence', `${c.dealLabel} ID`, 'Deal is', 'Exception'],
      listed.map((r) => [r.reason.startsWith('quote_') ? c.quoteLabel : c.lineLabel, r.id, shown(r.quoteNumber), shown(r.lineConfidence), shown(r.quoteConfidence), shown(r.dealConfidence), r.dealIds.join(', '), r.dealClosed ? 'closed' : 'open', CONFIDENCE_RESULTS[r.reason] ?? r.reason]),
    ));
    lines.push('');
  }
  if (c.itemsTruncated) {
    lines.push('There are more exceptions than a run lists; the counts above are complete.');
    lines.push('');
  }
  return lines;
}

const AMOUNT_RESULTS = {
  proposed: 'would be set',
  pending: 'is set on a coming live run',
  updated: 'set',
  failed: 'failed',
  multiple_quotes: 'held: the deal has more than one quote',
  multiple_deals: 'held: the quote is on more than one deal',
  quote_amount_zero: 'held: the quote amount is 0',
};

/** Deal amounts: the quote amount is the source of truth. Open against closed, the dollar change, and what is held. */
function dealAmountSection(d, dry) {
  const applying = d.mode === 'apply';
  const lines = [`## Deal amounts${d.item ? ` (Item ${d.item})` : ''}: ${modeText(d.mode, dry)}`, ''];
  lines.push(`The ${d.quoteLabel} amount is the source of truth for the amount of the ${d.dealLabel} it is on. Where the two differ, the ${d.dealLabel} amount is set to the quote amount: open and closed deals alike, whatever the size of the change. A ${d.dealLabel} amount is never set to 0: a quote amount of 0 is held. Every change is logged in the staging database (deal_amount_changes) with the amount before and after, so it can be put back.`);
  lines.push('');
  const sampled = applying && d.sample !== null && d.sample !== undefined;
  lines.push(table(
    [`${d.dealLabel} records with a quote`, 'Carry the quote amount', 'Differ and can be set', ...(applying && !dry ? ['Set to the quote amount', 'Logged in the database', ...(sampled ? ['Would be set (outside the sample)'] : [])] : ['Would be set']), 'Held: more than one quote', 'Held: quote on more than one deal', 'Held: quote amount is 0', 'Quote has no amount (left alone)', 'Failed'],
    [[d.dealsWithQuote, d.inSync, d.differs, ...(applying && !dry ? [d.updated, count(d.logged), ...(sampled ? [count(d.outsideSample)] : [])] : [applying ? d.planned + count(d.outsideSample) : d.proposed]), count(d.heldByReason?.multiple_quotes), count(d.heldByReason?.multiple_deals), count(d.heldByReason?.quote_amount_zero), count(d.skipped?.quote_amount_blank), d.failed]],
  ));
  lines.push('');
  if (sampled) {
    lines.push(`A sample is in force (DEAL_AMOUNT_ONLY_DEAL_IDS names ${d.sample} deal(s)): only those can be changed. The other ${count(d.outsideSample)} that differ are reported and not changed until the variable is removed.`);
    lines.push('');
  }
  const side = (name, t) => [name, count(t?.count), count(t?.up), count(t?.upTotal), count(t?.down), count(t?.downTotal), count(t?.net)];
  lines.push('The deals that differ, before anything is changed:');
  lines.push('');
  lines.push(table(['', 'Deals', 'Amount goes up', 'Total up', 'Amount goes down', 'Total down', 'Net change'], [side('Open deals', d.open), side('Closed deals', d.closed), side('All', d.all)]));
  lines.push('');
  const more = [
    count(d.notAttempted) ? `${d.notAttempted} more were left for the next run (dealAmount.maxPerRun, or --limit)` : '',
    count(d.noLongerDiffers) ? `${d.noLongerDiffers} no longer differed, or were no longer one quote on one deal, when HubSpot was read again, and were not changed` : '',
  ].filter(Boolean);
  if (more.length) {
    lines.push(`${more.join('. ')}.`);
    lines.push('');
  }
  if (d.heldCount > 0) {
    lines.push(`Held, not changed: ${count(d.heldByReason?.multiple_quotes)} ${d.dealLabel} record(s) with more than one ${d.quoteLabel} and ${count(d.heldByReason?.multiple_deals)} whose ${d.quoteLabel} is on more than one ${d.dealLabel}, because there is no one amount to take; and ${count(d.heldByReason?.quote_amount_zero)} whose ${d.quoteLabel} amount is 0 while the ${d.dealLabel} carries another amount, because a quote amount of 0 does not say what the deal is worth. They are in the deal amounts CSV and, after a live run, on the Review page.`);
    lines.push('');
  }
  const rows = [...(d.failures || []).map((r) => ({ ...r, result: 'failed' })), ...(d.changes || []).map((r) => ({ ...r, result: applying && !dry ? 'updated' : (applying ? 'pending' : 'proposed') }))];
  rows.sort((a, b) => (a.result === 'failed' ? 0 : 1) - (b.result === 'failed' ? 0 : 1) || Math.abs(Number(amountChange(b.from, b.to)) || 0) - Math.abs(Number(amountChange(a.from, a.to)) || 0));
  if (rows.length) {
    lines.push('Largest changes first:');
    lines.push('');
    lines.push(table(
      [`${d.dealLabel} ID`, `${d.quoteLabel} ID`, 'Quote number', 'Deal is', 'Deal amount before', 'Deal amount after', 'Change', 'Result'],
      rows.slice(0, MAX_REPORT_ROWS).map((r) => [r.dealId, r.headerId, shown(r.quoteNumber), r.dealClosed ? 'closed' : 'open', shown(r.from), shown(r.to), amountChange(r.from, r.to), `${AMOUNT_RESULTS[r.result]}${r.error ? `: ${r.error}` : ''}`]),
    ));
    lines.push('');
    if (rows.length > MAX_REPORT_ROWS) {
      lines.push(`The first ${MAX_REPORT_ROWS} are shown; all ${rows.length} are in the deal amounts CSV.`);
      lines.push('');
    }
  }
  return lines;
}

const QUOTE_CONTACT_REASONS = {
  blank_contact_number: 'Skipped: the quote has no contact number (blank or 0)',
  blank_customer: 'Skipped: the quote has no customer number',
  customer_level_only: 'Matched the customer-level contact (the only one with that number)',
  ship_to_only: "Matched the contact on the quote's ship-to (the only one with that number)",
  both_on_or_after_cutover: 'Both exist, quote dated on or after the cutover date: customer-level contact',
  both_before_cutover_ship_to: 'Both exist, quote dated before the cutover date: ship-to contact (tie policy prefer_ship_to)',
  both_before_cutover_customer_level: 'Both exist, quote dated before the cutover date: customer-level contact (tie policy prefer_customer_level)',
  both_no_quote_date_ship_to: 'Both exist, quote has no usable quote date: ship-to contact (tie policy prefer_ship_to)',
  both_no_quote_date_customer_level: 'Both exist, quote has no usable quote date: customer-level contact (tie policy prefer_customer_level)',
  duplicate_contacts: 'Held: more than one Epicor Contact carries the same customer, ship-to and contact number',
  both_before_cutover: 'Held: both exist and the quote is dated before the cutover date',
  both_no_quote_date: 'Held: both exist and the quote has no usable quote date',
  on_other_ship_to: 'Unmatched: the contact number exists on another ship-to of that customer',
  contact_number_not_found: 'Unmatched: that customer has no contact with this contact number',
  customer_has_no_contacts: 'Unmatched: the customer has no Epicor Contact in HubSpot',
};

export function quoteContactReasonText(reason) {
  return QUOTE_CONTACT_REASONS[reason] ?? reason;
}

/** The counts of a quote-to-contact rule, in the words used everywhere they are shown. */
export function quoteContactLine(rule, dryRun) {
  const q = rule.quoteContact;
  return `${q.evaluated} evaluated, ${q.skipped} skipped (contact number blank or 0), ${q.alreadyLinked} already linked, ${dryRun ? q.wouldLink : q.linked} ${dryRun ? 'would be linked' : 'linked'}, ${q.held} held for review, ${q.unmatched} unmatched`;
}

function quoteContactSection(rule, dry) {
  const q = rule.quoteContact;
  const lines = [`## ${rule.label}${rule.item ? ` (Item ${rule.item})` : ''}`, ''];
  lines.push('Add-only: the Epicor Contact a quote names is added next to the contacts the quote already has; no contact association is removed. A quote names its contact by customer number, ship-to number and contact number (Epicor QuoteHed.PrcConNum, the primary / sold-to customer contact).');
  lines.push('');
  lines.push(`When the contact number exists both at customer level and on the quote's ship-to: quotes dated on or after ${q.cutoverDate} get the customer-level contact; ${q.tiePolicy === 'hold'
    ? 'quotes dated before it, and quotes without a usable quote date, are held for review (tie policy hold)'
    : `quotes dated before it, and quotes without a usable quote date, get the ${q.tiePolicy === 'prefer_ship_to' ? 'ship-to' : 'customer-level'} contact (tie policy ${q.tiePolicy})`}.`);
  lines.push('');
  lines.push(table(
    ['Quotes checked', 'Skipped (contact number blank or 0, or no customer number)', 'Evaluated', 'Already linked', dry ? 'Would be linked' : 'Linked', 'Held for review', 'Unmatched', 'Failed'],
    [[rule.sources, q.skipped, q.evaluated, q.alreadyLinked, dry ? q.wouldLink : q.linked, q.held, q.unmatched, rule.failed]],
  ));
  lines.push('');
  const reasons = Object.entries(q.reasons || {}).filter(([, n]) => n > 0);
  if (reasons.length) {
    lines.push(table(['How each quote was decided', 'Quotes'], reasons.map(([reason, n]) => [quoteContactReasonText(reason), n])));
    lines.push('');
  }
  if (q.held > 0) {
    lines.push(`${q.heldWithCandidateLinked || 0} of the ${q.held} held quote(s) already carry at least one of their candidate contacts in HubSpot.`);
    lines.push('');
  }
  lines.push('Skipped quotes name no contact, so nothing is linked for them. Link health lists each with its reason and what to do (the gaps CSV and, after a live run, the Review page). Held and unmatched quotes are in the unresolved CSV with their candidate contacts and, after a live run, on the Review page.');
  lines.push('');
  return lines;
}

/** What a rule's skipBelow option leaves out, in words: "key1 is a number below 6000". */
export function skipReason(skip) {
  return `${skip.property} is a number below ${skip.cutoff}`;
}

/** The skipped and evaluated counts of a rule with skipBelow, in the words used everywhere they are shown. */
export function skipLine(rule) {
  const skipped = rule.skipped || 0;
  return `${skipped} skipped, not evaluated (${skipReason(rule.skip)}), ${rule.sources - skipped} evaluated`;
}

/** The records a rule with linkedWithoutKey counts as linked without an ID, in the words used everywhere they are shown. */
export function linkedWithoutKeyLine(rule) {
  const other = rule.linkedWithoutKey;
  return `${other.linked || 0} record(s) with a blank Epicor ID count as linked, because HubSpot already has each of them associated with the record whose ${other.to} equals its ${other.from}. They are counted under "already associated", are healthy in Link health and are not counted under "Blank Epicor ID". No association is created by ${other.from}.`;
}

function dealQuoteNumberSection(q, dry) {
  const lines = ['## Deal quote numbers', ''];
  lines.push(`The quote number of an ${q.quoteLabel} (${q.quoteProperty}) is written onto the ${q.dealLabel} it is associated with (${q.dealProperty}), for associations this run made and for associations that were there already. It is written only when the ${q.dealLabel} is associated with exactly one ${q.quoteLabel} and ${q.dealProperty} is blank. A value that is already on a ${q.dealLabel} is never overwritten, and no association is changed.`);
  lines.push('');
  lines.push(table(
    [`${q.dealLabel} records with an ${q.quoteLabel}`, 'Already carry the quote number', dry ? 'Would be written' : 'Written', 'Held for review', 'Failed'],
    [[q.dealsWithQuote, q.inSync, dry ? q.planned : q.written, q.heldCount, q.failed]],
  ));
  lines.push('');
  if (q.heldCount > 0) {
    const by = q.heldByReason || {};
    lines.push(`Held for review, nothing written: ${by.multiple_quotes || 0} with more than one ${q.quoteLabel} and no quote number, ${by.different_value || 0} that already carry a different number, ${by.not_a_number || 0} whose quote number is not a number. They are in the deal quote numbers CSV and, after a live run, on the Review page.`);
    lines.push('');
    lines.push(table(
      [`${q.dealLabel} ID`, `${q.dealProperty} now`, `${q.quoteLabel} IDs`, 'Quote numbers', 'Why held'],
      q.held.slice(0, MAX_REPORT_ROWS).map((h) => [h.dealId, shown(h.dealValue), h.quotes.map((x) => x.id).join(', '), h.quotes.map((x) => shown(x.quoteNumber)).join(', '), dealQuoteNumberHoldText(h, q)]),
    ));
    lines.push('');
    if (q.heldCount > MAX_REPORT_ROWS) {
      lines.push(`The first ${MAX_REPORT_ROWS} are shown; all of them are in the deal quote numbers CSV.`);
      lines.push('');
    }
  }
  if (q.notAttempted > 0) {
    lines.push(`${q.notAttempted} more ${q.dealLabel} record(s) need their quote number and were left for a run without --limit.`);
    lines.push('');
  }
  const skipped = Object.entries(q.skipped || {}).filter(([, n]) => n > 0);
  if (skipped.length) {
    lines.push('Left alone:');
    for (const [reason, n] of skipped) lines.push(`- ${reason}: ${n}`);
    lines.push('');
  }
  return lines;
}

/** Before and after counts for one rule. In dry run "after" is the projection. */
export function ruleCounts(rule, dryRun) {
  const createdSources = dryRun ? rule.planned : rule.created + rule.createdUnverified;
  return {
    checked: rule.sources,
    before: rule.alreadyAssociated,
    filled: createdSources,
    after: rule.alreadyAssociated + createdSources,
    noTarget: rule.noTarget,
    noMatchButAssociated: rule.noMatchButAssociated || 0,
    multipleTargets: rule.multipleTargets,
    missingKey: rule.missingKey,
    multipleTargetKeys: rule.multipleTargetKeys || 0,
    associatedElsewhere: rule.associatedElsewhere || 0,
    addedAlongsideOther: rule.addedAlongsideOther || 0,
    notAttempted: rule.notAttempted || 0,
    failed: rule.failed,
  };
}

/** The run summary without the per-record lists, as stored in the staging database. */
export function compactSummary(summary) {
  const { gaps, ...rest } = summary;
  return {
    ...rest,
    gapCount: (gaps || []).length,
    rules: (summary.rules || []).map(({ unresolved, links, ...counts }) => counts),
    // The steps keep their counts; their lists are in the report files and, after a live run, on the Review page.
    orphanArchive: summary.orphanArchive
      ? {
        ...summary.orphanArchive,
        targets: summary.orphanArchive.targets.map(({ items, failures, restore, ...counts }) => ({
          ...counts,
          failures: (failures || []).slice(0, 20),
          restore: restore ? (({ items: restoreItems, failures: restoreFailures, ...restoreCounts }) => ({ ...restoreCounts, failures: (restoreFailures || []).slice(0, 20) }))(restore) : null,
        })),
      }
      : null,
    partsDeal: summary.partsDeal
      ? (({ items, changes, failures, ...counts }) => ({ ...counts, changes: (changes || []).slice(0, 200), failures: (failures || []).slice(0, 20) }))(summary.partsDeal)
      : null,
    confidenceCheck: summary.confidenceCheck
      ? (({ items, quoteItems, ...counts }) => counts)(summary.confidenceCheck)
      : null,
    dealAmount: summary.dealAmount
      ? (({ changes, items, failures, held, ...counts }) => ({
        ...counts,
        changes: (changes || []).slice(0, 200),
        failures: (failures || []).slice(0, 20),
        held: (held || []).slice(0, 200),
      }))(summary.dealAmount)
      : null,
    dealQuoteNumber: summary.dealQuoteNumber
      ? (({ changes, held, failures, ...counts }) => ({
        ...counts,
        held: (held || []).slice(0, 200),
        failures: (failures || []).slice(0, 20),
      }))(summary.dealQuoteNumber)
      : null,
  };
}

const lineName = (group) => `${group.fromLabel} to ${group.toLabel}`;

/** Link Health: every line by bucket, then every reason found with its owner and what to do. */
function linkHealthSection(summary) {
  const groups = (summary.health || []).filter((group) => group.buckets);
  if (!groups.length) return [];
  const labels = summary.linkHealth?.buckets || {};
  const reasons = summary.linkHealth?.reasons || {};
  const label = (bucket) => labels[bucket] || bucket;
  const lines = ['## Link health', ''];
  lines.push(`Every record is counted once per line, under one reason. A reason belongs to one bucket (linkHealth in the mapping). The percentage is the healthy records out of all records except the expected ones.${summary.dryRun ? ' This was a dry run: what a live run would link is under ' + label('next_run') + '.' : ''}`);
  lines.push('');
  lines.push(table(
    ['Line', 'Records', ...BUCKETS.map(label), 'Healthy %'],
    groups.map((group) => [lineName(group), group.records, ...BUCKETS.map((bucket) => group.buckets[bucket] || 0), healthShare(group.healthy, group.counted) ?? 'n/a']),
  ));
  lines.push('');
  const rows = [];
  for (const group of groups) {
    const found = Object.entries(group.reasons || {}).filter(([code]) => (reasons[code]?.bucket ?? 'needs_decision') !== 'healthy');
    found.sort(([a], [b]) => BUCKETS.indexOf(reasons[a]?.bucket) - BUCKETS.indexOf(reasons[b]?.bucket) || (a < b ? -1 : 1));
    for (const [code, n] of found) {
      const reason = reasons[code] || {};
      rows.push([lineName(group), `${reason.title || code} (\`${code}\`)`, label(reason.bucket || 'needs_decision'), reason.owner || '', n, reason.action || '']);
    }
  }
  if (rows.length) {
    lines.push('What is not healthy, by reason. The action is the sentence as the mapping has it; the gaps CSV has it filled in for every record.');
    lines.push('');
    lines.push(table(['Line', 'Reason', 'Bucket', 'Owner', 'Records', 'Action'], rows));
  } else {
    lines.push('Every record is healthy.');
  }
  lines.push('');
  for (const looked of summary.merged || []) {
    lines.push(`Merged records (${looked.rule}): ${looked.lookedUp} ID(s) that match no record in the staging database were read from HubSpot by ID. ${looked.survivors} turned out to be merged into another record, which is now matched instead; ${looked.foundAsIs} exist and were added to staging; ${looked.notFound} do not exist in HubSpot.${looked.notLookedUp ? ` ${looked.notLookedUp} more were left for the next run (resolveMerged.maxLookups).` : ''}`);
    lines.push('');
  }
  for (const rule of (summary.rules || []).filter((r) => r.viaMerge > 0)) {
    lines.push(`${rule.label}: ${rule.viaMerge} record(s) carry the ID of a record that was merged into another one. They are matched to the surviving record.`);
    lines.push('');
  }
  return lines;
}

export function renderRunMarkdown(summary) {
  const dry = summary.dryRun;
  const lines = [];
  const title = summary.mode === 'full' ? 'Reconciliation report' : 'Run report';
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`- Run ID: ${summary.runId}`);
  lines.push(`- Mode: ${summary.mode}${summary.limit ? ` (limited to ${summary.limit} changed records per association and ${summary.limit} deal updates)` : ''}`);
  lines.push(`- ${dry ? 'DRY RUN: nothing was changed in HubSpot. "After" and "filled" are what a live run would do.' : 'LIVE RUN: changes were written to HubSpot.'}`);
  lines.push(`- Started: ${summary.startedAt}`);
  lines.push(`- Finished: ${summary.finishedAt}`);
  lines.push(`- Status: ${summary.status}${summary.error ? ` (${summary.error})` : ''}`);
  lines.push('');
  const ingest = Object.entries(summary.ingest || {});
  if (ingest.length) {
    lines.push('## Staging database');
    lines.push('');
    lines.push('Records copied from HubSpot into the staging database at the start of this run. Matching is done on the staging copy.');
    lines.push('');
    lines.push(table(
      ['Object', 'Read from HubSpot', 'Scope', 'No longer in HubSpot'],
      ingest.map(([key, i]) => [key, i.records, i.mode === 'full' ? 'every record' : `created or modified since ${i.since}`, i.markedMissing]),
    ));
    lines.push('');
    for (const [key, i] of ingest.filter(([, x]) => x.missingOptional?.length)) {
      lines.push(`${key}: the portal has no property ${i.missingOptional.join(', ')}; it was left out of the read (it is listed as optional in the mapping).`);
      lines.push('');
    }
  }
  lines.push(...linkHealthSection(summary));
  lines.push('## Association counts before and after');
  lines.push('');
  lines.push('Counts are source records (for example quote lines for "Lines to header").');
  lines.push('');
  lines.push(table(
    ['Item', 'Association', 'Records checked', 'Associated before', dry ? 'Would be filled' : 'Filled', dry ? 'Associated after (projected)' : 'Associated after', 'No match found', 'More than one match', 'Blank Epicor ID', 'Left on another record', 'Failed'],
    summary.rules.map((rule) => {
      const c = ruleCounts(rule, dry);
      return [rule.item, rule.label, c.checked, c.before, c.filled, c.after, c.noTarget, c.multipleTargets, c.missingKey, c.associatedElsewhere, c.failed];
    }),
  ));
  lines.push('');
  const alongside = summary.rules.filter((r) => r.addedAlongsideOther > 0);
  for (const rule of alongside) {
    lines.push(`${rule.label}: ${rule.addedAlongsideOther} of the filled record(s) already had a different record of that type associated; the matching one ${dry ? 'would be' : 'was'} added next to it.`);
  }
  if (alongside.length) lines.push('');
  const covered = summary.rules.filter((r) => r.noMatchButAssociated > 0);
  for (const rule of covered) {
    lines.push(`${rule.label}: ${rule.noMatchButAssociated} more record(s) have no match this way but already have a record of that type associated. They are not counted under "No match found".`);
  }
  if (covered.length) lines.push('');
  const limited = summary.rules.filter((r) => r.notAttempted > 0);
  for (const rule of limited) {
    lines.push(`${rule.label}: ${rule.notAttempted} more record(s) need this association and were left for a run without --limit.`);
  }
  if (limited.length) lines.push('');
  const skipRules = summary.rules.filter((r) => r.skip);
  for (const rule of skipRules) {
    lines.push(`${rule.label}: ${rule.skipped || 0} of the ${rule.sources} record(s) checked were skipped and not evaluated, because ${skipReason(rule.skip)}; ${rule.sources - (rule.skipped || 0)} were evaluated. Skipped records are not counted under "No match found", "More than one match" or "Blank Epicor ID", are expected in Link health (left out of the percentage), and keep the associations they have. Records where ${rule.skip.property} is blank or not a number are evaluated as usual.`);
  }
  if (skipRules.length) lines.push('');
  const secondKeyRules = summary.rules.filter((r) => r.linkedWithoutKey);
  for (const rule of secondKeyRules) lines.push(`${rule.label}: ${linkedWithoutKeyLine(rule)}`);
  if (secondKeyRules.length) lines.push('');
  const contactRules = summary.rules.filter((r) => r.quoteContact);
  for (const rule of contactRules) {
    lines.push(`${rule.label}: "Blank Epicor ID" counts the ${rule.quoteContact.skipped} quote(s) that name no contact (contact number blank or 0); nothing is linked for them, and Link health lists them with what to do. Details in the section for this association below.`);
  }
  if (contactRules.length) lines.push('');
  const gone = summary.rules.reduce((n, r) => n + (r.gone || 0), 0);
  if (gone > 0) {
    lines.push(`${gone} record(s) no longer exist in HubSpot and were dropped from the staging database.`);
    lines.push('');
  }

  lines.push('## Held for review');
  lines.push('');
  lines.push('Records the middleware did not associate because the match is not clear-cut. Nothing was changed for them. The record IDs are in the unresolved CSV and, after a live run, in the review_items table.');
  lines.push('');
  lines.push(table(
    ['Item', 'Association', 'Key matches more than one record: records held', 'Distinct key values involved', 'Already on a different record: records held'],
    summary.rules.map((rule) => [rule.item, rule.label, rule.multipleTargets, rule.multipleTargetKeys || 0, rule.associatedElsewhere || 0]),
  ));
  lines.push('');
  const heldWithParent = summary.rules.filter((r) => r.multipleTargetsAlreadyAssociated > 0);
  for (const rule of heldWithParent) {
    lines.push(`${rule.label}: ${rule.multipleTargetsAlreadyAssociated} of the ${rule.multipleTargets} record(s) whose key matches more than one record already have a record of that type associated.`);
  }
  if (heldWithParent.length) lines.push('');

  const unverified = summary.rules.reduce((n, r) => n + r.createdUnverified, 0);
  if (unverified > 0) {
    lines.push(`${unverified} filled record(s) could not be confirmed on re-read and will be checked again on the next run.`);
    lines.push('');
  }
  for (const rule of contactRules) lines.push(...quoteContactSection(rule, dry));
  if (summary.ownedProperties?.length) lines.push(...ownedPropertiesSection(summary.ownedProperties, dry));
  if (summary.orphanArchive?.targets?.length) lines.push(...orphanSection(summary.orphanArchive, dry));
  if (summary.partsDeal) lines.push(...partsDealSection(summary.partsDeal, dry));
  if (summary.confidenceCheck) lines.push(...confidenceSection(summary.confidenceCheck));
  if (summary.dealAmount) lines.push(...dealAmountSection(summary.dealAmount, dry));
  if (summary.dealQuoteNumber) lines.push(...dealQuoteNumberSection(summary.dealQuoteNumber, dry));
  return lines.join('\n');
}

/**
 * Writes the report for a run: Markdown summary, full JSON, a CSV of records
 * that could not be associated, a CSV of every association created (or
 * planned), and one CSV per step: orphans, parts deals, confidence
 * exceptions and deal amounts.
 */
export function writeRunReport(dir, summary) {
  fs.mkdirSync(dir, { recursive: true });
  const prefix = summary.mode === 'full' ? 'reconciliation' : 'run';
  const base = path.join(dir, `${prefix}-${runStamp(new Date(summary.startedAt))}${summary.dryRun ? '-dryrun' : ''}`);
  const files = { markdown: `${base}.md`, json: `${base}.json`, unresolved: `${base}-unresolved.csv`, associations: `${base}-associations.csv`, gaps: `${base}-gaps.csv` };

  fs.writeFileSync(files.markdown, renderRunMarkdown(summary) + '\n');
  fs.writeFileSync(files.json, JSON.stringify(summary, null, 2));

  // quote_number is filled for Epicor Quote to Epicor Contact and for rules that list the quote number (listQuoteNumber);
  // reason and the four contact columns are filled for Epicor Quote to Epicor Contact only.
  const rows = ['rule,record_id,status,epicor_key,detail,reason,quote_number,customer_level_contact_ids,ship_to_contact_ids,other_ship_to_contact_ids,candidates_already_linked'];
  const ids = (context, pick) => (context?.candidates || []).filter(pick).map((c) => c.id).join('; ');
  for (const rule of summary.rules) {
    for (const u of rule.unresolved) {
      const c = u.context || null;
      rows.push([
        rule.id, u.id, u.status, u.key, u.detail, c?.reason ?? '', c?.quote?.quoteNumber ?? '',
        ids(c, (x) => x.role === 'customer_level'), ids(c, (x) => x.role === 'ship_to'), ids(c, (x) => x.role === 'other_ship_to'), ids(c, (x) => x.linked),
      ].map(csvCell).join(','));
    }
  }
  fs.writeFileSync(files.unresolved, rows.join('\n') + '\n');

  // Every record that is not linked, once per line, with its one reason, who acts and what to do.
  const reasons = summary.linkHealth?.reasons || {};
  const bucketLabels = summary.linkHealth?.buckets || {};
  const columns = summary.linkHealth?.columns || {};
  const extra = [...new Map(Object.values(columns).flat().map((column) => [column.label, column])).values()];
  const header = (text) => String(text).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const names = new Map((summary.health || []).map((group) => [`${group.from}-${group.to}`.replace(/[^A-Za-z0-9_-]/g, ''), group]));
  const gapRows = [['line', 'record_id', 'rule', 'reason_code', 'reason', 'bucket', 'owner', 'action', 'epicor_key', 'detail', 'quote_number', ...extra.map((column) => header(column.label))].join(',')];
  for (const gap of summary.gaps || []) {
    const reason = reasons[gap.reason] || {};
    const group = names.get(gap.line);
    const vars = { ...gap.vars, id: gap.id, key: gap.key, fromLabel: group?.fromLabel, toLabel: group?.toLabel, cutoff: group?.skip?.cutoff };
    gapRows.push([
      group ? lineName(group) : gap.line, gap.id, gap.ruleId, gap.reason, reason.title ?? '', bucketLabels[reason.bucket] ?? reason.bucket ?? '', reason.owner ?? '',
      fillAction(reason.action, vars), gap.key, gap.detail, gap.vars?.quoteNumber ?? gap.context?.quote?.quoteNumber ?? '',
      ...extra.map((column) => ((columns[gap.object] || []).some((c) => c.property === column.property) ? gap.vars?.[column.property] ?? '' : '')),
    ].map(csvCell).join(','));
  }
  fs.writeFileSync(files.gaps, gapRows.join('\n') + '\n');

  const linkRows = ['rule,from_record_id,to_record_id,result'];
  for (const rule of summary.rules) {
    for (const link of rule.links || []) linkRows.push([rule.id, link.fromId, link.toId, link.planned ? 'planned' : 'created'].map(csvCell).join(','));
  }
  fs.writeFileSync(files.associations, linkRows.join('\n') + '\n');

  if (summary.orphanArchive?.targets?.length) {
    files.orphans = `${base}-orphans.csv`;
    const rows = ['kind,record_id,record_key,quote_number,quoted,key1,created_at,mode,result,detail'];
    for (const t of summary.orphanArchive.targets) {
      for (const r of t.items) rows.push([t.id, r.id, r.recordKey, r.quoteNumber, t.id === 'lines' ? (r.flag === '' ? '(blank)' : r.flag) : '', r.key1, r.createdAt || '', t.mode, r.result, r.error || ''].map(csvCell).join(','));
      // The records archived earlier: what became of each (the record ID is the archived one; the new record is in detail).
      for (const r of t.restore?.items || []) rows.push([t.id, r.archivedId, r.recordKey, r.quoteNumber, '', '', '', t.mode, `archive_${r.result}`, r.error || r.detail || (r.liveId ? `record now ${r.liveId}` : '')].map(csvCell).join(','));
    }
    fs.writeFileSync(files.orphans, rows.join('\n') + '\n');
  }
  if (summary.partsDeal) {
    const p = summary.partsDeal;
    files.partsDeals = `${base}-parts-deals.csv`;
    const rows = ['quote_id,quote_number,quote_name,quote_amount,flagged,parts_class,quote_created_at,deal_stage,close_date,mode,result,deal_ids,detail'];
    for (const r of p.items) {
      rows.push([r.id, r.quoteNumber, r.name, r.amount, r.partsClass === 'parts_flag' ? 'flagged' : 'not flagged', r.partsClass, r.createdAt || '', r.stageLabel || '', String(r.closeDate ?? '').slice(0, 10), p.mode, r.result, (r.dealIds || []).join('; '), r.detail || r.error || ''].map(csvCell).join(','));
    }
    fs.writeFileSync(files.partsDeals, rows.join('\n') + '\n');
  }
  if (summary.confidenceCheck) {
    const c = summary.confidenceCheck;
    files.confidence = `${base}-confidence.csv`;
    const rows = ['record,record_id,quote_number,quote_id,exception,kind,line_confidence,quote_confidence,deal_confidence,deal_ids,deal_state'];
    const kind = { quote_blank: 'gap', line_blank: 'gap', quote_differs: 'mismatch', differs: 'mismatch' };
    for (const [record, list] of [['quote', c.quoteItems || []], ['line', c.items || []]]) {
      for (const r of list) rows.push([record, r.id, r.quoteNumber, r.headerId, r.reason, kind[r.reason] ?? 'other', r.lineConfidence, r.quoteConfidence, r.dealConfidence, r.dealIds.join('; '), r.dealClosed ? 'closed' : 'open'].map(csvCell).join(','));
    }
    fs.writeFileSync(files.confidence, rows.join('\n') + '\n');
  }
  if (summary.dealAmount) {
    const d = summary.dealAmount;
    files.dealChanges = `${base}-deal-amounts.csv`;
    const rows = ['deal_id,quote_id,quote_number,deal_state,amount_before,amount_after,change,mode,result,detail'];
    const done = d.mode === 'apply' && !summary.dryRun ? 'updated' : (d.mode === 'apply' ? 'pending' : 'proposed');
    const line = (r, result, detail = '') => [r.dealId, r.quotes ? r.quotes.map((q) => q.id).join('; ') : r.headerId, r.quotes ? r.quotes.map((q) => q.quoteNumber).join('; ') : r.quoteNumber, r.dealClosed ? 'closed' : 'open', r.from, r.quotes && r.quotes.length > 1 ? r.quotes.map((q) => q.amount).join('; ') : r.to, r.quotes && r.quotes.length > 1 ? '' : amountChange(r.from, r.to), d.mode, result, detail].map(csvCell).join(',');
    for (const r of d.changes) rows.push(line(r, done));
    for (const r of d.items.filter((item) => item.result === 'pending' && done === 'updated')) rows.push(line(r, 'pending', 'left for the next run'));
    for (const r of d.items.filter((item) => item.result === 'proposed' && done !== 'proposed')) rows.push(line(r, 'proposed', 'outside the sample (DEAL_AMOUNT_ONLY_DEAL_IDS)'));
    for (const r of d.held) rows.push(line(r, `held: ${r.result}`));
    for (const r of d.failures) rows.push(line(r, 'failed', r.error));
    fs.writeFileSync(files.dealChanges, rows.join('\n') + '\n');
  }
  if (summary.dealQuoteNumber) {
    const q = summary.dealQuoteNumber;
    files.dealQuoteNumbers = `${base}-deal-quote-numbers.csv`;
    const rows = ['deal_id,quote_id,quote_number,deal_value_before,result,detail'];
    const result = summary.dryRun ? 'planned' : 'written';
    for (const c of q.changes) rows.push([c.dealId, c.headerId, c.quoteNumber, '', result, ''].map(csvCell).join(','));
    for (const h of q.held) {
      rows.push([h.dealId, h.quotes.map((x) => x.id).join('; '), h.quotes.map((x) => x.quoteNumber).join('; '), h.dealValue, `held: ${h.reason}`, dealQuoteNumberHoldText(h, q)].map(csvCell).join(','));
    }
    for (const f of q.failures) rows.push([f.dealId, f.headerId, f.quoteNumber, '', 'failed', f.error].map(csvCell).join(','));
    fs.writeFileSync(files.dealQuoteNumbers, rows.join('\n') + '\n');
  }
  return files;
}

/** Short plain-text summary used in logs and alerts. */
export function summaryLines(summary) {
  const lines = [
    `Run ${summary.runId} (${summary.mode}${summary.dryRun ? ', dry run' : ''}) finished with status: ${summary.status}`,
  ];
  if (summary.error) lines.push(`Error: ${summary.error}`);
  for (const rule of summary.rules || []) {
    const c = ruleCounts(rule, summary.dryRun);
    const held = c.multipleTargets + c.associatedElsewhere;
    if (rule.quoteContact) {
      lines.push(`${rule.label}: ${quoteContactLine(rule, summary.dryRun)}, failed ${c.failed}`);
      continue;
    }
    lines.push(`${rule.label}: checked ${c.checked}, ${rule.skip ? `${skipLine(rule)}, ` : ''}${summary.dryRun ? 'would fill' : 'filled'} ${c.filled}, no match ${c.noTarget}, held for review ${held}, failed ${c.failed}`);
  }
  for (const step of stepTexts(summary, summary.dryRun)) lines.push(step.text);
  if (summary.dealQuoteNumber) {
    const q = summary.dealQuoteNumber;
    lines.push(`Deal quote numbers (${q.dealProperty}): ${summary.dryRun ? q.planned : q.written} ${summary.dryRun ? 'would be written' : 'written'}, already there ${q.inSync}, held for review ${q.heldCount}, failed ${q.failed}`);
  }
  return lines;
}
