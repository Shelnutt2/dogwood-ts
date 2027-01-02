/**
 * Validity rules for temporal conditions that need the request environments a
 * rule decides: the reference's `extension/temporal/validity.rs` and the type
 * and path checks of its `validate.rs` (the formal specification's
 * `Formula.WellTyped`).
 *
 * A rule is checked in every request environment its scope admits, as Cedar
 * validates a policy: every action the scope resolves to, and every principal
 * and resource type the scope admits for it.
 *
 * - Paths. A `context.<path>` term is declared in the context of every such
 *   action, and a `principal.<path>` or `resource.<path>` term on every entity
 *   type the rule may see.
 * - Optional attributes. Such a term reads an optional attribute only where
 *   the Cedar part of the rule has tested it with `has` at the leaf's
 *   position, as in `context.input has amount && temporal { … }`. Unguarded,
 *   the read makes a comparison false when the attribute is absent, and true
 *   under `!`.
 * - Unsupported types. No such term is, or holds in a set or record, a
 *   `datetime`, `duration` or `ipaddr`; nor does the request side of a pin.
 * - Pins. Every pin of an event a predicate names correlates its field with a
 *   request-side path that is declared and required in every request the rule
 *   decides, of a type the field can hold.
 * - Binding fields. A variable bound by a field the event schema names has a
 *   type every value of the field has.
 * - Arguments. An argument has, in every environment, the type of its field:
 *   exactly the declared type for a field spliced from the action's
 *   `context.input` / `context.output`, a type the field can hold for a field
 *   the event schema names.
 * - Comparisons. An ordering compares two `Long`s or two `decimal`s; an
 *   equality two values of one type, or two entities of any types unless it
 *   has the shape that binds a variable.
 *
 * Findings are worded as the reference words them. `validate` (validate.ts)
 * runs first: the binder lists this file sees are well formed.
 */
import type { Binder, Cond, EntityScope, Expr, Policy, Term } from './ast.ts';
import type { ActionInfo, Attr, CedarSchema, Ty } from './cedar-schema.ts';
import { checksEveryEnvironment } from './internal/typecheck-mode.ts';
import { DogwoodError } from './lexer.ts';
import { joinPath } from './providers.ts';
import { namedFieldType, type EventSchema, type FieldSpec, type Schema, type Type } from './schema.ts';
import { TypeIds } from './typecheck-envs.ts';
import { uid } from './values.ts';
import { hasOwn, own } from './own.ts';

const fail = (m: string): never => { throw new DogwoodError(m); };

// ---------------------------------------------------------------- facts

/** An attribute path the Cedar part of a rule has tested present: the root, then the attribute names. */
type Guard = string;
const guard = (root: string, path: readonly string[]): Guard => JSON.stringify([root, ...path]);

/** The variable and attribute names an expression reads, when it is an attribute chain rooted at a request variable. */
function attrChain(e: Expr): [string, string[]] | null {
  const path: string[] = [];
  while (e.t === 'attr') { path.unshift(e.name); e = e.e; }
  return e.t === 'var' ? [e.name, path] : null;
}
/** The facts an expression establishes when it evaluates to `true`. */
function factsOf(e: Expr): Guard[] {
  const out: Guard[] = [];
  const stack = [e];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.t === 'and') stack.push(x.r, x.l);
    else if (x.t === 'has') {
      const chain = attrChain(x.e);
      if (!chain || chain[0] === 'action') continue;
      // `e has a.b` is `e has a && e.a has b`: one fact per prefix.
      for (let k = 1; k <= x.path.length; k++) out.push(guard(chain[0], [...chain[1], ...x.path.slice(0, k)]));
    }
  }
  return out;
}
/**
 * The facts established at each temporal leaf of a policy. Facts flow from
 * the left operand of `&&` to its right operand, from the condition of `if` to
 * its `then` branch, and from a `when` clause to the clauses after it; never
 * out of an `unless`, which negates.
 */
