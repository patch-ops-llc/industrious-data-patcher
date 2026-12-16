import { isPlaceholder, OWNED_PROPERTY_SHAPE } from '../config.js';
import { HubSpotApiError } from '../hubspot/client.js';

/**
 * The properties the service owns (ownedProperties in the mapping).
 *
 * The service marks records with properties of its own: an orphan line or
 * task is flagged "Waiting for quote header", and a parts deal it creates is
 * marked "Created by cleanup service". Nothing else writes them: not
 * Jitterbit, not a workflow, so the service can set and clear them without
 * anyone's value being overwritten. Each is a single checkbox.
 *
 * Before a run reads anything, every owned property is looked up in HubSpot.
 * One that is missing is created on a live run; a dry run only says it would
 * be. A property that exists is never changed, whoever created it; when it
 * cannot hold "true" (it is not a checkbox) it is reported as unusable.
 *
 * Returns [{ object, objectType, name, label, groupName, status, error }],
 * with status exists, created, missing (a dry run: it would be created),
 * unusable or failed. A step writes an owned property only when its status
 * is exists or created (ownedUsable).
 */
export async function ensureOwnedProperties(ctx) {
  const { api, mapping, logger } = ctx;
  const out = [];
  const existing = new Map();
  for (const entry of mapping.ownedProperties || []) {
    const obj = mapping.objects[entry.object];
    if (!obj || !obj.objectType || isPlaceholder(obj.objectType)) continue;
    const result = { object: entry.object, objectType: obj.objectType, objectLabel: obj.label || entry.object, name: entry.name, label: entry.label, groupName: entry.groupName, status: 'failed', error: null };
    out.push(result);
    try {
      if (!existing.has(obj.objectType)) existing.set(obj.objectType, new Map((await api.properties(obj.objectType)).map((p) => [p.name, p])));
      const found = existing.get(obj.objectType).get(entry.name);
      if (found) {
        const holdsTrue = found.type === 'bool' || (found.options || []).some((option) => String(option.value) === 'true');
        result.status = holdsTrue ? 'exists' : 'unusable';
        if (!holdsTrue) result.error = `the property exists as ${found.type}/${found.fieldType ?? 'unknown'} and has no choice "true"; it must be a single checkbox`;
        continue;
      }
      if (api.dryRun) {
        result.status = 'missing';
        continue;
      }
      await api.createProperty(obj.objectType, {
        name: entry.name,
        label: entry.label,
        groupName: entry.groupName,
        description: entry.description ?? '',
        formField: false,
        ...OWNED_PROPERTY_SHAPE,
      });
      result.status = 'created';
      logger?.info('owned property created', { object: entry.object, objectType: obj.objectType, property: entry.name, label: entry.label });
    } catch (err) {
      // Created by someone else between the read and the write: it is there, which is what was wanted.
      if (err instanceof HubSpotApiError && err.status === 409) {
        result.status = 'exists';
        continue;
      }
      result.status = 'failed';
      result.error = err instanceof HubSpotApiError ? `${err.status}: ${err.message}` : err?.message || String(err);
      logger?.warn('owned property could not be read or created', { object: entry.object, property: entry.name, error: result.error });
    }
  }
  return out;
}

/** True when the run found or created the owned property, so a step may write it. */
export function ownedUsable(owned, object, name) {
  return (owned || []).some((p) => p.object === object && p.name === name && (p.status === 'exists' || p.status === 'created'));
}

/** The state of one owned property in this run, or null when the mapping does not list it. */
export function ownedState(owned, object, name) {
  return (owned || []).find((p) => p.object === object && p.name === name) ?? null;
}
