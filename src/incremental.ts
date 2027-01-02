/**
 * Incremental evaluation of temporal conditions: the same past-time semantics
 * as temporal.ts (`Monitor`, which stays as the oracle and the fallback),
 * evaluated against per-key indexes (history-index.ts) instead of by walking
 * the whole window. docs/incremental.md has the design and its argument.
 *
 * The shape of it:
 *
 * - A condition is compiled once, at policy load, into a plan: the condition
 *   itself, with every loop over history annotated with the predicate that
 *   any satisfying timepoint must match (its "driver") and the index that
 *   finds those timepoints.
 * - The evaluator is `Monitor`'s recursion, node for node. Where `Monitor`
 *   walks every timepoint of a window, it asks the index for the timepoints
 *   that can possibly satisfy the body and visits only those. Every one it
 *   visits is evaluated in full, against the event itself: the index proposes,
 *   it never decides. Two aggregate shapes (`count_within`, `sum_within`) are
 *   answered from the index alone, by a range count and a prefix sum.
 * - Anything the compiler does not recognise makes the whole condition fall
 *   back to `Monitor`. Anything the compiler assumed that does not hold at
 *   run time (a variable it took to be bound that is not) makes that one loop
 *   walk its window as `Monitor` does. Neither is ever a guess.
 * - An index that disagrees with the history it is read beside is an error,
 *   and an error is a deny.
 */
import type { Cond, Expr, NamedArg, Policy, Term } from './ast.ts';
import { ROW_STEPS, type Budget } from './budget.ts';
import { DogwoodError } from './lexer.ts';
import { hasOwn, own } from './own.ts';
import { Indexer, KeyIndex, bucketKey, difference, keyable, logged, lowerBound, specText, type Bucket, type IndexSpec } from './history-index.ts';
import { contextKey, scopeKey, valueKey, type Env } from './temporal.ts';
import type { Event } from './trace.ts';
import { equals, long, type Value } from './values.ts';

// ---------------------------------------------------------------- plans

type Row = Map<string, Value>;
const EMPTY: Row = new Map();

type PTerm =
  | { t: 'lit'; v: Value }
  | { t: 'env'; key: string }
  | { t: 'var'; name: string }
  | { t: 'wild' }
  | { t: 'array'; items: PTerm[] }
  | { t: 'arith'; op: '+' | '-' | '*'; l: PTerm; r: PTerm }
  | { t: 'count'; for: string[]; body: PNode; fast: Fast | undefined }
  | { t: 'sum'; v: string; for: string[]; body: PNode; fast: Fast | undefined };

interface PPred { c: 'pred'; ns: string; action: string; kind: string; args: { path: string[]; value: PTerm }[] }

/**
 * A compiled condition. `and`, `formerly` and `previous` are compiled for the
 * way they are evaluated (as a truth value, or for their satisfying rows),
 * because which variables are bound inside them differs between the two.
 */
type PNode =
  | { c: 'and'; l: PNode; r: PNode; lpred: boolean }
  | { c: 'not'; e: PNode }
  | { c: 'formerly'; w: number; body: PNode; drive: Drive | undefined }
  | { c: 'previous'; w: number; body: PNode }
  | {
      c: 'since'; w: number; left: PNode; right: PNode; anchors: Drive | undefined; ground: boolean;
      /** The left side is `!inner`: it fails exactly where `inner` holds, which takes a match of the drive. */
      violation: { inner: PNode; drive: Drive } | undefined;
      /** The left side needs a match of the drive at every step; `whole` when it is nothing but that predicate. */
      every: { drive: Drive; whole: boolean } | undefined;
    }
  | PPred
  | { c: 'cmp'; op: '==' | '!=' | '<' | '<=' | '>' | '>='; l: PTerm; r: PTerm }
  | { c: 'exists'; v: string; body: PNode }
  | { c: 'tp'; v: string };

/**
 * How a loop over history finds its candidates: the bucket of `spec` named by
 * the values of `keys`. `bound` are the variables the compiler took to be
 * bound where the loop runs, `unbound` the ones it took to be unbound; both
 * are checked before the index is trusted with anything.
 */
interface Drive {
  spec: number;
  keys: PTerm[];
  bound: string[];
  unbound: string[];
  /** Every argument of the driving predicate is covered: an event is in the bucket exactly when the predicate matches it. */
  exact: boolean;
  pred: PPred;
}
/** An aggregate answered from the index alone. */
interface Fast { drive: Drive; w: number }

/** How one loop over history runs. */
export interface OperatorPlan {
  op: 'formerly' | 'since' | 'since-left' | 'count' | 'sum';
  /**
   * `seek`: visits only the events an index bucket names, newest first,
   * until one satisfies the loop (all of them in its window when none does).
   * `range-count`, `prefix-sum`: answered from the index without visiting
   * events. `enumerate`: a count or a sum that is not one of those two, so
   * it collects a row from every event its loops visit, on every decision.
   * `scan`: visits every event in its window.
   */
  access: 'seek' | 'range-count' | 'prefix-sum' | 'enumerate' | 'scan';
  /** Position in `PlanReport.indexes` of the index used. */
  index?: number;
  /** Why it scans, when it does. */
  note?: string;
}
export interface ConditionPlan {
  /** Index of the policy, as in `Decision.rules`. */
  policy: number;
  /** Which `when`/`unless` clause of that policy, from 0. */
  clause: number;
  /** Which `temporal { ... }` block of that clause, from 0, in source order. */
  block: number;
  /**
   * `indexed`: no loop over history visits more than what an index names,
   * and none has to visit all of it.
   * `enumerating`: the same, except that a count or a sum reads every event
   * an index names in its window, on every decision: its cost is
   * proportional to the matching events the window holds.
   * `partial`: evaluated incrementally, but at least one loop walks its whole window.
   * `rescan`: evaluated by the rescanning evaluator.
   */
  mode: 'indexed' | 'enumerating' | 'partial' | 'rescan';
  /** Why, in words. */
  reason: string;
  operators: OperatorPlan[];
}
export interface PlanReport {
  /** Whether this engine evaluates incrementally at all (`Options.incremental`). */
  incremental: boolean;
  conditions: ConditionPlan[];
  /** The indexes kept per partition key. */
  indexes: IndexSpec[];
  summary: { conditions: number; indexed: number; enumerating: number; partial: number; rescan: number };
  /** How policies are found for a request. */
  policies: { total: number; byAction: number; anyAction: number };
}

