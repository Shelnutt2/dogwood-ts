/** Static checks. A policy that could silently never match is rejected, not loaded. */
import type { Cond, Expr, Policy, Sigil, Term } from './ast.ts';
import { DogwoodError } from './lexer.ts';
import { hasOwn, own } from './own.ts';
import { attrType, type EventSchema, type Schema } from './schema.ts';
import { binderType, eventFields, fieldAt } from './temporal-validity.ts';
import { uid } from './values.ts';

const METHODS = new Set('hasTag getTag contains containsAll containsAny isEmpty lessThan lessThanOrEqual greaterThan greaterThanOrEqual offset durationSince toDate toTime toMilliseconds toSeconds toMinutes toHours toDays isIpv4 isIpv6 isLoopback isMulticast isInRange'.split(' '));
export interface ValidateOptions { experimentalArithmetic?: boolean }
const fail = (m: string): never => { throw new DogwoodError(m); };

function termVars(t: Term, out: Set<string>): Set<string> {
  if (t.t === 'var') out.add(t.name);
  else if (t.t === 'array') for (const x of t.items) termVars(x, out);
  else if (t.t === 'arith') { termVars(t.l, out); termVars(t.r, out); }
  else if (t.t === 'count' || t.t === 'sum') {
    const inner = freeVars(t.body, new Set());
    for (const b of t.for) inner.delete(b.name);
    for (const v of inner) out.add(v);
  }
  return out;
}
function freeVars(c: Cond, out: Set<string>): Set<string> {
  switch (c.c) {
    case 'and': freeVars(c.l, out); return freeVars(c.r, out);
    case 'not': return freeVars(c.e, out);
    case 'formerly': case 'previous': return freeVars(c.body, out);
    case 'since': freeVars(c.left, out); return freeVars(c.right, out);
    case 'pred': for (const a of c.args) termVars(a.value, out); return out;
    case 'cmp': termVars(c.l, out); return termVars(c.r, out);
    case 'exists': { const x = freeVars(c.body, new Set()); x.delete(c.v.name); for (const v of x) out.add(v); return out; }
    case 'tp': out.add(c.v.name); return out;
    default: return out;
  }
}

/** Variables bound by a predicate in positive position, visible rule-wide. */
function positiveBinders(c: Cond, out: Set<string>): Set<string> {
  switch (c.c) {
    case 'pred': for (const a of c.args) if (a.value.t === 'var') out.add(a.value.name); break;
    case 'and': positiveBinders(c.l, out); positiveBinders(c.r, out); break;
    case 'formerly': case 'previous': case 'exists': positiveBinders(c.body, out); break;
    case 'since': positiveBinders(c.left, out); positiveBinders(c.right, out); break;
    default: break;
  }
  return out;
}
/**
 * Does the condition vary with the timepoint? Every monitoring scope must, or
 * it "monitors nothing" (mirrors `check_tp_dependence` in the reference).
 */
function timeDependent(c: Cond, env: Set<string>): boolean {
  const body = (x: Cond, e: Set<string>, what: string) => { if (!timeDependent(x, e)) fail(`${what} does not vary with the timepoint; it monitors nothing`); };
  const term = (t: Term): boolean => {
    switch (t.t) {
      case 'var': return env.has(t.name);
      case 'array': return t.items.map(term).some(Boolean);
      case 'arith': { const l = term(t.l), r = term(t.r); return l || r; }
      case 'count': body(t.body, env, "an aggregation's where body"); return true;
      case 'sum': body(t.body, new Set([...env, t.v.name]), "an aggregation's where body"); return true;
      default: return false;
    }
  };
  switch (c.c) {
    case 'pred': case 'tp': return true;
    case 'not': return timeDependent(c.e, env);
    case 'and': { const l = timeDependent(c.l, env), r = timeDependent(c.r, env); return l || r; }
    case 'cmp': { const l = term(c.l), r = term(c.r); return l || r; }
    case 'formerly': case 'previous': body(c.body, env, "a temporal operator's body"); return true;
    case 'since': body(c.left, env, 'the left of since'); body(c.right, env, 'the right of since'); return true;
    case 'exists': body(c.body, new Set([...env, c.v.name]), "an exists body"); return true;
    default: return true;
  }
}
function scopeCheck(c: Cond): void {
  const env = positiveBinders(c, new Set());
  const conjuncts = (x: Cond): Cond[] => (x.c === 'and' ? [...conjuncts(x.l), ...conjuncts(x.r)] : [x]);
  for (const x of conjuncts(c)) if (!timeDependent(x, env)) fail('a temporal conjunct does not vary with the timepoint; it monitors nothing');
}

