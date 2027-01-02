/**
 * The Cedar schema (`.cedarschema`, Cedar syntax) as the type checker needs
 * it: every entity type with its attribute record, descendants, tags and enum
 * ids, and every action with its `appliesTo` and ancestors.
 *
 * `schema.ts` keeps the smaller view the engine uses at run time. This parser
 * follows Cedar's own grammar (`cedar_schema/grammar.lalrpop`, Cedar 4.16) and
 * its name-resolution rules (RFC 24 / RFC 70), and rejects what Cedar rejects:
 * undeclared types, duplicate declarations, cycles, an `appliesTo` without a
 * principal or resource.
 *
 * Not modelled, and rejected by name instead of being skipped: `external`
 * declarations (RFC 116) and the JSON schema format.
 */
import { EngineLimitError, MAX_HIERARCHY_STEPS } from './errors.ts';
import { DogwoodError, lex } from './lexer.ts';
import { MAX_SCHEMA_NESTING, schemaNestingViolation } from './limits.ts';
import { hasOwn, own } from './own.ts';

/**
 * A Cedar validator type. `bool.v` is the singleton `True`/`False` type when set; `set.of` is undefined for the empty
 * set literal's type. Both are always present: no member of a type is optional, so none is ever read off a prototype.
 */
export type Ty =
  | { k: 'never' | 'long' | 'string' | 'anyEntity' }
  | { k: 'bool'; v: boolean | undefined }
  | { k: 'entity'; name: string }
  | { k: 'set'; of: Ty | undefined }
  | { k: 'record'; attrs: Map<string, Attr>; open: boolean }
  | { k: 'ext'; name: ExtName };
export type ExtName = 'ipaddr' | 'decimal' | 'datetime' | 'duration';
export interface Attr { ty: Ty; required: boolean }

/** The transitive members of one node of a hierarchy: what is read of a `Set`, which is one. */
export interface Descendants extends Iterable<string> {
  has(name: string): boolean;
  readonly size: number;
}
export interface EntityTypeInfo {
  name: string;
  attrs: Map<string, Attr>;
  /** The entity types its `in` list names, resolved. Undefined for a type added after parsing. */
  parents: string[] | undefined;
  /** Every entity type that can be a member (transitively) of this one. */
  descendants: Descendants;
  tags: Ty | undefined;
  /** The permitted ids, for an enumerated entity type. */
  enum: string[] | undefined;
}
export interface ActionInfo {
  uid: string;
  /** e.g. `Ns::Action` */
  type: string;
  id: string;
  /** Empty when the action has no `appliesTo`: it then applies to nothing. */
  principals: string[];
  resources: string[];
  context: Ty;
  /** Whether `appliesTo` gives a context. (Without one, `context` is the empty record.) */
  declaresContext: boolean;
  /** Uids of the actions its `in` list names, resolved. */
  parents: string[];
  /** Uids of every action that is (transitively) `in` this one. */
  descendants: Descendants;
}
export interface CedarSchema {
  entityTypes: Map<string, EntityTypeInfo>;
  actions: Map<string, ActionInfo>;
  /** Every common type, by qualified name, resolved. */
  commonTypes: Map<string, Ty>;
  /** The declarations as written. Undefined for a schema that was not parsed from text. */
  written: WrittenSchema | undefined;
}
/** A type as the schema spells it, names unresolved. */
export type RawType =
  | { t: 'name'; path: string[] }
  | { t: 'set'; of: RawType }
  | { t: 'record'; attrs: [string, { type: RawType; required: boolean; annotations: Map<string, string> }][] };
/**
 * The declarations as written, names unresolved: what the reference's lowering
 * reads when it adds the hoisted leaves to the schema (`schema_augment.rs`),
 * which it does before Cedar resolves a name. An annotation written without a
 * value has the value `''`.
 */
export interface WrittenSchema {
  commonTypes: { ns: string; name: string; def: RawType; annotations: Map<string, string> }[];
  entityTypes: { ns: string; name: string; annotations: Map<string, string> }[];
  /** `parents`: each entry of the `in` list; `type` is undefined for a bare name or string. */
  actions: { ns: string; id: string; context: RawType | undefined; parents: { type: string[] | undefined; id: string }[] }[];
}

