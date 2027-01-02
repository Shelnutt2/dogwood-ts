/**
 * `probe-budget-worst`: the slowest decision the default options allow, one
 * way of spending the step budget at a time, and the ordinary workloads the
 * default budget has to admit. It is what "Choosing the default" in
 * docs/incremental.md is derived from.
 *
 * Every engine here has the default options: the default step budget, the
 * default retention limits, the default event schema. Each case is built to
 * spend the whole budget on one row of the charge table (docs/incremental.md,
 * "The step budget"); the long-key cases fill one key as far as the default
 * limits let it grow, and say how far that was. A second family puts one long
 * value, or many, in every place an event can hold one and has a policy set
 * read it (long-values.ts), whether or not that spends the budget. Each case has an engine of
 * its own, on which the same request is decided several times; the first of
 * those decisions is reported beside the median.
 *
 * The steps a decision took are found through the public `stepBudget` option:
 * the fewest steps under which it still gives the outcome it gives under the
 * default, by bisection. A decision the default budget ends is reported as
 * that, and its time per step is its time over the whole budget.
 */
import { MemoryStore, parseTraceLine, type Event, type Options } from '../../src/index.ts';
import { buildEngine, type Driver } from './driver.ts';
import { LONG, READS, longValues } from './long-values.ts';
import { summaryText } from './measure.ts';
import type { ProbeScenario, Reporter, ScenarioResult, Shaped, Table } from './types.ts';

/**
 * The engine's default (`DEFAULT_STEP_BUDGET` in src/budget.ts, which the
 * package does not export). The probe checks it from outside: this many
 * unconditional policies, less a thousand, must be decided, and 600,000 must
 * be a budget deny.
 */
const DEFAULT_BUDGET = 500_000;

const PERMIT = 'permit (principal, action, resource);';
const A = (name: string) => `App::Action::"${name}"`;
const ROLES = `namespace App { entity Group in [Group]; entity User in [Group]; entity Doc;
 action "Read", "Check" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }`;
/** Two strings and two sets in every request. */
const WIDE = `namespace App { entity User; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String, t: String, a: Set<String>, b: Set<String> } } }; }`;
/** A request as the trace reader builds it. `input` is the text of the context's `input` record. */
const request = (ts: number, action: string, input: string, who = 'm'): Event =>
  parseTraceLine(`@${ts} scope(principal: App::User::"${who}", resource: App::Doc::"d") request_context(input: ${input}) App::Action::"${action}"::request(input: ${input}, callerPrincipal: App::User::"${who}", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")`);
const group = (id: string) => ({ type: 'App::Group', id });
const strings = (n: number, prefix: string): string => `[${Array.from({ length: n }, (_, i) => `"${prefix}${i}"`).join(',')}]`;
const many = (n: number, policy: (i: number) => string): string => Array.from({ length: n }, (_, i) => policy(i)).join('\n');
const label = (n: number) => n.toLocaleString('en-US');

/** A principal that is directly in `groups` groups, the last of them the one role that `policies` policies ask about last. */
const rbac = (policies: number, groups: number): Shaped => ({
  name: `${label(policies)} policies \`permit (principal in Group::"role<i>", …)\`, a principal in ${label(groups)} groups`,
  schema: ROLES,
  policies: many(policies, (i) => `permit (principal in App::Group::"role${i}", action, resource);`),
  trace: () => {
    const ev = request(5, 'Read', '{ s: "x" }');
    ev.entities.set('App::User::"m"', { attrs: new Map(), parents: [...Array.from({ length: groups - 1 }, (_, i) => group(`team${i}`)), group(`role${policies - 1}`)] });
    return [ev];
  },
});
/** A rule that compares a set-valued field of the request with the same field of every event of the window. */
const setsOverHistory = (events: number, members: number): Shaped => ({
  name: `a set of ${label(members)} strings compared with the set of each of ${label(events)} events`,
  schema: `namespace App { entity User; entity Doc; action "Read", "Check" appliesTo { principal: [User], resource: [Doc], context: { input: { tags: Set<String> } } }; }`,
  policies: `${PERMIT}\nforbid (principal, action == ${A('Check')}, resource) when temporal { formerly within 1h ${A('Read')}::request{ input.tags: context.input.tags } };`,
  trace: () => {
    const tags = Array.from({ length: members }, (_, i) => `"k${i}"`);
    // Every set shares all but one member with the request's, so every comparison runs to its end and fails.
    return [...Array.from({ length: events }, (_, i) => request(i, 'Read', `{ tags: [${[...tags.slice(1), `"x${i}"`].join(',')}] }`)), request(events, 'Check', `{ tags: [${[...tags].reverse().join(',')}] }`)];
  },
});

