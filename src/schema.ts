/** The run-time view of a Cedar schema, plus Dogwood event schemas. */
import { parseCedarSchema, type CedarSchema, type Ty } from './cedar-schema.ts';
import { Cursor, DogwoodError, lex } from './lexer.ts';
import { checkNesting } from './limits.ts';
import { own } from './own.ts';
import type { Value } from './values.ts';

export type Type =
  | { k: 'prim'; name: 'Long' | 'String' | 'Bool' | 'decimal' | 'datetime' | 'duration' | 'ipaddr' }
  | { k: 'set'; of: Type }
  | { k: 'record'; attrs: Map<string, { type: Type; optional: boolean }> }
  /** A named type. `resolved`: an entity type by its full name (from the Cedar schema); otherwise a name still to look up (from an event schema). */
  | { k: 'ref'; name: string; ns: string; resolved: true | undefined };

export interface ActionDecl { parents: string[]; principals: string[]; resources: string[]; context: Type | undefined }
export interface Schema {
  actions: Map<string, ActionDecl>; // key: uid of the action
  types: Map<string, Type>;
  entities: Set<string>;
  enums: Map<string, string[]>;
  /** Declared attribute record and parent types of each (non-enum) entity type. */
  shapes: Map<string, { attrs: Type | undefined; parents: string[] }>;
  /** The schema as Cedar resolves it, which this view is derived from and the type checker reads. */
  cedar: CedarSchema;
}

type Prim = Extract<Type, { k: 'prim' }>;
const PRIMS = Object.fromEntries(
  (['Long', 'String', 'Bool', 'decimal', 'datetime', 'duration', 'ipaddr'] as const).map((n) => [n, { k: 'prim', name: n }]),
) as Record<Prim['name'], Prim>;
/** The primitive type of that name, if it is one. */
const prim = (name: string): Prim | undefined => own(PRIMS as Record<string, Prim>, name);
const join = (ns: string, n: string) => (ns ? `${ns}::${n}` : n);

function path(c: Cursor): string {
  const parts = [c.ident()];
  while (c.is('::') && c.peek(1).k === 'ident') { c.next(); parts.push(c.ident()); }
  return parts.join('::');
}
const attrName = (c: Cursor) => (c.peek().k === 'string' ? c.next().v : c.ident());

function type(c: Cursor, ns: string): Type {
  if (c.is('{')) return record(c, ns);
  const name = path(c);
  if (name === 'Set') { c.expect('<'); const of = type(c, ns); c.expect('>'); return { k: 'set', of }; }
  const bare = name.replace(/^__cedar::/, '');
  return prim(bare) ?? { k: 'ref', name, ns, resolved: undefined };
}
function annotations(c: Cursor): void {
  while (c.peek().k === 'annot') { c.next(); if (c.eat('(')) { c.next(); c.expect(')'); } }
}
function record(c: Cursor, ns: string): Type {
  const attrs = new Map<string, { type: Type; optional: boolean }>();
  c.expect('{');
  while (!c.eat('}')) {
    annotations(c);
    // `?` lexes only together with a following name, so optional attributes are pre-rewritten to `name?:` below.
    const name = attrName(c);
    const optional = c.eat('%');
    c.expect(':');
    attrs.set(name, { type: type(c, ns), optional });
    if (!c.is('}')) c.expect(',');
  }
  return { k: 'record', attrs };
}
/**
 * A resolved Cedar type as the run-time view writes it. An entity type is a `ref` by its full name.
 * A common type is one object wherever it is named, and stays one here: forty declarations that each
 * name the one before twice are forty types, not 2^40.
 */
