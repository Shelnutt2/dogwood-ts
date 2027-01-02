/**
 * Past-time evaluation over an event history, following the semantics of
 * Dogwood's reference interpreter. Naive by design (rescans the window);
 * clarity and fidelity first.
 */
import type { Cond, Term, Binder } from './ast.ts';
import { Budget, ROW_STEPS } from './budget.ts';
import { DogwoodError } from './lexer.ts';
import type { Event } from './trace.ts';
import { equals, long, uid, valueKey, type Value } from './values.ts';
import { hasOwn, own } from './own.ts';
import { TextMap } from './text-map.ts';

export { valueKey };

export type Env = Map<string, Value>;
type Row = Env;

export const contextKey = (path: string[]) => ['context', ...path.map(escape)].join('.');
export const scopeKey = (root: string, path: string[]) => '@' + [root, ...path.map(escape)].join('.');
const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/\./g, '\\.');

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const clamp = (n: bigint) => (n > I64_MAX ? I64_MAX : n < I64_MIN ? I64_MIN : n);

export function requestEnv(ev: Event): Env {
  const env: Env = new Map();
  const seed = (key: string, v: Value) => {
    if (typeof v === 'object' && v.k === 'record') for (const [k, x] of v.fields) seed(`${key}.${escape(k)}`, x);
    env.set(key, v);
  };
  for (const [k, v] of ev.context) seed(contextKey([k]), v);
  for (const root of ['principal', 'resource'] as const) {
    const e = own(ev, root);
    if (!e) continue;
    env.set(scopeKey(root, []), { k: 'entity', type: e.type, id: e.id });
    for (const [k, v] of ev.entities.get(uid(e))?.attrs ?? []) seed(scopeKey(root, [k]), v);
  }
  return env;
}

export function field(ev: Event, path: string[]): Value | undefined {
  let v = ev.logged.get(path[0]!);
  for (const p of path.slice(1)) v = typeof v === 'object' && v.k === 'record' ? v.fields.get(p) : undefined;
  return v;
}

/** Bindings copied for one step: an environment larger than this costs more steps to extend. */
const ENV_PER_STEP = 8;

export class Monitor {
  /** The decision's step budget. Everything this evaluator does is charged to it (see budget.ts). */
  readonly budget: Budget;
  private history: readonly Event[];
  /** Index of the oldest event that may be read: a store can hand over an array whose prefix is already evicted. */
  private start: number;
  /** Whether no event is earlier than the one before it; found out (and charged) on first use when not given. */
  private sorted: boolean | undefined;
  /** Index of the newest event that may be read. */
  private last: number;

  /**
   * `sorted`, when given, says whether timestamps never go backwards from
   * `start` to `last`. Pass it only from something that knows (the key's
   * index). `last` is the newest event that is read: the array may go on
   * past it (a window shared by decisions that wait).
   */
  constructor(history: readonly Event[], budget: number | Budget | undefined = undefined, start = 0, sorted?: boolean, last = history.length - 1) {
    this.history = history;
    this.budget = budget instanceof Budget ? budget : new Budget(budget);
    this.start = start;
    this.sorted = sorted;
    this.last = last;
  }

  /** One step. Nested windows are polynomial in history length, so work is bounded and overrun is an error (deny). */
  tick() { this.budget.charge(1); }

  private inWindow(i: number, j: number, seconds: number): boolean {
    const d = this.history[i]!.ts - this.history[j]!.ts;
    return d >= 0 && d <= seconds;
  }

  /** Whether timestamps never go backwards. Finding out reads every event once, a step each. */
  private ordered(): boolean {
    if (this.sorted === undefined) {
      const h = this.history;
      this.budget.charge(this.last + 1 - this.start);
      let ok = true;
      for (let k = this.start + 1; k <= this.last && ok; k++) ok = h[k]!.ts >= h[k - 1]!.ts;
      this.sorted = ok;
    }
    return this.sorted;
  }