const LOGIN = (device: string) => `${A('Login')}::request{ input.s: ${device} }`;
/**
 * One key as long as the default limits let it grow: logins, one a second,
 * from seven devices in turn, then the request. Each event is read from its
 * text as it arrives, as a service receives them: the stored events then lie
 * in memory among everything else the process allocates.
 */
const longKey = (what: string, policies: string, options?: Partial<Options>): Shaped => ({
  name: what,
  schema: `namespace App { entity User; entity Doc; action "Login", "Logout", "Check" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }`,
  policies,
  trace: () => [],
  long: { history: (i) => request(i, 'Login', `{ s: "d${i % 7}" }`), decide: (n) => request(n, 'Check', '{ s: "x" }') },
  ...(options ? { options } : {}),
});

/** Built to spend the whole budget on one row of the charge table (docs/incremental.md), under the default options. */
const WORST: [row: string, shaped: Shaped][] = [
  ['`like` (a search between two wildcards)', {
    name: '40 policies, each `like "*x…xy*"` (1,000 x) against 500 runs of 999 x and a z',
    schema: ROLES, policies: `${PERMIT}\n${many(40, (i) => `forbid (principal, action, resource) when { context.input.s like "*${'x'.repeat(1000)}y*" && context.input.s == "p${i}" };`)}`,
    trace: () => [request(5, 'Read', `{ s: "${`${'x'.repeat(999)}z`.repeat(500)}" }`)],
  }],
  ['`like` (the two ends compared outright)', {
    name: '400 policies, each `like "*a…ab"` (300 a) against a string of 500,000 a',
    schema: ROLES, policies: `${PERMIT}\n${many(400, (i) => `forbid (principal, action, resource) when { context.input.s like "*${'a'.repeat(300)}b" && context.input.s == "p${i}" };`)}`,
    trace: () => [request(5, 'Read', `{ s: "${'a'.repeat(500_000)}" }`)],
  }],
  ['policy considered', {
    name: '600,000 policies with no condition',
    schema: ROLES, policies: many(600_000, () => PERMIT),
    trace: () => [request(5, 'Read', '{ s: "x" }')],
  }],
  ['policy that ends in an error', {
    name: '20,000 policies, each an integer overflow',
    schema: WIDE.replace('s: String,', 's: String, n: Long,'),
    policies: many(20_000, (i) => `permit (principal, action, resource) when { context.input.n * 9223372036854775807 > ${i} };`),
    trace: () => [request(5, 'Read', '{ s: "x", t: "", n: 5, a: [], b: [] }')],
  }],
  ['Cedar expression node', {
    name: '1,000 policies, each 24 clauses that are a sum of 25 terms',
    schema: `namespace App { entity User; entity Doc; action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String, n: Long } } }; }`,
    policies: `${PERMIT}\n${many(1000, (i) => `forbid (principal, action, resource)${` when { context.input.n${' + 1'.repeat(24)} > 0 }`.repeat(24)} when { context.input.s == "p${i}" };`)}`,
    trace: () => [request(5, 'Read', '{ s: "x", n: 1 }')],
  }],
  ['hierarchy edge (one entity, many parents)', {
    name: '70,000 policies `principal in Group::"g0"` with a condition, a principal with 15,000 parents',
    schema: ROLES, policies: many(70_000, (i) => `permit (principal in App::Group::"g0", action, resource) when { context.input.s == "p${i}" };`),
    trace: () => {
      const ev = request(5, 'Read', '{ s: "x" }');
      ev.entities.set('App::User::"m"', { attrs: new Map(), parents: Array.from({ length: 15_000 }, (_, i) => group(`g${i}`)) });
      return [ev];
    },
  }],
  ['hierarchy edge (many entities)', {
    name: '400 policies, each asking `in` of a different group of a chain of 5,000',
    schema: ROLES, policies: `${PERMIT}\n${many(400, (i) => `forbid (principal, action, resource) when { App::Group::"g${i}" in App::Group::"g4999" && context.input.s == "p${i}" };`)}`,
    trace: () => {
      const ev = request(5, 'Read', '{ s: "x" }');
      for (let i = 0; i < 5000; i++) ev.entities.set(`App::Group::"g${i}"`, { attrs: new Map(), parents: i + 1 < 5000 ? [group(`g${i + 1}`)] : [] });
      return [ev];
    },
  }],
  ['comparing values (set members)', {
    name: '40 policies, each `containsAll` over two sets of 10,000 strings',
    schema: WIDE, policies: `${PERMIT}\n${many(40, (i) => `forbid (principal, action, resource) when { context.input.a.containsAll(context.input.b) && context.input.s == "p${i}" };`)}`,
    trace: () => [request(5, 'Read', `{ s: "x", t: "", a: ${strings(10_000, 'k')}, b: ${strings(10_000, 'k')} }`)],
  }],
  ['comparing values (set equality)', {
    name: '40 policies, each `==` of two sets of 10,000 strings',
    schema: WIDE, policies: `${PERMIT}\n${many(40, (i) => `forbid (principal, action, resource) when { context.input.a == context.input.b && context.input.s == "p${i}" };`)}`,
    trace: () => [request(5, 'Read', `{ s: "x", t: "", a: ${strings(10_000, 'k')}, b: ${strings(10_000, 'k')} }`)],
  }],
  ['comparing values (long strings)', {
    name: '1,000 policies, each `==` of two equal strings of 240,000 characters',
    schema: WIDE, policies: `${PERMIT}\n${many(1000, (i) => `forbid (principal, action, resource) when { context.input.s == context.input.t && context.input.s == "p${i}" };`)}`,
    trace: () => [request(5, 'Read', `{ s: "${'a'.repeat(240_000)}", t: "${'a'.repeat(240_000)}", a: [], b: [] }`)],
  }],
  ['comparing values (sets of sets, whose keys are sorted)', {
    name: '150 policies, each `==` of two sets of 10 sets of 180 strings that share 120 characters',
    schema: WIDE.replace('a: Set<String>, b: Set<String>', 'a: Set<Set<String>>, b: Set<Set<String>>'),
    policies: `${PERMIT}\n${many(150, (i) => `forbid (principal, action, resource) when { context.input.a == context.input.b && context.input.s == "p${i}" };`)}`,
    trace: () => {
      const sets = `[${Array.from({ length: 10 }, (_, j) => strings(180, `${'p'.repeat(120)}${j}_`)).join(',')}]`;
      return [request(5, 'Read', `{ s: "x", t: "", a: ${sets}, b: ${sets} }`)];
    },
  }],
  ['comparing values (in a temporal condition)', setsOverHistory(1000, 600)],
  // A long history: the steps are the same, and each reads an event from wherever in memory it lies.
  ['events read across a long key (nested windows)', longKey('three nested 24h windows over logins from seven devices, from the index',
    `${PERMIT}\nforbid (principal, action == ${A('Check')}, resource) when temporal { exists (d: String). exists (e: String). formerly within 24h (${LOGIN('d')} && formerly within 24h (${LOGIN('e')} && d != e && formerly within 24h (${LOGIN('d')} && formerly within 1s ${A('Logout')}::request{ input.s: d }))) };`)],
  ['events read across a long key (nested windows, rescanning)', longKey('the same, with `incremental: false`',
    `${PERMIT}\nforbid (principal, action == ${A('Check')}, resource) when temporal { exists (d: String). exists (e: String). formerly within 24h (${LOGIN('d')} && formerly within 24h (${LOGIN('e')} && d != e && formerly within 24h (${LOGIN('d')} && formerly within 1s ${A('Logout')}::request{ input.s: d }))) };`, { incremental: false })],
  ['rows collected (counts of distinct values)', longKey('eight counts of distinct values over 24h, from the index',
    `${PERMIT}\n${many(8, (i) => `forbid (principal, action == ${A('Check')}, resource) when temporal { count_distinct_within(k, 24h, ${A('Login')}::request{ input.s: k, callerPrincipal: principal }) > ${1_000_000 + i} };`)}`)],
  ['rows collected (counts of timepoints, rescanning)', longKey('four counts of calls over 24h, with `incremental: false`',
    `${PERMIT}\n${many(4, (i) => `forbid (principal, action == ${A('Check')}, resource) when temporal { count_within(24h, ${A('Login')}::request{ callerPrincipal: principal }) > ${1_000_000 + i} };`)}`, { incremental: false })],
  ['rows collected (counts of distinct values, rescanning)', longKey('four counts of distinct values over 24h, with `incremental: false`',
    `${PERMIT}\n${many(4, (i) => `forbid (principal, action == ${A('Check')}, resource) when temporal { count_distinct_within(k, 24h, ${A('Login')}::request{ input.s: k, callerPrincipal: principal }) > ${1_000_000 + i} };`)}`, { incremental: false })],
];
/** Ordinary workloads: what a default budget has to admit (security review G-39). */
const ADMITS: Shaped[] = [
  rbac(1000, 20), rbac(5000, 20), rbac(5000, 100), rbac(10_000, 50), rbac(20_000, 25), rbac(2000, 250), rbac(10_000, 1000),
  setsOverHistory(1000, 200), setsOverHistory(200, 1000), setsOverHistory(1000, 300), setsOverHistory(200, 1500),
  longKey('one count of distinct values over 24h, from the index',
    `${PERMIT}\nforbid (principal, action == ${A('Check')}, resource) when temporal { count_distinct_within(k, 24h, ${A('Login')}::request{ input.s: k, callerPrincipal: principal }) > 1000000 };`),
  longKey('one count of calls over 24h, with `incremental: false`',
    `${PERMIT}\nforbid (principal, action == ${A('Check')}, resource) when temporal { count_within(24h, ${A('Login')}::request{ callerPrincipal: principal }) > 1000000 };`, { incremental: false }),
];
/** The largest events the bounds on one event admit: work done before any step is charged. */
const LARGEST: Shaped[] = [
  { name: 'two sets of 24,000 strings', schema: WIDE, policies: PERMIT, trace: () => [request(5, 'Read', `{ s: "x", t: "", a: ${strings(24_000, 'k')}, b: [] }`)] },
  {
    name: 'a chain of 5,500 groups', schema: ROLES, policies: PERMIT,
    trace: () => {
      const ev = request(5, 'Read', '{ s: "x" }');
      ev.entities.set('App::User::"m"', { attrs: new Map(), parents: [group('g0')] });
      for (let i = 0; i < 5500; i++) ev.entities.set(`App::Group::"g${i}"`, { attrs: new Map(), parents: i + 1 < 5500 ? [group(`g${i + 1}`)] : [] });
      return [ev];
    },
  },
  {
    name: 'a principal with 5,000 parents, each supplied', schema: ROLES, policies: PERMIT,
    trace: () => {
      const ev = request(5, 'Read', '{ s: "x" }');
      ev.entities.set('App::User::"m"', { attrs: new Map(), parents: Array.from({ length: 5000 }, (_, i) => group(`g${i}`)) });
      for (let i = 0; i < 5000; i++) ev.entities.set(`App::Group::"g${i}"`, { attrs: new Map(), parents: [] });
      return [ev];
    },
  },
];