function leafFacts(p: Policy): Map<Expr, Guard[]> {
  const out = new Map<Expr, Guard[]>();
  const walk = (e: Expr, here: Guard[]): void => {
    switch (e.t) {
      case 'temporal': out.set(e, here); return;
      case 'and': walk(e.l, here); walk(e.r, [...here, ...factsOf(e.l)]); return;
      case 'if': walk(e.c, here); walk(e.a, [...here, ...factsOf(e.c)]); walk(e.b, here); return;
      case 'or': case 'bin': walk(e.l, here); walk(e.r, here); return;
      case 'not': case 'neg': case 'attr': case 'has': case 'like': walk(e.e, here); return;
      case 'is': walk(e.e, here); if (e.in) walk(e.in, here); return;
      case 'method': walk(e.e, here); for (const a of e.args) walk(a, here); return;
      case 'call': case 'ext': case 'pcall': for (const a of e.args) walk(a, here); return;
      case 'set': for (const a of e.items) walk(a, here); return;
      case 'record': for (const [, a] of e.fields) walk(a, here); return;
      default: return;
    }
  };
  let here: Guard[] = [];
  for (const c of p.conditions) {
    walk(c.expr, here);
    if (!c.unless) here = [...here, ...factsOf(c.expr)];
  }
  return out;
}

// ---------------------------------------------------------------- environments

/** Whether a rule's principal or resource scope admits the entity type (the reference's `ActionHandle::admits`). */
function admits(s: CedarSchema, c: EntityScope, type: string): boolean {
  if (c.is) return type === c.is;
  if (!c.target) return true;
  return type === c.target.type || (c.op === 'in' && (s.entityTypes.get(c.target.type)?.descendants.has(type) ?? false));
}
/** The actions a rule decides requests for: those its scope resolves to that can receive a request the scope admits. */
function targetActions(s: CedarSchema, p: Policy): ActionInfo[] {
  let named: ActionInfo[];
  if (p.action.op === 'any') named = [...s.actions.values()];
  else {
    const listed = p.action.targets.flatMap((t) => s.actions.get(uid(t)) ?? []);
    named = p.action.op === '==' ? listed.slice(0, 1) : listed.flatMap((a) => [a, ...[...a.descendants].flatMap((d) => s.actions.get(d) ?? [])]);
  }
  return [...new Set(named)]
    .filter((a) => a.principals.length > 0 && a.resources.length > 0)
    .filter((a) => a.principals.some((t) => admits(s, p.principal, t)) && a.resources.some((t) => admits(s, p.resource, t)))
    .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
}

/**
 * `targetActions`, less every action alike in all these rules read of one to
 * an action before it: its context type and the entity types it applies to.
 *
 * Leaving those out changes no finding. Each rule takes the actions in order
 * and the first finding ends the check, and what it finds of an action
 * depends on the three parts named here, its uid only being put in the text.
 * So the first action with a finding is never one that is left out: the
 * action like it that comes before would have had the finding.
 */
class TargetActions {
  private readonly s: CedarSchema;
  private readonly types = new TypeIds();
  private readonly kinds = new Map<ActionInfo, string>();
  private readonly known = new Map<string, ActionInfo[]>();
  private readonly every = checksEveryEnvironment();
  constructor(s: CedarSchema) { this.s = s; }

  private kind(a: ActionInfo): string {
    let kind = this.kinds.get(a);
    if (kind === undefined) this.kinds.set(a, (kind = JSON.stringify([this.types.of(a.context), a.principals, a.resources])));
    return kind;
  }
  of(p: Policy): ActionInfo[] {
    if (this.every) return targetActions(this.s, p);
    // All that `targetActions` reads of the policy: the scope, and of an entity it names only the type.
    const entity = (c: EntityScope) => [c.is, c.op, c.target === undefined ? undefined : c.target.type];
    const key = JSON.stringify([entity(p.principal), entity(p.resource), p.action.op === 'any' ? 0 : [p.action.op, p.action.targets.map((t) => [t.type, t.id])]]);
    let found = this.known.get(key);
    if (!found) {
      const seen = new Set<string>();
      found = targetActions(this.s, p).filter((a) => { const kind = this.kind(a); return !seen.has(kind) && seen.add(kind); });
      this.known.set(key, found);
    }
    return found;
  }
}

