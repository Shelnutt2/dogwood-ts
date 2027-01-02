/** Generates an event trace consistent with a schema, biased toward window edges and collisions. */
import type { Rng } from './prng.ts';
import { q, quote, traceValue, valueOf, type ActionDecl, type EntityDecl, type EventKind, type EventSchemaModel, type Pools, type SchemaModel, type Val } from './gen-model.ts';

export interface TraceHints {
  /** Window lengths the policies use, in seconds: timestamps are placed exactly on their edges. */
  windows: number[];
  /** Actions the policies mention; events favour them. */
  focus: string[];
}

const FAULTS = [
  'principal-mismatch', 'wrong-type', 'missing-field', 'extra-field', 'unknown-action', 'unknown-kind', 'no-scope',
  'no-context', 'backwards-time', 'wrong-principal-type', 'missing-principal-field', 'bad-enum-id',
] as const;
type Fault = (typeof FAULTS)[number];
/**
 * Entity data the schema does not allow. The reference fails the decision (Cedar checks the entity store it
 * is given against the schema) and so must this engine; on a history-only event the data is not looked at.
 */
const ENTITY_FAULTS = ['wrong-type', 'missing-attr', 'extra-attr', 'bad-parent', 'unknown-type', 'stray-action'] as const;
type EntityFault = (typeof ENTITY_FAULTS)[number];

