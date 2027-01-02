/** Generates a valid Cedar action schema and a Dogwood event schema. */
import type { Rng } from './prng.ts';
import { q, quote, type ActionDecl, type EntityDecl, type EventKind, type EventSchemaModel, type Field, type SchemaModel, type Ty } from './gen-model.ts';

const T = {
  long: { k: 'Long' } as Ty, string: { k: 'String' } as Ty, bool: { k: 'Bool' } as Ty, decimal: { k: 'decimal' } as Ty,
  datetime: { k: 'datetime' } as Ty, duration: { k: 'duration' } as Ty, ip: { k: 'ipaddr' } as Ty,
};
const entityTy = (name: string): Ty => ({ k: 'entity', name });
const setOf = (of: Ty): Ty => ({ k: 'set', of });

/** Names that are ordinary identifiers to Cedar but keywords somewhere in Dogwood's grammars. */
const TRICKY_NAMES = ['id', 'type', 'kind', 'request', 'pin', 'event', 'decision', 'total', 'tp', 'within', 'count', 'sum', 'input', 'output', 'context_', 'principal_', '_x', 'x1', 'Upper'];

export function genSchema(rng: Rng, features: Set<string>): SchemaModel {
  const ns = rng.weighted([[50, 'Ns'], [20, 'Drupe'], [12, 'App'], [12, 'Acme::Core'], [6, 'a_b::C1']] as const);
  if (ns.includes('::')) features.add('schema:nested-namespace');

  // ---- entities
  const entities: EntityDecl[] = [];
  const principalNames = rng.sample(['User', 'Agent', 'Service'], rng.weighted([[5, 1], [3, 2], [1, 3]] as const));
  const resourceNames = rng.sample(['Gateway', 'Doc'], rng.weighted([[7, 1], [3, 2]] as const));
  const hasTeam = rng.chance(0.45), hasOrg = hasTeam && rng.chance(0.4), hasTier = rng.chance(0.2);
  if (hasTeam) features.add('schema:hierarchy');
  if (hasTier) features.add('schema:enum-entity');
  const trickyId = rng.chance(0.12);
  if (trickyId) features.add('schema:tricky-entity-ids');
  const principalIds = ['alice', ...(rng.chance(0.8) ? ['bob'] : []), ...(rng.chance(0.3) ? ['carol'] : []), ...(trickyId ? [rng.pick(['a b', 'ü', 'A"q', '', 'x\\y', 'Alice', 'al::ice', '😀'])] : [])];

  const attrPool: Field[] = [
    { name: 'level', type: T.long, optional: false },
    { name: 'name', type: T.string, optional: false },
    { name: 'active', type: T.bool, optional: false },
    { name: 'score', type: T.decimal, optional: false },
    { name: 'roles', type: setOf(T.string), optional: false },
    { name: 'dept', type: T.string, optional: true },
    { name: 'limit', type: T.long, optional: true },
    ...(hasTier ? [{ name: 'tier', type: entityTy('Tier'), optional: false }] : []),
    { name: 'profile', type: { k: 'record', fields: [{ name: 'region', type: T.string, optional: false }, { name: 'rank', type: T.long, optional: true }] } as Ty, optional: false },
  ];
  for (const name of principalNames) {
    entities.push({
      name,
      attrs: rng.chance(0.55) ? rng.sample(attrPool, rng.range(1, 3)) : [],
      memberOf: hasTeam && rng.chance(0.8) ? ['Team'] : [],
      ids: principalIds,
    });
  }
  for (const name of resourceNames) {
    entities.push({
      name,
      attrs: rng.chance(0.3) ? rng.sample([{ name: 'owner', type: T.string, optional: false }, { name: 'level', type: T.long, optional: false }, { name: 'public', type: T.bool, optional: true }], rng.range(1, 2)) : [],
      memberOf: hasOrg && rng.chance(0.5) ? ['Org'] : [],
      ids: ['gw1', ...(rng.chance(0.6) ? ['gw2'] : [])],
    });
  }
  if (hasTeam) entities.push({ name: 'Team', attrs: [], memberOf: hasOrg ? ['Org'] : [], ids: ['t1', 't2'] });
  if (hasOrg) entities.push({ name: 'Org', attrs: [], memberOf: [], ids: ['o1'] });
  if (hasTier) { const ids = ['gold', 'silver', ...(rng.chance(0.5) ? ['b r"z'] : [])]; entities.push({ name: 'Tier', attrs: [], memberOf: [], enumIds: ids, ids }); }

  // ---- a per-case dictionary of input fields, so different actions share names and types
  const tricky = rng.chance(0.15);
  if (tricky) features.add('schema:tricky-field-names');
  const names = [...rng.shuffle(['user', 'amount', 'doc', 'flag', 'score', 'tags', 'meta', 'invoice', 'server', 'note', 'owner', 'n']), ...(tricky ? rng.sample(TRICKY_NAMES, 3) : [])];
  const fieldType = (): Ty => rng.weighted<Ty>([
    [40, T.string], [26, T.long], [9, T.bool], [8, T.decimal],
    [6, entityTy(rng.pick(principalNames))], [4, setOf(T.string)], [2, setOf(T.long)],
    [4, { k: 'record', fields: [{ name: 'a', type: rng.pick([T.string, T.long]), optional: false }, { name: 'b', type: rng.pick([T.string, T.long, T.bool]), optional: rng.chance(0.4) }] }],
    ...(hasTier ? [[3, entityTy('Tier')] as const] : []),
    [1, T.datetime], [1, T.ip], [1, T.duration],
  ]);
  const dictionary: Field[] = rng.shuffle(names).slice(0, rng.range(4, 8)).map((name) => ({ name, type: fieldType(), optional: false }));
  // Correlating two events needs at least one String and one Long every action can share.
  dictionary[0] = { name: dictionary[0]!.name, type: T.string, optional: false };
  dictionary[1] = { name: dictionary[1]!.name, type: T.long, optional: false };
  for (const f of dictionary) if (f.type.k !== 'String' && f.type.k !== 'Long') features.add(`schema:field-${f.type.k}`);

  // ---- actions
  const actions: ActionDecl[] = [];
  const groupNames = rng.sample(['Tools', 'All'], rng.weighted([[5, 0], [4, 1], [2, 2]] as const));
  if (groupNames.length) features.add('schema:action-groups');
  groupNames.forEach((name, i) => {
    const appliesTo = rng.chance(0.5);
    actions.push({
      name, group: true, appliesTo,
      parents: i > 0 && rng.chance(0.7) ? [groupNames[0]!] : [],
      principals: principalNames, resources: resourceNames, inputOptional: false, extra: [],
    });
  });
  const trickyAction = rng.chance(0.1);
  if (trickyAction) features.add('schema:tricky-action-names');
  const actionNames = [
    ...rng.sample(['Read', 'Write', 'Pay', 'Approve', 'Login', 'Transfer', 'Delete'], rng.range(2, 4)),
    ...(trickyAction ? [rng.pick(['read file', 'a::b', 'Do"It', 'Ünï', 'x.y', 'request', 'Action'])] : []),
  ];
  const system = rng.chance(0.25);
  for (const name of actionNames) {
    const input = rng.chance(0.95) ? dictionary.slice(0, 2).concat(rng.sample(dictionary.slice(2), rng.range(0, 3))).filter(() => rng.chance(0.85)) : undefined;
    const withOptional = input?.map((f) => (rng.chance(0.12) ? { ...f, optional: true } : f));
    if (withOptional?.some((f) => f.optional)) features.add('schema:optional-input-field');
    const output = rng.chance(0.5) ? rng.sample([{ name: 'ok', type: T.bool, optional: false }, { name: 'code', type: T.long, optional: false }, { name: 'result', type: T.string, optional: rng.chance(0.3) }], rng.range(0, 2)) : undefined;
    const inputOptional = Boolean(input) && rng.chance(0.05);
    if (inputOptional) features.add('schema:optional-input-group');
    if (!input) features.add('schema:action-without-input');
    actions.push({
      name, group: false, appliesTo: true,
      parents: groupNames.length && rng.chance(0.7) ? rng.sample(groupNames, rng.range(1, groupNames.length)) : [],
      principals: rng.chance(0.7) ? principalNames : rng.sample(principalNames, rng.range(1, principalNames.length)),
      resources: rng.chance(0.8) ? resourceNames : rng.sample(resourceNames, 1),
      ...(withOptional ? { input: withOptional } : {}),
      inputOptional,
      ...(output ? { output } : {}),
      extra: system ? [{ name: 'system', type: { k: 'record', fields: [{ name: 'now', type: T.datetime, optional: false }] }, optional: false }] : [],
    });
  }
  const model: SchemaModel = { ns, entities, actions, text: '' };
  return model;
}

