/**
 * Generated policy sets and traces for the incremental-evaluation
 * differential: every decision is reached by the incremental evaluator and by
 * the rescanning one, and compared (lib.ts has the rule).
 *
 * Everything comes from a seeded PRNG, so a failure is reproduced by its seed
 * and configuration number. The generator leans on where the two evaluators
 * could part: window edges (timestamp steps are the window lengths), equal
 * timestamps, thresholds at exactly the count, several partition keys with
 * interleaved events, `max_horizon` eviction, `historyLimit` refusals,
 * timestamps going backwards (with `monotonicTime` off), events that do not
 * conform, Cedar errors next to temporal conditions, small step budgets, and
 * condition shapes validation would refuse (loaded through the test-only
 * no-validation path, because the evaluators must agree on anything that
 * parses).
 */
import { Engine, type Event, type Options, type Value } from '../../src/index.ts';
import { BUDGET_MESSAGE } from '../../src/budget.ts';
import { BOTH_WAYS, compare, loader, newPlanTally, planLine, steps, tallyPlans } from './lib.ts';

// ---------------------------------------------------------------- randomness

/** mulberry32: small, fast, and good enough to drive a generator. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
class Rand {
  private next: () => number;
  constructor(seed: number) { this.next = prng(seed); }
  int(lo: number, hi: number): number { return lo + Math.floor(this.next() * (hi - lo + 1)); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(xs: readonly T[]): T { return xs[Math.floor(this.next() * xs.length)]!; }
  weighted<T>(xs: readonly (readonly [number, T])[]): T {
    let n = this.next() * xs.reduce((s, x) => s + x[0], 0);
    for (const [w, x] of xs) { n -= w; if (n < 0) return x; }
    return xs[xs.length - 1]![1];
  }
}

// ---------------------------------------------------------------- the world

const SCHEMA = `
namespace G {
  entity Team;
  entity User in [Team] { dept?: String, level?: Long };
  entity Box;
  type Meta = { region: String, n?: Long };
  type In = { doc: String, user: String, amount: Long, tag?: String, who?: User, price?: decimal, meta?: Meta, tags?: Set<String> };
  type Out = { ok: Bool, size?: Long };
  action "all";
  action "Read" in [Action::"all"] appliesTo { principal: [User], resource: [Box], context: { input: In, output?: Out } };
  action "Write" in [Action::"all"] appliesTo { principal: [User], resource: [Box], context: { input: In, output?: Out } };
  action "Pay" appliesTo { principal: [User], resource: [Box], context: { input: In, output?: Out } };
  action "Login" appliesTo { principal: [User], resource: [Box], context: { input: In, output?: Out } };
}`;
const ACTIONS = ['Read', 'Write', 'Pay', 'Login'] as const;
const KINDS = ['request', 'response', 'error'] as const;
const USERS = ['u1', 'u2', 'u3'];
const DOCS = ['d1', 'd2', 'd3'];
const TAGS = ['a', 'b'];
const DEPTS = ['eng', 'ops'];
const AMOUNTS = ['0', '1', '1', '2', '2', '5', '10', '100', '-3'];
const EXTREME = ['9223372036854775807', '-9223372036854775808', '9223372036854775806'];
const WINDOWS: [string, number][] = [['1 s', 1], ['2 s', 2], ['3 s', 3], ['5 s', 5], ['10 s', 10], ['1 m', 60], ['1 h', 3600]];

const fields = (pins: string, extra = '') => `...inputs(A), ${pins} callerResource: resourceType(A), requestId: String, ${extra}`;
const eventSchemas: { name: string; text: string; who?: true; dept?: true }[] = [
  { name: 'pinned on the principal', text: `
decision event <A>::request { ${fields('pin callerPrincipal: principalType(A) = principal,')} }
event <A>::response { ...outputs(A), ${fields('pin callerPrincipal: principalType(A) = principal,')} }
event <A>::error { ${fields('pin callerPrincipal: principalType(A) = principal,')} }` },
  { name: 'no pins', text: `
decision event <A>::request { ${fields('callerPrincipal: principalType(A),')} }
event <A>::response { ...outputs(A), ${fields('callerPrincipal: principalType(A),')} }
event <A>::error { ${fields('callerPrincipal: principalType(A),')} }` },
  { name: 'pinned on a context attribute', who: true, text: `
decision event <A>::request { ${fields('callerPrincipal: principalType(A), pin who: String = context.input.user,')} }
event <A>::response { ...outputs(A), ${fields('callerPrincipal: principalType(A), pin who: String = context.input.user,')} }
event <A>::error { ${fields('callerPrincipal: principalType(A), pin who: String = context.input.user,')} }` },
  { name: 'pinned on requests only', text: `
decision event <A>::request { ${fields('pin callerPrincipal: principalType(A) = principal,')} }
event <A>::response { ...outputs(A), ${fields('callerPrincipal: principalType(A),')} }
event <A>::error { ${fields('callerPrincipal: principalType(A),')} }` },
  { name: 'pinned on an attribute of the principal', dept: true, text: `
decision event <A>::request { ${fields('callerPrincipal: principalType(A), pin dept: String = principal.dept,')} }
event <A>::response { ...outputs(A), ${fields('callerPrincipal: principalType(A), pin dept: String = principal.dept,')} }
event <A>::error { ${fields('callerPrincipal: principalType(A), pin dept: String = principal.dept,')} }` },
];

// ---------------------------------------------------------------- conditions

/** Longer than the longest string events are bucketed by. */
const LONG_DOC = 'long-document-name-'.repeat(20);
type Ty = 'String' | 'Long' | 'User' | 'decimal' | 'Bool';
interface Field { path: string; ty: Ty; pool: readonly string[]; optional?: true; responseOnly?: true; context?: string }
const str = (s: string) => `"${s}"`;
const FIELDS: Field[] = [
  { path: 'input.doc', ty: 'String', pool: DOCS.map(str), context: 'context.input.doc' },
  { path: 'input.user', ty: 'String', pool: USERS.map(str), context: 'context.input.user' },
  { path: 'input.amount', ty: 'Long', pool: AMOUNTS, context: 'context.input.amount' },
  { path: 'input.tag', ty: 'String', pool: TAGS.map(str), optional: true, context: 'context.input.tag' },
  { path: 'input.who', ty: 'User', pool: USERS.map((u) => `G::User::"${u}"`), optional: true, context: 'context.input.who' },
  { path: 'input.price', ty: 'decimal', pool: ['decimal("1.5")', 'decimal("10.25")', 'decimal("9.5")'], optional: true, context: 'context.input.price' },
  { path: 'input.meta.region', ty: 'String', pool: ['"eu"', '"us"'], optional: true, context: 'context.input.meta.region' },
  { path: 'callerPrincipal', ty: 'User', pool: USERS.map((u) => `G::User::"${u}"`) },
  { path: 'requestId', ty: 'String', pool: ['"r1"', '"r2"'] },
  { path: 'output.ok', ty: 'Bool', pool: ['true', 'false'], responseOnly: true },
  { path: 'output.size', ty: 'Long', pool: AMOUNTS, optional: true, responseOnly: true },
];

