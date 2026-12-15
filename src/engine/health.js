// Link health: for every kind of record a rule links, how many records are
// associated in HubSpot with the record their ID matches, and for every
// record that is not, the one reason why. Worked out by each run from what
// the rules found, without any extra call to HubSpot.
//
// Rules that link the same two objects (for example a quote to its deal by
// the deal ID, and by the quote number typed on the deal) are one line: a
// record is counted once per line, under one primary reason. It is healthy
// when a rule found it linked and no rule holds it for review.

import { QUOTE_CONTACT_MATCHER, skipBelowPolicy } from '../config.js';
import { bucketCounts, bucketOf, BUCKETS, reasonCode } from '../linkReasons.js';

/** What a rule found for one record, from best to worst. The best one found by any rule counts. */
const RANK = {
  gone: 7,
  linked: 6,
  pending: 5,
  failed: 4,
  held: 3,
  noMatch: 2,
  noKey: 1,
  // Left out by the rule's skipBelow option; anything another rule of the pair found counts instead.
  skipped: 0,
};

// Which rule gives a record its reason: the rule that got furthest. "No ID"
// and "no match" are the same distance, so of two rules that both found
// nothing, the earlier one in the mapping speaks (the deal ID before the
// quote number). A hold speaks before a link: a quote that has its deal
// through the deal ID, and whose number is typed on two other deals, still
// waits for a decision, and stays on the Review list until it is made.
const TIER = { ...RANK, noKey: RANK.noMatch, held: RANK.linked + 0.5 };

const STATUS = { noKey: 'missing_key', noMatch: 'no_target', held: 'multiple_targets', failed: 'failed', pending: 'pending', skipped: 'skipped' };

const MAX_LISTED_IDS = 10;

export const pairOf = (rule) => `${rule.from}>${rule.to}`;

/** The name a line goes by in addresses and reports: the two object keys, as on the Review page. */
export const lineId = (rule) => `${rule.from}-${rule.to}`.replace(/[^A-Za-z0-9_-]/g, '');

/**
 * Returns the function a rule uses to record what it found for a record:
 * found(id, outcome, info). info, for a record that is not linked, is
 * { key, detail, fact, targets, parents }: the ID on the record as text, a
 * sentence about what was found, a finer case of the outcome (linkReasons.js),
 * the records the ID matches and the records of the target type the record
 * is associated with.
 */
export function outcomeRecorder(outcomes, rule) {
  if (!outcomes) return () => {};
  const key = pairOf(rule);
  if (!outcomes.has(key)) outcomes.set(key, new Map());
  const found = outcomes.get(key);
  return (id, outcome, info = null) => {
    let entry = found.get(id);
    if (!entry) {
      entry = { outcome, rule: null, primary: null, hasParent: false };
      found.set(id, entry);
    } else if (RANK[outcome] > RANK[entry.outcome]) {
      entry.outcome = outcome;
    }
    const parents = info?.parents?.length ? info.parents.slice(0, MAX_LISTED_IDS) : null;
    if (parents) {
      entry.hasParent = true;
      entry.parents ??= parents;
    }
    if (entry.rule !== null && TIER[outcome] <= TIER[entry.primary]) return;
    entry.rule = rule.id;
    entry.primary = outcome;
    entry.fact = info?.fact ?? null;
    entry.key = info?.key ?? '';
    entry.detail = info?.detail ?? '';
    entry.targets = info?.targets?.length ? info.targets.slice(0, MAX_LISTED_IDS) : null;
    // The review item an earlier rule wrote for this record no longer gives its reason.
    delete entry.item;
  };
}

/**
 * Hands a rule's review items (what it wrote for the records it could not
 * link: status, ID, detail and the context the Review page shows) to the
 * records this rule gives the reason for.
 */
export function attachReviewItems(outcomes, rule, items) {
  const found = outcomes?.get(pairOf(rule));
  if (!found) return;
  for (const item of items) {
    const entry = found.get(item.id);
    if (entry && entry.rule === rule.id) entry.item = item;
  }
}

