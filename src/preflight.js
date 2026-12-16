import { dealAmountMode, enabledRules, isPlaceholder, orphanArchivePolicy, partsDealPolicy } from './config.js';
import { displayPropertyNames, resolveDisplay } from './engine/display.js';
import { checkMarkerExclusions } from './engine/workflowGuard.js';

const STANDARD_OBJECTS = new Set(['contacts', 'contact', 'companies', 'company', 'deals', 'deal', '0-1', '0-2', '0-3']);

function message(err) {
  return err?.message || String(err);
}

function schemaMatches(schema, objectType) {
  return [schema.objectTypeId, schema.name, schema.fullyQualifiedName, `p_${schema.name}`].includes(objectType);
}

/**
 * Read-only check of the mapping file against the HubSpot account: every
 * object, property and association type the middleware will use must exist.
 * Makes no changes.
 */
export async function runPreflight(ctx) {
  const { api, mapping } = ctx;
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });

  const used = new Set();
  const needed = new Set();
  for (const rule of enabledRules(mapping)) {
    used.add(rule.from);
    used.add(rule.to);
    for (const pair of rule.match || []) {
      needed.add(`${rule.from}.${pair.from}`);
      needed.add(`${rule.to}.${pair.to}`);
    }
  }
  if (dealAmountMode(mapping, ctx.settings)) {
    used.add(mapping.dealAmount.header);
    used.add(mapping.dealAmount.deal);
    needed.add(`${mapping.dealAmount.header}.amount`);
    needed.add(`${mapping.dealAmount.deal}.amount`);
    needed.add(`${mapping.dealAmount.deal}.isClosed`);
  }
  const parts = partsDealPolicy(mapping, ctx.settings);
  if (parts) {
    const cfg = mapping.partsDeal;
    needed.add(`${cfg.header}.quoteNumber`);
    needed.add(`${cfg.deal}.quoteNumber`);
    needed.add(`${cfg.header}.${cfg.partsFlag.property}`);
    needed.add(`${cfg.line}.${cfg.partsLine.property}`);
  }
  const confidence = mapping.confidenceCheck?.enabled ? mapping.confidenceCheck : null;
  if (confidence) {
    needed.add(`${confidence.line}.${confidence.lineProperty}`);
    needed.add(`${confidence.deal}.${confidence.dealProperty}`);
  }

  let schemas = null;
  try {
    schemas = await api.customObjectSchemas();
    add('read custom object schemas', true, `${schemas.length} custom object(s)`);
  } catch (err) {
    add('read custom object schemas', false, message(err));
  }

  for (const key of used) {
    const obj = mapping.objects[key];
    if (!obj) {
      add(`object ${key}`, false, 'not defined in the mapping file');
      continue;
    }
    if (isPlaceholder(obj.objectType)) {
      add(`object ${key}`, false, 'objectType is not filled in');
      continue;
    }
    if (!STANDARD_OBJECTS.has(obj.objectType) && schemas) {
      const found = schemas.some((schema) => schemaMatches(schema, obj.objectType));
      add(`object ${key} (${obj.objectType}) exists`, found, found ? '' : 'no custom object with this type ID or name');
      if (!found) continue;
    }
    let properties;
    try {
      properties = new Map((await api.properties(obj.objectType)).map((p) => [p.name, p]));
    } catch (err) {
      add(`read properties of ${key}`, false, message(err));
      continue;
    }
    // Every object is copied into the staging database by created/modified date.
    const wanted = { ...obj.properties, '(created date)': obj.createdProperty, '(modified date)': obj.modifiedProperty };
    for (const [propKey, name] of Object.entries(wanted)) {
      if (isPlaceholder(name)) {
        const required = needed.has(`${key}.${propKey}`);
        add(`property ${key}.${propKey}`, !required, required ? 'not filled in' : 'not filled in (only needed by a part that is switched off)');
      } else if (properties.has(name)) {
        add(`property ${key}.${propKey} (${name})`, true, `type ${properties.get(name).type}`);
      } else if ((mapping.ownedProperties || []).some((p) => p.object === key && p.name === name)) {
        add(`property ${key}.${propKey} (${name})`, true, 'a property the service owns, and not on this object yet: the first live run creates it');
      } else if ((obj.optional || []).includes(propKey)) {
        // An optional property is left out of the read when the object does not have it; the run goes on without it.
        add(`property ${key}.${propKey} (${name})`, true, 'optional, and not on this object: left out of the read, so what it feeds stays blank');
      } else {
        add(`property ${key}.${propKey} (${name})`, false, 'no such property on this object');
      }
    }
    // The properties that name a record on the Review page. They are looked up
    // in HubSpot at every run, so a missing one is reported here, never a failure.
    if (obj.display) {
      const display = await resolveDisplay(api, obj);
      const names = displayPropertyNames(display || null);
      add(`display properties of ${key}`, true, display === false
        ? 'could not be read; records are listed by ID only'
        : names.length ? `using ${names.join(', ')}` : 'none of the listed names exists on this object; records are listed by ID only');
    }
  }

  for (const rule of enabledRules(mapping)) {
    const from = mapping.objects[rule.from]?.objectType;
    const to = mapping.objects[rule.to]?.objectType;
    if (!from || !to || isPlaceholder(from) || isPlaceholder(to)) {
      add(`association for ${rule.id}`, false, 'object types are not filled in');
      continue;
    }
    let labels;
    try {
      labels = await api.associationLabels(from, to);
    } catch (err) {
      add(`association for ${rule.id}`, false, message(err));
      continue;
    }
    const available = labels.map((l) => `${l.typeId} (${l.category}${l.label ? `, "${l.label}"` : ', unlabeled'})`).join('; ');
    if (rule.association === 'default') {
      add(`association for ${rule.id}: default`, labels.length > 0, labels.length ? `available: ${available}` : 'these two objects have no association defined');
    } else if (isPlaceholder(rule.association?.typeId)) {
      add(`association for ${rule.id}`, false, `typeId is not filled in. Available: ${available || 'none'}`);
    } else {
      const found = labels.some((l) => l.typeId === rule.association.typeId && l.category === rule.association.category);
      add(`association for ${rule.id}: type ${rule.association.typeId}`, found, found ? '' : `not found in this direction. Available: ${available || 'none'}`);
    }
  }

  // The properties the service owns: a checkbox each. One that is missing is created by the first live run; one that
  // exists must be able to hold "true", and its property group must exist for it to be created.
  for (const entry of mapping.ownedProperties || []) {
    const obj = mapping.objects[entry.object];
    if (!obj || isPlaceholder(obj.objectType)) continue;
    const name = `owned property ${entry.object}.${entry.name} ("${entry.label}")`;
    try {
      const found = (await api.properties(obj.objectType)).find((p) => p.name === entry.name);
      if (!found) add(name, true, `not in HubSpot yet: the first live run creates it as a single checkbox in the group ${entry.groupName}`);
      else if (found.type === 'bool' || (found.options || []).some((option) => String(option.value) === 'true')) add(name, true, `in HubSpot, type ${found.type}/${found.fieldType ?? ''}`);
      else add(name, false, `in HubSpot as ${found.type}/${found.fieldType ?? ''}, which has no choice "true": it must be a single checkbox`);
    } catch (err) {
      add(name, false, message(err));
    }
  }

  // Orphan lines and tasks: the flag that says a line is not quoted. Without it no line qualifies.
  for (const target of orphanArchivePolicy(mapping, ctx.settings)?.targets || []) {
    if (target.flagMissing) add(`orphan lines and tasks, ${target.id}: the flag in archiveWhen`, false, 'not filled in: no record of this kind would qualify');
  }

  // Parts deals: the pipeline and stage a created deal goes into, and the association types it is created with.
  if (parts) {
    const dealType = mapping.objects[mapping.partsDeal.deal]?.objectType;
    if (parts.undecided) {
      add('parts deals: pipeline and stage', true, 'not chosen yet (PARTS_DEAL_PIPELINE, PARTS_DEAL_STAGE or partsDeal.dealProperties): nothing is created until both are set');
    } else {
      try {
        const pipeline = (await api.pipelines(dealType)).find((p) => String(p.id) === String(parts.pipeline));
        add(`parts deals: pipeline ${parts.pipeline}`, Boolean(pipeline), pipeline ? `"${pipeline.label}"` : 'no such deal pipeline');
        // One stage for every deal, or the stage of each stage rule.
        for (const dealstage of [...new Set(parts.stages.map((entry) => entry.dealstage))]) {
          const stage = pipeline?.stages?.find((s) => String(s.id) === String(dealstage));
          if (pipeline) add(`parts deals: stage ${dealstage}`, Boolean(stage), stage ? `"${stage.label}"` : `no such stage in "${pipeline.label}"`);
        }
        // What a stage rule also sets on the deal must be a property of the deal, and a choice of it when it is a dropdown.
        const extra = parts.stages.flatMap((entry) => Object.entries(entry.static));
        if (extra.length) {
          const properties = new Map((await api.properties(dealType)).map((property) => [property.name, property]));
          for (const [name, value] of extra) {
            const property = properties.get(name);
            const options = (property?.options || []).map((option) => String(option.value));
            const ok = Boolean(property) && (options.length === 0 || options.includes(String(value)));
            add(`parts deals: deal property ${name} = ${value}`, ok, ok ? '' : property ? `"${value}" is not one of the choices of ${name}` : 'the deal has no such property');
          }
        }
      } catch (err) {
        add('parts deals: pipeline and stage', false, message(err));
      }
    }
    if (parts.held) add('parts deals: hold', true, `held, nothing is created whatever the mode (partsDeal.hold): ${parts.hold.reason}`);
    // The workflows that must leave the service's deals out. Until they do nothing is created, so a missing exclusion
    // only fails the check when the step is asked to create.
    if (parts.marker) {
      for (const w of await checkMarkerExclusions(api, parts.marker)) {
        add(`parts deals: workflow ${w.workflow} leaves out deals marked ${parts.marker.property}`, w.ok || parts.asked !== 'apply', w.ok ? w.detail : `not in place (${w.detail}): nothing is created until it is`);
      }
    }
    for (const [name, assoc] of Object.entries(mapping.partsDeal.associations)) {
      if (!assoc) continue;
      const to = mapping.objects[name === 'quote' ? mapping.partsDeal.header : assoc.object]?.objectType;
      try {
        const labels = await api.associationLabels(dealType, to);
        const found = labels.some((l) => l.typeId === assoc.typeId && l.category === assoc.category);
        add(`parts deals: association to ${name}, type ${assoc.typeId}`, found, found ? '' : `not found from the deal. Available: ${labels.map((l) => `${l.typeId} (${l.category})`).join('; ') || 'none'}`);
      } catch (err) {
        add(`parts deals: association to ${name}`, false, message(err));
      }
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * Read-only listing to help fill in the mapping file: custom objects with
 * their non-HubSpot properties, custom properties on contacts, companies and
 * deals, and the association types between objects already filled in.
 */
export async function runDiscover(ctx) {
  const { api, mapping } = ctx;
  const custom = (p) => p.hubspotDefined !== true && !String(p.name).startsWith('hs_');
  const brief = (p) => ({ name: p.name, label: p.label, type: p.type });

  const out = { customObjects: [], standardObjectCustomProperties: {}, associationTypes: [], errors: [] };

  let schemas = [];
  try {
    schemas = await api.customObjectSchemas();
  } catch (err) {
    out.errors.push(`custom object schemas: ${message(err)}`);
  }
  for (const schema of schemas) {
    out.customObjects.push({
      name: schema.name,
      label: schema.labels?.singular,
      objectTypeId: schema.objectTypeId,
      fullyQualifiedName: schema.fullyQualifiedName,
      properties: (schema.properties || []).filter(custom).map(brief),
      associations: (schema.associations || []).map((a) => ({
        typeId: Number(a.id),
        name: a.name,
        fromObjectTypeId: a.fromObjectTypeId,
        toObjectTypeId: a.toObjectTypeId,
      })),
    });
  }

  for (const type of ['contacts', 'companies', 'deals']) {
    try {
      out.standardObjectCustomProperties[type] = (await api.properties(type)).filter(custom).map(brief);
    } catch (err) {
      out.errors.push(`${type} properties: ${message(err)}`);
    }
  }

  for (const rule of mapping.rules) {
    const from = mapping.objects[rule.from]?.objectType;
    const to = mapping.objects[rule.to]?.objectType;
    if (!from || !to || isPlaceholder(from) || isPlaceholder(to)) continue;
    try {
      out.associationTypes.push({ rule: rule.id, from, to, types: await api.associationLabels(from, to) });
    } catch (err) {
      out.errors.push(`association types for ${rule.id}: ${message(err)}`);
    }
  }
  return out;
}