/**
 * What one configuration draws from. A narrow world (one action, one user,
 * one document) makes predicates match most events, which is what exercises
 * counts, sums and `since` over long runs; a wide one exercises misses.
 */
interface World { actions: readonly string[]; users: readonly string[]; docs: readonly string[]; kinds: readonly (readonly [number, string])[]; amounts: readonly string[] }
function world(r: Rand): World {
  const some = <T>(xs: readonly T[]): T[] => { const n = r.weighted([[4, 1], [3, 2], [3, xs.length]] as const); const start = r.int(0, xs.length - 1); return Array.from({ length: Math.min(n, xs.length) }, (_, i) => xs[(start + i) % xs.length]!); };
  return {
    actions: some(ACTIONS), users: some(USERS), docs: some(DOCS),
    kinds: r.weighted([[3, [[1, 'request']]], [3, [[6, 'request'], [3, 'response']]], [4, [[6, 'request'], [3, 'response'], [1, 'error']]]] as const),
    amounts: r.chance(0.3) ? ['1', '2'] : AMOUNTS,
  };
}

class Conditions {
  private r: Rand;
  private w: World;
  private fresh = 0;
  /** Variables in scope, by type. */
  private scope: { name: string; ty: Ty }[] = [];
  /** Longest window the event schema allows (`max_window`), in seconds. */
  private most: number;
  constructor(r: Rand, most: number, w: World) { this.r = r; this.most = most; this.w = w; }

  /** A literal for a field: from this configuration's world where it has one. */
  private literal(f: Field): string {
    if (f.path === 'input.doc') return str(this.r.pick(this.w.docs));
    if (f.path === 'input.user') return str(this.r.pick(this.w.users));
    if (f.path === 'input.amount') return this.r.pick(this.w.amounts);
    if (f.ty === 'User') return `G::User::"${this.r.pick(this.w.users)}"`;
    return this.r.pick(f.pool);
  }
  private action(): string { return this.r.pick(this.w.actions); }
  private kind(): string { return this.r.weighted(this.w.kinds); }