export const BOOL: Ty = { k: 'bool', v: undefined };
export const LONG: Ty = { k: 'long' };
export const STRING: Ty = { k: 'string' };
export const actionUid = (type: string, id: string): string => `${type}::${JSON.stringify(id)}`;
/** Cedar treats any entity type whose base name is `Action` as an action type. */
export const isActionType = (type: string): boolean => type === 'Action' || type.endsWith('::Action');

const fail = (m: string): never => { throw new DogwoodError(`schema: ${m}`); };
/** The words Cedar's schema grammar refuses as an identifier (`Ident`). `__cedar` is not one: see `reservedName`. */
const RESERVED = new Set(['true', 'false', 'if', 'then', 'else', 'in', 'is', 'like', 'has']);
/** `__cedar` may not name a namespace, an entity type or a common type; an attribute or an action may have the name. */
const reservedName = (name: string): void => { if (name === '__cedar') fail('use of the reserved `__cedar` namespace'); };
const RESERVED_TYPE_NAMES = new Set(['Bool', 'Boolean', 'Entity', 'Extension', 'Long', 'Record', 'Set', 'String']);
const BUILTINS: Record<string, Ty> = {
  Bool: BOOL, Long: LONG, String: STRING,
  ipaddr: { k: 'ext', name: 'ipaddr' }, decimal: { k: 'ext', name: 'decimal' },
  datetime: { k: 'ext', name: 'datetime' }, duration: { k: 'ext', name: 'duration' },
};
/**
 * Levels of `Set<...>` / `{...}` a type may have, counted through the common
 * types it names, before the schema is refused. The type checker and the
 * run-time walk a type recursively, so this bounds their stack. A chain of
 * aliases adds no level and may be of any length.
 */
const MAX_DEPTH = 200;

// ---------------------------------------------------------------- tokens