class Fallback extends Error {}

/** Conditions nested deeper than this are left to the rescanning evaluator (whose own depth is the parser's to bound). */
const MAX_DEPTH = 200;

/** `B`: bound on every path here. `?`: may or may not be. Absent: unbound on every path. */
type State = ReadonlyMap<string, 'B' | '?'>;
const withState = (st: State, names: Iterable<string>, to: 'B' | '?' | undefined): State => {
  const out = new Map(st);
  for (const n of names) if (to === undefined) out.delete(n); else out.set(n, to);
  return out;
};

function seconds(w: { seconds: number } | { param: string }): number {
  if (hasOwn(w, 'param')) throw new Fallback('an unexpanded window parameter');
  return w.seconds;
}

/** The variables a term mentions outside aggregate bodies. */
function termVars(t: Term, out: Set<string>): void {
  if (t.t === 'var') out.add(t.name);
  else if (t.t === 'array') t.items.forEach((x) => termVars(x, out));
  else if (t.t === 'arith') { termVars(t.l, out); termVars(t.r, out); }
}
/** Every variable name a term mentions anywhere, aggregate bodies and their binders included. */
function allNames(t: Term, out: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH) throw new Fallback(`a condition nested more than ${MAX_DEPTH} deep`);
  if (t.t === 'var') out.add(t.name);
  else if (t.t === 'array') t.items.forEach((x) => allNames(x, out, depth + 1));
  else if (t.t === 'arith') { allNames(t.l, out, depth + 1); allNames(t.r, out, depth + 1); }
  else if (t.t === 'count' || t.t === 'sum') {
    t.for.forEach((b) => out.add(b.name));
    if (t.t === 'sum') out.add(t.v.name);
    condNames(t.body, out, depth + 1);
  }
}
function condNames(c: Cond, out: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH) throw new Fallback(`a condition nested more than ${MAX_DEPTH} deep`);
  switch (c.c) {
    case 'and': condNames(c.l, out, depth + 1); condNames(c.r, out, depth + 1); return;
    case 'not': condNames(c.e, out, depth + 1); return;
    case 'formerly':
    case 'previous': condNames(c.body, out, depth + 1); return;
    case 'since': condNames(c.left, out, depth + 1); condNames(c.right, out, depth + 1); return;
    case 'pred': c.args.forEach((a) => allNames(a.value, out, depth + 1)); return;
    case 'cmp': allNames(c.l, out, depth + 1); allNames(c.r, out, depth + 1); return;
    case 'exists': out.add(c.v.name); condNames(c.body, out, depth + 1); return;
    case 'tp': out.add(c.v.name); return;
    default: throw new Fallback('an unexpanded macro');
  }
}

class Compiler {
  readonly specs: IndexSpec[] = [];
  private ids = new Map<string, number>();
  private ops: OperatorPlan[] = [];
  /** Loops whose index lookup is already decided (the loop inside an aggregate the index answers). */
  private hints = new Map<Cond, Drive>();

  private specId(s: IndexSpec): number {
    const text = specText(s);
    let id = this.ids.get(text);
    if (id === undefined) { id = this.specs.length; this.specs.push(s); this.ids.set(text, id); }
    return id;
  }

  /** Compile one temporal condition, or say why it is left to the rescanning evaluator. */
  condition(c: Cond): { node: PNode; operators: OperatorPlan[] } | { fallback: string } {
    const before = this.specs.length;
    this.ops = [];
    try {
      // Variables live in their own map at run time; a name that could be mistaken for a request key is not one we take on.
      const names = new Set<string>();
      condNames(c, names);
      for (const n of names) if (n.includes('.') || n.startsWith('@')) throw new Fallback(`a variable named like a request attribute (${n})`);
      const node = this.truth(c, new Map(), 0);
      return { node, operators: this.ops };
    } catch (e) {
      if (!(e instanceof Fallback)) throw e;
      // Indexes only this condition asked for are not kept.
      for (const s of this.specs.splice(before)) this.ids.delete(specText(s));
      return { fallback: e.message };
    }
  }

  private deep(depth: number): void {
    if (depth > MAX_DEPTH) throw new Fallback(`a condition nested more than ${MAX_DEPTH} deep`);
  }

  private term(t: Term, st: State, depth: number): PTerm {
    this.deep(depth);
    switch (t.t) {
      case 'lit': return { t: 'lit', v: t.v };
      case 'var': return { t: 'var', name: t.name };
      case 'context': return { t: 'env', key: contextKey(t.path) };
      case 'scope': return { t: 'env', key: scopeKey(t.root, t.path) };
      case 'wild': return { t: 'wild' };
      case 'array': return { t: 'array', items: t.items.map((x) => this.term(x, st, depth + 1)) };
      case 'arith': return { t: 'arith', op: t.op, l: this.term(t.l, st, depth + 1), r: this.term(t.r, st, depth + 1) };
      case 'count':
      case 'sum': {
        const binders = t.for.map((b) => b.name);
        const inner = withState(st, binders, undefined);
        const mark = this.ops.length;
        const fast = this.fast(t, inner);
        // When the index cannot answer at run time, the loop inside reads the same bucket event by event.
        if (fast) this.hints.set(t.body, fast.drive);
        const body = this.rows(t.body, inner, depth + 1).node;
        if (fast) {
          // The loop inside is replaced by one index lookup.
          this.ops.length = mark;
          this.ops.push({ op: t.t, access: t.t === 'count' ? 'range-count' : 'prefix-sum', index: fast.drive.spec });
        } else {
          // Every row of the body is collected and keyed: the loops inside visit all that their indexes name.
          this.ops.push({ op: t.t, access: 'enumerate', note: t.t === 'count' ? 'a count of distinct values reads every matching event in its window' : 'a sum over distinct rows reads every matching event in its window' });
        }
        return t.t === 'count' ? { t: 'count', for: binders, body, fast } : { t: 'sum', v: t.v.name, for: binders, body, fast };
      }
      default: throw new Fallback('an unexpanded macro term');
    }
  }