// ---------------------------------------------------------------- types, as far as these rules compare them

/**
 * A type as these rules compare them: the reference's `RichType` (the type of
 * a term) and `CType` (the type of an event field) in one.
 */
export type C =
  /** `Long`, `String`, `Bool`, `decimal`, `Timepoint`, or one of the extension types the temporal engine does not carry. */
  | { k: 'prim'; name: string }
  | { k: 'entity'; names: string[] }
  | { k: 'set'; of: C }
  | { k: 'record'; attrs: Map<string, { t: C; required: boolean }> }
  /** A type nothing is known of: what an event-schema type that names nothing declared is. */
  | { k: 'any' };
const prim = (name: string): C => ({ k: 'prim', name });
function fromTy(t: Ty): C {
  switch (t.k) {
    case 'long': return prim('Long');
    case 'string': return prim('String');
    case 'bool': return prim('Bool');
    case 'ext': return prim(t.name);
    case 'entity': return { k: 'entity', names: [t.name] };
    case 'set': return t.of ? { k: 'set', of: fromTy(t.of) } : { k: 'any' };
    case 'record': return { k: 'record', attrs: new Map([...t.attrs].map(([n, a]) => [n, { t: fromTy(a.ty), required: a.required }])) };
    default: return { k: 'any' };
  }
}
function same(a: C, b: C): boolean {
  if (a.k === 'prim' && b.k === 'prim') return a.name === b.name;
  if (a.k === 'entity' && b.k === 'entity') return a.names.length === b.names.length && a.names.every((n) => b.names.includes(n));
  if (a.k === 'set' && b.k === 'set') return same(a.of, b.of);
  if (a.k === 'record' && b.k === 'record') {
    return a.attrs.size === b.attrs.size && [...a.attrs].every(([n, x]) => { const y = b.attrs.get(n); return y !== undefined && x.required === y.required && same(x.t, y.t); });
  }
  return false;
}
/** Whether a field of type `field` can hold a value of type `value` (the specification's `FieldTy.Accepts`). */
function accepts(field: C, value: C): boolean {
  if (field.k === 'any' || value.k === 'any') return false;
  if (field.k === 'entity' && value.k === 'entity') return value.names.length === 1 && field.names.includes(value.names[0]!);
  return same(field, value);
}
/** Whether every value of a field of type `field` is of the type `variable` (the reference's `within`). */
function within(field: C, variable: C): boolean {
  if (field.k === 'any' || variable.k === 'any') return false;
  if (field.k === 'entity' && variable.k === 'entity') return field.names.length > 0 && variable.names.length === 1 && field.names.every((n) => n === variable.names[0]);
  return same(field, variable);
}
const UNSUPPORTED = "temporal conditions do not support Cedar's `datetime`, `duration`, and `ipaddr` types";
/** Whether a type is, or holds in a set or a record, an extension type the temporal engine does not carry (every one but `decimal`). */
function holdsUnsupported(t: C): boolean {
  const todo = [t];
  while (todo.length) {
    const x = todo.pop()!;
    if (x.k === 'prim' && (x.name === 'datetime' || x.name === 'duration' || x.name === 'ipaddr')) return true;
    if (x.k === 'set') todo.push(x.of);
    if (x.k === 'record') for (const a of x.attrs.values()) todo.push(a.t);
  }
  return false;
}
const sorted = (attrs: Map<string, { t: C; required: boolean }>) => [...attrs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
/** A field's type, as the reference names the types of the event schema. */
function render(t: C): string {
  switch (t.k) {
    case 'prim': return t.name;
    case 'entity': return t.names.join(' | ');
    case 'set': return `Set<${render(t.of)}>`;
    case 'record': return `{ ${sorted(t.attrs).map(([n, a]) => `${n}${a.required ? '' : '?'}: ${render(a.t)}`).join(', ')} }`;
    case 'any': return 'an undeclared type';
  }
}
const TERM_NAMES: Record<string, string> = { Long: 'int', String: 'string', Bool: 'boolean', Timepoint: 'timepoint' };
/** A term's type, as the reference names the types of a condition's terms. */
function display(t: C): string {
  switch (t.k) {
    case 'prim': return own(TERM_NAMES, t.name) ?? t.name;
    case 'entity': return t.names.join(' | ');
    case 'set': return `array<${display(t.of)}>`;
    case 'record': return `{ ${sorted(t.attrs).map(([n, a]) => `${n}${a.required ? '' : '?'}: ${display(a.t)}`).join(', ')} }`;
    case 'any': return 'any value';
  }
}

/**
 * How a binder's declared type is read (the reference's
 * `binder_type_declared`): `Timepoint` as written; a primitive by the last
 * segment of its name, so `Boolean`, `Decimal` and `Foo::Long` are primitives;
 * otherwise an entity type the schema declares, by its full name. Null when it
 * is none of these.
 */
export function binderType(s: CedarSchema, type: string): C | null {
  if (type === 'Timepoint') return prim('Timepoint');
  switch (type.split('::').at(-1)) {
    case 'Long': return prim('Long');
    case 'String': return prim('String');
    case 'Bool': case 'Boolean': return prim('Bool');
    case 'decimal': case 'Decimal': return prim('decimal');
    default: return s.entityTypes.has(type) ? { k: 'entity', names: [type] } : null;
  }
}

// ---------------------------------------------------------------- event fields

/**
 * The fields of one event kind of one action, as the reference derives them
 * (`event_schema/derive.rs`) and types them (`conformance.rs`, `event_fields`):
 * a tree whose leaves are the fields a predicate can name and whose inner
 * nodes are field groups.
 *
 * - A spread makes the group `input` (`output`) out of the action's
 *   `context.input`: a record attribute is a group, anything else a field of
 *   its Cedar type. The group is there, empty, even when the context has no
 *   such record.
 * - A `{ … }` the event schema declares is a group.
 * - A field the event schema names has the type its text reads as: a
 *   primitive, else an entity type looked up in the action's namespace and
 *   then as written, else a type nothing is known of. Common types are not
 *   followed.
 *
 * This is the validator's view. The run-time check (`leaves` in engine.ts)
 * reads the type of a named field with the same function, `namedFieldType`.
 */
export type FieldNode = { group: Map<string, FieldNode> } | { leaf: C };
export function eventFields(s: CedarSchema, action: ActionInfo, specs: FieldSpec[]): Map<string, FieldNode> {
  // One reading of a named field's type, shared with the run-time check (engine.ts).
  const named = (f: { type: Type; written: string | undefined }): C => {
    const t = namedFieldType(s, action.type, f);
    return t.k === 'prim' ? prim(t.name) : t.k === 'entity' ? { k: 'entity', names: [t.name] } : { k: 'any' };
  };
  const spliced = (t: Ty): FieldNode => (t.k === 'record' ? { group: new Map([...t.attrs].map(([n, a]) => [n, spliced(a.ty)])) } : { leaf: fromTy(t) });
  const group = (fields: FieldSpec[]): Map<string, FieldNode> => {
    const out = new Map<string, FieldNode>();
    for (const f of fields) {
      if (f.f === 'spread') {
        const name = f.of === 'inputs' ? 'input' : 'output';
        const record = recordAttrs(action.context)?.get(name)?.ty;
        const node = record ? spliced(record) : undefined;
        out.set(name, node && hasOwn(node, 'group') ? node : { group: new Map() });
      } else if (f.type === 'principal' || f.type === 'resource') {
        out.set(f.name, { leaf: { k: 'entity', names: f.type === 'principal' ? action.principals : action.resources } });
      } else if (hasOwn(f.type, 'fields')) out.set(f.name, { group: group(f.type.fields) });
      else out.set(f.name, { leaf: named(f as { type: Type; written: string | undefined }) });
    }
    return out;
  };
  return group(specs);
}
/** The node at `path`: a field, a field group, or nothing. */
export function fieldAt(fields: Map<string, FieldNode>, path: readonly string[]): FieldNode | undefined {
  let at: FieldNode | undefined = { group: fields };
  for (const segment of path) {
    if (!at || !(hasOwn(at, 'group'))) return undefined;
    at = at.group.get(segment);
  }
  return path.length ? at : undefined;
}

const recordAttrs = (t: Ty | undefined): Map<string, Attr> | undefined => (t?.k === 'record' ? t.attrs : undefined);
type Resolution = { ty: Ty } | { missing: string } | { nonRecord: string };
/** The declared type at `path` under `attrs`, or the segment that does not resolve. */
function resolvePath(attrs: Map<string, Attr>, path: readonly string[]): Resolution {
  let at = attrs;
  for (const [k, segment] of path.entries()) {
    const a = at.get(segment);
    if (!a) return { missing: segment };
    if (k + 1 === path.length) return { ty: a.ty };
    const next = recordAttrs(a.ty);
    if (!next) return { nonRecord: path[k + 1]! };
    at = next;
  }
  return { missing: '' };
}
/** The first optional attribute along `path` that no fact guards: the prefix that ends at it. */
function unguardedOptional(attrs: Map<string, Attr>, path: readonly string[], guarded: (prefix: string[]) => boolean): string[] | null {
  let at: Map<string, Attr> | undefined = attrs;
  for (const [k, segment] of path.entries()) {
    const a: Attr | undefined = at?.get(segment);
    if (!a) return null;
    const prefix = path.slice(0, k + 1);
    if (!a.required && !guarded(prefix)) return prefix;
    at = recordAttrs(a.ty);
  }
  return null;
}
/** The type at `path` when every attribute along it is declared and required. */
function requiredPathType(attrs: Map<string, Attr> | undefined, path: readonly string[]): Ty | null {
  let at = attrs;
  let ty: Ty | null = null;
  for (const segment of path) {
    const a: Attr | undefined = at?.get(segment);
    if (!a?.required) return null;
    ty = a.ty;
    at = recordAttrs(a.ty);
  }
  return ty;
}

// ---------------------------------------------------------------- the rules

/** Check every temporal condition of every policy; throws the first finding. */
export function checkTemporalValidity(policies: Policy[], schema: Schema, events: EventSchema): void {
  const s = schema.cedar;
  const targets = new TargetActions(s);
  for (const p of policies) {
    const facts = leafFacts(p);
    if (!facts.size) continue;
    const actions = targets.of(p);
    const scopeOf = { principal: p.principal, resource: p.resource };
    /** The entity types the rule may see as `root` in requests of `action`, in the order of their names. */
    const admitted = (action: ActionInfo, root: 'principal' | 'resource'): string[] =>
      (root === 'principal' ? action.principals : action.resources).filter((t) => admits(s, scopeOf[root], t)).sort();

    for (const [leaf, here] of facts) {
      if (leaf.t !== 'temporal') continue;
      const known = new Set(here);

      const checkTerm = (t: Term): void => {
        if (t.t === 'context') {
          for (const action of actions) {
            const attrs = recordAttrs(action.context) ?? new Map<string, Attr>();
            const r = resolvePath(attrs, t.path);
            const shown = joinPath(['context', ...t.path]);
            if (hasOwn(r, 'missing')) {
              fail(r.missing === t.path[0] ? `action \`${action.uid}\` has no context field \`${r.missing}\` for \`context.${r.missing}\`` : `record has no field \`${r.missing}\` in \`${shown}\` path`);
            } else if (hasOwn(r, 'nonRecord')) fail(`\`${r.nonRecord}\` accesses a field of a non-record type`);
            const prefix = unguardedOptional(attrs, t.path, (x) => known.has(guard('context', x)));
            if (prefix) {
              fail(`\`${shown}\` reads the optional attribute \`${joinPath(prefix)}\` of the context of \`${action.uid}\` with no \`has\` test guarding it, so a request without it makes the comparison false, and true under \`!\`; test it first, as in \`${joinPath(['context', ...prefix.slice(0, -1)])} has ${prefix.at(-1)} && temporal { … }\``);
            }
          }
        } else if (t.t === 'scope' && t.path.length) {
          const shown = joinPath([t.root, ...t.path]);
          for (const action of actions) {
            const types = admitted(action, t.root);
            // Decide from every admitted type, so that the finding does not depend on their order.
            const failed = types.flatMap((type) => {
              const r = resolvePath(s.entityTypes.get(type)?.attrs ?? new Map(), t.path);
              return hasOwn(r, 'ty') ? [] : [{ type, r }];
            });
            const first = failed.at(0);
            if (first && hasOwn(first.r, 'missing')) {
              const segment = first.r.missing;
              const entities = failed.filter((f) => hasOwn(f.r, 'missing') && f.r.missing === segment).map((f) => f.type);
              fail(`\`${shown}\` does not resolve for every entity the rule's \`${t.root}\` may be: \`${entities.join('`, `')}\` declares no attribute \`${segment}\`, so for those requests the comparison can never match and the condition is permanently false. Narrow the rule's scope (\`${t.root} is <type>\`) if only some types are meant.`);
            } else if (first && hasOwn(first.r, 'nonRecord')) fail(`\`${first.r.nonRecord}\` accesses a field of a non-record type in \`${shown}\``);
            for (const type of types) {
              const prefix = unguardedOptional(s.entityTypes.get(type)?.attrs ?? new Map(), t.path, (x) => known.has(guard(t.root, x)));
              if (prefix) {
                fail(`\`${shown}\` reads the optional attribute \`${joinPath(prefix)}\` of \`${type}\` with no \`has\` test guarding it, so a request without it makes the comparison false, and true under \`!\`; test it first, as in \`${joinPath([t.root, ...prefix.slice(0, -1)])} has ${prefix.at(-1)} && temporal { … }\``);
              }
            }
          }
        }
        if (t.t === 'arith') { checkTerm(t.l); checkTerm(t.r); }
        if (t.t === 'array') t.items.forEach(checkTerm);
      };

      /** One request environment the rule decides. */
      interface Env { action: ActionInfo; principal: string; resource: string }
      /**
       * Call `check` in every environment that gives `terms` other types: each
       * action when a term reads the request, each admitted principal
       * (resource) type when one reads `principal` (`resource`). A rule that
       * decides no request has no environment, and nothing is typed.
       */
      const inEachEnv = (terms: Term[], check: (env: Env) => void): void => {
        const reads = (root: string) => terms.some((t) => (root === 'context' ? t.t === 'context' : t.t === 'scope' && t.root === root));
        const some = reads('context') || reads('principal') || reads('resource');
        for (const action of some ? actions : actions.slice(0, 1)) {
          const principals = admitted(action, 'principal'), resources = admitted(action, 'resource');
          for (const principal of reads('principal') ? principals : principals.slice(0, 1)) {
            for (const resource of reads('resource') ? resources : resources.slice(0, 1)) check({ action, principal, resource });
          }
        }
      };
      /** The type of a term in an environment (the reference's `term_type`); null when it has none to check. */
      const typeOf = (t: Term, binders: Binder[], env: Env): C | null => {
        switch (t.t) {
          case 'lit': {
            const v = t.v;
            return typeof v === 'string' ? prim('String') : typeof v === 'boolean' ? prim('Bool')
              : v.k === 'long' ? prim('Long') : v.k === 'decimal' ? prim('decimal') : v.k === 'entity' ? { k: 'entity', names: [v.type] } : null;
          }
          case 'var': {
            const b = binders.findLast((x) => x.name === t.name);
            return b ? binderType(s, b.type) : null;
          }
          case 'context': { const r = resolvePath(recordAttrs(env.action.context) ?? new Map(), t.path); return hasOwn(r, 'ty') ? fromTy(r.ty) : null; }
          case 'scope': {
            const type = t.root === 'principal' ? env.principal : env.resource;
            if (!t.path.length) return { k: 'entity', names: [type] };
            const r = resolvePath(s.entityTypes.get(type)?.attrs ?? new Map(), t.path);
            return hasOwn(r, 'ty') ? fromTy(r.ty) : null;
          }
          case 'count': case 'sum': case 'arith': return prim('Long');
          default: return null;
        }
      };
      /** A request path that is, or holds, a value of a type the temporal engine does not carry. */
      const supported = (t: Term, type: C | null): void => {
        if (!type || (t.t !== 'context' && t.t !== 'scope') || !holdsUnsupported(type)) return;
        fail(`\`${joinPath(t.t === 'context' ? ['context', ...t.path] : [t.root, ...t.path])}\` has the type \`${display(type)}\`; ${UNSUPPORTED}`);
      };

      const checkPredicate = (c: Extract<Cond, { c: 'pred' }>, binders: Binder[]): void => {
        const of = s.actions.get(uid({ type: c.ns, id: c.action }));
        const decl = events.kinds.get(c.kind);
        if (!of || !decl) return;
        const fields = eventFields(s, of, decl.fields);
        const fieldType = (path: string[]): C | null => { const node = fieldAt(fields, path); return node && hasOwn(node, 'leaf') ? node.leaf : null; };
        const head = `${of.uid}::${c.kind}`;

        for (const pin of decl.pins) {
          const field = fieldType(pin.path);
          if (!field) continue;
          const reference = joinPath([pin.ref.root, ...pin.ref.path]);
          for (const action of actions) {
            let types: C[] | null;
            if (pin.ref.root === 'context') {
              const t = requiredPathType(recordAttrs(action.context), pin.ref.path);
              types = t ? [fromTy(t)] : null;
            } else {
              const root = pin.ref.root;
              const seen = admitted(action, root);
              if (!pin.ref.path.length) types = seen.map((type): C => ({ k: 'entity', names: [type] }));
              else {
                const each = seen.map((type) => requiredPathType(s.entityTypes.get(type)?.attrs, pin.ref.path));
                types = each.every((t) => t !== null) ? each.map((t) => fromTy(t!)) : null;
              }
            }
            if (!types) {
              fail(`pin \`${joinPath(pin.path)}\` of \`${head}\` correlates the field with \`${reference}\`, which is not a declared, required attribute in the requests of \`${action.uid}\` the rule decides; a pin's request-side path must be, so that every conforming request has its value`);
              return;
            }
            const carried = types.find(holdsUnsupported);
            if (carried) fail(`pin \`${joinPath(pin.path)}\` of \`${head}\` correlates the field with \`${reference}\`, of type \`${render(carried)}\`; ${UNSUPPORTED}`);
            const bad = types.find((t) => !accepts(field, t));
            if (bad) {
              fail(`pin \`${joinPath(pin.path)}\` of \`${head}\` correlates the field, of type \`${render(field)}\`, with \`${reference}\`, which is a \`${render(bad)}\` in the requests of \`${action.uid}\` the rule decides; the field cannot hold it`);
            }
          }
        }

        // A field spliced from the predicate's action is typed by that action's context, whether or not the event schema spreads it.
        const splicedType = (path: string[]): C | null => {
          if (path[0] !== 'input' && path[0] !== 'output') return null;
          const r = resolvePath(recordAttrs(of.context) ?? new Map(), path);
          return hasOwn(r, 'ty') ? fromTy(r.ty) : null;
        };
        const mismatch = (a: { path: string[] }, expected: string, got: C): never =>
          fail(`argument \`${joinPath(a.path)}\` of \`${c.action}\` expects \`${expected}\` but got \`${display(got)}\``);
        inEachEnv(c.args.map((a) => a.value), (env) => {
          for (const a of c.args) {
            const got = typeOf(a.value, binders, env);
            supported(a.value, got);
            const expected = splicedType(a.path);
            if (expected) {
              if (got && !same(expected, got)) mismatch(a, display(expected), got);
              continue;
            }
            // A variable takes the field's value: the binding-field rule below types it.
            if (a.value.t === 'var' || a.value.t === 'wild' || a.value.t === 'param' || a.value.t === 'binderref') continue;
            const field = fieldType(a.path);
            if (field && got && !accepts(field, got)) mismatch(a, render(field), got);
          }
        });

        for (const a of c.args) {
          if (a.value.t !== 'var' || a.path[0] === 'input' || a.path[0] === 'output') continue;
          const field = fieldType(a.path);
          const name = a.value.name;
          const binder = binders.findLast((b) => b.name === name);
          if (!field || !binder) continue;
          // A `Timepoint` variable holds no value of a field.
          const declared = binder.type === 'Timepoint' ? null : binderType(s, binder.type) ?? { k: 'any' };
          if (!declared || !within(field, declared)) {
            fail(`argument \`${joinPath(a.path)}\` of \`${c.action}\` expects \`${render(field)}\`, but binds the variable \`${name}\`, declared \`${binder.type}\`: a variable bound by a field must have a type every value of the field has`);
          }
        }
      };

      const checkComparison = (c: Extract<Cond, { c: 'cmp' }>, binders: Binder[]): void => {
        const ordering = c.op !== '==' && c.op !== '!=';
        // The shape of an equality that can bind a variable: a bare variable against a value (the reference's `eq_restricted_var`).
        const wild = (t: Term): boolean => t.t === 'wild' || (t.t === 'arith' && (wild(t.l) || wild(t.r))) || (t.t === 'array' && t.items.some(wild));
        const value = (t: Term): boolean => t.t !== 'var' && !wild(t);
        const binding = (c.l.t === 'var' && value(c.r)) || (c.r.t === 'var' && value(c.l));
        const numeric = (t: C): boolean => t.k === 'prim' && (t.name === 'Long' || t.name === 'decimal');
        inEachEnv([c.l, c.r], (env) => {
          const l = typeOf(c.l, binders, env), r = typeOf(c.r, binders, env);
          supported(c.l, l);
          supported(c.r, r);
          if (!l || !r) return;
          const got = `got \`${display(l)}\` and \`${display(r)}\``;
          if (ordering && numeric(l) && numeric(r) && !same(l, r)) fail(`comparison requires operands of the same numeric type, ${got}`);
          else if (ordering && !(numeric(l) && numeric(r))) fail(`comparison requires numeric operands on both sides, ${got}`);
          else if (!ordering && !same(l, r) && (binding || l.k !== 'entity' || r.k !== 'entity')) fail(`equality requires both sides to have the same type, ${got}`);
        });
      };

      // An explicit stack: a condition may nest as deep as the parser allows.
      const todo: [Cond, Binder[]][] = [[leaf.cond, []]];
      const visitTerm = (t: Term, binders: Binder[]): void => {
        if (t.t === 'count' || t.t === 'sum') todo.push([t.body, [...binders, ...t.for]]);
        if (t.t === 'arith') { visitTerm(t.l, binders); visitTerm(t.r, binders); }
        if (t.t === 'array') for (const item of t.items) visitTerm(item, binders);
      };
      while (todo.length) {
        const [c, binders] = todo.pop()!;
        switch (c.c) {
          case 'and': todo.push([c.r, binders], [c.l, binders]); break;
          case 'since': todo.push([c.right, binders], [c.left, binders]); break;
          case 'not': todo.push([c.e, binders]); break;
          case 'formerly': case 'previous': todo.push([c.body, binders]); break;
          case 'exists': todo.push([c.body, [...binders, c.v]]); break;
          case 'refine': todo.push([c.base, binders]); break;
          case 'cmp':
            for (const t of [c.l, c.r]) { checkTerm(t); visitTerm(t, binders); }
            checkComparison(c, binders);
            break;
          case 'pred':
            for (const a of c.args) { checkTerm(a.value); visitTerm(a.value, binders); }
            checkPredicate(c, binders);
            break;
          default: break;
        }
      }
    }
  }
}
