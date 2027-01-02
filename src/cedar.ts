/** Evaluator for the Cedar expression language. Type errors throw. */
import type { Expr, ProviderCall } from './ast.ts';
import { CedarEvaluationError, EngineLimitError, MAX_HIERARCHY_STEPS } from './errors.ts';
import { TEXT_PER_STEP, type Budget } from './budget.ts';
import { own } from './own.ts';
import { DogwoodError } from './lexer.ts';
import type { EntityData, Event } from './trace.ts';
import { entity, equals, extension, ipInRange, kindOf, long, memberKey, memberKeys, uid, type Value } from './values.ts';

export interface Ctx {
  event: Event;
  entities: Map<string, EntityData>;
  /** Parent uids of an entity or action. */
  parents: (id: string) => string[];
  /**
   * The decision's view of the entity hierarchy: what each entity is a
   * descendant of, worked out once. The engine makes one for every
   * evaluation; given `undefined`, `evaluate` and `authorize` make one from
   * `parents` on first use and keep it here.
   */
  hierarchy: Hierarchy | undefined;
  temporal: (c: Extract<Expr, { t: 'temporal' }>) => boolean;
  /** The value of an information-provider call (see providers.ts). Undefined when providers are not in use. */
  provider: ((call: ProviderCall) => Value) | undefined;
  /** The decision's step budget: every expression node, member compared and hierarchy edge walked is charged to it. */
  budget: Budget | undefined;
}
/** A Cedar evaluation error: the only kind `onPolicyError: 'skip'` may skip. */
const fail = (m: string): never => { throw new CedarEvaluationError(m); };
/** Run a value operation whose failure (a bad extension string, a wrong operand) is an evaluation error in Cedar. */
function cedar<T>(f: () => T): T {
  try { return f(); } catch (e) {
    if (e instanceof DogwoodError && !(e instanceof EngineLimitError) && !(e instanceof CedarEvaluationError)) throw new CedarEvaluationError(e.message);
    throw e;
  }
}
type Obj = Extract<Value, object>;

type Scalar = 'long' | 'decimal' | 'datetime' | 'duration';
/** The payload of a numeric-like value of exactly kind `k`. */
function num(v: Value, k: Scalar): bigint {
  if (typeof v !== 'object' || v.k !== k) return fail(`expected ${k}, got ${kindOf(v)}`);
  return v.v;
}
function as<K extends 'entity' | 'set' | 'record' | 'ip'>(v: Value, k: K): Extract<Obj, { k: K }> {
  if (typeof v !== 'object' || v.k !== k) return fail(`expected ${k}, got ${kindOf(v)}`);
  return v as Extract<Obj, { k: K }>;
}
const bool = (v: Value): boolean => (typeof v === 'boolean' ? v : fail(`expected a boolean, got ${kindOf(v)}`));
const text = (v: Value): string => (typeof v === 'string' ? v : fail(`expected a string, got ${kindOf(v)}`));
const i64 = (n: bigint): bigint => (n >= -(2n ** 63n) && n < 2n ** 63n ? n : fail('overflow'));
const checked = (n: bigint): Value => (n >= -(2n ** 63n) && n < 2n ** 63n ? long(n) : fail('integer overflow'));

export { MAX_HIERARCHY_STEPS };

/**
 * The entity hierarchy as one decision sees it. Cedar works out, for every
 * entity, everything it is a descendant of before it evaluates a policy, and
 * `in` is then a lookup; this does the same on demand: the first `in` asked
 * of an entity walks the hierarchy above it once (iteratively, each entity
 * visited once, so a cycle ends the walk and no number of parents can
 * overflow the stack) and keeps the set, and every later `in` on that entity
 * is one lookup. However many policies ask, the walk is paid for once.
 *
 * Charged to the budget: one step for every edge followed when a set is
 * built (and one for every 256 characters of a long parent uid), and one
 * step for every lookup.
 */
export class Hierarchy {
  private readonly parents: (id: string) => readonly string[];
  private readonly budget: Budget | undefined;
  /** Entity uid to the uids of everything it is a descendant of, itself included. Made at the first `in`: most decisions ask none. */
  private closures: Map<string, Set<string>> | undefined = undefined;
  /** Entity uid to its parents' uids, as `parents` gave them the first time. */
  private ups: Map<string, readonly string[]> | undefined = undefined;

  constructor(parents: (id: string) => readonly string[], budget?: Budget) {
    this.parents = parents;
    this.budget = budget;
  }