  private pred(c: Extract<Cond, { c: 'pred' }>, st: State, depth: number): PPred {
    return { c: 'pred', ns: c.ns, action: c.action, kind: c.kind, args: c.args.map((a) => ({ path: a.path, value: this.term(a.value, st, depth + 1) })) };
  }

  /**
   * `count_within` and `sum_within`: an aggregate over
   * `formerly within W (P && tp(t))` with `t` among its `for` variables has
   * one row per event in the window that matches `P`. When an index bucket is
   * exactly those events, the count is the size of a range of it and the sum
   * a difference of two running totals.
   */
  private fast(t: Extract<Term, { t: 'count' | 'sum' }>, inner: State): Fast | undefined {
    const f = t.body;
    if (f.c !== 'formerly' || f.body.c !== 'and') return undefined;
    const [p, tp] = f.body.l.c === 'pred' ? [f.body.l, f.body.r] : [f.body.r, f.body.l];
    if (p.c !== 'pred' || tp.c !== 'tp') return undefined;
    const binders = t.for.map((b) => b.name);
    if (!binders.includes(tp.v.name)) return undefined;
    const mentioned = new Set<string>();
    p.args.forEach((a) => allNames(a.value, mentioned));
    if (mentioned.has(tp.v.name)) return undefined;
    let sum: string[] | undefined;
    if (t.t === 'sum') {
      const v = t.v.name;
      if (!binders.includes(v) || v === tp.v.name) return undefined;
      const at = p.args.filter((a) => a.value.t === 'var' && a.value.name === v);
      if (at.length !== 1) return undefined;
      sum = at[0]!.path;
    }
    const drive = this.driveOf(p, inner, new Set(), sum);
    return drive?.exact ? { drive, w: seconds(f.w) } : undefined;
  }

  /**
   * The predicates that any timepoint satisfying `c` must match, each with
   * the variables that are rebound on the way down to it.
   */
  private necessary(c: Cond, shadow: ReadonlySet<string>, out: { p: Extract<Cond, { c: 'pred' }>; shadow: ReadonlySet<string> }[], depth: number): void {
    this.deep(depth);
    if (c.c === 'pred') out.push({ p: c, shadow });
    else if (c.c === 'and') { this.necessary(c.l, shadow, out, depth + 1); this.necessary(c.r, shadow, out, depth + 1); }
    else if (c.c === 'exists') this.necessary(c.body, new Set([...shadow, c.v.name]), out, depth + 1);
  }

  /** Whether a term has the same value at every timepoint, given the variables bound at the loop. */
  private steady(t: Term, st: State, shadow: ReadonlySet<string>, bound: Set<string>): boolean {
    switch (t.t) {
      case 'lit':
      case 'context':
      case 'scope': return true;
      case 'var': if (shadow.has(t.name) || st.get(t.name) !== 'B') return false; bound.add(t.name); return true;
      case 'array': return t.items.every((x) => this.steady(x, st, shadow, bound));
      case 'arith': return this.steady(t.l, st, shadow, bound) && this.steady(t.r, st, shadow, bound);
      default: return false;
    }
  }

  /** The index lookup that finds the events `p` can match, in the environment of the loop (`st`). */
  private driveOf(p: Extract<Cond, { c: 'pred' }>, st: State, shadow: ReadonlySet<string>, sum?: string[]): Drive | undefined {
    const keyed: { path: string[]; value: Term }[] = [];
    const present: string[][] = [];
    const bound = new Set<string>(), unbound: string[] = [];
    let exact = true;
    for (const a of p.args as NamedArg[]) {
      const v = a.value;
      const used = new Set<string>();
      if (v.t !== 'wild' && v.t !== 'var' && this.steady(v, st, shadow, used)) { keyed.push(a); used.forEach((n) => bound.add(n)); continue; }
      if (v.t === 'var' && this.steady(v, st, shadow, used)) { keyed.push(a); bound.add(v.name); continue; }
      present.push(a.path);
      if (v.t === 'wild') continue;
      // Unbound at the loop and first seen here: the predicate binds it, and any logged value will do.
      if (v.t === 'var' && !shadow.has(v.name) && !st.has(v.name) && !unbound.includes(v.name)) { unbound.push(v.name); continue; }
      exact = false;
    }
    const text = (path: string[]) => JSON.stringify(path);
    keyed.sort((a, b) => (text(a.path) < text(b.path) ? -1 : text(a.path) > text(b.path) ? 1 : 0));
    const keyPaths = keyed.map((a) => a.path);
    const others = [...new Set(present.map(text))].filter((x) => !keyPaths.some((k) => text(k) === x)).sort().map((x) => JSON.parse(x) as string[]);
    const spec: IndexSpec = { ns: p.ns, action: p.action, kind: p.kind, keys: keyPaths, present: others, sum };
    // The key terms are compiled in the loop's own state: they are resolved there, not at the predicate.
    const keys = keyed.map((a) => this.term(a.value, st, 0));
    // Only an exact drive has its predicate matched again (no argument of one is an aggregate, so compiling it adds nothing).
    const pred: PPred = exact ? this.pred(p, st, 0) : { c: 'pred', ns: p.ns, action: p.action, kind: p.kind, args: [] };
    return { spec: this.specId(spec), keys, bound: [...bound], unbound, exact, pred };
  }

