/** Evaluator for the Cedar expression language. Type errors throw. */
import type { Expr, ProviderCall } from './ast.ts';
import { CedarEvaluationError, EngineLimitError, MAX_HIERARCHY_STEPS } from './errors.ts';
import { TEXT_PER_STEP, keySteps, textSteps, type Budget } from './budget.ts';
import { own } from './own.ts';
import { DogwoodError } from './lexer.ts';
import { HASHED_CHARS, TextMap } from './text-map.ts';
import type { EntityData, Event } from './trace.ts';
import { LIKE_CHARS_PER_STEP, entity, equals, extension, ipInRange, kindOf, long, memberKey, memberKeys, uid, type Value } from './values.ts';

export interface Ctx {
  event: Event;
  entities: Map<string, EntityData>;
  /** Parent uids of an entity or action. */
  parents: (id: string) => string[];
  /**
   * The decision's view of the request's entities: which entity a value
   * names, and what each is a descendant of, worked out once. The engine
   * makes one for every evaluation; given `undefined`, `evaluate` and
   * `authorize` make one from `parents` and `entities` on first use and keep
   * it here.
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

/** What names an entity: an entity value, or the `principal` or `resource` of an event. */
type Ref = { readonly type: string; readonly id: string };

/** What one decision knows of one entity. */
class Known {
  /** Its uid text, as a key of the request's entities writes it. */
  readonly uid: string;
  /** Its entry among the request's entities; `null` until it is looked up. */
  data: EntityData | undefined | null = null;
  /** Its tags with long keys, once one is asked for. */
  longTags: TextMap<Value> | undefined = undefined;
  /** Its parents, once a walk has passed through it. */
  ups: readonly Known[] | undefined = undefined;
  /** Itself and everything it is a descendant of, once worked out. */
  above: Set<Known> | undefined = undefined;
  constructor(uid: string) { this.uid = uid; }
}

/**
 * The entities of a request as one decision sees them: which entity a value
 * names, its data, and the hierarchy above it. One is made for every
 * evaluation of a decision and dropped with it: what it remembers, it
 * remembers by the identity of objects that do not change while it lives (the
 * stored event, the loaded policies, the provider results of the decision).
 *
 * An entity is known by its uid text (`Type::"id"`), and building that text
 * reads the whole id, as does finding it in a map. So the text is built once
 * for each object that names an entity (the request's principal, a value of
 * its context, a literal of a policy), and everything asked afterwards, an
 * attribute, a tag, an `in`, finds what is known by that object: a read costs
 * the same whatever the length of the id (security review, G-41).
 *
 * Cedar works out, for every entity, everything it is a descendant of before
 * it evaluates a policy, and `in` is then a lookup; this does the same on
 * demand: the first `in` asked of an entity walks the hierarchy above it once
 * (iteratively, each entity visited once, so a cycle ends the walk and no
 * number of parents can overflow the stack) and keeps the set, and every
 * later `in` on that entity is one lookup. However many policies ask, the
 * walk is paid for once.
 *
 * Charged to the budget: one step for every edge followed when a set is
 * built, and one step for every lookup; for a text longer than 256
 * characters, `keySteps` of it when a uid is built (once for each object that
 * names the entity, and once for each parent of an entity walked through),
 * and when it is looked up as a text (a scope's target, a tag's key) what
 * that reads.
 */
export class Hierarchy {
  private readonly parents: (id: string) => readonly string[];
  private readonly budget: Budget | undefined;
  private readonly entities: ReadonlyMap<string, EntityData> | undefined;
  /** What is known of each entity, by its uid text. Made at the first question: many decisions ask none. */
  private byText: TextMap<Known> | undefined = undefined;
  /** The same, by the object that named the entity. */
  private byRef: Map<Ref, Known> | undefined = undefined;
  /**
   * The values of `principal`, `resource` and `action` in this decision, once
   * read: one object each however often a policy reads it, since what is
   * known of an entity is found by the object that names it.
   */
  readonly vars: { principal: Value | undefined; resource: Value | undefined; action: Value | undefined } = { principal: undefined, resource: undefined, action: undefined };