const runtimeTypes = new WeakMap<Ty, Type>();
function runtimeType(t: Ty): Type {
  switch (t.k) {
    case 'long': return PRIMS.Long;
    case 'string': return PRIMS.String;
    case 'bool': return PRIMS.Bool;
    case 'ext': return PRIMS[t.name];
    case 'entity': return { k: 'ref', name: t.name, ns: '', resolved: true };
    case 'set':
    case 'record': {
      let out = runtimeTypes.get(t);
      if (!out) {
        out = t.k === 'set'
          ? { k: 'set', of: t.of ? runtimeType(t.of) : fail('a set type without an element type') }
          : { k: 'record', attrs: new Map([...t.attrs].map(([name, a]) => [name, { type: runtimeType(a.ty), optional: !a.required }])) };
        runtimeTypes.set(t, out);
      }
      return out;
    }
    default: return fail('a type no schema can declare');
  }
}
const fail = (m: string): never => { throw new DogwoodError(`schema: ${m}`); };

/**
 * The run-time view of a Cedar schema. Every name is resolved by
 * `parseCedarSchema`, as Cedar resolves it: an unqualified name means the
 * declaration in the enclosing namespace if there is one, else the one in
 * the empty namespace; in a type position a common type comes before an
 * entity type, and a built-in last.
 */
export function parseSchema(src: string): Schema {
  const cedar = parseCedarSchema(src);
  const s: Schema = { actions: new Map(), types: new Map(), entities: new Set(), enums: new Map(), shapes: new Map(), cedar };
  for (const [name, t] of cedar.commonTypes) s.types.set(name, runtimeType(t));
  for (const [name, e] of cedar.entityTypes) {
    s.entities.add(name);
    if (e.enum) s.enums.set(name, e.enum);
    else s.shapes.set(name, { attrs: runtimeType({ k: 'record', attrs: e.attrs, open: false }), parents: e.parents ?? [] });
  }
  for (const [id, a] of cedar.actions) {
    const decl: ActionDecl = { parents: a.parents, principals: a.principals, resources: a.resources, context: undefined };
    if (a.declaresContext) decl.context = runtimeType(a.context);
    s.actions.set(id, decl);
  }
  return s;
}

/** Follow type aliases. Entity references stay as `ref`. */
export function resolve(s: Schema, t: Type): Type {
  for (let i = 0; t.k === 'ref' && !t.resolved && i < 32; i++) {
    const next: Type | undefined = s.types.get(join(t.ns, t.name)) ?? s.types.get(t.name);
    if (!next) break;
    t = next;
  }
  return t;
}
export function conforms(s: Schema, t: Type, v: Value): boolean {
  const r = resolve(s, t);
  switch (r.k) {
    case 'prim':
      if (r.name === 'String') return typeof v === 'string';
      if (r.name === 'Bool') return typeof v === 'boolean';
      return typeof v === 'object' && (v.k === (r.name === 'Long' ? 'long' : r.name === 'ipaddr' ? 'ip' : r.name));
    case 'set': return typeof v === 'object' && v.k === 'set' && v.items.every((x) => conforms(s, r.of, x));
    case 'record':
      return typeof v === 'object' && v.k === 'record' && recordConforms(s, r, v.fields);
    case 'ref': {
      if (typeof v !== 'object' || v.k !== 'entity' || (v.type !== r.name && v.type !== join(r.ns, r.name))) return false;
      const ids = s.enums.get(v.type);
      return !ids || ids.includes(v.id);
    }
  }
}
export function recordConforms(s: Schema, t: Type, fields: Map<string, Value>): boolean {
  if (t.k !== 'record') return false;
  for (const k of fields.keys()) if (!t.attrs.has(k)) return false;
  return [...t.attrs].every(([k, a]) => (fields.has(k) ? conforms(s, a.type, fields.get(k)!) : a.optional));
}
export function attrType(s: Schema, t: Type | undefined, p: string[]): Type | undefined {
  for (const name of p) {
    if (!t) return undefined;
    const r = resolve(s, t);
    t = r.k === 'record' ? r.attrs.get(name)?.type : undefined;
  }
  return t;
}

// ---------------------------------------------------------------- event schemas

export interface Pin { path: string[]; ref: { root: 'principal' | 'resource' | 'context'; path: string[] } }
export type FieldSpec =
  | { f: 'spread'; of: 'inputs' | 'outputs' }
  /** `written` is the type's name as the declaration spells it: `type` reads `__cedar::String` as `String`, and a validator rule may need to tell them apart. */
  | { f: 'field'; name: string; type: 'principal' | 'resource' | { fields: FieldSpec[] } | Type; written: string | undefined };