  /** Mostly a window the schema allows; now and then one it does not (which only the no-validation path loads). */
  private window(): string {
    const fits = WINDOWS.filter((w) => w[1] <= this.most);
    return this.r.pick(fits.length && !this.r.chance(0.02) ? fits : WINDOWS)[0];
  }
  private name(prefix = 'v'): string { return `${prefix}${++this.fresh}`; }

  private value(f: Field, bind?: { name: string; ty: Ty }[]): string {
    const r = this.r;
    const inScope = this.scope.filter((v) => v.ty === f.ty);
    return r.weighted<() => string>([
      [4, () => this.literal(f)],
      // Reading an optional attribute unguarded is refused by validation, so it is kept rare.
      [f.context ? (f.optional ? 0.2 : 4) : 0, () => f.context!],
      [f.ty === 'User' ? 3 : 0, () => 'principal'],
      [f.ty === 'String' ? 0.1 : 0, () => 'principal.dept'],
      [inScope.length ? 5 : 0, () => r.pick(inScope).name],
      [bind ? 3 : 0, () => { const v = { name: this.name(), ty: f.ty }; bind!.push(v); return v.name; }],
      [1, () => '_'],
      // An unbound, undeclared variable: only the no-validation path loads it.
      [0.02, () => this.name('free')],
    ])();
  }

  /** A predicate. Variables it introduces go to `bind` (the caller quantifies them). */
  pred(bind?: { name: string; ty: Ty }[], force?: Field): string {
    const r = this.r;
    const kind = this.kind();
    const usable = FIELDS.filter((f) => !f.responseOnly || kind === 'response');
    const chosen = new Set<Field>(force ? [force] : []);
    const n = r.weighted([[2, 0], [5, 1], [4, 2], [1, 3]] as const);
    while (chosen.size < n) chosen.add(r.pick(usable));
    const args = [...chosen].map((f) => `${f.path}: ${f === force && bind ? bind[bind.length - 1]!.name : this.value(f, bind)}`);
    // The same variable twice in one predicate, now and then.
    if (bind?.length && r.chance(0.05)) { const f = r.pick(usable.filter((x) => x.ty === bind[0]!.ty && !chosen.has(x)).concat(usable[0]!)); args.push(`${f.path}: ${bind[0]!.name}`); }
    return `G::Action::"${this.action()}"::${kind}{ ${args.join(', ')} }`;
  }

  private quantified(build: (bind: { name: string; ty: Ty }[]) => string): string {
    const bind: { name: string; ty: Ty }[] = [];
    const saved = this.scope.length;
    const body = build(bind);
    this.scope.length = saved;
    // Now and then a binder is left off (an unbound variable), for the no-validation path.
    const keep = bind.filter(() => !this.r.chance(0.01));
    return keep.reduceRight((inner, v) => `exists (${v.name}: ${v.ty === 'User' ? 'G::User' : v.ty}). (${inner})`, body);
  }

  private threshold(): string { return this.r.pick(['0', '1', '1', '2', '2', '3', '5']); }
  private cmpOp(): string { return this.r.pick(['==', '!=', '<', '<=', '>', '>=']); }

  /** `count`/`sum` aggregates, as the macros write them and otherwise. */
  private aggregate(): string {
    const r = this.r;
    const amount = FIELDS.find((f) => f.path === (r.chance(0.8) ? 'input.amount' : 'output.size'))!;
    return r.weighted<() => string>([
      [5, () => `count_within(${this.window()}, ${this.pred()})`],
      [4, () => { const a = this.name('a'); return `sum_within(${a}, ${this.window()}, ${this.pred([{ name: a, ty: 'Long' }], amount)})`; }],
      [2, () => { const k = this.name('k'); const f = r.pick(FIELDS.filter((x) => x.ty === 'String')); return `count_distinct_within(${k}, ${this.window()}, ${this.pred([{ name: k, ty: 'String' }], f)})`; }],
      [2, () => { const t = this.name('t'); return `(count for (${t}: Timepoint). where (formerly within ${this.window()} (${this.pred()} && tp(${t}))))`; }],
      [1, () => { const t = this.name('t'); return `(count for (${t}: Timepoint). where (formerly within ${this.window()} (tp(${t}) && ${this.pred()})))`; }],
      [1, () => { const t = this.name('t'), a = this.name('a'); return `(sum ${a} for (${a}: Long), (${t}: Timepoint). where (formerly within ${this.window()} (${this.pred([{ name: a, ty: 'Long' }], amount)} && tp(${t}))))`; }],
      // Not the shapes the index answers: distinct values, an extra filter, a `since` inside, no timepoint.
      [1, () => { const a = this.name('a'); return `(count for (${a}: Long). where (formerly within ${this.window()} ${this.pred([{ name: a, ty: 'Long' }], amount)}))`; }],
      [1, () => { const t = this.name('t'), a = this.name('a'); return `(sum ${a} for (${a}: Long), (${t}: Timepoint). where (formerly within ${this.window()} (${this.pred([{ name: a, ty: 'Long' }], amount)} && ${a} > ${this.threshold()} && tp(${t}))))`; }],
      [1, () => { const t = this.name('t'); return `(count for (${t}: Timepoint). where ((${this.pred()} since within ${this.window()} ${this.pred()}) && tp(${t})))`; }],
      [0.5, () => { const a = this.name('a'); return `(sum ${a} for (${a}: Long). where (formerly within ${this.window()} ${this.pred([{ name: a, ty: 'Long' }], amount)}))`; }],
    ])();
  }