  /** `entities` may be undefined only where nothing asks for an entity's data (`isIn`). */
  constructor(parents: (id: string) => readonly string[], budget: Budget | undefined, entities: ReadonlyMap<string, EntityData> | undefined) {
    this.parents = parents;
    this.budget = budget;
    this.entities = entities;
  }

  /** The entity with this uid text. The caller has charged for reading it. */
  private entry(text: string): Known {
    const byText = this.byText ??= new TextMap<Known>();
    let k = byText.get(text);
    if (k === undefined) byText.set(text, k = new Known(text));
    return k;
  }

  /** The entity `e` names. Its uid is built, and charged for, the first time this object is asked about; afterwards the object finds it. */
  private of(e: Ref): Known {
    const byRef = this.byRef ??= new Map<Ref, Known>();
    let k = byRef.get(e);
    if (k === undefined) {
      const chars = e.type.length + e.id.length;
      if (chars > TEXT_PER_STEP) this.budget?.charge(keySteps(chars));
      byRef.set(e, k = this.entry(uid(e)));
    }
    return k;
  }

  /** What the request supplies for an entity, looked up once. */
  private data(k: Known): EntityData | undefined {
    if (k.data !== null) return k.data;
    // Answering "no such entity" here would read as an entity with no attributes.
    if (this.entities === undefined) throw new DogwoodError('this hierarchy was made without the entities of its request');
    return k.data = this.entities.get(k.uid);
  }

  /** The attributes the request supplies for the entity `e` names, if it supplies the entity. */
  attrs(e: Ref): Map<string, Value> | undefined { return this.data(this.of(e))?.attrs; }

  /** The tag `key` of the entity `e` names, if it has one. */
  tag(e: Ref, key: string): Value | undefined {
    const k = this.of(e), tags = own(this.data(k), 'tags');
    if (tags === undefined) return undefined;
    if (key.length <= HASHED_CHARS) {
      if (key.length > TEXT_PER_STEP) this.budget?.charge(textSteps(key.length));
      return tags.get(key);
    }
    // The request chose the tags' keys, and may have chosen many that a `Map` cannot tell apart without reading them.
    this.budget?.charge(keySteps(key.length));
    if (k.longTags === undefined) {
      k.longTags = new TextMap<Value>();
      for (const [name, v] of tags) {
        if (name.length <= HASHED_CHARS) continue;
        this.budget?.charge(keySteps(name.length));
        k.longTags.set(name, v);
      }
    }
    return k.longTags.get(key);
  }

  /** `k` and everything it is a descendant of. Built on first use. */
  private above(k: Known): Set<Known> {
    if (k.above !== undefined) return k.above;
    const budget = this.budget;
    const seen = new Set<Known>([k]);
    const todo = [k];
    let steps = 0;
    while (todo.length) {
      const at = todo.pop()!;
      const texts = at.ups === undefined ? this.parents(at.uid) : undefined;
      const edges = texts === undefined ? at.ups!.length : texts.length;
      if ((steps += edges) > MAX_HIERARCHY_STEPS) throw new EngineLimitError('hierarchy-budget', `an entity hierarchy walk followed more than ${MAX_HIERARCHY_STEPS} edges`);
      budget?.charge(edges);
      if (texts !== undefined) {
        const ups: Known[] = [];
        for (const x of texts) {
          if (x.length > TEXT_PER_STEP) budget?.charge(keySteps(x.length));
          ups.push(this.entry(x));
        }
        at.ups = ups;
      }
      for (const x of at.ups!) if (!seen.has(x)) { seen.add(x); todo.push(x); }
    }
    return k.above = seen;
  }

  private reaches(child: Known, ancestor: Known): boolean {
    if (child === ancestor) return true;
    this.budget?.charge(1);
    return this.above(child).has(ancestor);
  }

  /** Is the entity `child` names one that `ancestors` name, or a descendant of one? The caller charges for the candidates. */
  within(child: Ref, ancestors: readonly Ref[]): boolean {
    const targets = ancestors.map((a) => this.of(a));
    if (targets.length === 0) return false;
    const k = this.of(child);
    if (targets.length === 1) return this.reaches(k, targets[0]!);
    const above = this.above(k);
    return targets.some((t) => above.has(t));
  }

