/**
 * Validity rules for temporal conditions that need the request environments a
 * rule decides: the reference's `extension/temporal/validity.rs` and the path
 * checks of its `validate.rs` (the formal specification's `Formula.WellTyped`).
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
 * - Pins. Every pin of an event a predicate names correlates its field with a
 *   request-side path that is declared and required in every request the rule
 *   decides, of a type the field can hold.
 * - Binders. The `for` variables of one aggregation have distinct names.
 * - Binding fields. A variable bound by a field the event schema names has a
 *   type every value of the field has.
 * - Arguments. A `principal.<path>` or `resource.<path>` argument has, in
 *   every environment, a type the field can hold.
 *
 * Findings are worded as the reference words them.
 */
import type { Binder, Cond, EntityScope, Expr, Policy, Term } from './ast.ts';
import type { ActionInfo, Attr, CedarSchema, Ty } from './cedar-schema.ts';
import { DogwoodError } from './lexer.ts';
import { joinPath } from './providers.ts';
import { attrType, eventType, resolve, type EventSchema, type Schema, type Type } from './schema.ts';
import { uid } from './values.ts';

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

// ---------------------------------------------------------------- types, as far as these rules compare them

type C =
  | { k: 'prim'; name: string }
  | { k: 'entity'; names: string[] }
  | { k: 'set'; of: C }
  | { k: 'record'; attrs: Map<string, { t: C; required: boolean }> }
  | { k: 'any' };