  /** The best index lookup for a loop whose body is `body`: the necessary predicate with the most key values. */
  private drive(body: Cond, st: State, depth: number): Drive | undefined {
    const found: { p: Extract<Cond, { c: 'pred' }>; shadow: ReadonlySet<string> }[] = [];
    this.necessary(body, new Set(), found, depth);
    let best: { p: Extract<Cond, { c: 'pred' }>; shadow: ReadonlySet<string>; score: number } | undefined;
    for (const f of found) {
      let score = 0;
      for (const a of f.p.args) if (a.value.t !== 'wild' && this.steady(a.value, st, f.shadow, new Set())) score++;
      if (!best || score > best.score) best = { ...f, score };
    }
    return best && this.driveOf(best.p, st, best.shadow);
  }

  /** Compile `c` as `Monitor.holds` evaluates it. */
  private truth(c: Cond, st: State, depth: number): PNode {
    this.deep(depth);
    switch (c.c) {
      case 'and': {
        if (c.l.c !== 'pred') return { c: 'and', l: this.truth(c.l, st, depth + 1), r: this.truth(c.r, st, depth + 1), lpred: false };
        const l = this.pred(c.l, st, depth + 1);
        // A predicate on the left hands its bindings to the right.
        const names = c.l.args.flatMap((a) => (a.value.t === 'var' ? [a.value.name] : []));
        return { c: 'and', l, r: this.truth(c.r, withState(st, names, 'B'), depth + 1), lpred: true };
      }
      case 'not': return { c: 'not', e: this.truth(c.e, st, depth + 1) };
      case 'formerly': {
        const w = seconds(c.w);
        const body = this.truth(c.body, st, depth + 1);
        return this.loop('formerly', { c: 'formerly', w, body, drive: undefined }, this.drive(c.body, st, depth + 1));
      }
      case 'previous': return { c: 'previous', w: seconds(c.w), body: this.truth(c.body, st, depth + 1) };
      case 'since': return this.rows(c, st, depth).node;
      case 'pred': return this.pred(c, st, depth);
      case 'cmp': return { c: 'cmp', op: c.op, l: this.term(c.l, st, depth + 1), r: this.term(c.r, st, depth + 1) };
      case 'exists': return { c: 'exists', v: c.v.name, body: this.rows(c.body, withState(st, [c.v.name], undefined), depth + 1).node };
      case 'tp': return { c: 'tp', v: c.v.name };
      default: throw new Fallback('an unexpanded macro');
    }
  }

  private loop(op: 'formerly', node: Extract<PNode, { c: 'formerly' }>, drive: Drive | undefined): PNode {
    if (drive) { node.drive = drive; this.ops.push({ op, access: 'seek', index: drive.spec }); }
    else this.ops.push({ op, access: 'scan', note: 'no predicate must match at every satisfying timepoint' });
    return node;
  }

  /**
   * Compile `c` as `Monitor.rows` evaluates it. `st` on the way out is the
   * state of the environment once one of its rows has been merged in, and
   * `binds` says whether a row can carry a binding at all.
   */
  private rows(c: Cond, st: State, depth: number): { node: PNode; st: State; binds: boolean } {
    this.deep(depth);
    switch (c.c) {
      case 'pred': {
        const names = c.args.flatMap((a) => (a.value.t === 'var' ? [a.value.name] : []));
        return { node: this.pred(c, st, depth), st: withState(st, names, 'B'), binds: names.some((n) => st.get(n) !== 'B') };
      }
      case 'and': {
        const l = this.rows(c.l, st, depth + 1);
        const r = this.rows(c.r, l.st, depth + 1);
        return { node: { c: 'and', l: l.node, r: r.node, lpred: false }, st: r.st, binds: l.binds || r.binds };
      }
      case 'formerly': {
        const w = seconds(c.w);
        const body = this.rows(c.body, st, depth + 1);
        return { node: this.loop('formerly', { c: 'formerly', w, body: body.node, drive: undefined }, this.hints.get(c) ?? this.drive(c.body, st, depth + 1)), st: body.st, binds: body.binds };
      }
      case 'previous': {
        const body = this.rows(c.body, st, depth + 1);
        return { node: { c: 'previous', w: seconds(c.w), body: body.node }, st: body.st, binds: body.binds };
      }
      case 'since': {
        const w = seconds(c.w);
        const right = this.rows(c.right, st, depth + 1);
        const anchors = this.drive(c.right, st, depth + 1);
        this.ops.push(anchors ? { op: 'since', access: 'seek', index: anchors.spec } : { op: 'since', access: 'scan', note: 'no predicate must match at every anchor' });
        // The left side is checked at every step after an anchor, with the anchor's bindings.
        const node: Extract<PNode, { c: 'since' }> = { c: 'since', w, left: this.truth(c.left, right.st, depth + 1), right: right.node, anchors, ground: !right.binds, violation: undefined, every: undefined };
        const violation = c.left.c === 'not' ? this.drive(c.left.e, right.st, depth + 1) : undefined;
        const every = c.left.c === 'not' ? undefined : this.drive(c.left, right.st, depth + 1);
        if (violation && node.left.c === 'not') {
          node.violation = { inner: node.left.e, drive: violation };
          this.ops.push({ op: 'since-left', access: 'seek', index: violation.spec });
        } else if (every) {
          // Fewer matches than steps answers at once. As many as steps is the answer too, when the left side is just that predicate.
          node.every = { drive: every, whole: c.left.c === 'pred' && every.exact };
          this.ops.push(node.every.whole ? { op: 'since-left', access: 'range-count', index: every.spec }
            : { op: 'since-left', access: 'scan', index: every.spec, note: 'the left side is more than one predicate, so a run of steps that all match it is checked step by step' });
        } else this.ops.push({ op: 'since-left', access: 'scan', note: c.left.c === 'not' ? 'no predicate must match at every violating step' : 'no predicate must match at every step' });
        return { node, st: right.st, binds: right.binds };
      }
      case 'tp': return { node: { c: 'tp', v: c.v.name }, st: withState(st, [c.v.name], 'B'), binds: true };
      case 'exists': {
        const body = this.rows(c.body, withState(st, [c.v.name], undefined), depth + 1);
        // The binder itself is projected away: outside, its name means what it meant before.
        return { node: { c: 'exists', v: c.v.name, body: body.node }, st: withState(body.st, [c.v.name], st.get(c.v.name)), binds: body.binds };
      }
      case 'cmp': {
        const node = this.truth(c, st, depth);
        // A row exists only when both sides resolved, so every variable operand is bound afterwards.
        const names = new Set<string>();
        termVars(c.l, names);
        termVars(c.r, names);
        return { node, st: withState(st, names, 'B'), binds: c.op === '==' && [c.l, c.r].some((t) => t.t === 'var' && st.get(t.name) !== 'B') };
      }
      case 'not': return { node: this.truth(c, st, depth), st, binds: false };
      default: throw new Fallback('an unexpanded macro');
    }
  }
}