/**
 * Link health and the gaps behind it.
 *
 * groups: one entry per pair of objects (a line), in the order of the rules:
 *
 *   records   records of the "from" object in HubSpot
 *   reasons   { reasonCode: records }: every record under its one reason
 *   buckets   { healthy, expected, fix_in_epicor, fix_in_hubspot,
 *             needs_decision, next_run }: the reasons added up by bucket
 *   healthy   buckets.healthy
 *   counted   records - buckets.expected; the percentage is healthy / counted
 *
 *   and what the rules found, as before:
 *
 *   noKey     the ID the match needs is blank on the record (for Epicor
 *             Quote to Epicor Contact: the quote names no contact)
 *   skipped   left out without being evaluated (the rule's skipBelow option:
 *             Epicor Tasks whose Key1 is a number below the cutoff). Only on
 *             a pair with such a rule, together with skip: { property, cutoff }
 *   withKey   records - noKey - skipped
 *   linked    associated with the record the ID matches
 *   pending   not linked yet: a dry run would have linked it, or a run with a limit did not get to it
 *   failed    HubSpot refused the association
 *   held      held for review (the ID matches more than one record, or the record is linked to another one)
 *   noMatch   the ID matches no record
 *
 *   linked + pending + failed + held + noMatch = withKey, and the buckets add up to records.
 *   These count the best result any rule found, so a record one rule linked
 *   and another holds is under linked here, and under the hold in reasons.
 *
 * gaps: one entry per record that is not linked, per line:
 *   { line: { id, object }, ruleId, id, status, reason, bucket, key, detail, context, targets, parents }
 * line.object is the key of the record's object in the mapping. ruleId is the
 * rule that gives the reason; status, key, detail and context are what the
 * Review page lists (review_items).
 *
 * stamped: { pair, ids }: the records of one pair whose target is getting
 * the ID written in this run (the deal quote number), so the next run links them.
 *
 * overrides: Map(pair -> Map(record ID -> reason code)): the reason a later
 * step of the run gives a record that is not linked, in place of the rule's
 * (an orphan line that would be archived, a quote that gets a parts deal).
 */
export function classifyLinks(mapping, rules, outcomes, { settings = null, stamped = null, overrides = null } = {}) {
  const groups = new Map();
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  for (const rule of rules) {
    const key = pairOf(rule);
    if (!groups.has(key)) {
      groups.set(key, {
        from: rule.from,
        to: rule.to,
        fromLabel: mapping.objects[rule.from].label || rule.from,
        toLabel: mapping.objects[rule.to].label || rule.to,
        rules: [],
        keys: [],
        records: 0,
        withKey: 0,
        linked: 0,
        pending: 0,
        failed: 0,
        held: 0,
        noMatch: 0,
        noKey: 0,
      });
    }
    const group = groups.get(key);
    group.rules.push(rule.id);
    // What "the ID" is called for this pair when it is not an Epicor ID (a quote without a contact number has no contact to link).
    if (rule.matcher === QUOTE_CONTACT_MATCHER) group.keyNoun = 'contact number';
    const skip = skipBelowPolicy(mapping, rule, settings);
    if (skip) {
      group.skip = skip;
      group.skipped = 0;
    }
    const matchedOn = rule.match.map((m) => mapping.objects[rule.from].properties[m.from]).join(' + ');
    if (!group.keys.includes(matchedOn)) group.keys.push(matchedOn);
  }
  const gaps = [];
  for (const [key, group] of groups) {
    const line = { id: lineId(group), object: group.from };
    const reasons = {};
    for (const [id, entry] of outcomes.get(key) || new Map()) {
      // A record that turned out to be deleted in HubSpot during the run is not a record any more.
      if (entry.outcome === 'gone') continue;
      group.records += 1;
      group[entry.outcome] = (group[entry.outcome] || 0) + 1;
      const rule = byId.get(entry.rule);
      const unlinked = entry.primary === 'noKey' || entry.primary === 'noMatch';
      const fact = stamped && stamped.pair === key && unlinked && entry.hasParent && stamped.ids.has(id) ? 'stampPending' : entry.fact;
      const override = entry.primary === 'linked' ? null : overrides?.get(key)?.get(id);
      const reason = override ?? reasonCode(rule, entry.primary, { fact, hasParent: entry.hasParent });
      reasons[reason] = (reasons[reason] || 0) + 1;
      if (entry.primary === 'linked') continue;
      const item = entry.item;
      gaps.push({
        line,
        ruleId: entry.rule,
        id,
        status: item?.status ?? (entry.fact === 'linkedElsewhere' ? 'associated_elsewhere' : STATUS[entry.primary]),
        reason,
        bucket: bucketOf(mapping.linkHealth, reason),
        key: item?.key ?? entry.key ?? '',
        detail: item?.detail ?? entry.detail ?? '',
        context: item?.context ?? null,
        targets: entry.targets ?? null,
        parents: entry.parents ?? null,
      });
    }
    group.withKey = group.records - group.noKey - (group.skipped || 0);
    group.reasons = Object.fromEntries(Object.entries(reasons).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    group.buckets = bucketCounts(mapping.linkHealth, reasons);
    group.healthy = group.buckets.healthy;
    group.counted = group.records - group.buckets.expected;
  }
  return { groups: [...groups.values()], gaps };
}

/** Records the reason a step of the run gives a record of a pair (see classifyLinks, overrides). */
export function overrideReason(overrides, pair, id, code) {
  if (!overrides || !code) return;
  if (!overrides.has(pair)) overrides.set(pair, new Map());
  overrides.get(pair).set(String(id), code);
}

/** Link health alone (see classifyLinks). */
export function linkHealth(mapping, rules, outcomes, settings = null) {
  return classifyLinks(mapping, rules, outcomes, { settings }).groups;
}

export { BUCKETS };