export type Selector = 'inputs' | 'outputs' | 'principalType' | 'resourceType';
/**
 * A field as the declaration wrote it, for the rules the reference checks against each action
 * (`checkDerivation` in event-schema.ts): a spread of any selector, and a named field with
 * what its type was when `fields` cannot say it (`inputs(A)` / `outputs(A)`).
 */
export type WrittenField =
  | { spread: Selector; name: undefined }
  | { spread: undefined; name: string; selector: 'inputs' | 'outputs' | undefined; fields: WrittenField[] | undefined };
/** `fields` is what an event of the kind holds; `written` is the declaration as written. */
export interface EventDecl { decision: boolean; fields: FieldSpec[]; pins: Pin[]; written: WrittenField[] }
export interface EventSchema { kinds: Map<string, EventDecl>; maxWindow: number; maxHorizon: number | undefined }

export const DEFAULT_EVENT_SCHEMA = `
decision event <A>::request {
    ...inputs(A),
    pin callerPrincipal: principalType(A) = principal,
    callerResource: resourceType(A), requestId: String, sessionId: String,
}
event <A>::response {
    ...inputs(A), ...outputs(A),
    pin callerPrincipal: principalType(A) = principal,
    callerResource: resourceType(A), requestId: String, sessionId: String,
}
event <A>::error {
    ...inputs(A),
    pin callerPrincipal: principalType(A) = principal,
    callerResource: resourceType(A), requestId: String, sessionId: String,
}`;