/** Every `temporal { ... }` block of an expression, in source order. */
function temporalBlocks(e: Expr, out: Extract<Expr, { t: 'temporal' }>[]): void {
  switch (e.t) {
    case 'temporal': out.push(e); return;
    case 'or':
    case 'and':
    case 'bin': temporalBlocks(e.l, out); temporalBlocks(e.r, out); return;
    case 'not':
    case 'neg':
    case 'attr':
    case 'has':
    case 'like': temporalBlocks(e.e, out); return;
    case 'is': temporalBlocks(e.e, out); if (e.in) temporalBlocks(e.in, out); return;
    case 'if': temporalBlocks(e.c, out); temporalBlocks(e.a, out); temporalBlocks(e.b, out); return;
    case 'set': e.items.forEach((x) => temporalBlocks(x, out)); return;
    case 'record': e.fields.forEach(([, x]) => temporalBlocks(x, out)); return;
    case 'method': temporalBlocks(e.e, out); e.args.forEach((x) => temporalBlocks(x, out)); return;
    case 'call':
    case 'ext':
    case 'pcall': e.args.forEach((x) => temporalBlocks(x, out)); return;
    default: return;
  }
}

/** The plans of a policy set, and the indexes they read. */
export class Incremental {
  readonly indexer: Indexer;
  readonly conditions: ConditionPlan[] = [];
  private plans = new Map<Extract<Expr, { t: 'temporal' }>, PNode>();

  /** `policies` are the loaded policies as they are evaluated (expanded and pinned). */
  constructor(policies: readonly Policy[]) {
    const compiler = new Compiler();
    policies.forEach((p, policy) => {
      p.conditions.forEach((clause, k) => {
        const blocks: Extract<Expr, { t: 'temporal' }>[] = [];
        temporalBlocks(clause.expr, blocks);
        blocks.forEach((b, block) => {
          const at = { policy, clause: k, block };
          const compiled = compiler.condition(b.cond);
          if (hasOwn(compiled, 'fallback')) {
            this.conditions.push({ ...at, mode: 'rescan', reason: `the rescanning evaluator handles ${compiled.fallback}`, operators: [] });
            return;
          }
          this.plans.set(b, compiled.node);
          const scans = compiled.operators.filter((o) => o.access === 'scan');
          const enumerates = compiled.operators.filter((o) => o.access === 'enumerate');
          const loops = compiled.operators.length - enumerates.length;
          this.conditions.push({
            ...at,
            mode: scans.length ? 'partial' : enumerates.length ? 'enumerating' : 'indexed',
            reason: scans.length ? `${scans.length} of ${loops} loops over history walk their whole window: ${own(scans[0]!, 'note')}`
              : enumerates.length ? `every loop over history reads an index, and ${enumerates.length === 1 ? 'one aggregate reads' : `${enumerates.length} aggregates read`} all of it that is in the window: ${own(enumerates[0]!, 'note')}`
              : compiled.operators.length ? 'every loop over history reads an index' : 'the condition does not loop over history',
            operators: compiled.operators,
          });
        });
      });
    });
    this.indexer = new Indexer(compiler.specs);
  }

  planOf(e: Extract<Expr, { t: 'temporal' }>): PNode | undefined { return this.plans.get(e); }
  get size(): number { return this.plans.size; }

  summary(): PlanReport['summary'] {
    const n = (m: ConditionPlan['mode']) => this.conditions.filter((c) => c.mode === m).length;
    return { conditions: this.conditions.length, indexed: n('indexed'), enumerating: n('enumerating'), partial: n('partial'), rescan: n('rescan') };
  }
}

// ---------------------------------------------------------------- the evaluator

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const clamp = (n: bigint) => (n > I64_MAX ? I64_MAX : n < I64_MIN ? I64_MIN : n);

/** Thrown when an index does not describe the history it is read beside. Never caught here: it denies. */
const disagree = (what: string): never => { throw new DogwoodError(`history index disagrees with history (${what}); refusing to decide from it`); };

function rowKey(r: Row, budget: Budget): string {
  if (r.size === 0) return '';
  // One binding, the usual row: no list to order.
  if (r.size === 1) { for (const [k, v] of r) return `${k}=${valueKey(v, budget)}`; }
  return [...r].map(([k, v]) => `${k}=${valueKey(v, budget)}`).sort().join(';');
}
const merged = (a: Row, b: Row): Row => {
  if (b.size === 0) return a;
  if (a.size === 0) return b;
  const out = new Map(a);
  for (const [k, v] of b) out.set(k, v);
  return out;
};
const YES = (): boolean => true;

/** What a loop gets from the index: the bucket, nothing at all, or no answer (walk the window). */
const NONE: unique symbol = Symbol('no candidates'), WALK: unique symbol = Symbol('walk the window');