  /**
   * The oldest timepoint a window of `w` seconds back from `i` can hold.
   * With timestamps in order that is found by bisection and every timepoint
   * from there to `i` is in the window; otherwise it is the start of history,
   * and each timepoint is tested (`within`).
   */
  private reach(i: number, w: number): number {
    if (!this.ordered()) return this.start;
    let lo = this.start, hi = i;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.history[i]!.ts - this.history[mid]!.ts <= w) hi = mid; else lo = mid + 1;
    }
    return lo;
  }

  /** Whether `j`, at or after `reach(i, w)`, is in the window. Looking at an event that is not costs a step. */
  private within(i: number, j: number, w: number): boolean {
    if (this.sorted || this.inWindow(i, j, w)) return true;
    this.tick();
    return false;
  }

  /** `env` with `more` bound as well. Copying a large environment costs steps. */
  private extended(env: Env, more: Env): Env {
    if (env.size > ENV_PER_STEP) this.budget.charge(Math.floor(env.size / ENV_PER_STEP));
    return new Map([...env, ...more]);
  }
  /** A copy of `env` to unbind names in. */
  private copied(env: Env): Env {
    if (env.size > ENV_PER_STEP) this.budget.charge(Math.floor(env.size / ENV_PER_STEP));
    return new Map(env);
  }

  private match(i: number, env: Env, p: Extract<Cond, { c: 'pred' }>): Env | null {
    const ev = this.history[i]!;
    if (ev.action !== p.action || ev.kind !== p.kind || ev.ns !== p.ns) return null;
    const out: Env = new Map();
    for (const a of p.args) {
      const actual = field(ev, a.path);
      if (actual === undefined) return null;
      if (a.value.t === 'wild') continue;
      if (a.value.t === 'var') {
        const bound = env.get(a.value.name) ?? out.get(a.value.name);
        if (bound === undefined) out.set(a.value.name, actual);
        else if (!equals(bound, actual, this.budget)) return null;
        continue;
      }
      const want = this.resolve(i, env, a.value);
      if (want === undefined || !equals(want, actual, this.budget)) return null;
    }
    return out;
  }

  private resolve(i: number, env: Env, t: Term): Value | undefined {
    switch (t.t) {
      case 'lit': return t.v;
      case 'var': return env.get(t.name);
      case 'context': return env.get(contextKey(t.path));
      case 'scope': return env.get(scopeKey(t.root, t.path));
      case 'wild': return undefined;
      case 'array': {
        const items = t.items.map((x) => this.resolve(i, env, x));
        return items.every((x) => x !== undefined) ? { k: 'set', items: items as Value[] } : undefined;
      }
      case 'arith': {
        const l = this.resolve(i, env, t.l), r = this.resolve(i, env, t.r);
        if (typeof l !== 'object' || typeof r !== 'object' || l.k !== 'long' || r.k !== 'long') return undefined;
        return long(clamp(t.op === '+' ? l.v + r.v : t.op === '-' ? l.v - r.v : l.v * r.v));
      }
      case 'count': return long(BigInt(this.domain(i, env, t.for, t.body).length));
      case 'sum': {
        let total = 0n;
        for (const row of this.domain(i, env, t.for, t.body)) {
          const v = row.get(t.v.name);
          if (typeof v === 'object' && v.k === 'long') total += v.v;
        }
        return long(clamp(total));
      }
      default: throw new DogwoodError('unexpanded macro term reached the evaluator');
    }
  }

  /** Rows of `body`, projected onto the `for` variables and deduplicated. */
  private domain(i: number, env: Env, binders: Binder[], body: Cond): Row[] {
    const inner = this.copied(env);
    for (const b of binders) inner.delete(b.name);
    const rows = this.rows(i, inner, body).map((r) => {
      const out: Row = new Map();
      for (const b of binders) { const v = r.get(b.name); if (v !== undefined) out.set(b.name, v); }
      return out;
    });
    return dedup(rows, this.budget);
  }

  private compare(i: number, env: Env, c: Extract<Cond, { c: 'cmp' }>): boolean {
    const l = this.resolve(i, env, c.l), r = this.resolve(i, env, c.r);
    if (l === undefined || r === undefined) return false;
    if (c.op === '==') return equals(l, r, this.budget);
    if (c.op === '!=') return !equals(l, r, this.budget);
    if (typeof l !== 'object' || typeof r !== 'object' || l.k !== r.k || (l.k !== 'long' && l.k !== 'decimal')) return false;
    const a = l.v, b = (r as { v: bigint }).v;
    return c.op === '<' ? a < b : c.op === '<=' ? a <= b : c.op === '>' ? a > b : a >= b;
  }

  holds(i: number, env: Env, c: Cond): boolean {
    this.tick();
    switch (c.c) {
      case 'and': {
        if (c.l.c !== 'pred') return this.holds(i, env, c.l) && this.holds(i, env, c.r);
        const b = this.match(i, env, c.l);
        return b !== null && this.holds(i, b.size ? this.extended(env, b) : env, c.r);
      }
      case 'not': return !this.holds(i, env, c.e);
      case 'formerly': {
        const w = seconds(c.w), lo = this.reach(i, w);
        // Out of order, one odd timestamp must never hide older events: every one is looked at.
        for (let j = i; j >= lo; j--) if (this.within(i, j, w) && this.holds(j, env, c.body)) return true;
        return false;
      }
      case 'previous': return i > this.start && this.inWindow(i, i - 1, seconds(c.w)) && this.holds(i - 1, env, c.body);
      case 'since': return this.rows(i, env, c).length > 0;
      case 'pred': return this.match(i, env, c) !== null;
      case 'cmp': return this.compare(i, env, c);
      case 'exists': {
        const inner = this.copied(env);
        inner.delete(c.v.name);
        return this.rows(i, inner, c.body).length > 0;
      }
      case 'tp': {
        const b = env.get(c.v.name);
        return b === undefined || equals(b, long(BigInt(i - this.start)), this.budget);
      }
      default: throw new DogwoodError('unexpanded macro reached the evaluator');
    }
  }

  /** The satisfying variable bindings of `c` at timepoint `i`. */
  private rows(i: number, env: Env, c: Cond): Row[] {
    this.tick();
    const witness = () => (this.holds(i, env, c) ? [new Map()] : []);
    switch (c.c) {
      case 'pred': {
        const b = this.match(i, env, c);
        if (!b) return [];
        this.budget.charge(ROW_STEPS);
        return [b];
      }
      case 'and': {
        const out: Row[] = [];
        for (const l of this.rows(i, env, c.l)) {
          for (const r of this.rows(i, l.size ? this.extended(env, l) : env, c.r)) {
            if ([...r].every(([k, v]) => !l.has(k) || equals(l.get(k)!, v, this.budget))) out.push(new Map([...l, ...r]));
          }
        }
        return out;
      }
      case 'formerly': {
        const w = seconds(c.w), out: Row[] = [];
        for (let j = this.reach(i, w); j <= i; j++) if (this.within(i, j, w)) for (const r of this.rows(j, env, c.body)) out.push(r);
        return out;
      }
      case 'previous': return i > this.start && this.inWindow(i, i - 1, seconds(c.w)) ? this.rows(i - 1, env, c.body) : [];
      case 'since': {
        const w = seconds(c.w), out: Row[] = [];
        for (let j = this.reach(i, w); j <= i; j++) {
          if (!this.within(i, j, w)) continue;
          for (const anchor of this.rows(j, env, c.right)) {
            const e = anchor.size ? this.extended(env, anchor) : env;
            let ok = true;
            for (let k = j + 1; k <= i && ok; k++) ok = this.holds(k, e, c.left);
            if (ok) out.push(anchor);
          }
        }
        return dedup(out, this.budget);
      }
      case 'tp': {
        const now = long(BigInt(i - this.start)), b = env.get(c.v.name);
        return b !== undefined && !equals(b, now, this.budget) ? [] : [new Map([[c.v.name, now]])];
      }
      case 'exists': {
        const inner = this.copied(env);
        inner.delete(c.v.name);
        return dedup(this.rows(i, inner, c.body).map((r) => { const o = new Map(r); o.delete(c.v.name); return o; }), this.budget);
      }
      case 'cmp': {
        if (c.op !== '==') return witness();
        const free = (t: Term) => (t.t === 'var' && !env.has(t.name) ? t.name : null);
        const l = free(c.l), r = free(c.r);
        if ((l === null) === (r === null)) return witness();
        const v = this.resolve(i, env, l !== null ? c.r : c.l);
        return v === undefined ? witness() : [new Map([[(l ?? r)!, v]])];
      }
      default: return witness();
    }
  }
}

function seconds(w: { seconds: number } | { param: string }): number {
  if (hasOwn(w, 'param')) throw new DogwoodError('unexpanded window parameter');
  return w.seconds;
}

function dedup(rows: Row[], budget: Budget): Row[] {
  const seen = new TextMap<number>(), out: Row[] = [];
  for (const r of rows) {
    const key = r.size === 0 ? '' : [...r].map(([k, v]) => `${k}=${valueKey(v, budget)}`).sort().join(';');
    let at = seen.get(key);
    if (at === undefined) seen.set(key, at = out.length);
    out[at] = r;
  }
  return out;
}