  private aggregateTest(): string {
    const r = this.r;
    return r.weighted<() => string>([
      [5, () => { const n = this.name('n'); return `bind(${n}, ${this.aggregate()}, ${n} ${this.cmpOp()} ${r.chance(0.2) ? r.pick(['10', '100', '-1']) : this.threshold()})`; }],
      [3, () => `${this.aggregate()} ${this.cmpOp()} ${this.threshold()}`],
      [1, () => `${this.aggregate()} ${this.cmpOp()} ${this.aggregate()}`],
      [1, () => `(${this.aggregate()} ${r.pick(['+', '-', '*'])} ${this.aggregate()}) ${this.cmpOp()} ${r.pick(['0', '1', '5', 'context.input.amount'])}`],
      [1, () => `${this.aggregate()} ${this.cmpOp()} context.input.amount`],
    ])();
  }

  /** A condition. `depth` bounds nesting. */
  cond(depth: number): string {
    const r = this.r;
    const deeper = depth < 3;
    const inner = () => (deeper ? this.cond(depth + 1) : this.pred());
    return r.weighted<() => string>([
      [14, () => `formerly within ${this.window()} ${this.pred()}`],
      [6, () => `!formerly within ${this.window()} ${this.pred()}`],
      [7, () => `!${this.pred()} since within ${this.window()} ${this.pred()}`],
      [4, () => `${this.pred()} since within ${this.window()} ${this.pred()}`],
      [2, () => `(${this.pred()} && ${this.pred()}) since within ${this.window()} ${this.pred()}`],
      [2, () => `!(${inner()}) since within ${this.window()} (${inner()})`],
      [3, () => `previous within ${this.window()} ${this.pred()}`],
      [10, () => this.aggregateTest()],
      // Correlation through a variable: the anchor binds, the other side uses.
      [6, () => this.quantified((bind) => {
        const f = r.pick(FIELDS.filter((x) => !x.responseOnly));
        bind.push({ name: this.name(), ty: f.ty });
        const first = `formerly within ${this.window()} ${this.pred(bind, f)}`;
        this.scope.push(...bind);
        const g = r.pick(FIELDS.filter((x) => x.ty === f.ty && !x.responseOnly));
        const v = bind[0]!.name;
        return `${first} && ${r.weighted<() => string>([
          [4, () => `formerly within ${this.window()} G::Action::"${this.action()}"::request{ ${g.path}: ${v} }`],
          [2, () => `${v} != ${g.context ?? this.literal(g)}`],
          [2, () => `!formerly within ${this.window()} G::Action::"${this.action()}"::request{ ${g.path}: ${v} }`],
          [f.ty === 'Long' ? 3 : 0, () => `${v} ${this.cmpOp()} ${this.threshold()}`],
          [f.ty === 'decimal' ? 3 : 0, () => `${v} ${this.cmpOp()} decimal("9.5")`],
          [2, () => this.cond(depth + 1)],
        ])()}`;
      })],
      [3, () => this.quantified((bind) => {
        const f = r.pick(FIELDS.filter((x) => !x.responseOnly));
        bind.push({ name: this.name(), ty: f.ty });
        const anchor = this.pred(bind, f);
        this.scope.push(...bind);
        return `!G::Action::"${this.action()}"::${this.kind()}{ ${f.path}: ${bind[0]!.name} } since within ${this.window()} ${anchor}`;
      })],
      [2, () => this.quantified((bind) => { const t = this.name('t'); bind.push({ name: t, ty: 'Long' }); const p = `formerly within ${this.window()} (${this.pred()} && tp(${t}))`; return r.chance(0.85) ? p : `${p} && ${t} ${this.cmpOp()} ${this.threshold()}`; }).replace(/: Long\)/, ': Timepoint)')],
      [deeper ? 5 : 0, () => `formerly within ${this.window()} (${this.pred()} && ${this.cond(depth + 1)})`],
      [deeper ? 3 : 0, () => `formerly within ${this.window()} (${this.cond(depth + 1)})`],
      [deeper ? 2 : 0, () => `formerly within ${this.window()} (${this.pred()} && !${this.pred()})`],
      [deeper ? 2 : 0, () => `previous within ${this.window()} (${this.cond(depth + 1)})`],
      [deeper ? 8 : 0, () => `${this.cond(depth + 1)} && ${this.cond(depth + 1)}`],
      [deeper ? 2 : 0, () => `!(${this.cond(depth + 1)})`],
      // What only the current event decides.
      [2, () => this.pred()],
      [1, () => `context.input.amount ${this.cmpOp()} ${this.threshold()}`],
      [1, () => this.quantified((bind) => `${this.pred(bind)} && ${this.pred(bind)}`)],
      // Several anchors, each binding the variable: the newest may fail where an older one holds.
      [4, () => { const v = this.name('v'), f = r.pick(['input.doc', 'input.user']); return `exists (${v}: String). (!G::Action::"${this.action()}"::request{ ${f}: ${v} } since within ${this.window()} G::Action::"${this.action()}"::request{ ${f}: ${v} })`; }],
      [2, () => { const v = this.name('k'); return `(count for (${v}: String). where (!G::Action::"${this.action()}"::request{ input.doc: ${v} } since within ${this.window()} G::Action::"${this.action()}"::${this.kind()}{ input.doc: ${v} })) ${this.cmpOp()} ${r.pick(['0', '1', '2'])}`; }],
      // A binder shadowing another at one timepoint: the inner one must not see the outer binding.
      [3, () => { const x = this.name('x'); return `exists (${x}: String). formerly within ${this.window()} (G::Action::"${this.action()}"::request{ input.doc: ${x} } && exists (${x}: String). formerly within ${this.window()} G::Action::"${this.action()}"::request{ input.user: ${x} })`; }],
      // The same under a negation, where the inner binder is reached with the outer one bound.
      [2, () => { const x = this.name('x'); return `exists (${x}: String). formerly within ${this.window()} (G::Action::"${this.action()}"::request{ input.doc: ${x} } && !(exists (${x}: String). formerly within ${this.window()} G::Action::"${this.action()}"::request{ input.user: ${x} }))`; }],
      // Values events are not bucketed by (a set, a record, a long string): the lookup has to compare.
      [1.5, () => `formerly within ${this.window()} G::Action::"${this.action()}"::request{ input.tags: ${r.pick(['context.input.tags', '["red"]', '["blue", "red"]'])} }`],
      [1, () => `count_within(${this.window()}, G::Action::"${this.action()}"::request{ input.tags: context.input.tags }) ${this.cmpOp()} ${r.pick(['0', '1', '2'])}`],
      [1, () => `formerly within ${this.window()} G::Action::"${this.action()}"::request{ input.meta: context.input.meta }`],
      // A binder shadowing another.
      [1, () => { const x = this.name('x'); return `exists (${x}: String). (formerly within ${this.window()} G::Action::"Read"::request{ input.doc: ${x} } && exists (${x}: String). formerly within ${this.window()} G::Action::"Write"::request{ input.user: ${x} })`; }],
    ])();
  }
}

