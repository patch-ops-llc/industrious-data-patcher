// A name to read next to a record ID.
//
// The Review page lists records by their HubSpot ID. For objects whose mapping
// entry has a "display" section, the properties that name a record are worked
// out from HubSpot before the object is copied into the staging database, so
// that they are staged with the record:
//
//   primary, secondary   the custom object's own display properties, read
//                        from its schema (display.fromSchema, on by default)
//   name, firstName,     the first property that exists on the object out of
//   lastName, email      the names listed for each under display
//
// Only properties that exist in HubSpot are asked for, so a name in the
// mapping that the portal does not have costs nothing. This is read-only.

const ROLES = ['name', 'firstName', 'lastName', 'email'];

function schemaFor(schemas, objectType) {
  return schemas.find((schema) => [schema.objectTypeId, schema.name, schema.fullyQualifiedName, `p_${schema.name}`].includes(objectType)) || null;
}

/**
 * Returns { primary, secondary, name, firstName, lastName, email } with the
 * HubSpot property names in use (null or [] where there is none), or null when
 * the object has no display section. A failure to read them from HubSpot is
 * logged and returns false; it does not stop the run.
 */
export async function resolveDisplay(api, obj, logger) {
  const cfg = obj?.display;
  if (!cfg) return null;
  const out = { primary: null, secondary: [], name: null, firstName: null, lastName: null, email: null };
  const custom = !/^(contacts?|compan(y|ies)|deals?|tickets?|0-\d+)$/i.test(String(obj.objectType));
  try {
    let existing = null;
    if (custom && cfg.fromSchema !== false) {
      const schema = schemaFor(await api.customObjectSchemas(), obj.objectType);
      if (schema) {
        if (Array.isArray(schema.properties) && schema.properties.length) existing = new Set(schema.properties.map((p) => p.name));
        const known = (name) => typeof name === 'string' && name !== '' && (!existing || existing.has(name));
        if (known(schema.primaryDisplayProperty)) out.primary = schema.primaryDisplayProperty;
        out.secondary = (schema.secondaryDisplayProperties || []).filter(known).filter((name) => name !== out.primary);
      }
    }
    const wanted = ROLES.some((role) => (cfg[role] || []).length > 0);
    if (wanted && !existing) existing = new Set((await api.properties(obj.objectType)).map((p) => p.name));
    for (const role of ROLES) out[role] = (cfg[role] || []).find((name) => existing?.has(name)) ?? null;
  } catch (err) {
    logger?.warn('could not read the display properties from HubSpot; the ones from the previous run are used', {
      objectType: obj.objectType,
      error: err?.message || String(err),
    });
    return false;
  }
  return out;
}

/** The HubSpot property names a resolved display uses, without repeats. */
export function displayPropertyNames(display) {
  if (!display) return [];
  const names = [display.primary, ...(display.secondary || []), ...ROLES.map((role) => display[role])];
  return [...new Set(names.filter((name) => typeof name === 'string' && name !== ''))];
}

const text = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

/**
 * The name of a staged record for people: its display name (or name, or first
 * and last name), followed by the email address in brackets when there is one.
 * '' when the record carries none of them.
 */
export function displayLabel(display, properties) {
  if (!display || !properties) return '';
  const value = (name) => (name ? text(properties[name]) : '');
  const person = [value(display.firstName), value(display.lastName)].filter(Boolean).join(' ');
  const secondary = (display.secondary || []).map(value).filter(Boolean)[0] || '';
  const email = value(display.email);
  const name = value(display.primary) || value(display.name) || person || (secondary !== email ? secondary : '');
  if (name && email && name.toLowerCase() !== email.toLowerCase()) return `${name} (${email})`;
  return name || email || secondary;
}
