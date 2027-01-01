/** The subset of Cedar's schema syntax Dogwood needs, plus Dogwood event schemas. */
import { Cursor, DogwoodError, lex } from './lexer.ts';
import { uid, type Value } from './values.ts';

export type Type =
  | { k: 'prim'; name: 'Long' | 'String' | 'Bool' | 'decimal' | 'datetime' | 'duration' | 'ipaddr' }
  | { k: 'set'; of: Type }
  | { k: 'record'; attrs: Map<string, { type: Type; optional: boolean }> }
  | { k: 'ref'; name: string; ns: string };

export interface ActionDecl { parents: string[]; principals: string[]; resources: string[]; context?: Type }
export interface Schema {
  actions: Map<string, ActionDecl>; // key: uid of the action
  types: Map<string, Type>;
  entities: Set<string>;
  enums: Map<string, string[]>;
  /** Declared attribute record and parent types of each (non-enum) entity type. */
  shapes: Map<string, { attrs?: Type; parents: string[] }>;
}

const PRIMS: Record<string, Type> = Object.fromEntries(
  (['Long', 'String', 'Bool', 'decimal', 'datetime', 'duration', 'ipaddr'] as const).map((n) => [n, { k: 'prim', name: n }]),
);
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
  return PRIMS[bare] ?? { k: 'ref', name, ns };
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
function list(c: Cursor, item: () => string): string[] {
  if (!c.eat('[')) return [item()];
  const out: string[] = [];
  while (!c.eat(']')) { out.push(item()); if (!c.is(']')) c.expect(','); }
  return out;
}

export function parseSchema(src: string): Schema {
  // Mark optional attributes with `%`, outside strings and comments.
  const marked = src.replace(/("(?:\\.|[^"\\])*"|\/\/[^\n]*)|\?(?=\s*:)/g, (_m, skip) => skip ?? '%');
  const c = new Cursor(lex(marked));
  const s: Schema = { actions: new Map(), types: new Map(), entities: new Set(), enums: new Map(), shapes: new Map() };
  const decls = (ns: string) => {
    annotations(c);
    if (c.eat('namespace')) {
      const name = path(c);
      c.expect('{');
      while (!c.eat('}')) decls(name);
      return;
    }
    if (c.eat('type')) {
      const name = c.ident();
      c.expect('=');
      s.types.set(join(ns, name), type(c, ns));
      c.expect(';');
      return;
    }
    if (c.eat('entity')) {
      const names = [c.ident()];
      while (c.eat(',')) names.push(c.ident());
      for (const n of names) s.entities.add(join(ns, n));
      if (c.eat('enum')) { const ids = list(c, () => c.next().v); for (const n of names) s.enums.set(join(ns, n), ids); }
      else {
        const qualify = (p: string) => (p.includes('::') || !ns ? p : join(ns, p));
        const parents = c.eat('in') ? list(c, () => qualify(path(c))) : [];
        c.eat('=');
        const attrs = c.is('{') ? record(c, ns) : undefined;
        if (c.eat('tags')) type(c, ns);
        for (const n of names) s.shapes.set(join(ns, n), { attrs, parents });
      }
      c.expect(';');
      return;
    }
    if (c.eat('action')) {
      const names = [attrName(c)];
      while (c.eat(',')) names.push(attrName(c));
      const decl: ActionDecl = { parents: [], principals: [], resources: [] };
      if (c.eat('in')) {
        decl.parents = list(c, () => {
          if (c.peek().k === 'string') return uid({ type: join(ns, 'Action'), id: c.next().v });
          const p = path(c);
          if (!c.eat('::')) return uid({ type: join(ns, 'Action'), id: p });
          const type = p.includes('::') ? p : join(ns, p);
          return uid({ type, id: c.next().v });
        });
      }
      if (c.eat('appliesTo')) {
        c.expect('{');
        const qualify = () => { const p = path(c); return p.includes('::') || !ns ? p : join(ns, p); };
        while (!c.eat('}')) {
          const key = c.ident();
          c.expect(':');
          if (key === 'principal') decl.principals = list(c, qualify);
          else if (key === 'resource') decl.resources = list(c, qualify);
          else if (key === 'context') decl.context = type(c, ns);
          else c.fail(`unknown appliesTo key ${key}`);
          if (!c.is('}')) c.expect(',');
        }
      }
      if (c.eat('attributes')) { c.expect('{'); c.expect('}'); }
      c.expect(';');
      for (const n of names) s.actions.set(uid({ type: join(ns, 'Action'), id: n }), decl);
      return;
    }
    c.fail('expected a schema declaration');
  };
  while (c.peek().k !== 'eof') decls('');
  return s;
}