  /** `id` and everything it is a descendant of. Built on first use. */
  above(id: string): Set<string> {
    const closures = this.closures ??= new Map<string, Set<string>>(), ups = this.ups ??= new Map<string, readonly string[]>();
    const known = closures.get(id);
    if (known) return known;
    const budget = this.budget, parents = this.parents;
    const seen = new Set<string>([id]);
    const todo = [id];
    let steps = 0;
    while (todo.length) {
      const at = todo.pop()!;
      let up = ups.get(at);
      if (!up) ups.set(at, up = parents(at));
      if ((steps += up.length) > MAX_HIERARCHY_STEPS) throw new EngineLimitError('hierarchy-budget', `an entity hierarchy walk followed more than ${MAX_HIERARCHY_STEPS} edges`);
      budget?.charge(up.length);
      for (let i = 0; i < up.length; i++) {
        const x = up[i]!;
        if (budget && x.length > TEXT_PER_STEP) budget.charge(Math.floor(x.length / TEXT_PER_STEP));
        if (!seen.has(x)) { seen.add(x); todo.push(x); }
      }
    }
    closures.set(id, seen);
    return seen;
  }

  /** Is `child` equal to, or a descendant of, `ancestor`? */
  isIn(child: string, ancestor: string): boolean {
    if (child === ancestor) return true;
    this.budget?.charge(1);
    return this.above(child).has(ancestor);
  }
}

/** The hierarchy of the decision `cx` belongs to: the one it was given, or one made from its `parents` and kept. */
export function hierarchyOf(cx: Ctx): Hierarchy {
  return cx.hierarchy ?? (cx.hierarchy = new Hierarchy(cx.parents, cx.budget));
}

/**
 * Is `child` equal to, or a descendant of, `ancestor`? For a caller outside
 * a decision: the hierarchy above `child` is walked once for this question.
 * Inside a decision the engine asks its `Hierarchy`, which remembers.
 */
export function isIn(child: string, ancestor: string, parents: (id: string) => readonly string[], budget?: Budget): boolean {
  return new Hierarchy(parents, budget).isIn(child, ancestor);
}

export function evaluate(e: Expr, cx: Ctx): Value {
  const go = (x: Expr) => evaluate(x, cx);
  const budget = cx.budget;
  budget?.charge(1);
  switch (e.t) {
    case 'lit': return e.v;
    case 'var': {
      if (e.name === 'context') return { k: 'record', fields: cx.event.context };
      if (e.name === 'action') return entity(cx.event.ns, cx.event.action);
      const v = own(cx.event, e.name);
      return v ? entity(v.type, v.id) : fail(`the request has no ${e.name}`);
    }
    case 'or': return bool(go(e.l)) || bool(go(e.r));
    case 'and': return bool(go(e.l)) && bool(go(e.r));
    case 'not': return !bool(go(e.e));
    case 'neg': return checked(-num(go(e.e), 'long'));
    case 'if': return bool(go(e.c)) ? go(e.a) : go(e.b);
    case 'temporal': return cx.temporal(e);
    case 'set': return { k: 'set', items: e.items.map(go) };
    case 'record': return { k: 'record', fields: new Map(e.fields.map(([k, v]) => [k, go(v)])) };
    case 'like': return e.matches(text(go(e.e)), budget);
    case 'attr': {
      const o = go(e.e);
      const fields = typeof o === 'object' && o.k === 'entity' ? cx.entities.get(uid(o))?.attrs : as(o, 'record').fields;
      return fields?.get(e.name) ?? fail(`no attribute '${e.name}'`);
    }
    case 'has': {
      let o: Value = go(e.e);
      for (const name of e.path) {
        const fields: Map<string, Value> | undefined =
          typeof o === 'object' && o.k === 'entity' ? cx.entities.get(uid(o))?.attrs : as(o, 'record').fields;
        const next = fields?.get(name);
        if (next === undefined) return false;
        o = next;
      }
      return true;
    }
    case 'is': {
      const o = as(go(e.e), 'entity');
      if (o.type !== e.type) return false;
      return e.in ? inValue(o, go(e.in), hierarchyOf(cx), budget) : true;
    }
    case 'bin': {
      const l = go(e.l), r = go(e.r);
      if (e.op === '==') return equals(l, r, budget);
      if (e.op === '!=') return !equals(l, r, budget);
      if (e.op === 'in') return inValue(as(l, 'entity'), r, hierarchyOf(cx), budget);
      if (e.op === '+' || e.op === '-' || e.op === '*') {
        const a = num(l, 'long'), b = num(r, 'long');
        return checked(e.op === '+' ? a + b : e.op === '-' ? a - b : a * b);
      }
      // Ordering: two longs, two datetimes or two durations.
      const kind = kindOf(l);
      if ((kind !== 'long' && kind !== 'datetime' && kind !== 'duration') || kind !== kindOf(r)) fail(`cannot order ${kind} and ${kindOf(r)}`);
      return order(e.op, (l as { v: bigint }).v, (r as { v: bigint }).v);
    }
    case 'method': {
      if (e.name === 'hasTag' || e.name === 'getTag') {
        const tags = own(cx.entities.get(uid(as(go(e.e), 'entity'))), 'tags');
        if (e.args.length !== 1) fail(`${e.name} takes 1 argument`);
        const key = text(go(e.args[0]!));
        return e.name === 'hasTag' ? Boolean(tags?.has(key)) : tags?.get(key) ?? fail(`no tag '${key}'`);
      }
      return method(go(e.e), e.name, e.args.map(go), budget);
    }
    case 'ext': {
      if (e.args.length !== 1) fail(`${e.name}() takes 1 argument`);
      const arg = text(go(e.args[0]!));
      if (budget && arg.length > TEXT_PER_STEP) budget.charge(Math.floor(arg.length / TEXT_PER_STEP));
      return cedar(() => extension(e.name, arg));
    }
    case 'provider': return cx.provider ? cx.provider(e.call) : fail(`no information providers are loaded (${e.call.name})`);
    case 'slot':
    case 'pcall':
    case 'call': return fail('unexpanded expression');
  }
}
const order = (op: string, a: bigint, b: bigint): boolean => (op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b);