/**
 * `Monitor` over an indexed window. One per decision. A step is one
 * evaluation of one condition node at one timepoint, exactly as in `Monitor`,
 * and steps are counted on the same budget (`steps.tick`), so this evaluator
 * never takes more steps than `Monitor` would for the same decision.
 */
export class IndexedMonitor {
  private events: readonly Event[];
  private start: number;
  private last: number;
  private index: KeyIndex;
  /** Position of `events[k]` in the index, minus `k`. */
  private delta: number;
  private sorted: boolean;
  private request: Env;
  private steps: { tick(): void };
  private budget: Budget;
  private probed = new Map<Drive, { values: Value[]; found: Bucket | number | typeof NONE }>();
  private bounds = new Map<number, number>();

  /**
   * `events[start..last]` is the key's history and `events[last]` the event
   * being decided (the array may go on past it); `at` is that event's
   * position in `index`. Throws if the index cannot be the index of these
   * events.
   */
  constructor(events: readonly Event[], start: number, last: number, index: KeyIndex, at: number, request: Env, steps: { tick(): void; budget: Budget }) {
    this.events = events;
    this.start = start;
    this.last = last;
    this.index = index;
    this.delta = at - this.last;
    this.request = request;
    this.steps = steps;
    this.budget = steps.budget;
    if (index.broken !== undefined) disagree(index.broken);
    if (at >= index.next || start + this.delta < index.first) disagree('it does not cover the window');
    this.sorted = index.sortedBetween(start + this.delta, at);
  }

  /** Whether the compiled condition holds at the event being decided. */
  holds(plan: PNode): boolean { return this.truth(this.last, EMPTY, plan); }

  private inWindow(i: number, j: number, w: number): boolean {
    const d = this.events[i]!.ts - this.events[j]!.ts;
    return d >= 0 && d <= w;
  }