export function genTrace(rng: Rng, schema: SchemaModel, es: EventSchemaModel, pools: Pools, hints: TraceHints, features: Set<string>): string[] {
  const concrete = schema.actions.filter((a) => !a.group);
  const focus = concrete.filter((a) => hints.focus.includes(a.name));
  const faulty = rng.chance(0.2);
  const count = rng.weighted([[1, 0], [2, 1], [5, rng.range(2, 5)], [26, rng.range(6, 14)], [38, rng.range(15, 30)], [12, rng.range(31, 60)]] as const);
  // Most traces follow a small cast and repeat earlier payloads, so that joins, counts and pins have something to find.
  const sticky = rng.weighted([[5, 0.85], [3, 0.5], [2, 0]] as const);
  const cast = new Map<string, string>();
  const castId = (decl: EntityDecl): string => {
    if (!cast.has(decl.name)) cast.set(decl.name, rng.pick(decl.ids));
    return rng.chance(sticky) ? cast.get(decl.name)! : rng.pick(decl.ids);
  };
  const lastInput = new Map<string, Val>();
  if (count === 0) features.add('trace:empty');
  const entity = (name: string): EntityDecl => schema.entities.find((e) => e.name === name)!;
  const uid = (decl: EntityDecl, id: string): Val => ({ t: 'entity', type: q(schema.ns, decl.name), id });
  const attrCache = new Map<string, Val>();
  const sessions = ['s1', 's2'], tenants = ['t1', 't2'];

  let ts: number = rng.weighted([[50, 0], [28, 1_700_000_000], [8, 1], [5, -100], [5, 86_400], [4, 9_007_198_000_000_000]] as const);
  if (ts < 0) features.add('trace:negative-timestamps');
  if (ts > 2 ** 52) features.add('trace:huge-timestamps');
  const seen: number[] = [];
  const lines: string[] = [];

  for (let n = 0; n < count; n++) {
    // ---- timestamp
    const step = rng.weighted([[16, 'tie'], [24, 'one'], [24, 'small'], [29, 'edge'], [7, 'gap']] as const);
    const w = hints.windows.length ? rng.pick(hints.windows) : 60;
    if (n > 0) {
      if (step === 'one') ts += 1;
      else if (step === 'small') ts += rng.range(2, 30);
      else if (step === 'gap') ts += w + rng.range(1, Math.max(2, w));
      else if (step === 'edge' && seen.length) {
        // Exactly on, one before, or one after the edge of a window that starts at an earlier event.
        const edge = rng.pick(seen) + w + rng.pick([-1, 0, 0, 0, 1]);
        if (edge >= ts) { ts = edge; features.add('trace:window-edge'); } else ts += rng.pick([0, 1]);
      }
      if (step === 'tie') features.add('trace:equal-timestamps');
    }
    let fault: Fault | null = faulty && rng.chance(0.12) ? rng.pick(FAULTS) : null;
    let stamp = ts;
    if (fault === 'backwards-time') { if (n > 0) stamp = ts - rng.range(1, 50); else fault = null; }
    seen.push(stamp);

    // ---- who, what
    // Half the events are for one action, so a policy on it sees a real history; the rest spread out.
    const a: ActionDecl = focus.length && rng.chance(0.85) ? (rng.chance(0.5) ? focus[0]! : rng.pick(focus)) : rng.pick(concrete);
    const kind: EventKind = rng.chance(0.5) ? rng.pick(es.kinds.filter((k) => k.decision)) : rng.pick(es.kinds);
    const pDecl = entity(fault === 'wrong-principal-type' ? rng.pick(schema.entities.filter((e) => !e.enumIds)).name : rng.chance(sticky) ? a.principals[0]! : rng.pick(a.principals));
    const rDecl = entity(rng.chance(sticky) ? a.resources[0]! : rng.pick(a.resources));
    const principal = uid(pDecl, fault === 'bad-enum-id' && pDecl.enumIds ? 'no-such-id' : castId(pDecl));
    const resource = uid(rDecl, castId(rDecl));

    // ---- context and logged record
    const fresh = (): Val => valueOf({ k: 'record', fields: a.input! }, schema, pools);
    const repeat = lastInput.get(a.name);
    // A fault edits the record in place, so a faulty event never shares one.
    const input: Val | null = a.input && (!a.inputOptional || rng.chance(0.7)) ? (repeat && !fault && rng.chance(0.4) ? repeat : fresh()) : null;
    if (input && !fault) lastInput.set(a.name, input);
    if (input && input.t === 'record' && a.input) {
      // Optional fields are dropped by valueOf at random; record when that happened.
      if (input.fields.length < a.input.length) features.add('trace:optional-field-absent');
      if (fault === 'missing-field' && input.fields.length) input.fields.splice(rng.int(input.fields.length), 1);
      if (fault === 'extra-field') input.fields.push(['zz_undeclared', { t: 'long', v: 1n }]);
      if (fault === 'wrong-type' && input.fields.length) {
        const i = rng.int(input.fields.length), old = input.fields[i]![1];
        input.fields[i] = [input.fields[i]![0], old.t === 'string' ? { t: 'long', v: 7n } : { t: 'string', v: 'oops' }];
      }
    }
    const context: [string, Val][] = [];
    if (input) context.push(['input', input]);
    const logged: [string, Val][] = [];
    if (kind.inputs && input) logged.push(['input', input]);
    if (kind.outputs && a.output && rng.chance(0.85)) logged.push(['output', valueOf({ k: 'record', fields: a.output }, schema, pools)]);
    for (const f of a.extra) {
      let v: Val;
      if (f.name === 'tenant_id') v = { t: 'string', v: rng.pick(tenants) };
      else if (f.name === 'session') v = { t: 'record', fields: [['sid', { t: 'string', v: rng.pick(sessions) }]] };
      else v = valueOf(f.type, schema, pools);
      context.push([f.name, v]);
      if (kind.contextPin?.name === f.name || kind.nested?.group === f.name) logged.push([f.name, v]);
    }
    if (kind.principalField && fault !== 'missing-principal-field') {
      logged.push([kind.principalField, fault === 'principal-mismatch' ? uid(pDecl, rng.pick([...pDecl.ids, 'mallory'])) : principal]);
    }
    if (kind.resourceField) logged.push([kind.resourceField, resource]);
    for (const p of kind.plain) {
      if (!rng.chance(0.9)) continue;
      if (p.name === 'requestId') logged.push([p.name, { t: 'string', v: `r${n}` }]);
      else if (p.type === 'String') logged.push([p.name, { t: 'string', v: rng.pick(sessions) }]);
      else if (p.type === 'Long') logged.push([p.name, { t: 'long', v: BigInt(n) }]);
      else logged.push([p.name, { t: 'bool', v: rng.chance(0.5) }]);
    }

    // ---- entity data: attributes and parents for the principal and resource (and their ancestors)
    const envelope: string[] = [];
    const entityFault: EntityFault | null = faulty && rng.chance(0.06) ? rng.pick(ENTITY_FAULTS) : null;
    const emit = (decl: EntityDecl, id: string, depth: number, damage: EntityFault | null = null): void => {
      if (depth > 3) return;
      const key = `${decl.name}:${id}`;
      let attrs = attrCache.get(key);
      if (!attrs || rng.chance(0.15)) { attrs = valueOf({ k: 'record', fields: decl.attrs }, schema, pools); attrCache.set(key, attrs); }
      const parents = decl.memberOf.filter(() => rng.chance(0.7)).map((p) => ({ decl: entity(p), id: rng.pick(entity(p).ids) }));
      if (damage && attrs.t === 'record') {
        // The damaged copy is not cached: the next event gets sound data again.
        const fields = [...attrs.fields];
        const required = decl.attrs.filter((f) => !f.optional && fields.some(([k]) => k === f.name));
        let did: string = damage;
        if (damage === 'wrong-type' && fields.length) {
          const i = rng.int(fields.length), [name, was] = fields[i]!;
          fields[i] = [name, was.t === 'string' ? { t: 'long', v: 7n } : { t: 'string', v: 'not-this-type' }];
        } else if (damage === 'missing-attr' && required.length) {
          const drop = rng.pick(required).name;
          fields.splice(fields.findIndex(([k]) => k === drop), 1);
        } else if (damage === 'bad-parent') {
          // A parent of a type this one may never be a member of, directly or through its parents.
          const allowed = new Set<string>(), todo = [...decl.memberOf];
          while (todo.length) { const t = todo.pop()!; if (!allowed.has(t)) { allowed.add(t); todo.push(...entity(t).memberOf); } }
          const other = schema.entities.filter((e) => !allowed.has(e.name));
          const stranger = rng.pick(other.length ? other : [decl]);
          if (other.length) parents.push({ decl: stranger, id: rng.pick(stranger.ids) }); else { fields.push(['zz_extra', { t: 'long', v: 1n }]); did = 'extra-attr'; }
        } else { fields.push(['zz_extra', { t: 'long', v: 1n }]); did = 'extra-attr'; }
        features.add(`trace:entity-fault-${did}`);
        envelope.push(`${traceValue(uid(decl, id))}: ${traceValue({ t: 'record', fields })}${parents.length ? ` in [${parents.map((p) => traceValue(uid(p.decl, p.id))).join(', ')}]` : ''}`);
        return;
      }
      if (!decl.attrs.length && !parents.length && !rng.chance(0.2)) return;
      envelope.push(`${traceValue(uid(decl, id))}: ${traceValue(attrs)}${parents.length ? ` in [${parents.map((p) => traceValue(uid(p.decl, p.id))).join(', ')}]` : ''}`);
      for (const p of parents) emit(p.decl, p.id, depth + 1);
    };
    const skipEntities = rng.chance(0.06);
    if (skipEntities) { if (pDecl.attrs.length || rDecl.attrs.length) features.add('trace:entity-data-missing'); } else {
      const onPrincipal = rng.chance(0.6);
      const attrFault = entityFault === 'unknown-type' || entityFault === 'stray-action' ? null : entityFault;
      emit(pDecl, (principal as Extract<Val, { t: 'entity' }>).id, 0, onPrincipal ? attrFault : null);
      emit(rDecl, (resource as Extract<Val, { t: 'entity' }>).id, 0, onPrincipal ? null : attrFault);
      if (entityFault === 'unknown-type') { envelope.push(`${q(schema.ns, 'NoSuchType')}::"x": {}`); features.add('trace:entity-fault-unknown-type'); }
      if (entityFault === 'stray-action') { envelope.push(`${q(schema.ns, 'Action')}::"NoSuchAction": {}`); features.add('trace:entity-fault-stray-action'); }
    }
    // The same entity may be reached twice (two parents in one group); keep the first entry only.
    const unique = [...new Map(envelope.map((e) => [e.slice(0, e.indexOf(': ')), e])).values()];

    // ---- the line
    const args = (fields: [string, Val][]): string => fields.map(([k, v]) => `${k}: ${traceValue(v)}`).join(', ');
    const withContext = fault === 'no-context' ? false : kind.decision || rng.chance(0.5);
    const actionName = fault === 'unknown-action' ? 'NoSuchAction' : a.name;
    const kindName = fault === 'unknown-kind' ? 'nosuchkind' : kind.name;
    let line = `@${stamp}`;
    if (fault !== 'no-scope') line += ` scope(principal: ${traceValue(principal)}, resource: ${traceValue(resource)})`;
    if (unique.length) line += ` entities(${unique.join(', ')})`;
    if (withContext) line += ` request_context(${args(context)})`;
    line += ` ${q(schema.ns, 'Action')}::${quote(actionName)}::${kindName}(${args(logged)})`;
    lines.push(line);
    if (fault) features.add(`trace:fault-${fault}`);
  }
  return lines;
}
