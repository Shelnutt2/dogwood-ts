/**
 * The checks a decision makes on its request before any policy is
 * evaluated, each of which fails the decision closed (the reference's
 * `decide_at`, and section 6.2 of its formal specification chapter):
 *
 * 1. the event has a principal and a resource in scope;
 * 3. the request conforms to the action schema: its principal and resource
 *    are of types the action applies to, and its context is an instance of
 *    the action's context type, with no undeclared attribute and every
 *    required one present;
 * 4. the supplied entities conform to the schema, as Cedar's
 *    `Entities::from_entities` decides with a schema.
 *
 * (Check 2, that the event conforms to the event schema, decides whether the
 * event enters history at all, and is the engine's. An event that passes it
 * and fails here is in history: later decisions see the attempt.)
 *
 * The reasons are the reference's, word for word where this implementation
 * has the same information; see `valueKind`.
 */
import type { Attr, Ty } from './cedar-schema.ts';
import { own } from './own.ts';
import { escapeDebug, joinPath } from './providers.ts';
import type { Schema } from './schema.ts';
import { asUnreadable, quotable, type UnreadableValue } from './snapshot.ts';
import type { EntityData, EntityUid, Event } from './trace.ts';
import { isHoistedName } from './typecheck.ts';
import { uid, type Value } from './values.ts';