// ---------------------------------------------------------------- rendering

function typeText(t: Ty): string {
  switch (t.k) {
    case 'entity': return t.name;
    case 'set': return `Set<${typeText(t.of)}>`;
    case 'record': return `{ ${t.fields.map((f) => `${f.name}${f.optional ? '?' : ''}: ${typeText(f.type)}`).join(', ')} }`;
    default: return t.k;
  }
}

/** Write the schema down. Style choices (aliases, single-item lists, trailing commas, comments) vary with `rng`. */
export function renderSchema(m: SchemaModel, rng: Rng, features: Set<string>): string {
  const lines: string[] = [];
  const aliases = rng.chance(0.4);
  const trailing = rng.chance(0.1);
  if (trailing) features.add('schema:trailing-commas');
  if (rng.chance(0.2)) lines.push('// generated schema');
  const list = (items: string[]): string => (items.length === 1 && rng.chance(0.3) ? items[0]! : `[${items.join(', ')}${trailing && items.length ? ',' : ''}]`);
  const record = (fields: Field[]): string => (fields.length ? `{ ${fields.map((f) => `${f.name}${f.optional ? '?' : ''}: ${typeText(f.type)}`).join(', ')}${trailing ? ',' : ''} }` : '{}');

  for (const e of m.entities) {
    if (e.enumIds) { lines.push(`entity ${e.name} enum [${e.enumIds.map(quote).join(', ')}];`); continue; }
    let s = `entity ${e.name}`;
    if (e.memberOf.length) s += ` in ${list(e.memberOf)}`;
    if (e.attrs.length) s += `${rng.chance(0.7) ? ' =' : ''} ${record(e.attrs)}`;
    lines.push(s + ';');
  }
  for (const a of m.actions) {
    const ident = /^[A-Za-z_][A-Za-z0-9_]*$/.test(a.name) && !['in', 'appliesTo', 'Action', 'action', 'entity', 'type', 'namespace', 'request'].includes(a.name);
    let s = `action ${ident && rng.chance(0.25) ? a.name : quote(a.name)}`;
    if (a.parents.length) s += ` in ${list(a.parents.map((p) => (rng.chance(0.5) ? `Action::${quote(p)}` : quote(p))))}`;
    if (a.appliesTo) {
      const ctx: string[] = [];
      if (a.input) {
        let t = record(a.input);
        if (aliases) {
          const alias = `${a.name.replace(/[^A-Za-z0-9]/g, '') || 'X'}Input${m.actions.indexOf(a)}`;
          lines.push(`type ${alias} = ${t};`);
          t = alias;
        }
        ctx.push(`input${a.inputOptional ? '?' : ''}: ${t}`);
      }
      if (a.output) ctx.push(`output?: ${record(a.output)}`);
      for (const f of a.extra) ctx.push(`${f.name}${f.optional ? '?' : ''}: ${typeText(f.type)}`);
      s += ` appliesTo { principal: ${list(a.principals)}, resource: ${list(a.resources)}, context: ${ctx.length ? `{ ${ctx.join(', ')} }` : '{}'} }`;
    }
    lines.push(s + ';');
  }
  // Type aliases may be declared after use in Cedar; keep them first anyway half of the time.
  const ordered = rng.chance(0.5) ? [...lines.filter((l) => l.startsWith('type ') || l.startsWith('//')), ...lines.filter((l) => !l.startsWith('type ') && !l.startsWith('//'))] : lines;
  return m.ns ? `namespace ${m.ns} {\n${ordered.map((l) => '  ' + l).join('\n')}\n}\n` : ordered.join('\n') + '\n';
}