  /**
   * The oldest timepoint a window of `w` seconds back from `i` can reach.
   * When timestamps never went backwards that is found by bisection and
   * everything from there to `i` is in the window; otherwise it is the start
   * of history and every timepoint is tested on its own.
   */
  private reach(i: number, w: number): number {
    if (!this.sorted) return this.start;
    if (i === this.last) { const known = this.bounds.get(w); if (known !== undefined) return known; }
    let lo = this.start, hi = i + 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.inWindow(i, mid, w)) hi = mid; else lo = mid + 1;
    }
    if (i === this.last) this.bounds.set(w, lo);
    return lo;
  }

  /** Whether `j`, at or after `reach(i, w)`, is in the window. Looking at an event that is not costs a step, as in `Monitor`. */
  private within(i: number, j: number, w: number): boolean {
    if (this.sorted || this.inWindow(i, j, w)) return true;
    this.steps.tick();
    return false;
  }

  private match(i: number, vars: Row, p: PPred): Row | null {
    const ev = this.events[i]!;
    if (ev.action !== p.action || ev.kind !== p.kind || ev.ns !== p.ns) return null;
    let out: Row | undefined;
    for (const a of p.args) {
      const actual = logged(ev, a.path);
      if (actual === undefined) return null;
      const v = a.value;
      if (v.t === 'wild') continue;
      if (v.t === 'var') {
        const bound = vars.get(v.name) ?? out?.get(v.name);
        if (bound === undefined) (out ??= new Map()).set(v.name, actual);
        else if (!equals(bound, actual, this.budget)) return null;
        continue;
      }
      const want = this.resolve(i, vars, v);
      if (want === undefined || !equals(want, actual, this.budget)) return null;
    }
    return out ?? EMPTY;
  }

  private resolve(i: number, vars: Row, t: PTerm): Value | undefined {
    switch (t.t) {
      case 'lit': return t.v;
      case 'var': return vars.get(t.name);
      case 'env': return this.request.get(t.key);
      case 'wild': return undefined;
      case 'array': {
        const items: Value[] = [];
        for (const x of t.items) { const v = this.resolve(i, vars, x); if (v === undefined) return undefined; items.push(v); }
        return { k: 'set', items };
      }
      case 'arith': {
        const l = this.resolve(i, vars, t.l), r = this.resolve(i, vars, t.r);
        if (typeof l !== 'object' || typeof r !== 'object' || l.k !== 'long' || r.k !== 'long') return undefined;
        return long(clamp(t.op === '+' ? l.v + r.v : t.op === '-' ? l.v - r.v : l.v * r.v));
      }
      case 'count': {
        const fast = t.fast && this.aggregate(i, vars, t.for, t.fast, false);
        return long(fast !== undefined ? fast : BigInt(this.domain(i, vars, t.for, t.body).size));
      }
      case 'sum': {
        const fast = t.fast && this.aggregate(i, vars, t.for, t.fast, true);
        if (fast !== undefined) return long(clamp(fast));
        let total = 0n;
        for (const row of this.domain(i, vars, t.for, t.body).values()) {
          const v = row.get(t.v);
          if (typeof v === 'object' && v.k === 'long') total += v.v;
        }
        return long(clamp(total));
      }
    }
  }

  private without(vars: Row, names: readonly string[]): Row {
    let out: Row | undefined;
    for (const n of names) if (vars.has(n)) (out ??= new Map(vars)).delete(n);
    return out ?? vars;
  }

  /** Rows of `body`, projected onto the `for` variables and deduplicated, keyed as `Monitor` keys them. */
  private domain(i: number, vars: Row, binders: readonly string[], body: PNode): Map<string, Row> {
    const seen = new Map<string, Row>();
    this.each(i, this.without(vars, binders), body, (r) => {
      const out: Row = new Map();
      for (const b of binders) { const v = r.get(b); if (v !== undefined) out.set(b, v); }
      seen.set(rowKey(out, this.budget), out);
      return false;
    });
    return seen;
  }

  /**
   * What the index says for a drive in this environment: its bucket, NONE
   * (no event can match), or WALK (an assumption of the plan does not hold
   * here, so the loop must walk its window).
   */
  private probe(d: Drive, vars: Row): Bucket | number | typeof NONE | typeof WALK {
    for (const n of d.bound) if (!vars.has(n)) return WALK;
    if (d.keys.length === 0) return this.index.bucket(d.spec, '') ?? NONE;
    const values: Value[] = [];
    for (const k of d.keys) {
      // An argument with no value matches no event.
      const v = this.resolve(this.last, vars, k);
      if (v === undefined) return NONE;
      // Events are not bucketed by such a value (history-index.ts): the loop compares it with each event instead.
      if (!keyable(v)) return WALK;
      values.push(v);
    }
    // An inner loop asks for the same values again and again: the last answer is kept (the index does not change under a decision).
    const last = this.probed.get(d);
    if (last && last.values.every((v, k) => v === values[k])) return last.found;
    const found = this.index.bucket(d.spec, bucketKey(values)) ?? NONE;
    this.probed.set(d, { values, found });
    return found;
  }

  /** A candidate the index named must at least be an event of the driving predicate's signature. */
  private candidate(j: number, p: PPred): void {
    const ev = this.events[j];
    if (!ev || ev.kind !== p.kind || ev.action !== p.action || ev.ns !== p.ns) disagree('a bucket names an event of another kind');
  }

  /**
   * Visit the bucket's timepoints at or before `i` that are in the window,
   * newest first, until `visit` says stop. With timestamps in order the first
   * one out of the window ends the walk; otherwise every one is looked at.
   */
  private candidates(b: Bucket | number, i: number, w: number, p: PPred, visit: (j: number) => boolean): boolean {
    if (typeof b === 'number') {
      const j = b - this.delta;
      if (j < this.start || j > i) return false;
      this.candidate(j, p);
      return (this.sorted ? this.inWindow(i, j, w) : this.within(i, j, w)) && visit(j);
    }
    const top = i + this.delta;
    let k = b.pos.length - 1;
    if (k >= b.head && b.pos[k]! > top) k = lowerBound(b, top + 1) - 1;
    for (; k >= b.head; k--) {
      const j = b.pos[k]! - this.delta;
      if (j < this.start) break;
      this.candidate(j, p);
      if (this.sorted) { if (!this.inWindow(i, j, w)) break; } else if (!this.within(i, j, w)) continue;
      if (visit(j)) return true;
    }
    return false;
  }

  /**
   * A `count_within` or `sum_within` from the index alone, or undefined when
   * it cannot be (the loop then runs as usual). The events at both ends of
   * the range are checked against the predicate.
   */
  private aggregate(i: number, vars: Row, binders: readonly string[], fast: Fast, sum: boolean): bigint | undefined {
    if (!this.sorted) return undefined;
    const d = fast.drive;
    const inner = this.without(vars, binders);
    for (const n of d.unbound) if (inner.has(n)) return undefined;
    const b = this.probe(d, inner);
    if (b === WALK) return undefined;
    if (b === NONE) return 0n;
    const lo = this.reach(i, fast.w);
    const check = (j: number): void => {
      this.candidate(j, d.pred);
      if (this.match(j, inner, d.pred) === null) disagree('a bucket names an event its predicate does not match');
    };
    if (typeof b === 'number') {
      // A single-entry bucket is never one with running totals.
      const j = b - this.delta;
      if (sum) return undefined;
      if (j < lo || j > i) return 0n;
      check(j);
      return 1n;
    }
    const from = lowerBound(b, lo + this.delta), to = lowerBound(b, i + this.delta + 1);
    if (to <= from) return 0n;
    check(b.pos[from]! - this.delta);
    if (to - 1 !== from) check(b.pos[to - 1]! - this.delta);
    if (!sum) return BigInt(to - from);
    if (!b.cum) return undefined;
    return difference(b.cum[to - 1]!, from === b.head ? b.base : b.cum[from - 1]!);
  }

  private compare(i: number, vars: Row, c: Extract<PNode, { c: 'cmp' }>): boolean {
    const l = this.resolve(i, vars, c.l), r = this.resolve(i, vars, c.r);
    if (l === undefined || r === undefined) return false;
    if (c.op === '==') return equals(l, r, this.budget);
    if (c.op === '!=') return !equals(l, r, this.budget);
    if (typeof l !== 'object' || typeof r !== 'object' || l.k !== r.k || (l.k !== 'long' && l.k !== 'decimal')) return false;
    const a = l.v, b = (r as { v: bigint }).v;
    return c.op === '<' ? a < b : c.op === '<=' ? a <= b : c.op === '>' ? a > b : a >= b;
  }

  private now(i: number): Value { return long(BigInt(i - this.start)); }

  /** `Monitor.holds`. */
  private truth(i: number, vars: Row, c: PNode): boolean {
    this.steps.tick();
    switch (c.c) {
      case 'and': {
        if (!c.lpred) return this.truth(i, vars, c.l) && this.truth(i, vars, c.r);
        const b = this.match(i, vars, c.l as PPred);
        return b !== null && this.truth(i, merged(vars, b), c.r);
      }
      case 'not': return !this.truth(i, vars, c.e);
      case 'formerly': return this.formerly(i, vars, c, (j) => this.truth(j, vars, c.body));
      case 'previous': return i > this.start && this.inWindow(i, i - 1, c.w) && this.truth(i - 1, vars, c.body);
      case 'since': return this.each(i, vars, c, YES);
      case 'pred': return this.match(i, vars, c) !== null;
      case 'cmp': return this.compare(i, vars, c);
      case 'exists': return this.each(i, this.without(vars, [c.v]), c.body, YES);
      case 'tp': {
        const b = vars.get(c.v);
        return b === undefined || equals(b, this.now(i), this.budget);
      }
    }
  }

  /** The timepoints a `formerly` looks at, newest first, until `visit` says stop. */
  private formerly(i: number, vars: Row, c: Extract<PNode, { c: 'formerly' }>, visit: (j: number) => boolean): boolean {
    if (c.drive) {
      const b = this.probe(c.drive, vars);
      if (b === NONE) return false;
      if (b !== WALK) return this.candidates(b, i, c.w, c.drive.pred, visit);
    }
    const lo = this.reach(i, c.w);
    for (let j = i; j >= lo; j--) if (this.within(i, j, c.w) && visit(j)) return true;
    return false;
  }

  /** Whether the left side of a `since` holds at every step after the anchor `j`, through `i`. */
  private through(j: number, i: number, vars: Row, c: Extract<PNode, { c: 'since' }>): boolean {
    if (j >= i) return true;
    if (c.violation) {
      const b = this.probe(c.violation.drive, vars);
      // The left side is a negation: it fails exactly where its body holds, and that takes a match of the driver.
      if (b === NONE) return true;
      if (b !== WALK) {
        const inner = c.violation.inner, p = c.violation.drive.pred;
        if (typeof b === 'number') {
          const k = b - this.delta;
          if (k <= j || k > i) return true;
          this.candidate(k, p);
          return !this.truth(k, vars, inner);
        }
        const top = i + this.delta;
        let n = b.pos.length - 1;
        if (n >= b.head && b.pos[n]! > top) n = lowerBound(b, top + 1) - 1;
        for (; n >= b.head; n--) {
          const k = b.pos[n]! - this.delta;
          if (k <= j) break;
          this.candidate(k, p);
          if (this.truth(k, vars, inner)) return false;
        }
        return true;
      }
    }
    if (c.every) {
      const d = c.every.drive;
      const b = this.probe(d, vars);
      // At least one step, and no event can match.
      if (b === NONE) return false;
      if (b !== WALK) {
        let matches: number;
        if (typeof b === 'number') { const k = b - this.delta; matches = k > j && k <= i ? 1 : 0; }
        else matches = lowerBound(b, i + this.delta + 1) - lowerBound(b, j + 1 + this.delta);
        if (matches < i - j) return false;
        if (c.every.whole && !d.unbound.some((n) => vars.has(n))) {
          // Every step is in the bucket, and the bucket is exactly the events the predicate matches.
          for (const k of i - j === 1 ? [i] : [j + 1, i]) {
            this.candidate(k, d.pred);
            if (this.match(k, vars, d.pred) === null) disagree('a bucket names an event its predicate does not match');
          }
          return true;
        }
      }
    }
    for (let k = j + 1; k <= i; k++) if (!this.truth(k, vars, c.left)) return false;
    return true;
  }

  /**
   * `Monitor.rows`, as a visit: `visit` is called with every satisfying row
   * (a row may be visited more than once) until it returns true, and the
   * result says whether it did. Rows are never changed after they are made.
   */
  private each(i: number, vars: Row, c: PNode, visit: (row: Row) => boolean): boolean {
    this.steps.tick();
    switch (c.c) {
      case 'pred': {
        const b = this.match(i, vars, c);
        if (b === null) return false;
        // A row collected costs more than the node that yields it (budget.ts), in both evaluators alike.
        this.budget.charge(ROW_STEPS);
        return visit(b);
      }
      case 'and':
        return this.each(i, vars, c.l, (l) => this.each(i, merged(vars, l), c.r, (r) => {
          for (const [k, v] of r) { const had = l.get(k); if (had !== undefined && !equals(had, v, this.budget)) return false; }
          return visit(merged(l, r));
        }));
      case 'formerly': return this.formerly(i, vars, c, (j) => this.each(j, vars, c.body, visit));
      case 'previous': return i > this.start && this.inWindow(i, i - 1, c.w) && this.each(i - 1, vars, c.body, visit);
      case 'since': {
        // Newest anchor first: a later anchor has fewer steps to get through, so for one set of
        // bindings only the newest anchor can matter.
        const seen = new Set<string>();
        let stop = false, settled = false;
        const anchor = (j: number): boolean => {
          stop = this.each(j, vars, c.right, (a) => {
            const key = rowKey(a, this.budget);
            if (seen.has(key)) return false;
            seen.add(key);
            // With nothing bound by any anchor, every older anchor is the same question over more steps.
            if (c.ground && a.size === 0) settled = true;
            return this.through(j, i, merged(vars, a), c) && visit(a);
          });
          return stop || settled;
        };
        if (c.anchors) {
          const b = this.probe(c.anchors, vars);
          if (b === NONE) return false;
          if (b !== WALK) { this.candidates(b, i, c.w, c.anchors.pred, anchor); return stop; }
        }
        const lo = this.reach(i, c.w);
        for (let j = i; j >= lo; j--) if (this.within(i, j, c.w) && anchor(j)) break;
        return stop;
      }
      case 'tp': {
        const now = this.now(i), b = vars.get(c.v);
        return !(b !== undefined && !equals(b, now, this.budget)) && visit(new Map([[c.v, now]]));
      }
      case 'exists': {
        // Rows that differ only in the binder are one row outside it, and what comes after is asked once
        // for it: the rescanning evaluator removes such duplicates here too.
        const seen = new Set<string>();
        return this.each(i, this.without(vars, [c.v]), c.body, (r) => {
          let o = r;
          if (r.has(c.v)) { o = new Map(r); o.delete(c.v); }
          const key = rowKey(o, this.budget);
          if (seen.has(key)) return false;
          seen.add(key);
          return visit(o);
        });
      }
      case 'cmp': {
        if (c.op === '==') {
          const free = (t: PTerm) => (t.t === 'var' && !vars.has(t.name) ? t.name : null);
          const l = free(c.l), r = free(c.r);
          if ((l === null) !== (r === null)) {
            const v = this.resolve(i, vars, l !== null ? c.r : c.l);
            if (v !== undefined) return visit(new Map([[(l ?? r)!, v]]));
          }
        }
        return this.truth(i, vars, c) && visit(EMPTY);
      }
      case 'not': return this.truth(i, vars, c) && visit(EMPTY);
    }
  }
}