function inValue(l: Extract<Obj, { k: 'entity' }>, r: Value, hierarchy: Hierarchy, budget: Budget | undefined): boolean {
  const targets = typeof r === 'object' && r.k === 'set' ? r.items : [r];
  budget?.charge(targets.length);
  const ids = targets.map((t) => uid(as(t, 'entity')));
  if (ids.length === 0) return false;
  const child = uid(l);
  if (ids.length === 1) return hierarchy.isIn(child, ids[0]!);
  const above = hierarchy.above(child);
  return ids.some((t) => above.has(t));
}

/** Lists up to this size are searched member by member; larger ones through their members' keys. */
const SMALL_SET = 8;

function method(o: Value, name: string, args: Value[], budget: Budget | undefined): Value {
  const arity = (n: number) => { if (args.length !== n) fail(`${name} takes ${n} argument(s)`); };
  const a = () => { arity(1); return args[0]!; };
  const DAY = 86_400_000n;
  switch (name) {
    case 'contains': {
      const x = a(), items = as(o, 'set').items;
      budget?.charge(items.length);
      return items.some((y) => equals(x, y, budget));
    }
    case 'containsAll': case 'containsAny': {
      const all = name === 'containsAll';
      const wanted = as(a(), 'set').items;
      // Nothing is asked of the receiver when nothing is wanted (not even that it is a set).
      if (wanted.length === 0) return all;
      const items = as(o, 'set').items;
      budget?.charge(wanted.length + items.length);
      const has: (x: Value) => boolean = wanted.length <= SMALL_SET && items.length <= SMALL_SET
        ? (x) => items.some((y) => equals(x, y, budget))
        : ((keys) => (x: Value) => keys.has(memberKey(x, budget)))(memberKeys(items, budget));
      return all ? wanted.every(has) : wanted.some(has);
    }
    case 'isEmpty': arity(0); return as(o, 'set').items.length === 0;
    case 'lessThan': return num(o, 'decimal') < num(a(), 'decimal');
    case 'lessThanOrEqual': return num(o, 'decimal') <= num(a(), 'decimal');
    case 'greaterThan': return num(o, 'decimal') > num(a(), 'decimal');
    case 'greaterThanOrEqual': return num(o, 'decimal') >= num(a(), 'decimal');
    case 'offset': return { k: 'datetime', v: i64(num(o, 'datetime') + num(a(), 'duration')) };
    case 'durationSince': return { k: 'duration', v: i64(num(o, 'datetime') - num(a(), 'datetime')) };
    case 'toDate': { arity(0); const v = num(o, 'datetime'); return { k: 'datetime', v: v - (((v % DAY) + DAY) % DAY) }; }
    case 'toTime': { arity(0); const v = num(o, 'datetime'); return { k: 'duration', v: ((v % DAY) + DAY) % DAY }; }
    case 'toMilliseconds': arity(0); return long(num(o, 'duration'));
    case 'toSeconds': arity(0); return long(num(o, 'duration') / 1000n);
    case 'toMinutes': arity(0); return long(num(o, 'duration') / 60_000n);
    case 'toHours': arity(0); return long(num(o, 'duration') / 3_600_000n);
    case 'toDays': arity(0); return long(num(o, 'duration') / DAY);
    case 'isIpv4': arity(0); return as(o, 'ip').bits === 32;
    case 'isIpv6': arity(0); return as(o, 'ip').bits === 128;
    case 'isLoopback': case 'isMulticast': {
      arity(0);
      const v4 = as(o, 'ip').bits === 32;
      const net = name === 'isLoopback' ? (v4 ? '127.0.0.0/8' : '::1/128') : v4 ? '224.0.0.0/4' : 'ff00::/8';
      return cedar(() => ipInRange(o, ipLit(net)));
    }
    case 'isInRange': { const range = a(); return cedar(() => ipInRange(o, range)); }
    default: return fail(`unknown method '${name}'`);
  }
}
const ipLit = (s: string) => extension('ip', s);