/** Cedar's request variables: a binder of one of these names binds something no term can read back. */
const RESERVED_BINDERS = new Set(['principal', 'action', 'resource', 'context']);
function reservedBinder(b: { name: string; sigil: Sigil }): void {
  if (!b.sigil && RESERVED_BINDERS.has(b.name)) fail(`\`${b.name}\` is a reserved word and cannot be used as a binder name; \`principal\`, \`action\`, \`resource\`, and \`context\` are the Cedar request variables: rename the \`exists\` / \`for\` / \`tp\` variable`);
}
/**
 * Check binding and range restriction. `restricted` holds variables already
 * pinned to finite candidates; returns those `c` restricts.
 */
function restrict(c: Cond, bound: Set<string>, restricted: Set<string>, o: ValidateOptions): Set<string> {
  const need = (vars: Set<string>) => {
    for (const v of vars) {
      if (!bound.has(v)) fail(`variable '${v}' is not bound by exists or for`);
      if (!restricted.has(v)) fail(`variable '${v}' is used before anything restricts it`);
    }
  };
  const declared = (v: string) => { if (!bound.has(v)) fail(`variable '${v}' is not bound by exists or for`); return v; };
  // An aggregate or arithmetic is an operand of a comparison and nothing else: not an argument, not an element of an array.
  const nested = (t: Term): void => {
    if (t.t === 'count' || t.t === 'sum' || t.t === 'arith') fail('aggregates and arithmetic are only allowed in comparisons');
    if (t.t === 'array') t.items.forEach(nested);
  };
  const operand = (t: Term): void => {
    switch (t.t) {
      case 'wild': fail('a wildcard cannot be compared'); break;
      case 'array': nested(t); break;
      case 'arith':
        if (!own(o, 'experimentalArithmetic')) fail('arithmetic is experimental and not enabled');
        operand(t.l); operand(t.r); break;
      case 'count': case 'sum': {
        t.for.forEach(reservedBinder);
        const names = t.for.map((b) => b.name);
        const correlated = freeVars(t.body, new Set());
        for (const n of names) correlated.delete(n);
        need(correlated);
        const inner = new Set([...restricted].filter((v) => !names.includes(v)));
        const p = restrict(t.body, new Set([...bound, ...names]), inner, o);
        for (const n of names) if (!p.has(n)) fail(`'for' variable '${n}' is not restricted`);
        if (t.t === 'sum' && !names.includes(t.v.name)) fail(`summed variable '${t.v.name}' is not in 'for'`);
        break;
      }
      default: break;
    }
  };
  switch (c.c) {
    case 'pred': {
      const out = new Set<string>();
      for (const a of c.args) {
        if (a.value.t === 'var') out.add(declared(a.value.name));
        else { nested(a.value); need(termVars(a.value, new Set())); }
      }
      return out;
    }
    case 'tp': reservedBinder(c.v); return new Set([declared(c.v.name)]);
    case 'and': {
      const l = restrict(c.l, bound, restricted, o);
      const r = restrict(c.r, bound, new Set([...restricted, ...l]), o);
      return new Set([...l, ...r]);
    }
    case 'not': need(freeVars(c.e, new Set())); restrict(c.e, bound, restricted, o); return new Set();
    case 'formerly': case 'previous': return restrict(c.body, bound, restricted, o);
    case 'since': {
      const anchor = restrict(c.right, bound, restricted, o);
      const all = new Set([...restricted, ...anchor]);
      for (const v of freeVars(c.left, new Set())) if (!all.has(v)) fail(`variable '${v}' on the left of since is not restricted by its anchor`);
      restrict(c.left, bound, all, o);
      return anchor;
    }
    case 'exists': {
      reservedBinder(c.v);
      const inner = new Set(restricted);
      inner.delete(c.v.name);
      const p = restrict(c.body, new Set([...bound, c.v.name]), inner, o);
      if (!p.has(c.v.name)) fail(`'exists' variable '${c.v.name}' is not restricted`);
      p.delete(c.v.name);
      return p;
    }
    case 'cmp': {
      // A binding equality: exactly one side is a bare variable and the other is a value (not a variable,
      // not a wildcard, not arithmetic over a wildcard). It restricts the variable and reads the value side.
      // Every other comparison, `x == y` included, is a filter: all its variables must be restricted already.
      const wild = (t: Term): boolean => t.t === 'wild' || (t.t === 'arith' && (wild(t.l) || wild(t.r)));
      const value = (t: Term) => t.t !== 'var' && t.t !== 'wild' && !(t.t === 'arith' && wild(t));
      const binds = c.op !== '==' ? null : c.l.t === 'var' && value(c.r) ? [c.l, c.r] as const : c.r.t === 'var' && value(c.l) ? [c.r, c.l] as const : null;
      if (binds) {
        const [v, other] = binds;
        operand(other);
        need(termVars(other, new Set()));
        return new Set([declared(v.name)]);
      }
      operand(c.l); operand(c.r);
      need(termVars(c.l, new Set()));
      need(termVars(c.r, new Set()));
      return new Set();
    }
    default: return fail('unexpanded macro');
  }
}

