import { HubSpotApiError } from '../hubspot/client.js';

/**
 * The exclusions a parts deal waits for.
 *
 * Two workflows of the portal act on an Epicor Quote as soon as a deal is
 * associated with it, and what they write reaches Epicor through Jitterbit:
 * one writes the deal's ID onto the quote, the other sets Closed Lost on it.
 * The service leaves Epicor alone, so before it creates any deal each of
 * those workflows must leave the service's deals out: the filter on the
 * associated deal must also ask that the deal does not carry the service's
 * mark (partsDeal.marker, "Created by cleanup service").
 *
 * This reads each workflow's enrolment criteria from HubSpot (read-only) and
 * says whether that exclusion is in place. Anything it cannot read, or does
 * not recognise, counts as not in place, so the step creates nothing.
 */

/** True when a filter on the mark keeps out a deal that carries it (the mark is "true"). */
function excludesMarked(filter, marker) {
  if (!filter || filter.property !== marker.property) return false;
  const op = filter.operation || {};
  const operator = String(op.operator ?? '');
  const values = (Array.isArray(op.values) ? op.values : op.value === undefined ? [] : [op.value]).map((v) => String(v).toLowerCase());
  const mark = String(marker.value).toLowerCase();
  if (operator === 'IS_UNKNOWN') return true;
  if (operator === 'IS_NONE_OF' || operator === 'IS_NOT_EQUAL_TO' || operator === 'IS_NOT') return values.includes(mark);
  if (operator === 'IS_ANY_OF' || operator === 'IS_EQUAL_TO' || operator === 'IS') return values.length > 0 && !values.includes(mark);
  return false;
}

/**
 * True when no record can be enrolled through this branch on the strength of
 * a marked deal alone. An OR branch needs it of every alternative, an AND
 * branch of one of its parts, and a branch on the associated deals needs the
 * filter on the mark among its own filters.
 */
function branchExcludes(branch, marker) {
  if (!branch || typeof branch !== 'object') return false;
  const branches = Array.isArray(branch.filterBranches) ? branch.filterBranches : [];
  const filters = Array.isArray(branch.filters) ? branch.filters : [];
  const type = String(branch.filterBranchType ?? '');
  if (type === 'OR') return filters.length === 0 && branches.length > 0 && branches.every((child) => branchExcludes(child, marker));
  if (type === 'AND') return branches.some((child) => branchExcludes(child, marker));
  if (type === 'ASSOCIATION') {
    return String(branch.objectTypeId) === marker.dealObjectTypeId && String(branch.operator ?? 'IN_LIST') === 'IN_LIST' && filters.some((filter) => excludesMarked(filter, marker));
  }
  return false;
}

/** Whether one workflow, as HubSpot defines it, leaves marked deals out: { ok, detail }. */
export function workflowExcludesMarked(flow, marker) {
  const criteria = flow?.enrollmentCriteria;
  if (!criteria || typeof criteria !== 'object') return { ok: false, detail: 'its enrolment criteria could not be read' };
  if (!criteria.listFilterBranch) return { ok: false, detail: `it is not enrolled by a filter (${criteria.type ?? 'unknown type'}), so the exclusion cannot be checked` };
  if (branchExcludes(criteria.listFilterBranch, marker)) return { ok: true, detail: `the filter on the associated deal asks that ${marker.property} is unknown` };
  return { ok: false, detail: `the filter on the associated deal does not ask that ${marker.property} is unknown` };
}

/**
 * Reads the workflows named in marker.exclusions and checks each one.
 * Returns [{ workflow, name, ok, enabled, revision, detail }].
 */
export async function checkMarkerExclusions(api, marker) {
  const out = [];
  for (const wanted of marker.exclusions) {
    const result = { workflow: wanted.workflow, name: wanted.name, ok: false, enabled: null, revision: null, detail: '' };
    out.push(result);
    try {
      const flow = await api.flow(wanted.workflow);
      if (!flow) {
        result.detail = 'HubSpot has no workflow with this ID';
        continue;
      }
      result.name = String(flow.name ?? wanted.name ?? '');
      result.enabled = flow.isEnabled === true;
      result.revision = flow.revisionId === undefined || flow.revisionId === null ? null : String(flow.revisionId);
      Object.assign(result, workflowExcludesMarked(flow, marker));
    } catch (err) {
      result.detail = `it could not be read from HubSpot (${err instanceof HubSpotApiError ? err.status : err?.message || String(err)})`;
    }
  }
  return out;
}