const uidText = (e: EntityUid): string => `${quotable(e.type)}::"${escapeDebug(quotable(e.id))}"`;
const sortedKeys = <T>(m: Map<string, T>): string[] => [...m.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** A type as the reference's diagnostics render it. */
function render(t: Ty): string {
  switch (t.k) {
    case 'bool': return 'Bool';
    case 'long': return 'Long';
    case 'string': return 'String';
    case 'ext': return t.name;
    case 'entity': return t.name;
    case 'set': return `Set<${t.of ? render(t.of) : 'any value'}>`;
    case 'record': return `{ ${sortedKeys(t.attrs).map((k) => `${k}${t.attrs.get(k)!.required ? '' : '?'}: ${render(t.attrs.get(k)!.ty)}`).join(', ')} }`;
    case 'anyEntity': return 'an entity';
    case 'never': return 'no value';
  }
}
/**
 * A value's kind, for a diagnostic. The reference quotes the source text of a
 * decimal or an extension value (``the decimal text `1.5` ``, `` `ip("10.0.0.1")` ``);
 * values here do not keep their source text, so those are named by type.
 */
function valueKind(v: Value): string {
  if (typeof v === 'boolean') return 'a Bool';
  if (typeof v === 'string') return 'a String';
  switch (v.k) {
    case 'long': return 'a Long';
    case 'entity': return `an entity of type \`${quotable(v.type)}\``;
    case 'set': return 'a set';
    case 'record': return 'a record';
    case 'ip': return 'an ipaddr';
    default: return `a ${v.k}`;
  }
}

/** Is `e` a valid entity uid of the schema: of a declared type (one of its ids, for an enumerated type), or a declared action? */
function validEntity(schema: Schema, e: EntityUid): boolean {
  if (schema.entities.has(e.type)) {
    const ids = schema.enums.get(e.type);
    return !ids || ids.includes(e.id);
  }
  return schema.actions.has(uid(e));
}

/**
 * Text that is not a value Cedar accepts (`UnreadableValue`), if `v` is or
 * holds any. The trace reader keeps such text where a request's context or
 * an entity's data had it; the reference keeps it too, records the event and
 * fails the decision closed. Nothing below lets one past: a value is either
 * checked against a type (and unreadable text is an instance of none) or
 * searched with this.
 */
function unreadableIn(v: Value): UnreadableValue | null {
  if (typeof v !== 'object' || v === null) return null;
  const unreadable = asUnreadable(v);
  if (unreadable) return unreadable;
  if (v.k === 'set') { for (const x of v.items) { const u = unreadableIn(x); if (u) return u; } }
  else if (v.k === 'record') { for (const x of v.fields.values()) { const u = unreadableIn(x); if (u) return u; } }
  return null;
}
/** As the reference quotes it: a decimal by its text, any other by the call that was written. */
const quoted = (u: UnreadableValue, decimal: string): string => (u.type === 'decimal' ? `${decimal} \`${quotable(u.text)}\`` : `\`${quotable(u.text)}\``);

interface Mismatch { path: string[]; problem: string }
/** Why `v` is not an instance of `t`, or null: the reference's `check_value` (Cedar's `instanceOfType`). */
function checkValue(schema: Schema, v: Value, t: Ty): Mismatch | null {
  const mismatch = (): Mismatch => ({ path: [], problem: `is ${valueKind(v)}, but its declared type is \`${render(t)}\`` });
  const inside = (m: Mismatch | null, segment: string): Mismatch | null => (m ? { path: [segment, ...m.path], problem: m.problem } : null);
  const u = asUnreadable(v);
  if (u) {
    return t.k === 'ext' && t.name === u.type
      ? { path: [], problem: `is ${quoted(u, 'the text')}, which is not a \`${u.type}\` Cedar accepts` }
      : { path: [], problem: `is ${quoted(u, 'the decimal text')}, but its declared type is \`${render(t)}\`` };
  }
  /** A value no type is checked against must still hold no unreadable text. */
  const unchecked = (x: Value): Mismatch | null => {
    const u = unreadableIn(x);
    return u && { path: [], problem: `holds ${quoted(u, 'the text')}, which is not a \`${u.type}\` Cedar accepts` };
  };
  switch (t.k) {
    case 'bool': return typeof v === 'boolean' ? null : mismatch();
    case 'string': return typeof v === 'string' ? null : mismatch();
    case 'long': return typeof v === 'object' && v.k === 'long' ? null : mismatch();
    case 'ext': return typeof v === 'object' && (v.k === 'ip' ? 'ipaddr' : v.k) === t.name ? null : mismatch();
    case 'set': {
      if (typeof v !== 'object' || v.k !== 'set') return mismatch();
      for (const [i, item] of v.items.entries()) {
        const m = inside(t.of ? checkValue(schema, item, t.of) : unchecked(item), `[${i}]`);
        if (m) return m;
      }
      return null;
    }
    case 'record': {
      if (typeof v !== 'object' || v.k !== 'record') return mismatch();
      for (const [name, field] of v.fields) {
        const a = t.attrs.get(name);
        if (!a) {
          if (t.open) {
            const m = inside(unchecked(field), name);
            if (m) return m;
            continue;
          }
          return { path: [], problem: `has the attribute \`${quotable(name)}\`, which its type \`${render(t)}\` does not declare` };
        }
        const m = inside(checkValue(schema, field, a.ty), name);
        if (m) return m;
      }
      for (const name of sortedKeys(t.attrs)) {
        if (t.attrs.get(name)!.required && !v.fields.has(name)) return { path: [], problem: `lacks the attribute \`${name}\`, which its type \`${render(t)}\` requires` };
      }
      return null;
    }
    case 'entity': case 'anyEntity': {
      if (typeof v !== 'object' || v.k !== 'entity' || (t.k === 'entity' && v.type !== t.name)) return mismatch();
      return validEntity(schema, v) ? null : { path: [], problem: `is the entity \`${uidText(v)}\`, which is not a valid entity of its type` };
    }
    case 'never': return mismatch();
  }
}
const describe = (m: Mismatch, subject: string): string => (m.path.length ? `${subject}: \`${joinPath(m.path)}\` ${m.problem}` : `${subject} ${m.problem}`);

/** Check 3: why the request does not conform to the action schema, or null. */
export function requestNonconformance(schema: Schema, ev: Event): string | null {
  const action = `${quotable(ev.ns)}::"${escapeDebug(quotable(ev.action))}"`;
  const declared = schema.cedar.actions.get(uid({ type: ev.ns, id: ev.action }));
  if (!declared) return `the action schema declares no action \`${action}\``;
  for (const [root, admitted] of [['principal', declared.principals], ['resource', declared.resources]] as const) {
    const e = own(ev, root);
    if (!e) return `the request's ${root} is not an entity`;
    if (!admitted.includes(e.type)) return `\`${action}\` does not apply to a ${root} of type \`${quotable(e.type)}\` (it applies to \`${admitted.join('`, `')}\`)`;
    if (!validEntity(schema, e)) return `the request's ${root} \`${uidText(e)}\` is not a valid entity of its type`;
  }
  const m = checkValue(schema, { k: 'record', fields: ev.context }, declared.context);
  return m && describe(m, `the context of \`${action}\``);
}

/**
 * Before check 4: supplied entity data that holds text which is not a value
 * Cedar accepts. The reference evaluates every supplied attribute when it
 * builds its entity store, before it looks at the schema, and reports the
 * first that fails as `entity attribute: in attribute ... of ...: error
 * while evaluating ... extension function: ...`. The sentence after the last
 * colon is Cedar's own there; here it says what the text was.
 */
export function unreadableEntityData(entities: ReadonlyMap<string, EntityData>): string | null {
  for (const [id, data] of entities) {
    for (const [what, fields] of [['attribute', data.attrs], ['tag', own(data, 'tags')]] as const) {
      if (!fields) continue;
      for (const [name, v] of fields) {
        const u = unreadableIn(v);
        if (u) return `in ${what} \`${quotable(name)}\` of \`${quotable(id)}\`: error while evaluating \`${u.type}\` extension function: ${quoted(u, 'the text')} is not a \`${u.type}\` Cedar accepts`;
      }
    }
  }
  return null;
}

/**
 * Check 4: do the supplied entities conform to the schema? Cedar's
 * `Entities::from_entities` with a schema, as the reference calls it: every
 * supplied entity, whether or not the request refers to it.
 */
export function entitiesNonconformance(schema: Schema, entities: ReadonlyMap<string, EntityData>): string | null {
  if (!eachConforms(schema, entities)) return 'entity does not conform to the schema';
  // Cedar then computes the transitive closure of the supplied hierarchy, which must be acyclic.
  const state = new Map<string, 1 | 2>();
  for (const start of entities.keys()) {
    if (state.has(start)) continue;
    const stack: [string, number][] = [[start, 0]];
    state.set(start, 1);
    while (stack.length) {
      const top = stack.at(-1)!;
      const next = entities.get(top[0])?.parents.at(top[1]++); // `at`: an index past the end is not looked up
      if (next === undefined) { state.set(top[0], 2); stack.pop(); continue; }
      const key = uid(next);
      if (state.get(key) === 1) return 'transitive closure computation/enforcement error';
      if (!state.has(key)) { state.set(key, 1); stack.push([key, 0]); }
    }
  }
  return null;
}
function eachConforms(schema: Schema, entities: ReadonlyMap<string, EntityData>): boolean {
  const isAction = (type: string) => type === 'Action' || type.endsWith('::Action');
  /** Cedar's `validate_euid`: an enumerated type's id is one of its ids; an action is declared. */
  const validUid = (e: EntityUid): boolean => {
    const ids = schema.enums.get(e.type);
    if (ids && !ids.includes(e.id)) return false;
    return !isAction(e.type) || schema.actions.has(uid(e));
  };
  const validUids = (v: Value): boolean => {
    if (typeof v !== 'object') return true;
    if (v.k === 'entity') return validUid(v);
    if (v.k === 'set') return v.items.every(validUids);
    if (v.k === 'record') return [...v.fields.values()].every(validUids);
    return true;
  };
  /** Cedar's `typecheck_restricted_expr_against_schematype`. */
  const typed = (v: Value, t: Ty): boolean => {
    // An extension value is judged by its own type first, whatever is expected.
    if (typeof v === 'object' && (v.k === 'ip' || v.k === 'decimal' || v.k === 'datetime' || v.k === 'duration')) return t.k === 'ext' && t.name === (v.k === 'ip' ? 'ipaddr' : v.k);
    switch (t.k) {
      case 'bool': return typeof v === 'boolean';
      case 'string': return typeof v === 'string';
      case 'long': return typeof v === 'object' && v.k === 'long';
      case 'set': return typeof v === 'object' && v.k === 'set' && v.items.every((x) => t.of !== undefined && typed(x, t.of));
      case 'record':
        return typeof v === 'object' && v.k === 'record'
          && [...t.attrs].every(([name, a]) => !a.required || v.fields.has(name))
          && [...v.fields].every(([name, x]) => { const a = t.attrs.get(name); return a ? typed(x, a.ty) : t.open; });
      case 'entity': return typeof v === 'object' && v.k === 'entity' && v.type === t.name;
      default: return false;
    }
  };
  /** The uid a key of the entity map names (`uid()` wrote it), or null. */
  const parse = (id: string): EntityUid | null => {
    const cut = id.indexOf('::"');
    try { const name: unknown = cut < 0 ? null : JSON.parse(id.slice(cut + 2)); return typeof name === 'string' ? { type: id.slice(0, cut), id: name } : null; } catch { return null; }
  };
  /** Is the entity type `child` declared `in` the type `parent`, directly or through other types? */
  const memberOf = (child: string, parent: string): boolean => {
    const seen = new Set<string>();
    const todo = [...(schema.cedar.entityTypes.get(child)?.parents ?? [])];
    while (todo.length) {
      const t = todo.pop()!;
      if (t === parent) return true;
      if (!seen.has(t)) { seen.add(t); for (const p of schema.cedar.entityTypes.get(t)?.parents ?? []) todo.push(p); }
    }
    return false;
  };

  for (const [id, data] of entities) {
    // The reference drops a supplied entity that has a declared action's uid: the schema's own is used.
    if (schema.actions.has(id)) continue;
    const e = parse(id);
    if (!e) return false;
    // Any other entity of an action type is an action the schema does not declare.
    if (isAction(e.type)) return false;
    if (!schema.entities.has(e.type) || !validUid(e)) return false;
    const type = schema.cedar.entityTypes.get(e.type);
    // (A provider enum the policies use is declared by the provider declarations: an entity type with no attributes.)
    const attrs: Map<string, Attr> = type?.attrs ?? new Map();
    for (const [name, a] of attrs) if (a.required && !data.attrs.has(name)) return false;
    for (const [name, v] of data.attrs) {
      const a = attrs.get(name);
      if (!a || !typed(v, a.ty) || !validUids(v)) return false;
    }
    for (const parent of data.parents) {
      if (!validUid(parent)) return false;
      // A parent must be of a type this entity type is declared `in`, directly or through other types.
      if (!memberOf(e.type, parent.type)) return false;
    }
    const tags = own(data, 'tags');
    if (tags?.size) {
      if (!type?.tags) return false;
      for (const v of tags.values()) if (!typed(v, type.tags) || !validUids(v)) return false;
    }
  }
  return true;
}

/**
 * The errors of a decision whose event does not conform to the event schema
 * (check 2), for the reason `why`. A missing principal or resource is
 * reported first, as the reference orders the two.
 */
export function nonconformingDecisionEvent(ev: Pick<Event, 'principal' | 'resource'>, why: string): string[] {
  const scope = !own(ev, 'principal') ? ['decision event has no principal in scope'] : !own(ev, 'resource') ? ['decision event has no resource in scope'] : [];
  return [...scope, `nonconforming decision event: ${why}`];
}

/**
 * Why the decision for `ev` fails closed before any policy is evaluated, or
 * null. In the reference's order and words.
 */
export function failsClosed(schema: Schema, ev: Event): string | null {
  if (!own(ev, 'principal')) return 'decision event has no principal in scope';
  if (!own(ev, 'resource')) return 'decision event has no resource in scope';
  const request = requestNonconformance(schema, ev);
  if (request) return `nonconforming request: ${request}`;
  const unreadable = unreadableEntityData(ev.entities);
  if (unreadable) return `entity attribute: ${unreadable}`;
  const entities = entitiesNonconformance(schema, ev.entities);
  if (entities) return `entity conformance: ${entities}`;
  // The reference adds each leaf's value to the context under a reserved name, so a request may not supply one.
  for (const name of ev.context.keys()) {
    if (isHoistedName(name)) {
      return `request context group \`${name}\` has the name of an attribute Dogwood binds itself (a hoisted temporal leaf \`<rule>__temporal_<j>\`, or the provider record \`providers\`); a request must not supply it, and the decision fails closed`;
    }
  }
  return null;
}