/** A binder's declared type: `Timepoint`, a primitive's name, or `entity:<Type>`. The argument and comparison types are checked in temporal-validity.ts. */
type Ty = string;
function binderTy(schema: Schema, name: string): Ty {
  const t = binderType(schema.cedar, name) ?? fail(`unknown type '${name}'`);
  return t.k === 'prim' ? t.name : `entity:${name}`;
}

export function validate(policies: Policy[], schema: Schema, events: EventSchema, o: ValidateOptions): void {
  for (const p of policies) {
    for (const t of p.action.op === 'any' ? [] : p.action.targets) {
      if (!schema.actions.has(uid(t))) fail(`unknown action ${uid(t)}`);
    }
    for (const s of [p.principal, p.resource]) {
      for (const t of [s.is, s.target?.type]) if (t && !schema.entities.has(t)) fail(`unknown entity type ${t}`);
    }
    // context.X references must exist for a single named action.
    const own = p.action.op === '==' ? schema.actions.get(uid(p.action.targets[0]!)) : undefined;

    // Returns how far back the condition looks, in seconds.
    const checkCond = (c: Cond, tys: Map<string, Ty>): number => {
      const rec = (x: Cond) => checkCond(x, tys);
      const window = (w: Extract<Cond, { c: 'since' }>['w']) => {
        if (hasOwn(w, 'param')) return fail('unexpanded window');
        // The parser reads any amount a 64-bit integer holds; one whose length in seconds a JS number cannot
        // count exactly (more than 2^53 - 1) is refused here, where a condition uses it. README, "Deliberate differences".
        if (w.seconds > 0 && !Number.isSafeInteger(w.seconds)) fail('bad time interval: a temporal window longer than 9007199254740991 seconds is too large');
        if (!(w.seconds > 0)) fail(`temporal window \`${w.seconds}s\` must be positive; a zero or negative window matches no events, silently disabling this guard`);
        if (w.seconds > events.maxWindow) fail(`window of ${w.seconds}s exceeds max_window (${events.maxWindow}s)`);
        return w.seconds;
      };
      const term = (t: Term): number => {
        if (t.t === 'context' && own?.context && !attrType(schema, own.context, t.path)) fail(`context.${t.path.join('.')} is not in the schema`);
        if (t.t === 'lit' && typeof t.v === 'object' && t.v.k === 'entity') {
          if (t.v.type.split('::').at(-1) === 'Action') {
            // `Action` is no entity type's name: such a literal names an action.
            if (!schema.actions.has(uid(t.v))) fail(`\`${t.v.type}::${JSON.stringify(t.v.id)}\` is not a declared action; an action literal names an action the schema declares`);
          } else {
            if (!schema.entities.has(t.v.type)) fail(`unknown entity type ${t.v.type}`);
            const ids = schema.enums.get(t.v.type);
            if (ids && !ids.includes(t.v.id)) fail(`${JSON.stringify(t.v.id)} is not a permitted id of enum ${t.v.type}`);
          }
        }
        // The reference lowers no array constant, wherever in the condition it stands.
        if (t.t === 'array') fail('temporal predicate arguments cannot contain arrays');
        if (t.t === 'arith') return Math.max(term(t.l), term(t.r));
        if (t.t === 'count' || t.t === 'sum') {
          const inner = new Map(tys);
          // The list is checked before the body is: a body under an ill-formed list is not typed.
          for (const b of t.for) inner.set(b.name, binderTy(schema, b.type));
          const names = new Set<string>();
          for (const b of t.for) {
            if (names.has(b.name)) fail(`the \`for\` list of this aggregation binds \`${b.name}\` more than once; give each \`for\` variable a name of its own, since the rows are projected onto one column per name`);
            names.add(b.name);
          }
          if (t.t === 'sum' && inner.get(t.v.name) !== 'Long') fail(`cannot sum '${t.v.name}': sum requires a Long`);
          return checkCond(t.body, inner);
        }
        return 0;
      };
      switch (c.c) {
        case 'and': return Math.max(rec(c.l), rec(c.r));
        case 'not': return rec(c.e);
        case 'formerly': case 'previous': return window(c.w) + rec(c.body);
        case 'since': return window(c.w) + Math.max(rec(c.left), rec(c.right));
        case 'exists': return checkCond(c.body, new Map([...tys, [c.v.name, binderTy(schema, c.v.type)]]));
        case 'tp':
          if (tys.get(c.v.name) !== 'Timepoint') fail(`tp(${c.v.name}) needs a variable declared Timepoint`);
          return 0;
        case 'cmp': return Math.max(term(c.l), term(c.r));
        case 'pred': {
          if (!schema.actions.has(uid({ type: c.ns, id: c.action }))) fail(`unknown action ${c.ns}::"${c.action}"`);
          const decl = events.kinds.get(c.kind) ?? fail(`unknown event kind '${c.kind}'`);
          const fields = eventFields(schema.cedar, schema.cedar.actions.get(uid({ type: c.ns, id: c.action }))!, decl.fields);
          for (const a of c.args) {
            const field = fieldAt(fields, a.path);
            if (!field) fail(`'${a.path.join('.')}' is not a field of ${c.action}::${c.kind}`);
            else if (hasOwn(field, 'group')) fail(`predicate \`${c.ns}::${JSON.stringify(c.action)}::${c.kind}\` mentions \`${a.path.join('.')}\`, which is a field group, not a field; address a field inside it (e.g. \`${a.path.join('.')}.<field>\`)`);
          }
          return Math.max(0, ...c.args.map((a) => term(a.value)));
        }
        default: return 0;
      }
    };
    const walk = (e: Expr): void => {
      if (e.t === 'temporal') {
        scopeCheck(e.cond);
        restrict(e.cond, new Set(), new Set(), o);
        const horizon = checkCond(e.cond, new Map());
        if (events.maxHorizon && horizon > events.maxHorizon) fail(`horizon of ${horizon}s exceeds max_horizon`);
        return;
      }
      if (e.t === 'method' && !METHODS.has(e.name)) fail(`unknown method '${e.name}'`);
      // Extension constructors are checked by the type checker (typecheck.ts), which, like Cedar's,
      // reports a malformed literal only where the expression can be reached.
      for (const v of Object.values(e)) {
        for (const x of Array.isArray(v) ? v.flat() : [v]) if (x && typeof x === 'object' && hasOwn(x, 't')) walk(x as Expr);
      }
    };
    for (const c of p.conditions) walk(c.expr);
  }
}