/** Follow type aliases. Entity references stay as `ref`. */
export function resolve(s: Schema, t: Type): Type {
  for (let i = 0; t.k === 'ref' && i < 32; i++) {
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
      return typeof v === 'object' && v.k === ({ Long: 'long', ipaddr: 'ip' } as Record<string, string>)[r.name] || (typeof v === 'object' && v.k === r.name);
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
  | { f: 'field'; name: string; type: 'principal' | 'resource' | { fields: FieldSpec[] } | Type };
export interface EventDecl { decision: boolean; fields: FieldSpec[]; pins: Pin[] }
export interface EventSchema { kinds: Map<string, EventDecl>; maxWindow: number; maxHorizon?: number }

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

export function parseEventSchema(src: string): EventSchema {
  const c = new Cursor(lex(src));
  const kinds = new Map<string, EventDecl>();
  const caps: Record<string, number> = {};
  while (c.is('max_window') || c.is('max_horizon')) {
    const name = c.next().v;
    c.expect('=');
    const n = Number(c.next().v);
    const mult = ({ s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[c.ident()];
    if (!mult || !(n > 0) || name in caps) c.fail(`bad ${name}`);
    caps[name] = n * mult!;
  }
  const fields = (prefix: string[], pins: Pin[]): FieldSpec[] => {
    const out: FieldSpec[] = [];
    c.expect('{');
    while (!c.eat('}')) {
      if (c.eat('.')) {
        c.expect('.'); c.expect('.');
        const of = c.ident();
        if (of !== 'inputs' && of !== 'outputs') c.fail('expected inputs or outputs');
        c.expect('('); c.ident(); c.expect(')');
        out.push({ f: 'spread', of: of as 'inputs' | 'outputs' });
      } else {
        const pinned = c.is('pin') && !c.is(':', 1) && c.eat('pin');
        const name = c.ident();
        c.expect(':');
        let t: Extract<FieldSpec, { f: 'field' }>['type'];
        if (c.is('{')) t = { fields: fields([...prefix, name], pins) };
        else if (c.is('principalType') || c.is('resourceType')) {
          t = c.next().v === 'principalType' ? 'principal' : 'resource';
          c.expect('('); c.ident(); c.expect(')');
        } else t = type(c, '');
        if (c.eat('=') !== Boolean(pinned)) c.fail(`'pin' and '= <reference>' go together`);
        if (pinned) {
          const root = c.ident();
          if (root !== 'principal' && root !== 'resource' && root !== 'context') c.fail('bad pin reference');
          const p: string[] = [];
          while (c.eat('.')) p.push(c.ident());
          pins.push({ path: [...prefix, name], ref: { root: root as Pin['ref']['root'], path: p } });
        }
        out.push({ f: 'field', name, type: t });
      }
      if (!c.is('}')) c.expect(',');
    }
    return out;
  };
  while (c.peek().k !== 'eof') {
    const decision = c.eat('decision');
    c.expect('event'); c.expect('<'); c.ident(); c.expect('>'); c.expect('::');
    const kind = c.ident();
    if (kinds.has(kind)) c.fail(`duplicate event kind ${kind}`);
    const pins: Pin[] = [];
    kinds.set(kind, { decision, fields: fields([], pins), pins });
  }
  const maxHorizon = caps['max_horizon'];
  const maxWindow = caps['max_window'] ?? maxHorizon ?? 86400;
  if (maxHorizon && maxWindow > maxHorizon) throw new DogwoodError('max_window exceeds max_horizon');
  return { kinds, maxWindow, maxHorizon };
}

/** The record type of one event kind for one action. */
export function eventType(s: Schema, action: ActionDecl, specs: FieldSpec[]): Type {
  const attrs = new Map<string, { type: Type; optional: boolean }>();
  const context = action.context && resolve(s, action.context);
  for (const f of specs) {
    if (f.f === 'spread') {
      const name = f.of === 'inputs' ? 'input' : 'output';
      const a = context?.k === 'record' ? context.attrs.get(name) : undefined;
      if (a) attrs.set(name, { type: a.type, optional: false });
    } else if (f.type === 'principal' || f.type === 'resource') {
      attrs.set(f.name, { type: { k: 'ref', name: '*' + f.type, ns: '' }, optional: false });
    } else if ('fields' in f.type) {
      attrs.set(f.name, { type: eventType(s, action, f.type.fields), optional: false });
    } else attrs.set(f.name, { type: f.type, optional: false });
  }
  return { k: 'record', attrs };
}