function policySet(r: Rand, most: number, w: World): string {
  const n = r.weighted([[3, 1], [5, 2], [4, 3], [2, 5], [0.4, 30]] as const);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const c = new Conditions(r, most, w);
    const principal = r.weighted([[6, 'principal'], [1, `principal == G::User::"${r.pick(w.users)}"`], [1, 'principal is G::User'], [1, 'principal in G::Team::"t1"'], [0.5, 'principal is G::User in G::Team::"t1"']] as const);
    const action = r.weighted<string>([
      [5, `action == G::Action::"${r.pick(w.actions)}"`], [3, 'action'], [2, 'action in G::Action::"all"'],
      [2, `action in [G::Action::"${r.pick(w.actions)}", G::Action::"${r.pick(ACTIONS)}"]`],
    ]);
    const resource = r.weighted([[6, 'resource'], [1, 'resource == G::Box::"b1"'], [1, 'resource is G::Box']] as const);
    const clauses: string[] = [];
    const k = r.weighted([[1, 0], [7, 1], [2, 2]] as const);
    for (let j = 0; j < k; j++) {
      const t = `temporal { ${c.cond(0)} }`;
      clauses.push(r.weighted<string>([
        [7, `when ${t}`], [2, `unless ${t}`],
        [1, `when { context.input.amount ${r.pick(['>', '<', '=='])} ${r.pick(['1', '2', '5'])} }`],
        // A Cedar error beside the temporal condition: `tag` is optional, so reading it can fail.
        [0.25, `when { ${t} && context.input.tag == "a" }`],
        [0.25, `when { context.input.tag == "a" || ${t} }`],
        [0.5, `when { ${t} && context.input.amount > 1 }`],
        [0.5, `when { if ${t} then context.input.amount > 1 else ${t.replace(/formerly/, 'previous')} }`],
      ]));
    }
    out.push(`${r.chance(0.65) ? 'permit' : 'forbid'} (${principal}, ${action}, ${resource})\n  ${clauses.join('\n  ')};`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- events

const long = (s: string): Value => ({ k: 'long', v: BigInt(s) });
const user = (id: string): Value => ({ k: 'entity', type: 'G::User', id });
const record = (o: Record<string, Value | undefined>): Value => ({ k: 'record', fields: new Map(Object.entries(o).filter((e): e is [string, Value] => e[1] !== undefined)) });

function event(r: Rand, ts: number, schema: (typeof eventSchemas)[number], n: number, w: World): Event {
  // Mostly this configuration's world; now and then something from outside it.
  const from = <T>(mine: readonly T[], all: readonly T[]): T => r.pick(r.chance(0.93) ? mine : all);
  const who = from(w.users, USERS);
  const kind = r.chance(0.95) ? r.weighted(w.kinds) : r.pick(KINDS);
  const action = from(w.actions, ACTIONS);
  const inputUser = r.chance(0.7) ? who : from(w.users, USERS);
  const input = record({
    doc: r.chance(0.03) ? LONG_DOC : from(w.docs, DOCS), user: inputUser,
    amount: long(r.chance(0.03) ? r.pick(EXTREME) : r.pick(w.amounts)),
    tag: r.chance(0.5) ? r.pick(TAGS) : undefined,
    who: r.chance(0.3) ? user(r.pick(USERS)) : undefined,
    price: r.chance(0.3) ? { k: 'decimal', v: r.pick([15000n, 102500n, 95000n]) } : undefined,
    meta: r.chance(0.3) ? record({ region: r.pick(['eu', 'us']), n: r.chance(0.5) ? long('1') : undefined }) : undefined,
    tags: r.chance(0.4) ? { k: 'set', items: r.chance(0.5) ? [r.pick(TAGS)] : [r.pick(TAGS), r.pick(TAGS)] } : undefined,
  });
  const output = kind === 'response' ? record({ ok: r.chance(0.5), size: r.chance(0.5) ? long(r.pick(AMOUNTS)) : undefined }) : undefined;
  const dept = r.chance(0.85) ? DEPTS[USERS.indexOf(who) % DEPTS.length]! : undefined;
  const logged = new Map<string, Value>([['input', input], ['callerPrincipal', user(who)], ['callerResource', { k: 'entity', type: 'G::Box', id: 'b1' }], ['requestId', `r${n % 3}`]]);
  if (output) logged.set('output', output);
  if (schema.who) logged.set('who', inputUser);
  if (schema.dept && dept !== undefined) logged.set('dept', dept);
  const context = new Map<string, Value>([['input', input]]);
  if (output && r.chance(0.5)) context.set('output', output);
  const entities: Event['entities'] = new Map();
  if (r.chance(0.8)) {
    const attrs = new Map<string, Value>();
    if (dept !== undefined) attrs.set('dept', dept);
    if (r.chance(0.5)) attrs.set('level', long('3'));
    entities.set(`G::User::"${who}"`, { attrs, parents: who === 'u1' || r.chance(0.2) ? [{ type: 'G::Team', id: 't1' }] : [] });
  }
  const ev: Event = { ts, principal: { type: 'G::User', id: who }, resource: { type: 'G::Box', id: r.chance(0.9) ? 'b1' : 'b2' }, ns: 'G::Action', action, kind, logged, context, entities };
  // Now and then, something that does not conform.
  const broken = r.weighted<() => void>([
    [96, () => undefined],
    [0.7, () => { (input as { fields: Map<string, Value> }).fields.delete('doc'); }],
    [0.7, () => { (input as { fields: Map<string, Value> }).fields.set('amount', 'many'); }],
    [0.7, () => { logged.set('callerPrincipal', user('someone-else')); }],
    [0.5, () => { ev.kind = 'retry'; }],
    [0.5, () => { ev.action = 'Delete'; }],
    [0.5, () => { delete ev.principal; }],
    [0.4, () => { logged.delete('requestId'); }],
  ]);
  broken();
  // The logged callerResource mirrors the request's resource, or the event is refused.
  if (ev.resource && r.chance(0.98)) logged.set('callerResource', { k: 'entity', type: ev.resource.type, id: ev.resource.id });
  return ev;
}

// ---------------------------------------------------------------- the run

interface Config { n: number; options: Options; schema: (typeof eventSchemas)[number]; length: number; budget: number | undefined; r: Rand; world: World }
const ROOMY = 400_000;

export function config(seed: number, n: number): Config {
  const r = new Rand(Math.imul(seed, 2654435761) ^ Math.imul(n + 1, 40503));
  const schema = r.weighted(eventSchemas.map((s, i) => [[5, 3, 2, 1, 1][i]!, s] as const));
  const w = world(r);
  const horizon = r.weighted([[6, undefined], [2, '10 s'], [1, '1 m'], [1, '2 h']] as const);
  const most = horizon === undefined ? 86400 : WINDOWS.find((w) => w[0] === horizon)?.[1] ?? 7200;
  // Small budgets make the rescan run out; the smallest make the incremental evaluator run out too.
  const budget = r.weighted([[6, undefined], [0.5, 2], [0.7, 6], [1, 30], [1, 250], [1, 3000]] as const);
  const options: Options = {
    policies: policySet(r, most, w),
    schema: SCHEMA,
    eventSchema: `${horizon ? `max_window = ${horizon}\nmax_horizon = ${horizon}\n` : ''}${schema.text}`,
    experimentalArithmetic: true,
    stepBudget: budget ?? ROOMY,
    ...(r.chance(0.15) ? { onPolicyError: 'skip' as const } : {}),
    ...(r.chance(0.15) ? { monotonicTime: false } : {}),
    ...(r.chance(0.06) ? { historyLimit: r.pick([10, 40, 120]) } : {}),
    // Mostly the reference's behaviour, so that decisions after a refused history event are evaluated; the rest under the
    // default, where such a key is denied (before any policy) until the gap clears with `max_horizon`.
    ...(r.chance(0.75) ? { onHistoryGap: 'report' as const } : {}),
  };
  return { n, options, schema, length: r.weighted([[5, 30], [5, 80], [2, 160], [0.3, 500]] as const), budget, r, world: w };
}

/** The events of one configuration, as `generated` makes them (without running them). */
export function events(c: Config): Event[] {
  const r = c.r, out: Event[] = [];
  let ts = r.pick([0, 1000, 1_700_000_000]);
  for (let i = 0; i < c.length; i++) {
    ts += r.weighted([[5, 0], [6, 1], [3, 2], [2, 3], [2, 5], [1, 10], [0.6, 60], [0.2, 3600]] as const);
    const back = r.chance(c.options.monotonicTime === false ? 0.12 : 0.01) ? r.pick([1, 2, 5, 60]) : 0;
    out.push(event(r, ts - back, c.schema, i, c.world));
  }
  return out;
}

export interface GeneratedOptions { verbose?: boolean; only?: number }

/** Run generated configurations until `decisions` have been compared. Returns the number of differences. */
export function generated(seed: number, decisions: number, o: GeneratedOptions = {}): number {
  const t = { configs: 0, validated: 0, unvalidated: 0, notLoaded: 0, events: 0, decisions: 0, allowed: 0, withErrors: 0, determined: 0, refused: 0, evicting: 0, incrementalOut: 0, rescanOut: 0, unverified: 0, unsorted: 0, gapDenying: 0, gapDenied: 0, gapsOpened: 0 };
  const plans = newPlanTally();
  const differ: string[] = [], notLoaded: string[] = [];
  const refusals = new Map<string, number>(), errors = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const started = performance.now();
  for (let n = o.only ?? 0; t.decisions < decisions && (o.only === undefined || n === o.only); n++) {
    const c = config(seed, n);
    let validated = true;
    try { new Engine(c.options); } catch { validated = false; }
    const load = loader(c.options, true);
    if (!load) {
      t.notLoaded++;
      try { new Engine(c.options); } catch (e) { notLoaded.push(`config ${n}: ${(e as Error).message.slice(0, 200)}`); }
      continue;
    }
    t.configs++;
    if (validated) t.validated++; else t.unvalidated++;
    const incremental = load({ ...c.options, incremental: true });
    const rescan = load({ ...c.options, incremental: false });
    const roomy = c.budget === undefined ? undefined : load({ ...c.options, incremental: false, stepBudget: ROOMY });
    tallyPlans(plans, incremental.plan().conditions);
    if (o.verbose) console.log(`config ${n}: ${c.schema.name}; ${JSON.stringify({ ...c.options, policies: undefined, schema: undefined, eventSchema: undefined })}\n${c.options.eventSchema}\n${c.options.policies}\n${JSON.stringify(incremental.plan().conditions)}`);
    const r = c.r;
    const skip = c.options.onPolicyError === 'skip';
    let ts = r.pick([0, 1000, 1_700_000_000]);
    for (let i = 0; i < c.length; i++) {
      // Steps of exactly the window lengths put events on window edges; zero keeps timestamps equal.
      ts += r.weighted([[5, 0], [6, 1], [3, 2], [2, 3], [2, 5], [1, 10], [0.6, 60], [0.2, 3600]] as const);
      // A timestamp that goes backwards: refused while time must be monotonic, recorded out of order otherwise.
      const back = r.chance(c.options.monotonicTime === false ? 0.12 : 0.01) ? r.pick([1, 2, 5, 60]) : 0;
      const ev = event(r, ts - back, c.schema, i, c.world);
      steps.last = 0;
      const a = incremental.process(ev), took = steps.last;
      steps.last = 0;
      const b = rescan.process(ev), rescanTook = steps.last;
      const x = roomy ? roomy.process(ev) : b;
      t.events++;
      // The claim the budget rests on: where the rescan finishes, the incremental evaluator has taken no more steps than it.
      if (!BOTH_WAYS && took > rescanTook && !b.decision?.errors.some((e) => e.endsWith(BUDGET_MESSAGE))) {
        differ.push(`seed ${seed} config ${n} event ${i}: the incremental evaluator took ${took} steps, the rescan ${rescanTook}`);
        break;
      }
      if (a.gap) t.gapsOpened++;
      if (!a.recorded) { t.refused++; bump(refusals, (a.reason ?? '').replace(/`[^`]*`|'[^']*'|"[^"]*"/g, '_').slice(0, 60)); }
      for (const e of a.decision?.errors ?? []) bump(errors, e.replace(/^policy \d+: /, '').replace(/`[^`]*`|'[^']*'|"[^"]*"/g, '_').slice(0, 60));
      const out = (d: typeof a) => Boolean(d.decision?.errors.some((e) => e.endsWith(BUDGET_MESSAGE)));
      if (out(a)) t.incrementalOut++;
      if (out(b)) t.rescanOut++;
      if (a.decision) {
        t.decisions++;
        if (a.decision.allowed) t.allowed++;
        if (a.decision.errors.length) t.withErrors++;
        if (a.decision.rules.length) t.determined++;
        if (a.decision.code === 'history-gap') t.gapDenied++;
      }
      const result = compare(a, b, x, skip);
      if (result === 'unverified') t.unverified++;
      else if (result !== 'same') {
        differ.push(`seed ${seed} config ${n} event ${i}: ${result.differ}`);
        if (o.verbose) console.log(`DIFFERS at event ${i}: ${result.differ}`);
        break;
      }
      if (o.verbose && a.decision) console.log(`  ${i} @${ev.ts} ${ev.principal?.id} ${ev.action}::${ev.kind} -> ${JSON.stringify(a.decision)}`);
    }
    if (c.options.monotonicTime === false) t.unsorted++;
    if (c.options.onHistoryGap !== 'report') t.gapDenying++;
    if (/max_horizon/.test(c.options.eventSchema!)) t.evicting++;
  }
  const secs = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`incremental against rescanning evaluation, generated (seed ${seed}): ${t.configs} policy sets (${t.validated} pass validation, ${t.unvalidated} loaded without it, ${t.notLoaded} did not parse), ${t.events} events, ${t.decisions} decisions compared in ${secs} s`);
  console.log(`    ${t.allowed} allowed, ${t.decisions - t.allowed} denied (${t.withErrors} with errors; ${t.determined - t.allowed} by a forbid); ${t.refused} events refused; ${t.evicting} sets with max_horizon eviction, ${t.unsorted} with timestamps going backwards`);
  console.log(`    out of steps: incremental ${t.incrementalOut}, rescan ${t.rescanOut}; ${t.unverified} unverified (the roomy rescan ran out too)`);
  console.log(`    history gaps: ${t.gapDenying} sets under the default onHistoryGap: 'deny' (the rest under 'report'); ${t.gapsOpened} refused history events opened or added to a gap, ${t.gapDenied} decisions denied for one`);
  console.log(`    ${planLine(plans)}`);
  for (const [why, k] of [...plans.reasons].sort((x, y) => y[1] - x[1]).slice(0, 5)) console.log(`      ${k} x ${why}`.slice(0, 220));
  const top = (m: Map<string, number>) => [...m].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, v]) => `${v} x ${k}`).join('; ');
  console.log(`    refusals: ${top(refusals)}`);
  console.log(`    errors: ${top(errors)}`);
  for (const d of differ.slice(0, 5)) console.log(`    DIFFERS ${d}`.slice(0, 1200));
  for (const d of notLoaded.slice(0, 3)) console.log(`    not loaded: ${d}`);
  console.log(differ.length ? `FAILED: ${differ.length} differences (rerun one with --seed ${seed} --config N --verbose)` : 'OK: 0 differences');
  return differ.length;
}