const now = () => performance.now();
const round = (n: number, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);
const BUDGET_TEXT = 'step budget exceeded';

interface Measured {
  /** Decision times, ascending. */
  ms: number[];
  /** The first of them: the engine's first decision, and for most cases the process's first of that kind. */
  firstMs: number;
  outcome: string; budgetDeny: boolean; evaluated: boolean; loadMs: number; plan: string;
  /** Events on the key when the request was decided. */
  history: number;
  /** The fewest steps under which the outcome is the same; undefined when it was not looked for. */
  steps: number | undefined;
}

/** How many events of `shaped.long` one key takes under the default limits, and why it stops there. */
function capacity(shaped: Shaped): { events: number; reason: string } {
  const driver = buildEngine({ schema: shaped.schema, policies: PERMIT });
  // Far above any default: the loop ends at the first refusal.
  for (let i = 0; i < 2_000_000; i++) {
    const out = driver.process(shaped.long!.history(i));
    if (!out.recorded) return { events: i, reason: out.reason ?? 'no reason given' };
  }
  throw new Error('a key took 2,000,000 events under the default limits');
}

/** Room left on a long key for the measured requests themselves: each one decided is recorded. */
const ROOM = 64;

/**
 * Decide `shaped` under the default options, `runs` times on one engine.
 * With `countSteps`, the fewest steps that give the same outcome are then
 * found, on engines that differ only in `stepBudget` (for a long key, over
 * the same store).
 */