function fromTy(t: Ty): C {
  switch (t.k) {
    case 'long': return { k: 'prim', name: 'Long' };
    case 'string': return { k: 'prim', name: 'String' };
    case 'bool': return { k: 'prim', name: 'Bool' };
    case 'ext': return { k: 'prim', name: t.name };
    case 'entity': return { k: 'entity', names: [t.name] };
    case 'set': return t.of ? { k: 'set', of: fromTy(t.of) } : { k: 'any' };
    case 'record': return { k: 'record', attrs: new Map([...t.attrs].map(([n, a]) => [n, { t: fromTy(a.ty), required: a.required }])) };
    default: return { k: 'any' };
  }
}
/** The type of an event field of `action`'s events. */
function fromField(schema: Schema, action: ActionInfo, t: Type): C {
  const r = resolve(schema, t);
  switch (r.k) {
    case 'prim': return { k: 'prim', name: r.name };
    case 'set': return { k: 'set', of: fromField(schema, action, r.of) };
    case 'record': return { k: 'record', attrs: new Map([...r.attrs].map(([n, a]) => [n, { t: fromField(schema, action, a.type), required: !a.optional }])) };
    case 'ref': {
      if (r.name === '*principal') return { k: 'entity', names: action.principals };
      if (r.name === '*resource') return { k: 'entity', names: action.resources };
      const qualified = r.ns && schema.entities.has(`${r.ns}::${r.name}`) ? `${r.ns}::${r.name}` : r.name;
      return schema.entities.has(qualified) ? { k: 'entity', names: [qualified] } : { k: 'any' };
    }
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
function render(t: C): string {
  switch (t.k) {
    case 'prim': return t.name;
    case 'entity': return t.names.join(' | ');
    case 'set': return `Set<${render(t.of)}>`;
    case 'record': return `{ ${[...t.attrs].map(([n, a]) => `${n}${a.required ? '' : '?'}: ${render(a.t)}`).join(', ')} }`;
    case 'any': return 'an undeclared type';
  }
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
  for (const p of policies) {
    const facts = leafFacts(p);
    if (!facts.size) continue;
    const actions = targetActions(s, p);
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
            if ('missing' in r) {
              fail(r.missing === t.path[0] ? `action \`${action.uid}\` has no context field \`${r.missing}\` for \`context.${r.missing}\`` : `record has no field \`${r.missing}\` in \`${shown}\` path`);
            } else if ('nonRecord' in r) fail(`\`${r.nonRecord}\` accesses a field of a non-record type`);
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
              return 'ty' in r ? [] : [{ type, r }];
            });
            const first = failed[0];
            if (first && 'missing' in first.r) {
              const segment = first.r.missing;
              const entities = failed.filter((f) => 'missing' in f.r && f.r.missing === segment).map((f) => f.type);
              fail(`\`${shown}\` does not resolve for every entity the rule's \`${t.root}\` may be: \`${entities.join('`, `')}\` declares no attribute \`${segment}\`, so for those requests the comparison can never match and the condition is permanently false. Narrow the rule's scope (\`${t.root} is <type>\`) if only some types are meant.`);
            } else if (first && 'nonRecord' in first.r) fail(`\`${first.r.nonRecord}\` accesses a field of a non-record type in \`${shown}\``);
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

      const checkPredicate = (c: Extract<Cond, { c: 'pred' }>, binders: Binder[]): void => {
        const of = s.actions.get(uid({ type: c.ns, id: c.action }));
        const decl = events.kinds.get(c.kind);
        const runtime = schema.actions.get(uid({ type: c.ns, id: c.action }));
        if (!of || !decl || !runtime) return;
        const fields = eventType(schema, runtime, decl.fields);
        const fieldType = (path: string[]): C | null => { const t = attrType(schema, fields, path); return t ? fromField(schema, of, t) : null; };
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
            const bad = types.find((t) => !accepts(field, t));
            if (bad) {
              fail(`pin \`${joinPath(pin.path)}\` of \`${head}\` correlates the field, of type \`${render(field)}\`, with \`${reference}\`, which is a \`${render(bad)}\` in the requests of \`${action.uid}\` the rule decides; the field cannot hold it`);
            }
          }
        }

        for (const a of c.args) {
          const field = fieldType(a.path);
          if (!field) continue;
          if (a.value.t === 'var' && a.path[0] !== 'input' && a.path[0] !== 'output') {
            // Spliced `input` / `output` fields are typed by the argument checks; this covers the fields the event schema names.
            const name = a.value.name;
            const binder = binders.findLast((b) => b.name === name);
            if (binder && field.k === 'entity' && s.entityTypes.has(binder.type) && !(field.names.length > 0 && field.names.every((n) => n === binder.type))) {
              fail(`argument \`${joinPath(a.path)}\` of \`${c.action}\` expects \`${render(field)}\`, but binds the variable \`${name}\`, declared \`${binder.type}\`: a variable bound by a field must have a type every value of the field has`);
            }
          }
          if (a.value.t === 'scope' && field.k !== 'any') {
            const term = a.value;
            for (const action of actions) {
              for (const type of admitted(action, term.root)) {
                let got: C;
                if (!term.path.length) got = { k: 'entity', names: [type] };
                else {
                  const r = resolvePath(s.entityTypes.get(type)?.attrs ?? new Map(), term.path);
                  if (!('ty' in r)) continue;
                  got = fromTy(r.ty);
                }
                if (got.k !== 'any' && !accepts(field, got)) fail(`argument \`${joinPath(a.path)}\` of \`${c.action}\` expects \`${render(field)}\` but got \`${render(got)}\``);
              }
            }
          }
        }
      };

      /**
       * A comparison that reads `principal` or `resource` is typed in each
       * environment: the types a scope path has differ by entity type.
       */
      const checkComparison = (c: Extract<Cond, { c: 'cmp' }>, binders: Binder[]): void => {
        const roots = [c.l, c.r].flatMap((t) => (t.t === 'scope' ? [t.root] : []));
        if (!roots.length) return;
        const literal = (v: Extract<Term, { t: 'lit' }>['v']): C | null =>
          typeof v === 'string' ? { k: 'prim', name: 'String' } : typeof v === 'boolean' ? { k: 'prim', name: 'Bool' }
            : v.k === 'long' ? { k: 'prim', name: 'Long' } : v.k === 'decimal' ? { k: 'prim', name: 'decimal' } : v.k === 'entity' ? { k: 'entity', names: [v.type] } : null;
        for (const action of actions) {
          const seen = { principal: admitted(action, 'principal'), resource: admitted(action, 'resource') };
          for (const principal of roots.includes('principal') ? seen.principal : ['']) {
            for (const resource of roots.includes('resource') ? seen.resource : ['']) {
              const typeOf = (t: Term): C | null => {
                switch (t.t) {
                  case 'lit': return literal(t.v);
                  case 'count': case 'sum': case 'arith': return { k: 'prim', name: 'Long' };
                  case 'var': {
                    const b = binders.findLast((x) => x.name === t.name);
                    return !b || b.type === 'Timepoint' ? null : s.entityTypes.has(b.type) ? { k: 'entity', names: [b.type] } : { k: 'prim', name: b.type };
                  }
                  case 'context': { const r = resolvePath(recordAttrs(action.context) ?? new Map(), t.path); return 'ty' in r ? fromTy(r.ty) : null; }
                  case 'scope': {
                    const type = t.root === 'principal' ? principal : resource;
                    if (!t.path.length) return { k: 'entity', names: [type] };
                    const r = resolvePath(s.entityTypes.get(type)?.attrs ?? new Map(), t.path);
                    return 'ty' in r ? fromTy(r.ty) : null;
                  }
                  default: return null;
                }
              };
              const l = typeOf(c.l), r = typeOf(c.r);
              if (!l || !r || l.k === 'any' || r.k === 'any') continue;
              if (c.op === '==' || c.op === '!=') {
                // Two entities are comparable whatever their types, as in Cedar.
                if (!(l.k === 'entity' && r.k === 'entity') && !same(l, r)) fail(`equality requires both sides to have the same type, got \`${render(l)}\` and \`${render(r)}\``);
              } else if (!(l.k === 'prim' && r.k === 'prim' && l.name === r.name && (l.name === 'Long' || l.name === 'decimal'))) {
                fail(`comparison requires numeric operands on both sides, got \`${render(l)}\` and \`${render(r)}\``);
              }
            }
          }
        }
      };

      const distinct = (binders: Binder[]): void => {
        const names = new Set<string>();
        for (const b of binders) {
          if (names.has(b.name)) fail(`the \`for\` list of this aggregation binds \`${b.name}\` more than once; give each \`for\` variable a name of its own, since the rows are projected onto one column per name`);
          names.add(b.name);
        }
      };

      // An explicit stack: a condition may nest as deep as the parser allows.
      const todo: [Cond, Binder[]][] = [[leaf.cond, []]];
      const visitTerm = (t: Term, binders: Binder[]): void => {
        if (t.t === 'count' || t.t === 'sum') { distinct(t.for); todo.push([t.body, [...binders, ...t.for]]); }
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
