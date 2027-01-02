/**
 * Past-time evaluation over an event history, following the semantics of
 * Dogwood's reference interpreter. Naive by design (rescans the window);
 * clarity and fidelity first.
 */
import type { Cond, Term, Binder } from './ast.ts';
import { EngineLimitError } from './errors.ts';
import { DogwoodError } from './lexer.ts';
import type { Event } from './trace.ts';
import { equals, long, uid, type Value } from './values.ts';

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
    const e = ev[root];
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

const DEFAULT_BUDGET = 5_000_000;

export class Monitor {
  private steps = 0;
  private history: readonly Event[];
  private budget: number;
  /** Index of the oldest event that may be read: a store can hand over an array whose prefix is already evicted. */
  private start: number;
  constructor(history: readonly Event[], budget = DEFAULT_BUDGET, start = 0) { this.history = history; this.budget = budget; this.start = start; }

  /** Nested windows are polynomial in history length, so work is bounded and overrun is an error (deny). */
  private tick() { if (++this.steps > this.budget) throw new EngineLimitError('step-budget', 'temporal evaluation budget exceeded'); }

  private inWindow(i: number, j: number, seconds: number): boolean {
    const d = this.history[i]!.ts - this.history[j]!.ts;
    return d >= 0 && d <= seconds;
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
        else if (!equals(bound, actual)) return null;
        continue;
      }
      const want = this.resolve(i, env, a.value);
      if (want === undefined || !equals(want, actual)) return null;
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
    const inner = new Map(env);
    for (const b of binders) inner.delete(b.name);
    const rows = this.rows(i, inner, body).map((r) => {
      const out: Row = new Map();
      for (const b of binders) { const v = r.get(b.name); if (v !== undefined) out.set(b.name, v); }
      return out;
    });
    return dedup(rows);
  }

  private compare(i: number, env: Env, c: Extract<Cond, { c: 'cmp' }>): boolean {
    const l = this.resolve(i, env, c.l), r = this.resolve(i, env, c.r);
    if (l === undefined || r === undefined) return false;
    if (c.op === '==') return equals(l, r);
    if (c.op === '!=') return !equals(l, r);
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
        return b !== null && this.holds(i, new Map([...env, ...b]), c.r);
      }
      case 'not': return !this.holds(i, env, c.e);
      case 'formerly': {
        const w = seconds(c.w);
        // `continue` rather than `break`: never let one odd timestamp hide older events.
        for (let j = i; j >= this.start; j--) if (this.inWindow(i, j, w) && this.holds(j, env, c.body)) return true;
        return false;
      }
      case 'previous': return i > this.start && this.inWindow(i, i - 1, seconds(c.w)) && this.holds(i - 1, env, c.body);
      case 'since': return this.rows(i, env, c).length > 0;
      case 'pred': return this.match(i, env, c) !== null;
      case 'cmp': return this.compare(i, env, c);
      case 'exists': {
        const inner = new Map(env);
        inner.delete(c.v.name);
        return this.rows(i, inner, c.body).length > 0;
      }
      case 'tp': {
        const b = env.get(c.v.name);
        return b === undefined || equals(b, long(BigInt(i - this.start)));
      }
      default: throw new DogwoodError('unexpanded macro reached the evaluator');
    }
  }

  /** The satisfying variable bindings of `c` at timepoint `i`. */
  private rows(i: number, env: Env, c: Cond): Row[] {
    this.tick();
    const witness = () => (this.holds(i, env, c) ? [new Map()] : []);
    switch (c.c) {
      case 'pred': { const b = this.match(i, env, c); return b ? [b] : []; }
      case 'and': {
        const out: Row[] = [];
        for (const l of this.rows(i, env, c.l)) {
          for (const r of this.rows(i, new Map([...env, ...l]), c.r)) {
            if ([...r].every(([k, v]) => !l.has(k) || equals(l.get(k)!, v))) out.push(new Map([...l, ...r]));
          }
        }
        return out;
      }
      case 'formerly': {
        const w = seconds(c.w), out: Row[] = [];
        for (let j = this.start; j <= i; j++) if (this.inWindow(i, j, w)) for (const r of this.rows(j, env, c.body)) out.push(r);
        return out;
      }
      case 'previous': return i > this.start && this.inWindow(i, i - 1, seconds(c.w)) ? this.rows(i - 1, env, c.body) : [];
      case 'since': {
        const w = seconds(c.w), out: Row[] = [];
        for (let j = this.start; j <= i; j++) {
          if (!this.inWindow(i, j, w)) continue;
          for (const anchor of this.rows(j, env, c.right)) {
            const e = new Map([...env, ...anchor]);
            let ok = true;
            for (let k = j + 1; k <= i && ok; k++) ok = this.holds(k, e, c.left);
            if (ok) out.push(anchor);
          }
        }
        return dedup(out);
      }
      case 'tp': {
        const now = long(BigInt(i - this.start)), b = env.get(c.v.name);
        return b !== undefined && !equals(b, now) ? [] : [new Map([[c.v.name, now]])];
      }
      case 'exists': {
        const inner = new Map(env);
        inner.delete(c.v.name);
        return dedup(this.rows(i, inner, c.body).map((r) => { const o = new Map(r); o.delete(c.v.name); return o; }));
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
  if ('param' in w) throw new DogwoodError('unexpanded window parameter');
  return w.seconds;
}

function valueKey(v: Value): string {
  if (typeof v !== 'object') return JSON.stringify(v);
  switch (v.k) {
    case 'entity': return `e${v.type}::${JSON.stringify(v.id)}`;
    case 'set': return `[${[...new Set(v.items.map(valueKey))].sort().join(',')}]`;
    case 'record': return `{${[...v.fields].map(([k, x]) => `${JSON.stringify(k)}:${valueKey(x)}`).sort().join(',')}}`;
    case 'ip': return `i${v.bits}:${v.v}/${v.prefix}`;
    default: return `${v.k}${v.v}`;
  }
}
function dedup(rows: Row[]): Row[] {
  const seen = new Map<string, Row>();
  for (const r of rows) seen.set([...r].map(([k, v]) => `${k}=${valueKey(v)}`).sort().join(';'), r);
  return [...seen.values()];
}