  /**
   * As `within`, for one ancestor given by its uid text (the target of a
   * policy's scope). Nothing is remembered for a text the request does not
   * mention: a large policy set asks about many.
   */
  withinNamed(child: Ref, ancestor: string): boolean {
    const k = this.of(child), byText = this.byText!; // `of` made it
    if (ancestor.length > TEXT_PER_STEP) this.budget?.charge(ancestor.length > HASHED_CHARS ? keySteps(ancestor.length) : textSteps(ancestor.length));
    if (byText.get(ancestor) === k) return true;
    this.budget?.charge(1);
    // Once the hierarchy above `child` is worked out, everything in it has an entry.
    const above = this.above(k), a = byText.get(ancestor);
    return a !== undefined && above.has(a);
  }

  /** Is the entity with uid text `child` equal to, or a descendant of, the one with uid text `ancestor`? */
  isIn(child: string, ancestor: string): boolean {
    for (const text of [child, ancestor]) if (text.length > TEXT_PER_STEP) this.budget?.charge(keySteps(text.length));
    return this.reaches(this.entry(child), this.entry(ancestor));
  }
}

/** The entities of the decision `cx` belongs to: the view it was given, or one made from its `parents` and `entities` and kept. */
export function hierarchyOf(cx: Ctx): Hierarchy {
  return cx.hierarchy ?? (cx.hierarchy = new Hierarchy(cx.parents, cx.budget, cx.entities));
}

/**
 * Is `child` equal to, or a descendant of, `ancestor`? For a caller outside
 * a decision: the hierarchy above `child` is walked once for this question.
 * Inside a decision the engine asks its `Hierarchy`, which remembers.
 */
export function isIn(child: string, ancestor: string, parents: (id: string) => readonly string[], budget?: Budget): boolean {
  return new Hierarchy(parents, budget, undefined).isIn(child, ancestor);
}

/** The attributes of `o`: an entity's, as the request supplies them (none when it supplies nothing), or a record's own. */
function fieldsOf(o: Value, cx: Ctx): Map<string, Value> | undefined {
  return typeof o === 'object' && o.k === 'entity' ? hierarchyOf(cx).attrs(o) : as(o, 'record').fields;
}

export function evaluate(e: Expr, cx: Ctx): Value {
  const go = (x: Expr) => evaluate(x, cx);
  const budget = cx.budget;
  budget?.charge(1);
  switch (e.t) {
    case 'lit': return e.v;
    case 'var': {
      if (e.name === 'context') return { k: 'record', fields: cx.event.context };
      // One object for each of the three in a decision: what is known of the entity is found by it.
      const vars = hierarchyOf(cx).vars, known = vars[e.name];
      if (known !== undefined) return known;
      if (e.name === 'action') return vars.action = entity(cx.event.ns, cx.event.action);
      const v = own(cx.event, e.name);
      return v ? (vars[e.name] = entity(v.type, v.id)) : fail(`the request has no ${e.name}`);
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
      const fields = fieldsOf(go(e.e), cx);
      // Finding a name in a map reads the name: a long one is charged as a comparison is.
      if (budget && e.name.length > TEXT_PER_STEP) budget.charge(textSteps(e.name.length));
      return fields?.get(e.name) ?? fail(`no attribute '${e.name}'`);
    }
    case 'has': {
      let o: Value = go(e.e);
      for (const name of e.path) {
        const fields = fieldsOf(o, cx);
        if (budget && name.length > TEXT_PER_STEP) budget.charge(textSteps(name.length));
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
        const o = as(go(e.e), 'entity');
        if (e.args.length !== 1) fail(`${e.name} takes 1 argument`);
        const key = text(go(e.args[0]!)), tag = hierarchyOf(cx).tag(o, key);
        return e.name === 'hasTag' ? tag !== undefined : tag ?? fail(`no tag '${key}'`);
      }
      return method(go(e.e), e.name, e.args.map(go), budget);
    }
    case 'ext': {
      if (e.args.length !== 1) fail(`${e.name}() takes 1 argument`);
      const arg = text(go(e.args[0]!));
      if (budget && arg.length > TEXT_PER_STEP) budget.charge(Math.floor(arg.length / LIKE_CHARS_PER_STEP));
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
  return hierarchy.within(l, targets.map((t) => as(t, 'entity')));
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