// ---------------------------------------------------------------- event schemas

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
export const intervalSeconds = (text: string): number => Number(text.slice(0, -1)) * UNIT_SECONDS[text.slice(-1)]!;

const standardKind = (name: string, decision: boolean, outputs: boolean, pinned: boolean): EventKind => ({
  name, decision, inputs: true, outputs, principalField: 'callerPrincipal', resourceField: 'callerResource',
  plain: [{ name: 'requestId', type: 'String' }, { name: 'sessionId', type: 'String' }], pinPrincipal: pinned, pinResource: false,
});

/**
 * Pick an event schema. A context pin needs the pinned attribute in every
 * action's context, so this may add a context attribute to the schema model.
 */
export function genEventSchema(rng: Rng, schema: SchemaModel, features: Set<string>): EventSchemaModel {
  const variant = rng.weighted([[28, 'default'], [22, 'unpinned'], [50, 'custom']] as const);
  features.add(`events:${variant}`);
  if (variant === 'default') {
    return { kinds: [standardKind('request', true, false, true), standardKind('response', false, true, true), standardKind('error', false, false, true)], maxWindow: 86400 };
  }
  let kinds: EventKind[];
  let header = '';
  let maxWindow = 86400;
  let maxHorizon: number | undefined;
  if (variant === 'unpinned') {
    kinds = [standardKind('request', true, false, false), standardKind('response', false, true, false), standardKind('error', false, false, false)];
  } else {
    const renamed = rng.chance(0.15);
    if (renamed) features.add('events:renamed-kinds');
    const names = renamed ? ['attempt', 'outcome', 'failure'] : ['request', 'response', 'error'];
    const principalField = rng.chance(0.9) ? (renamed ? 'actor' : 'callerPrincipal') : undefined;
    const resourceField = rng.chance(0.8) ? (renamed ? 'target' : 'callerResource') : undefined;
    const plain: EventKind['plain'] = [
      ...(rng.chance(0.8) ? [{ name: 'requestId', type: 'String' as const }] : []),
      ...(rng.chance(0.5) ? [{ name: 'sessionId', type: 'String' as const }] : []),
      ...(rng.chance(0.12) ? [{ name: 'seq', type: 'Long' as const }] : []),
    ];
    const mk = (name: string, decision: boolean, outputs: boolean): EventKind => ({
      name, decision, inputs: true, outputs, plain: [...plain], pinPrincipal: false, pinResource: false,
      ...(principalField ? { principalField } : {}), ...(resourceField ? { resourceField } : {}),
    });
    kinds = [mk(names[0]!, true, false), mk(names[1]!, false, true)];
    if (rng.chance(0.5)) kinds.push(mk(names[2]!, false, false));
    if (rng.chance(0.12)) { kinds.push({ ...mk('audit', false, false), plain: [{ name: 'why', type: 'String' }] }); features.add('events:extra-kind'); }
    if (rng.chance(0.08)) { kinds.push(mk('check', true, false)); features.add('events:second-decision-kind'); }

    const pin = rng.weighted([[30, 'none'], [30, 'principal'], [8, 'partial'], [8, 'resource'], [10, 'context'], [6, 'nested-context'], [8, 'principal+resource']] as const);
    features.add(`events:pin-${pin}`);
    if ((pin === 'principal' || pin === 'principal+resource' || pin === 'partial') && principalField) {
      kinds.forEach((k, i) => { k.pinPrincipal = pin !== 'partial' || i === 0; });
    }
    if ((pin === 'resource' || pin === 'principal+resource') && resourceField) kinds.forEach((k) => { k.pinResource = true; });
    if (pin === 'context') {
      for (const k of kinds) k.contextPin = { name: 'tenant_id', path: ['tenant_id'] };
      for (const a of schema.actions) if (a.appliesTo) a.extra.push({ name: 'tenant_id', type: { k: 'String' }, optional: false });
    }
    if (pin === 'nested-context') {
      for (const k of kinds) k.nested = { group: 'session', name: 'sid' };
      for (const a of schema.actions) if (a.appliesTo) a.extra.push({ name: 'session', type: { k: 'record', fields: [{ name: 'sid', type: { k: 'String' }, optional: false }] }, optional: false });
    }

    const window = rng.weighted([[62, ''], [10, '1h'], [8, '30d'], [8, '10s'], [6, '90m'], [6, '2d']] as const);
    const horizon = rng.weighted([[70, ''], [10, '2h'], [8, '1d'], [6, '60s'], [6, '45d']] as const);
    if (window) { header += `max_window = ${window}\n`; maxWindow = intervalSeconds(window); features.add('events:max_window'); }
    if (horizon) { header += `max_horizon = ${horizon}\n`; maxHorizon = intervalSeconds(horizon); features.add('events:max_horizon'); if (!window) maxWindow = maxHorizon; }
  }

  const binder = rng.pick(['A', 'A', 'Act', 'T']);
  const body = (k: EventKind): string => {
    const fields: string[] = [`...inputs(${binder})`];
    if (k.outputs) fields.push(`...outputs(${binder})`);
    if (k.principalField) fields.push(`${k.pinPrincipal ? 'pin ' : ''}${k.principalField}: principalType(${binder})${k.pinPrincipal ? ' = principal' : ''}`);
    if (k.resourceField) fields.push(`${k.pinResource ? 'pin ' : ''}${k.resourceField}: resourceType(${binder})${k.pinResource ? ' = resource' : ''}`);
    for (const p of k.plain) fields.push(`${p.name}: ${p.type}`);
    if (k.contextPin) fields.push(`pin ${k.contextPin.name}: String = context.${k.contextPin.path.join('.')}`);
    if (k.nested) fields.push(`${k.nested.group}: { pin ${k.nested.name}: String = context.${k.nested.group}.${k.nested.name} }`);
    return `${k.decision ? 'decision ' : ''}event <${binder}>::${k.name} {\n    ${rng.shuffle(fields).join(',\n    ')}${rng.chance(0.7) ? ',' : ''}\n}\n`;
  };
  const text = header + kinds.map(body).join('\n');
  return { text, kinds, maxWindow, ...(maxHorizon !== undefined ? { maxHorizon } : {}) };
}