interface Tok { k: 'id' | 'num' | 'str' | 'punct' | 'eof'; v: string; pos: number }
const PUNCT = ['::', ',', ';', ':', '{', '}', '[', ']', '<', '>', '=', '?', '@', '(', ')'];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  // White space is Unicode's White_Space property, which is what `\s` means in Cedar's grammar. (JavaScript's `\s`
  // differs: it has U+FEFF and lacks U+0085.) One byte-order mark at the start is not part of the text.
  const id = /[_a-zA-Z][_a-zA-Z0-9]*/y, num = /[0-9]+/y, ws = /[\t-\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/y;
  let i = src.startsWith('\uFEFF') ? 1 : 0;
  const take = (re: RegExp): string | null => { re.lastIndex = i; return re.exec(src)?.[0] ?? null; };
  /**
   * The quoted string starting at `i`, escapes unprocessed, or null if there is none: Cedar's token is
   * `"(\\.|[^"\\])*"`, so the string must be closed and a backslash may not be followed by a line feed. One pass.
   */
  const quoted = (): string | null => {
    if (src[i] !== '"') return null;
    for (let j = i + 1; j < src.length; j++) {
      if (src[j] === '\\') { if (src[++j] === '\n') return null; }
      else if (src[j] === '"') return src.slice(i, j + 1);
    }
    return null;
  };
  while (i < src.length) {
    const w = take(ws);
    if (w) { i += w.length; continue; }
    if (src.startsWith('//', i)) {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    const pos = i;
    let m: string | null;
    if ((m = take(id))) out.push({ k: 'id', v: m, pos });
    else if ((m = take(num))) out.push({ k: 'num', v: m, pos });
    else if ((m = quoted())) {
      // Same escape grammar as policy strings; `\*` is only legal in a `like` pattern.
      const t = lex(m)[0]!;
      if (t.k !== 'string' || own(t, 'stars')) fail(`invalid string literal at offset ${pos}`);
      out.push({ k: 'str', v: t.v, pos });
    } else if ((m = PUNCT.find((p) => src.startsWith(p, i)) ?? null)) out.push({ k: 'punct', v: m, pos });
    else return fail(`unexpected character ${JSON.stringify(src[i])} at offset ${pos}`);
    i += m!.length;
  }
  out.push({ k: 'eof', v: '', pos: src.length });
  return out;
}

// ---------------------------------------------------------------- syntax tree

interface RawEntity { ns: string; name: string; annotations: Map<string, string>; memberOf: string[][]; attrs: RawType; tags: RawType | undefined; enum: string[] | undefined }
interface RawAction {
  ns: string; id: string;
  parents: { type: string[] | undefined; id: string }[];
  applies: { principals: string[][]; resources: string[][]; context: RawType | undefined } | undefined;
}
interface RawCommon { ns: string; name: string; annotations: Map<string, string>; def: RawType }

class Parser {
  i = 0;
  toks: Tok[];
  entities: RawEntity[] = [];
  actions: RawAction[] = [];
  commons: RawCommon[] = [];
  constructor(src: string) { this.toks = tokenize(src); }

  peek(o = 0): Tok { return this.toks[Math.min(this.i + o, this.toks.length - 1)]!; }
  at(v: string, o = 0): boolean { const t = this.peek(o); return (t.k === 'punct' || t.k === 'id') && t.v === v; }
  eat(v: string): boolean { if (this.at(v)) { this.i++; return true; } return false; }
  expect(v: string): void { if (!this.eat(v)) this.bad(`expected '${v}'`); }
  bad(m: string): never { const t = this.peek(); return fail(`${m}, found '${t.v || 'end of input'}' at offset ${t.pos}`); }

  ident(): string {
    const t = this.peek();
    if (t.k !== 'id') this.bad('expected an identifier');
    if (RESERVED.has(t.v)) this.bad(`'${t.v}' is a reserved identifier`);
    this.i++;
    return t.v;
  }
  str(): string { const t = this.peek(); if (t.k !== 'str') this.bad('expected a string'); this.i++; return t.v; }
  name(): string { return this.peek().k === 'str' ? this.str() : this.ident(); }
  path(): string[] {
    const parts = [this.ident()];
    while (this.at('::') && this.peek(1).k === 'id') { this.i++; parts.push(this.ident()); }
    return parts;
  }
  /** The annotations before a declaration or an attribute: name -> value, `''` when written without one. */
  annotations(): Map<string, string> {
    const seen = new Map<string, string>();
    while (this.eat('@')) {
      const t = this.peek();
      if (t.k !== 'id') this.bad('expected an annotation name');
      this.i++;
      if (seen.has(t.v)) fail(`duplicate annotation @${t.v}`);
      let value = '';
      if (this.eat('(')) { value = this.str(); this.expect(')'); }
      seen.set(t.v, value);
    }
    return seen;
  }
  entTypes(): string[][] {
    if (!this.eat('[')) return [this.path()];
    const out: string[][] = [];
    while (!this.eat(']')) { out.push(this.path()); if (!this.at(']')) this.expect(','); }
    return out;
  }
  type(depth: number): RawType {
    if (depth > MAX_DEPTH) fail('type nesting is too deep');
    if (this.at('Set') && this.at('<', 1)) {
      this.i += 2;
      const of = this.type(depth + 1);
      this.expect('>');
      return { t: 'set', of };
    }
    if (this.at('{')) return this.record(depth + 1);
    return { t: 'name', path: this.path() };
  }
  record(depth: number): RawType {
    const attrs: [string, { type: RawType; required: boolean; annotations: Map<string, string> }][] = [];
    this.expect('{');
    while (!this.eat('}')) {
      const annotations = this.annotations();
      const name = this.name();
      const required = !this.eat('?');
      this.expect(':');
      attrs.push([name, { type: this.type(depth), required, annotations }]);
      if (!this.at('}')) this.expect(',');
    }
    return { t: 'record', attrs };
  }

  decl(ns: string, annotations: Map<string, string>): void {
    if (this.at('external') && (this.at('entity', 1) || this.at('action', 1))) fail('`external` declarations (Cedar RFC 116) are not supported');
    if (this.eat('entity')) {
      const names = [this.ident()];
      while (this.eat(',')) names.push(this.ident());
      const e: Omit<RawEntity, 'name'> = { ns, annotations, memberOf: [], attrs: { t: 'record', attrs: [] }, tags: undefined, enum: undefined };
      if (this.eat('enum')) {
        this.expect('[');
        e.enum = [this.str()];
        while (!this.eat(']')) { this.expect(','); if (!this.at(']')) e.enum.push(this.str()); }
      } else {
        if (this.eat('in')) e.memberOf = this.entTypes();
        if (this.at('=') || this.at('{')) { this.eat('='); e.attrs = this.record(1); }
        if (this.eat('tags')) e.tags = this.type(1);
      }
      this.expect(';');
      names.forEach(reservedName);
      for (const name of names) this.entities.push({ ...e, name });
      return;
    }
    if (this.eat('action')) {
      const ids = [this.name()];
      while (this.eat(',')) ids.push(this.name());
      const a: Omit<RawAction, 'id'> = { ns, parents: [], applies: undefined };
      if (this.eat('in')) {
        const one = (): { type: string[] | undefined; id: string } => {
          if (this.peek().k === 'str') return { type: undefined, id: this.str() };
          const parts = [this.ident()];
          while (this.eat('::')) {
            if (this.peek().k === 'str') return { type: parts, id: this.str() };
            parts.push(this.ident());
          }
          if (parts.length > 1) this.bad('expected an action id');
          return { type: undefined, id: parts[0]! };
        };
        if (this.eat('[')) {
          a.parents.push(one());
          while (!this.eat(']')) { this.expect(','); if (!this.at(']')) a.parents.push(one()); }
        } else a.parents.push(one());
      }
      if (this.eat('appliesTo')) {
        this.expect('{');
        let principals: string[][] | undefined, resources: string[][] | undefined, context: RawType | undefined;
        let n = 0;
        while (!this.eat('}')) {
          n++;
          const key = this.peek().v;
          if (this.eat('principal') || this.eat('resource')) {
            this.expect(':');
            const list = this.entTypes();
            if (key === 'principal' ? principals : resources) fail(`duplicate \`${key}\` declaration in action ${JSON.stringify(ids[0])}`);
            if (!list.length) fail(`for action ${JSON.stringify(ids[0])}, the \`${key}\` list is empty`);
            if (key === 'principal') principals = list; else resources = list;
          } else if (this.eat('context')) {
            this.expect(':');
            if (context) fail(`duplicate context declaration in action ${JSON.stringify(ids[0])}`);
            context = this.at('{') ? this.record(1) : { t: 'name', path: this.path() };
          } else this.bad("expected 'principal', 'resource' or 'context'");
          if (!this.at('}')) this.expect(',');
        }
        if (!n) this.bad("expected 'principal', 'resource' or 'context'");
        if (!principals || !resources) fail(`for action ${JSON.stringify(ids[0])}, \`appliesTo\` needs both a principal and a resource`);
        a.applies = { principals: principals!, resources: resources!, context };
      }
      if (this.eat('attributes')) { this.expect('{'); this.expect('}'); }
      this.expect(';');
      for (const id of ids) this.actions.push({ ...a, id });
      return;
    }
    if (this.eat('type')) {
      const name = this.ident();
      this.expect('=');
      const def = this.type(1);
      this.expect(';');
      reservedName(name);
      this.commons.push({ ns, name, annotations, def });
      return;
    }
    this.bad('expected a schema declaration');
  }

  parse(): void {
    const namespaces = new Set<string>();
    while (this.peek().k !== 'eof') {
      const annotations = this.annotations();
      if (this.at('namespace') && !this.at('=', 1)) {
        this.i++;
        const path = this.path();
        path.forEach(reservedName);
        const ns = path.join('::');
        if (namespaces.has(ns)) fail(`duplicate namespace \`${ns}\``);
        namespaces.add(ns);
        this.expect('{');
        while (!this.eat('}')) this.decl(ns, this.annotations());
      } else this.decl('', annotations);
    }
  }
}

// ---------------------------------------------------------------- resolution

const qualify = (ns: string, name: string): string => (ns ? `${ns}::${name}` : name);

export function parseCedarSchema(src: string): CedarSchema {
  // As the reference scans the text before Cedar parses it: at most 64 brackets open at once, `<` included.
  const tooDeep = schemaNestingViolation(src);
  if (tooDeep >= 0) fail(`nested too deeply at offset ${tooDeep}: more than ${MAX_SCHEMA_NESTING} records, \`Set<...>\` types or brackets open at once`);
  const p = new Parser(src);
  p.parse();

  const entityDecls = new Map<string, RawEntity>();
  for (const e of p.entities) {
    const q = qualify(e.ns, e.name);
    if (e.name === 'Action') fail(`entity type \`${q}\` may not be named \`Action\``);
    if (entityDecls.has(q)) fail(`entity type \`${q}\` is declared twice`);
    entityDecls.set(q, e);
  }
  const commonDecls = new Map<string, RawCommon>();
  for (const c of p.commons) {
    const q = qualify(c.ns, c.name);
    if (RESERVED_TYPE_NAMES.has(c.name)) fail(`this uses a reserved schema keyword: \`${c.name}\``);
    if (commonDecls.has(q)) fail(`common type \`${q}\` is declared twice`);
    commonDecls.set(q, c);
  }

  // RFC 70: a definition in a namespace may not shadow one in the empty namespace.
  const global = new Set([...entityDecls, ...commonDecls].filter(([, d]) => !d.ns).map(([q]) => q));
  for (const [q, d] of [...entityDecls, ...commonDecls]) {
    if (d.ns && global.has(d.name)) fail(`definition of \`${q}\` illegally shadows the existing definition of \`${d.name}\``);
  }
  const globalActions = new Set(p.actions.filter((a) => !a.ns).map((a) => a.id));
  for (const a of p.actions) {
    if (a.ns && globalActions.has(a.id)) fail(`definition of \`${actionUid(qualify(a.ns, 'Action'), a.id)}\` illegally shadows the existing definition of \`${actionUid('Action', a.id)}\``);
  }
  // The `Action` type of a namespace that declares actions is an entity type an attribute may have.
  const actionTypes = new Set(p.actions.map((a) => qualify(a.ns, 'Action')));

  /** What a type name written in `ns` refers to, in Cedar's order: its namespace before the empty one, a common type before an entity type. */
  const lookup = (path: string[], ns: string): { common: string } | { entity: string } | undefined => {
    const name = path.join('::');
    for (const q of path.length === 1 && ns ? [qualify(ns, name), name] : [name]) {
      if (commonDecls.has(q)) return { common: q };
      if (entityDecls.has(q) || actionTypes.has(q)) return { entity: q };
    }
    return undefined;
  };
  /** A built-in type, by `__cedar::Name` or by a bare name no declaration in the empty namespace has taken. */
  const builtin = (path: string[]): Ty | undefined => {
    const name = path.length === 2 && path[0] === '__cedar' ? path[1]! : path.length === 1 && !entityDecls.has(path[0]!) ? path[0]! : undefined;
    return name !== undefined ? own(BUILTINS, name) : undefined;
  };
  const entityRef = (path: string[], ns: string): string => {
    const name = path.join('::');
    for (const q of path.length === 1 && ns ? [qualify(ns, name), name] : [name]) {
      if (entityDecls.has(q)) return q;
      // Actions are neither members of entity types nor principals or resources.
      if (actionTypes.has(q)) fail(`undeclared entity type: ${q}`);
    }
    return fail(`failed to resolve type: ${name}`);
  };

  // Common types are resolved in dependency order, each once (Cedar's `CommonTypeResolver`), so a chain of aliases
  // of any length is followed without recursion. `height` is the nesting a common type brings to where it is named.
  const references = new Map<string, string[]>();
  for (const [q, c] of commonDecls) {
    const found: string[] = [];
    const todo: RawType[] = [c.def];
    while (todo.length) {
      const t = todo.pop()!;
      if (t.t === 'set') todo.push(t.of);
      else if (t.t === 'record') for (let i = t.attrs.length - 1; i >= 0; i--) todo.push(t.attrs[i]![1].type);
      else {
        const hit = lookup(t.path, c.ns);
        if (hit && hasOwn(hit, 'common')) found.push(hit.common);
        else if (!hit && !builtin(t.path)) fail(`failed to resolve type: ${t.path.join('::')}`);
      }
    }
    references.set(q, found);
  }
  const order: string[] = [];
  const state = new Map<string, 1 | 2>();
  for (const start of commonDecls.keys()) {
    if (state.has(start)) continue;
    const stack: [string, number][] = [[start, 0]];
    state.set(start, 1);
    while (stack.length) {
      const top = stack.at(-1)!;
      const next = references.get(top[0])!.at(top[1]++); // `at`: an index past the end is not looked up
      if (next === undefined) { state.set(top[0], 2); order.push(top[0]); stack.pop(); continue; }
      if (state.get(next) === 1) fail(`cycle in common type references containing \`${next}\``);
      if (!state.has(next)) { state.set(next, 1); stack.push([next, 0]); }
    }
  }

  const resolved = new Map<string, Ty>();
  const height = new Map<string, number>();
  /** The deepest level reached since it was last reset. */
  let reach = 0;
  const at = (depth: number): void => {
    if (depth > MAX_DEPTH) fail('type nesting is too deep');
    if (depth > reach) reach = depth;
  };
  function type(t: RawType, ns: string, depth: number): Ty {
    at(depth);
    if (t.t === 'set') return { k: 'set', of: type(t.of, ns, depth + 1) };
    if (t.t === 'record') {
      return { k: 'record', open: false, attrs: new Map(t.attrs.map(([n, a]) => [n, { ty: type(a.type, ns, depth + 1), required: a.required }])) };
    }
    const hit = lookup(t.path, ns);
    if (hit && hasOwn(hit, 'common')) {
      at(depth + height.get(hit.common)!);
      return resolved.get(hit.common)!;
    }
    if (hit) return { k: 'entity', name: hit.entity };
    return builtin(t.path) ?? fail(`failed to resolve type: ${t.path.join('::')}`);
  }
  // Every common type is resolved, used or not: a cycle among them is an error wherever it is.
  for (const q of order) {
    const c = commonDecls.get(q)!;
    reach = 0;
    resolved.set(q, type(c.def, c.ns, 0));
    height.set(q, reach);
  }
  /**
   * A context written as a name refers to a common type and to nothing else
   * (Cedar's `ReferenceType::Common`): an entity type of that name does not
   * make it resolve.
   */
  const contextType = (t: RawType, ns: string): Ty => {
    if (t.t !== 'name') return type(t, ns, 1);
    const name = t.path.join('::');
    for (const q of t.path.length === 1 && ns ? [qualify(ns, name), name] : [name]) {
      if (commonDecls.has(q)) return resolved.get(q)!;
    }
    return builtin(t.path) ?? fail(`failed to resolve type: ${name}`);
  };

  const s: CedarSchema = {
    entityTypes: new Map(), actions: new Map(), commonTypes: resolved,
    written: {
      commonTypes: p.commons,
      entityTypes: p.entities,
      actions: p.actions.map((a) => ({ ns: a.ns, id: a.id, parents: a.parents, context: a.applies?.context })),
    },
  };
  const parents = new Map<string, string[]>();
  const entitiesUnder = descendantsIn(parents);
  for (const [q, e] of entityDecls) {
    const attrs = type(e.attrs, e.ns, 1);
    if (attrs.k !== 'record') return fail(`the shape of \`${q}\` is not a record`);
    const info: EntityTypeInfo = { name: q, attrs: attrs.attrs, parents: undefined, descendants: entitiesUnder(q), tags: undefined, enum: undefined };
    if (e.tags) info.tags = type(e.tags, e.ns, 1);
    if (e.enum) {
      info.enum = e.enum;
    }
    s.entityTypes.set(q, info);
    info.parents = e.memberOf.map((m) => entityRef(m, e.ns));
    parents.set(q, info.parents);
  }

  const actionParents = new Map<string, string[]>();
  const actionsUnder = descendantsIn(actionParents);
  const declared = new Set(p.actions.map((a) => actionUid(qualify(a.ns, 'Action'), a.id)));
  if (declared.size !== p.actions.length) fail('an action is declared twice');
  for (const a of p.actions) {
    const type_ = qualify(a.ns, 'Action');
    const uid = actionUid(type_, a.id);
    const info: ActionInfo = { uid, type: type_, id: a.id, principals: [], resources: [], context: { k: 'record', attrs: new Map(), open: false }, declaresContext: false, parents: [], descendants: actionsUnder(uid) };
    if (a.applies) {
      info.principals = [...new Set(a.applies.principals.map((x) => entityRef(x, a.ns)))];
      info.resources = [...new Set(a.applies.resources.map((x) => entityRef(x, a.ns)))];
      if (a.applies.context) {
        const c = contextType(a.applies.context, a.ns);
        if (c.k !== 'record') fail(`the context of action ${JSON.stringify(a.id)} is declared with a type other than a record`);
        info.context = c;
        info.declaresContext = true;
      }
    }
    s.actions.set(uid, info);
    actionParents.set(uid, info.parents = a.parents.map((par) => {
      // A parent written without a type has the type `Action`; an unqualified type is tried in the action's namespace, then in the empty one.
      const written = par.type ?? ['Action'];
      const candidates = written.length === 1 && a.ns ? [qualify(a.ns, written[0]!), written[0]!] : [written.join('::')];
      const hit = candidates.map((t) => actionUid(t, par.id)).find((u) => declared.has(u));
      return hit ?? fail(`undeclared action ${actionUid(candidates.at(-1)!, par.id)} in the \`in\` list of ${uid}`);
    }));
  }
  if (hasCycle(actionParents)) fail('cycle in action hierarchy');
  return s;
}

/**
 * How many steps down its hierarchies one schema may take before it is refused. The members of a node
 * are found when a policy first needs them, so a chain of 100,000 action groups costs nothing until a
 * scope names one; what is bounded is the sets a policy set makes us build (naming every group of a
 * chain of n builds n^2 / 2 members). The one number for both hierarchies the engine follows: errors.ts.
 */
export const MAX_SCHEMA_HIERARCHY_STEPS = MAX_HIERARCHY_STEPS;
/**
 * The transitive descendants of each node of a hierarchy given as child -> parents (`parents` may
 * still be filled in after this call). A node is not its own descendant, even on a cycle of entity types.
 */
export function descendantsIn(parents: Map<string, string[]>): (node: string) => Descendants {
  let children: Map<string, string[]> | undefined;
  let steps = 0;
  const below = (node: string): Set<string> => {
    if (!children) {
      children = new Map();
      for (const [child, above] of parents) {
        for (const parent of above) {
          const list = children.get(parent);
          if (list) list.push(child); else children.set(parent, [child]);
        }
      }
    }
    const seen = new Set<string>();
    const todo = [...(children.get(node) ?? [])];
    while (todo.length) {
      if (++steps > MAX_SCHEMA_HIERARCHY_STEPS) {
        throw new EngineLimitError('hierarchy-budget', `schema: the entity and action hierarchies the policies name are too large to follow: more than ${MAX_SCHEMA_HIERARCHY_STEPS} steps`);
      }
      const x = todo.pop()!;
      if (seen.has(x)) continue;
      seen.add(x);
      for (const y of children.get(x) ?? []) todo.push(y);
    }
    seen.delete(node);
    return seen;
  };
  return (node) => {
    let found: Set<string> | undefined;
    const all = () => (found ??= below(node));
    return { has: (name) => all().has(name), get size() { return all().size; }, [Symbol.iterator]: () => all().values() };
  };
}
function hasCycle(parents: Map<string, string[]>): boolean {
  const state = new Map<string, 1 | 2>();
  for (const start of parents.keys()) {
    if (state.has(start)) continue;
    const stack: [string, number][] = [[start, 0]];
    state.set(start, 1);
    while (stack.length) {
      const top = stack.at(-1)!;
      const next = parents.get(top[0])!.at(top[1]++); // `at`: an index past the end is not looked up
      if (next === undefined) { state.set(top[0], 2); stack.pop(); continue; }
      if (state.get(next) === 1) return true;
      if (!state.has(next)) { state.set(next, 1); stack.push([next, 0]); }
    }
  }
  return false;
}

/** A type as Cedar prints it in diagnostics. */
/**
 * How many nodes of a type are printed before the rest is `<truncated>` (Cedar's `DISPLAY_NODE_BUDGET`).
 * A type built from common types that each name the one before twice is exponentially larger than its
 * declarations, and only a budget that runs through the whole walk bounds the text.
 */
const DISPLAY_NODE_BUDGET = 1000;
export function showType(t: Ty): string {
  let budget = DISPLAY_NODE_BUDGET;
  const show = (t: Ty): string => {
    if (budget === 0) return '<truncated>';
    budget--;
    switch (t.k) {
      case 'never': return '__cedar::internal::Never';
      case 'bool': return t.v === undefined ? 'Bool' : t.v ? '__cedar::internal::True' : '__cedar::internal::False';
      case 'long': return 'Long';
      case 'string': return 'String';
      case 'anyEntity': return '__cedar::internal::AnyEntity';
      case 'entity': return t.name;
      case 'set': return t.of ? `Set<${show(t.of)}>` : 'Set<__cedar::internal::Any>';
      case 'record': {
        const keys = [...t.attrs.keys()].sort();
        return `${t.open ? '__cedar::internal::OpenRecord' : ''}{${keys.map((k) => `${k}${t.attrs.get(k)!.required ? '' : '?'}: ${show(t.attrs.get(k)!.ty)},`).join('')}}`;
      }
      case 'ext': return t.name;
    }
  };
  return show(t);
}