const I64_MAX = 2n ** 63n - 1n;
const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const SELECTORS: ReadonlySet<string> = new Set<Selector>(['inputs', 'outputs', 'principalType', 'resourceType']);
/** Only white space as Rust's `str::trim` knows it (the Unicode `White_Space` property, which a byte-order mark is not in). */
const BLANK = /^[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;
const refuse = (m: string): never => { throw new DogwoodError(`event schema error: ${m}`); };

/**
 * An event schema, by the reference's grammar (`event_schema/grammar.pest`) and the checks of its
 * parser (`event_schema/parse.rs`). The rules that need an action of the Cedar schema
 * (`event_schema/derive.rs`) are in `checkDerivation` (event-schema.ts).
 */
export function parseEventSchema(src: string): EventSchema {
  if (BLANK.test(src)) {
    refuse('`eventSchema` was given an empty event schema, which declares no events (so authorization could never run); omit `eventSchema` to use the default request/response schema, or pass a schema that declares a `decision` event');
  }
  // As the reference scans the text before it parses: at most 32 brackets open at once.
  checkNesting(src);
  const c = new Cursor(lex(src));
  const kinds = new Map<string, EventDecl>();
  const caps: { max_window: number | undefined; max_horizon: number | undefined } = { max_window: undefined, max_horizon: undefined };
  const written: { max_window: string | undefined; max_horizon: string | undefined } = { max_window: undefined, max_horizon: undefined };
  while (c.is('max_window') || c.is('max_horizon')) {
    const name = c.next().v as 'max_window' | 'max_horizon';
    c.expect('=');
    if (c.peek().k !== 'int') c.fail('expected an integer');
    const digits = c.next().v;
    // The unit is one letter, and the grammar wants no word boundary after it: `1hevent <A>::…` is a directive and then a declaration.
    const word = c.peek();
    const unit = word.k === 'ident' ? word.v[0]! : '';
    const mult = own(UNIT_SECONDS, unit) ?? c.fail('expected a time unit (s, m, h or d)');
    if (word.v.length > 1) c.toks[c.i] = { k: 'ident', v: word.v.slice(1), pos: word.pos + 1 };
    else c.next();
    // Nineteen digits hold 2^63 - 1; a longer run of digits is not read as a number at all.
    const significant = digits.replace(/^0+/, '');
    const amount = significant.length > 19 ? I64_MAX + 1n : BigInt(significant || '0');
    if (amount > I64_MAX) refuse(`${name} amount \`${digits}\` is out of range`);
    if (amount === 0n) {
      refuse(name === 'max_window'
        ? 'max_window must be greater than zero; a zero window would forbid every temporal `within` clause. Omit `max_window` to use the default cap, or set a positive interval like `max_window = 24h`'
        : 'max_horizon must be greater than zero; a zero horizon would forbid every temporal `formerly`, `previous` and `since`. Omit `max_horizon` to leave the horizon uncapped, or set a positive interval like `max_horizon = 24h`');
    }
    const seconds = amount * BigInt(mult);
    /** The interval as the reference prints it: the amount as a number, so without leading zeros. */
    const interval = `${amount}${unit}`;
    if (seconds > I64_MAX) refuse(`${name} \`${interval}\` is too large; its length in seconds overflows a 64-bit integer`);
    // Time is a JavaScript number here, so a longer interval is refused where the reference still takes it.
    if (seconds > BigInt(Number.MAX_SAFE_INTEGER)) refuse(`${name} \`${interval}\` is longer than 9007199254740991 seconds (2^53 - 1), the longest interval this implementation represents exactly`);
    if (caps[name] !== undefined) refuse(`\`${name}\` is declared more than once; declare it at most once, at the top of the event schema`);
    caps[name] = Number(seconds);
    written[name] = interval;
  }
  /** `(A)` after a selector: the argument is the binder of the declaration. */
  const selectorArgument = (binder: string, where: 'spread' | 'field type'): void => {
    c.expect('(');
    const r = c.ident();
    c.expect(')');
    if (r !== binder) refuse(`in ${where}: selector argument \`${r}\` does not name the declared action binder \`${binder}\` (write \`${binder}\`)`);
  };
  const fields = (prefix: string[], pins: Pin[], binder: string, wrote: WrittenField[]): FieldSpec[] => {
    const out: FieldSpec[] = [];
    c.expect('{');
    while (!c.eat('}')) {
      if (c.is('.')) {
        // `...` is one token of the grammar.
        const dot = c.next();
        if (!c.is('.') || c.peek().pos !== dot.pos + 1 || !c.is('.', 1) || c.peek(1).pos !== dot.pos + 2) c.fail(`expected '...'`);
        c.next(); c.next();
        const of = c.peek().k === 'ident' && SELECTORS.has(c.peek().v) ? (c.next().v as Selector) : c.fail('expected a selector (inputs, outputs, principalType or resourceType)');
        selectorArgument(binder, 'spread');
        wrote.push({ spread: of, name: undefined });
        if (of === 'inputs' || of === 'outputs') out.push({ f: 'spread', of });
      } else {
        // `pin` is the marker only before `name :`; otherwise it is a field's name.
        const pinned = c.is('pin') && c.peek(1).k === 'ident' && c.is(':', 2);
        if (pinned) c.next();
        const name = c.ident();
        c.expect(':');
        const w: Extract<WrittenField, { spread: undefined }> = { spread: undefined, name, selector: undefined, fields: undefined };
        let t: Extract<FieldSpec, { f: 'field' }>['type'] | undefined;
        let spelled: string | undefined;
        if (c.is('{')) {
          w.fields = [];
          t = { fields: fields([...prefix, name], pins, binder, w.fields) };
        } else if (c.peek().k === 'ident' && SELECTORS.has(c.peek().v) && c.is('(', 1)) {
          const selector = c.next().v as Selector;
          selectorArgument(binder, 'field type');
          if (selector === 'principalType') t = 'principal';
          else if (selector === 'resourceType') t = 'resource';
          else w.selector = selector;
        } else {
          // A concrete type is a path of names and nothing else: no `Set<…>`, and a selector name with no `(` is a name.
          const parts = [c.ident()];
          while (c.eat('::')) parts.push(c.ident());
          const full = parts.join('::');
          spelled = full;
          const bare = full.replace(/^__cedar::/, '');
          t = prim(bare) ?? { k: 'ref', name: full, ns: '', resolved: undefined };
        }
        const valued = c.eat('=');
        if (pinned && !valued) refuse(`pinned field \`${name}\` is missing its pin value; write \`pin ${name}: <type> = context.<...>\``);
        if (valued) {
          const root = c.ident();
          if (root !== 'principal' && root !== 'resource' && root !== 'context') c.fail('bad pin reference');
          const p: string[] = [];
          while (c.eat('.')) p.push(c.ident());
          // `principal` and `resource` may stand alone; a context pin names an attribute.
          if (root === 'context' && !p.length) c.fail(`expected '.'`);
          if (!pinned) refuse(`field \`${name}\` has a \`= context.<...>\` value but is not marked \`pin\`; write \`pin ${name}: <type> = …\``);
          if (w.fields) refuse(`field \`${name}\` is a record group and cannot be pinned; pin a leaf field inside it instead`);
          pins.push({ path: [...prefix, name], ref: { root: root as Pin['ref']['root'], path: p } });
        }
        wrote.push(w);
        if (t !== undefined) out.push({ f: 'field', name, type: t, written: spelled });
      }
      if (!c.is('}')) c.expect(',');
    }
    return out;
  };
  let repeated: string | undefined;
  while (c.peek().k !== 'eof') {
    const decision = c.eat('decision');
    c.expect('event'); c.expect('<');
    const binder = c.ident();
    c.expect('>'); c.expect('::');
    const kind = c.ident();
    const pins: Pin[] = [];
    const wrote: WrittenField[] = [];
    const body = fields([], pins, binder, wrote);
    if (kinds.has(kind)) repeated ??= kind;
    else kinds.set(kind, { decision, fields: body, pins, written: wrote });
  }
  // As in the reference, after every declaration has been read and checked for what is wrong inside it.
  if (repeated !== undefined) refuse(`event kind \`${repeated}\` is declared more than once; declare each kind once, with all of its fields`);
  const maxHorizon = caps.max_horizon;
  const maxWindow = caps.max_window ?? maxHorizon ?? 86400;
  if (maxHorizon !== undefined && maxWindow > maxHorizon) {
    refuse(`\`max_window = ${written.max_window}\` is longer than \`max_horizon = ${written.max_horizon}\`; a temporal condition can never look back further than \`max_horizon\`, so no window could use its full cap. Set \`max_horizon\` to at least \`${written.max_window}\`, or lower \`max_window\``);
  }
  return { kinds, maxWindow, maxHorizon };
}

/**
 * The type of a field an event schema declares by name (`flag: Boolean`,
 * `who: User`), for an event of an action of the type `actionType`
 * (`App::Action`). This is the reference's `CType::from_text`
 * (conformance.rs), which its validator and its run-time conformance check
 * share, so both read it here:
 *
 * - `String`, `Long`, `Bool` or `Boolean`, `decimal`, `ipaddr`, `datetime`
 *   and `duration`, spelled exactly so, are those types;
 * - any other name is an entity type, looked up in the action's namespace
 *   first and then as written;
 * - a name that is neither (a common type, `__cedar::String`, a type nothing
 *   declares) is a type nothing is known of. At run time every value is an
 *   instance of it; the validator lets no argument but a wildcard stand there.
 *
 * Common types are not followed: the reference reads the text, not the schema.
 */
export type NamedFieldType = Extract<Type, { k: 'prim' }> | { k: 'entity'; name: string } | { k: 'any' };
export function namedFieldType(cedar: CedarSchema, actionType: string, f: { type: Type; written: string | undefined }): NamedFieldType {
  // `parseEventSchema` reads `__cedar::String` as the primitive; the reference's table has only the bare names.
  if (f.written?.startsWith('__cedar::')) return { k: 'any' };
  const t = f.type;
  if (t.k === 'prim') return t;
  if (t.k !== 'ref') return { k: 'any' };
  if (t.name === 'Boolean') return PRIMS.Bool;
  const home = actionType.split('::').slice(0, -1).join('::');
  const found = [home ? `${home}::${t.name}` : t.name, t.name].find((n) => cedar.entityTypes.has(n));
  return found === undefined ? { k: 'any' } : { k: 'entity', name: found };
}