function measure(shaped: Shaped, runs: number, countSteps: boolean, full: { events: number } | undefined): Measured {
  // A long key is filled once, in a store of its own with the default limits; every engine built for it decides on that store.
  const store = shaped.long ? new MemoryStore() : undefined;
  const options = (extra: Partial<Options> = {}): Options => ({ schema: shaped.schema, policies: shaped.policies, ...(store ? { store } : {}), ...shaped.options, ...extra });
  const text = (driver: Driver, last: Event): { text: string; budgetDeny: boolean; evaluated: boolean; ms: number } => {
    const t = now();
    const out = driver.process(last);
    const ms = now() - t;
    const evaluated = out.recorded && out.decision !== undefined;
    const errors = out.decision?.errors ?? [];
    // The step budget ends a decision wherever it runs out: after other policies have erred, its error is the last one.
    const budgetDeny = out.decision?.code === 'step-budget';
    const error = (budgetDeny ? errors.find((e) => e.includes(BUDGET_TEXT)) : undefined) ?? errors[0] ?? '';
    const more = errors.length > 1 ? ` (and ${label(errors.length - 1)} more errors)` : '';
    const what = !evaluated ? `refused, not evaluated: ${out.reason ?? error}` : out.decision!.allowed ? 'allow' : error ? `deny: ${error}${more}` : 'deny';
    return { text: what, budgetDeny, evaluated, ms };
  };
  const ms: number[] = [];
  let loadMs = 0, plan = '', history = 0, first: ReturnType<typeof text> | undefined;
  const fill = (driver: Driver): Event => {
    if (shaped.long) {
      const n = full!.events - ROOM;
      for (let i = 0; i < n; i++) if (!driver.process(shaped.long.history(i)).recorded) throw new Error(`${shaped.name}: history event ${i} was refused`);
      history = n;
      return shaped.long.decide(n);
    }
    const trace = shaped.trace();
    const last = trace.pop()!;
    for (const ev of trace) if (!driver.process(ev).recorded) throw new Error(`${shaped.name}: a history event was refused`);
    history = trace.length;
    return last;
  };
  /** The request to decide on a long key once it is filled. */
  let onLongKey: Event | undefined;
  const engine = (extra: Partial<Options> = {}): { driver: Driver; last: Event } => {
    const driver = buildEngine(options(extra));
    const last = onLongKey ?? fill(driver);
    if (shaped.long) onLongKey = last;
    return { driver, last };
  };
  const t = now();
  const driver = buildEngine(options());
  loadMs = now() - t;
  const s = driver.plan().summary;
  plan = s.conditions === 0 ? 'no temporal condition' : summaryText(s);
  const last = onLongKey ?? fill(driver);
  if (shaped.long) onLongKey = last;
  // The same request again and again. Each one is recorded, so the key grows by one event a run; none of the cases' conditions matches a request of this action.
  for (let r = 0; r < runs; r++) {
    const one = text(driver, last);
    first ??= one;
    if (one.text !== first.text) throw new Error(`${shaped.name}: run ${r} gave "${one.text}" where the first gave "${first.text}"`);
    ms.push(one.ms);
  }
  const firstMs = ms[0]!;
  ms.sort((a, b) => a - b);
  let steps: number | undefined;
  if (countSteps && first!.evaluated && !first!.budgetDeny) {
    // The fewest steps that give the same answer: below it the decision is a budget deny.
    const same = (budget: number): boolean => { const e = engine({ stepBudget: budget }); return !text(e.driver, e.last).budgetDeny; };
    let lo = 0, hi = DEFAULT_BUDGET;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (same(mid)) hi = mid; else lo = mid; }
    steps = hi;
  }
  return { ms, firstMs, outcome: first!.text, budgetDeny: first!.budgetDeny, evaluated: first!.evaluated, loadMs, plan, history, steps };
}

export function budgetWorst(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const runs = sc.quick ? 5 : 15;
  const mid = (ms: number[]) => ms[ms.length >> 1]!;
  res.metrics = {};

  io.phase('the default budget');
  {
    // A policy considered is one step: just under the default is decided (the row of 600,000 below must be a budget deny).
    const under = measure({ name: '', schema: ROLES, policies: many(DEFAULT_BUDGET - 1000, () => PERMIT), trace: () => [request(5, 'Read', '{ s: "x" }')] }, 1, false, undefined);
    if (under.outcome !== 'allow') {
      res.status = 'partial';
      res.notes.push(`THE DEFAULT STEP BUDGET IS NOT ${label(DEFAULT_BUDGET)} ANY MORE: ${label(DEFAULT_BUDGET - 1000)} unconditional policies gave "${under.outcome}". The per-step and share-of-budget columns below are wrong until this probe's constant is changed`);
    }
  }

  io.phase('how long a key the default limits allow');
  const long = WORST.find(([, s]) => s.long)![1];
  const full = capacity(long);
  res.metrics['longKeyEvents'] = full.events;
  res.notes.push(`the long key: under the default limits one key stops recording these events at event ${label(full.events)} ("${full.reason}"); the long-key cases decide on a key of ${label(full.events - ROOM)} events`);

  const worst: Table = {
    title: `The slowest decisions the default options allow: one built to spend the default step budget (${label(DEFAULT_BUDGET)} steps) on each kind of charge`,
    columns: ['charge', 'case', 'history events', 'plan', 'decision median ms', 'min ms', 'max ms', 'first decision ms', 'outcome', 'ns a step'], rows: [],
  };
  const admits: Table = {
    title: 'Ordinary workloads under the default options: decided or denied for budget, and at what cost',
    columns: ['workload', 'history events', 'plan', 'decision median ms', 'max ms', 'outcome', 'steps', 'share of the default budget', 'policy load ms'], rows: [],
  };
  const largest: Table = {
    title: 'The largest events the bounds on one event admit, under one unconditional permit: work done before any step is charged',
    columns: ['event', 'decision median ms', 'max ms', 'outcome'], rows: [],
  };
  const long_: Table = {
    title: `A long value (${label(LONG)} characters, or many of 16,384) read by ${label(READS)} policies, under the default options`,
    columns: ['case', 'decision median ms', 'max ms', 'outcome', 'ns a step, where it spent the budget'], rows: [],
  };
  res.tables = [worst, long_, admits, largest];

  let slowest = { ms: 0, max: 0, name: '' };
  const maxes: number[] = [];
  for (const [row, shaped] of WORST) {
    io.phase(`worst: ${row}`);
    const m = measure(shaped, runs, false, full);
    const median = mid(m.ms), max = m.ms[m.ms.length - 1]!;
    if (m.budgetDeny && median > slowest.ms) slowest = { ms: median, max, name: `${row}: ${shaped.name}` };
    if (!m.budgetDeny) res.notes.push(`${row} (${shaped.name}): this case no longer spends the whole budget; it ended as "${m.outcome}"`);
    worst.rows.push([row, shaped.name, m.history, m.plan, round(median), round(m.ms[0]!), round(max), round(m.firstMs), m.outcome, m.budgetDeny ? Math.round(median * 1e6 / DEFAULT_BUDGET) : '']);
    if (m.budgetDeny) maxes.push(max);
    io.partial(res);
  }
  res.metrics['worstBudgetDenyMedianMs'] = round(slowest.ms);
  res.metrics['worstBudgetDenyMaxMs'] = round(Math.max(...maxes));
  res.notes.push(`the slowest budget deny: ${round(slowest.ms)} ms at the median of ${runs} decisions (${round(slowest.max)} ms at most), ${slowest.name}; the slowest single decision of any case: ${round(Math.max(...maxes))} ms`);

  let longest = { ms: 0, max: 0, name: '' };
  for (const shaped of longValues()) {
    io.phase(`a long value: ${shaped.name}`);
    const m = measure(shaped, runs, false, full);
    const median = mid(m.ms), max = m.ms[m.ms.length - 1]!;
    if (!m.evaluated) res.notes.push(`a long value: ${shaped.name}: this case is refused, so it measures nothing: ${m.outcome}`);
    if (median > longest.ms) longest = { ms: median, max, name: shaped.name };
    long_.rows.push([shaped.name, round(median), round(max), m.outcome.slice(0, 120), m.budgetDeny ? Math.round(median * 1e6 / DEFAULT_BUDGET) : '']);
    io.partial(res);
  }
  res.metrics['longValueWorstMedianMs'] = round(longest.ms);
  res.notes.push(`the slowest decision that reads a long value: ${round(longest.ms)} ms at the median of ${runs} decisions (${round(longest.max)} ms at most), ${longest.name}`);

  for (const shaped of ADMITS) {
    io.phase(`admits: ${shaped.name}`);
    // Counting steps builds about nineteen engines a case: the full run only.
    const m = measure(shaped, runs, !sc.quick, full);
    const steps = m.budgetDeny ? `more than ${label(DEFAULT_BUDGET)}` : m.steps ?? 'not counted in quick mode';
    admits.rows.push([shaped.name, m.history, m.plan, round(mid(m.ms)), round(m.ms[m.ms.length - 1]!), m.outcome, steps, m.steps === undefined ? '' : `${(100 * m.steps / DEFAULT_BUDGET).toFixed(1)}%`, round(m.loadMs)]);
    io.partial(res);
  }
  for (const shaped of LARGEST) {
    io.phase(`largest: ${shaped.name}`);
    const m = measure(shaped, runs, false, full);
    largest.rows.push([shaped.name, round(mid(m.ms)), round(m.ms[m.ms.length - 1]!), m.outcome]);
    io.partial(res);
  }
}
