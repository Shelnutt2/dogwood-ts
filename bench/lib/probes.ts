/**
 * Worst-case probes. Each one builds a small adversarial input, measures what
 * the engine does with it, and reports a table. They measure; they do not
 * assert. The CI check (`ci-check.ts`) is where thresholds live.
 */
import { DogwoodError, long, parseTraceLine, type Event, type Options, type Value } from '../../src/index.ts';
import { UNLIMITED_PER_KEY, buildEngine, type Driver } from './driver.ts';
import { baseResult } from './measure.ts';
import { growthExponent, median, summarize } from './stats.ts';
import type { ProbeScenario, Reporter, ScenarioResult, Table } from './types.ts';
import { DEFAULT_SPEC, T0, cedarSchema, eventSchema, historyEvent, makeEvent, record, requestEvent, toTraceLine, type WorkloadSpec } from './workload.ts';

const now = () => performance.now();
const round = (n: number, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);
const spec: WorkloadSpec = { ...DEFAULT_SPEC };
const act = (name: string) => `Bench::Action::"${name}"`;
const base = (policies: string, overrides: Partial<Options> = {}): Options =>
  ({ policies, schema: cedarSchema(spec), eventSchema: eventSchema(spec), ...UNLIMITED_PER_KEY, ...overrides });

const login = (i: number): Event => makeEvent(spec, T0 + i, 0, 0, 'Login', 'response', record([['device', 'd0']]), record([['ok', true]]), `l${i}`);
const request = (i: number, memo = 'probe'): Event =>
  makeEvent(spec, T0 + i, 0, 0, 'Tool0', 'request', record([['invoice', 'inv'], ['amount', long(1n)], ['memo', memo]]), undefined, `q${i}`);

/** One request, timed. A request the engine refused without evaluating it is reported as such, never as a plain deny. */
function timed(driver: Driver, ev: Event): { ms: number; allowed: boolean; error: string; evaluated: boolean } {
  const t = now();
  const out = driver.process(ev);
  const ms = now() - t;
  const evaluated = out.recorded && out.decision !== undefined;
  return { ms, allowed: out.decision?.allowed === true, evaluated, error: evaluated ? out.decision?.errors[0] ?? '' : `refused, not evaluated: ${out.reason ?? out.decision?.errors[0] ?? 'no reason given'}` };
}
const verdict = (r: { allowed: boolean; error: string }) => (r.allowed ? 'allow' : r.error ? `deny: ${r.error}` : 'deny');

// ---------------------------------------------------------------- step budget

/**
 * `since` re-checks its left side at every step after every anchor, so a
 * history of anchors with no terminator costs about n^2 steps. That is what
 * the step budget is for: measure how long the deny takes to come back.
 */
function stepBudget(sc: ProbeScenario, res: ScenarioResult): void {
  const policy = `permit (principal, action == ${act('Tool0')}, resource)
when temporal { !${act('Logout')}::response{ callerPrincipal: principal } since within 30d ${act('Login')}::response{ callerPrincipal: principal } };`;
  const n = 4000;
  const table: Table = { title: `Step-budget exhaustion: open-session \`since\` over ${n} logins and no logout (about n^2 = ${n * n} steps unbudgeted)`, columns: ['stepBudget', 'decision p50 ms', 'max ms', 'outcome'], rows: [] };
  const budgets: [string, number | undefined][] = [['50,000', 50_000], ['500,000', 500_000], ['5,000,000 (default)', undefined], ['unlimited', Number.MAX_SAFE_INTEGER]];
  for (const [label, budget] of budgets) {
    const driver = buildEngine(base(policy, budget === undefined ? {} : { stepBudget: budget }));
    for (let i = 0; i < n; i++) driver.process(login(i));
    const runs = Array.from({ length: sc.quick ? 5 : 15 }, (_, r) => timed(driver, request(n + r)));
    const ms = summarize(runs.map((r) => r.ms));
    table.rows.push([label, round(ms.p50), round(ms.max), verdict(runs[0]!)]);
    if (budget === undefined) res.metrics = { ...res.metrics, budgetDenyP50Ms: round(ms.p50), budgetDenyMaxMs: round(ms.max) };
    if (budget === Number.MAX_SAFE_INTEGER) res.metrics = { ...res.metrics, unbudgetedP50Ms: round(ms.p50) };
  }
  res.tables = [table];

  // Where the cliff is: the fewest logins (with no logout) at which the default budget turns the decision into a deny.
  const denies = (logins: number): boolean => {
    const driver = buildEngine(base(policy));
    for (let i = 0; i < logins; i++) driver.process(login(i));
    return timed(driver, request(logins)).error.includes('budget');
  };
  let lo = 100, hi = n;
  if (!denies(lo) && denies(hi)) {
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (denies(mid)) hi = mid; else lo = mid; }
    res.metrics = { ...res.metrics, firstBudgetDenyAtLogins: hi };
    res.notes.push(`with the default budget this policy starts denying every request once the principal has ${hi} logins and no logout inside the window: a deny, as designed, but one that a legitimate long session reaches`);
  }
}

// ---------------------------------------------------------------- scans the budget does not count

/**
 * `formerly` walks the whole visible history on every call and counts a step
 * only for events inside its window. Under `since`, which calls it at every
 * step after every anchor, the uncounted work per counted step grows with
 * history, so the time to exhaust a fixed step budget grows with history too.
 */
function untickedScan(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const policy = `permit (principal, action == ${act('Tool0')}, resource)
when temporal { !(formerly within 1s ${act('Logout')}::response{ callerPrincipal: principal }) since within 30d ${act('Login')}::response{ callerPrincipal: principal } };`;
  const table: Table = { title: 'Work the step budget does not count: `!(formerly within 1s X) since within 30d Y` over n anchors, default step budget', columns: ['history events', 'one decision ms', 'outcome'], rows: [] };
  const points: { x: number; y: number }[] = [];
  const stopAfterMs = sc.quick ? 3000 : 20_000;
  for (const n of sc.quick ? [250, 500, 1000, 2000] : [250, 500, 1000, 2000, 4000, 8000, 16000]) {
    const driver = buildEngine(base(policy));
    for (let i = 0; i < n; i++) driver.process(login(i));
    io.phase(`unticked scan at ${n} events`);
    const r = timed(driver, request(n));
    table.rows.push([n, round(r.ms, 1), verdict(r)]);
    points.push({ x: n, y: r.ms });
    res.tables = [table];
    io.partial(res);
    if (r.ms > stopAfterMs) {
      res.notes.push(`stopped growing the history after a single decision took ${Math.round(r.ms)} ms at ${n} events`);
      break;
    }
  }
  const exhausted = table.rows.filter((r) => String(r[2]).includes('budget'));
  if (exhausted.length >= 2) {
    const first = exhausted[0]!, last = exhausted[exhausted.length - 1]!;
    res.notes.push(`once the step budget is what ends the evaluation, the deny takes ${first[1]} ms at ${first[0]} events and ${last[1]} ms at ${last[0]} events: the budget bounds steps, not time`);
  }
  const last = points[points.length - 1]!;
  res.metrics = { largestHistory: last.x, msAtLargestHistory: round(last.y, 1) };
}

// ---------------------------------------------------------------- like

function like(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const match = (pattern: string, input: string): { ms: number; what: string; evaluated: boolean } => {
    const driver = buildEngine(base(`permit (principal, action == ${act('Tool0')}, resource) when { context.input.memo like "${pattern}" };`));
    let best = Infinity, what = '', evaluated = true;
    // The minimum of three: a one-off pause can only make a run slower.
    for (let r = 0; r < 3; r++) {
      const one = timed(driver, request(r, input));
      best = Math.min(best, one.ms);
      what = one.evaluated ? `matched: ${verdict(one)}` : one.error;
      evaluated &&= one.evaluated;
    }
    return { ms: best, what, evaluated };
  };
  const cases: { name: string; title: string; sizes: number[]; build: (n: number) => [pattern: string, input: string]; limitMs: number }[] = [
    {
      name: 'fixedPattern',
      title: 'Fixed pattern `*a*a*a*a*a*a*a*a*a*a*b`, input `a` x n (the input is what a caller controls)',
      sizes: sc.quick ? [1000, 10_000, 100_000] : [1000, 10_000, 100_000, 400_000, 1_000_000],
      build: (n) => ['*a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(n)],
      limitMs: 10_000,
    },
    {
      name: 'patternGrowsWithInput',
      title: 'Pattern `*` + `a` x n/2 + `b`, input `a` x n (pattern and input grow together)',
      sizes: sc.quick ? [1000, 2000, 4000] : [1000, 2000, 4000, 8000, 16_000, 32_000],
      build: (n) => ['*' + 'a'.repeat(n / 2) + 'b', 'a'.repeat(n)],
      limitMs: 10_000,
    },
    {
      name: 'escapedStars',
      title: 'Pattern `*` + `\\*` x n/2 + `b`, input `*` x n (many escaped stars)',
      sizes: sc.quick ? [250, 500, 1000] : [250, 500, 1000, 2000, 4000],
      build: (n) => ['*' + '\\*'.repeat(n / 2) + 'b', '*'.repeat(n)],
      limitMs: 10_000,
    },
  ];
  res.tables = [];
  res.metrics = {};
  for (const c of cases) {
    const table: Table = { title: c.title, columns: ['input length', 'pattern length (source)', 'one decision ms (min of 3)', 'x previous', 'outcome'], rows: [] };
    const points: { x: number; y: number }[] = [];
    res.tables.push(table);
    for (const n of c.sizes) {
      io.phase(`like ${c.name} at ${n}`);
      const [pattern, input] = c.build(n);
      const { ms, what, evaluated } = match(pattern, input);
      const prev = points[points.length - 1];
      table.rows.push([n, pattern.length, round(ms, 3), evaluated && prev ? `${(ms / prev.y).toFixed(1)}x` : '', what]);
      io.partial(res);
      // A refused request was never matched against the pattern: it is a result, and not a point on the curve.
      if (!evaluated) { res.notes.push(`${c.name}: at input length ${n} the request was ${what}; nothing longer was tried`); break; }
      points.push({ x: n, y: ms });
      if (ms > c.limitMs) { res.notes.push(`${c.name}: stopped after ${Math.round(ms)} ms at input length ${n}`); break; }
    }
    // The smallest sizes are dominated by fixed per-decision cost; fit the largest three.
    const exponent = growthExponent(points.slice(-3));
    res.metrics[`${c.name}Exponent`] = round(exponent);
    res.metrics[`${c.name}LargestMs`] = round(points[points.length - 1]!.y, 2);
    res.notes.push(`${c.name}: time grows like n^${round(exponent)} over the largest three sizes`);
  }
}

// ---------------------------------------------------------------- nesting

function outcome(run: () => unknown): { what: string; ms: number } {
  const t = now();
  let what: string;
  try {
    const r = run();
    what = typeof r === 'string' ? r : 'accepted';
  } catch (e) {
    if (e instanceof DogwoodError) what = `DogwoodError: ${e.message.slice(0, 60)}`;
    else if (e instanceof RangeError) what = `RangeError (stack overflow): ${e.message.slice(0, 40)}`;
    else if (e instanceof Error) what = `${e.constructor.name}: ${e.message.slice(0, 60)}`;
    else what = `threw ${String(e).slice(0, 60)}`;
  }
  return { what, ms: now() - t };
}

function nesting(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const depths = sc.quick ? [100, 1000, 10_000] : [100, 1000, 10_000, 100_000];
  const pred = `${act('Login')}::response{}`;
  const nest = (value: Value, d: number): Value => { let v = value; for (let i = 0; i < d; i++) v = { k: 'set', items: [v] }; return v; };
  const decide = (policies: string) => () => {
    const driver = buildEngine(base(policies));
    const out = driver.process(request(0));
    return out.decision?.errors[0] ? `loaded; decision denied with "${out.decision.errors[0].slice(0, 50)}"` : `loaded; decision ${out.decision?.allowed ? 'allow' : 'deny'}`;
  };
  const cases: [name: string, run: (d: number) => () => unknown][] = [
    ['policy: Cedar condition in d parentheses', (d) => decide(`permit (principal, action, resource) when { ${'('.repeat(d)}true${')'.repeat(d)} };`)],
    ['policy: d nested `!` in a Cedar condition', (d) => decide(`permit (principal, action, resource) when { ${'!'.repeat(d)}true };`)],
    ['policy: d-term `&&` chain in a Cedar condition', (d) => decide(`permit (principal, action, resource) when { ${Array(d).fill('true').join(' && ')} };`)],
    ['policy: temporal condition in d parentheses', (d) => decide(`permit (principal, action, resource) when temporal { ${'('.repeat(d)}formerly within 1h ${pred}${')'.repeat(d)} };`)],
    ['policy: d nested `formerly within 1s`', (d) => decide(`permit (principal, action, resource) when temporal { ${'formerly within 1s ('.repeat(d)}${pred}${')'.repeat(d)} };`)],
    ['schema: record type nested d deep', (d) => () => { buildEngine({ ...base('permit (principal, action, resource);'), schema: `${cedarSchema(spec)}\ntype Deep = ${'{ a: '.repeat(d)}Long${' }'.repeat(d)};` }); }],
    ['trace line: set value nested d deep', (d) => () => { parseTraceLine(toTraceLine(request(0)).replace('"probe"', `${'['.repeat(d)}1${']'.repeat(d)}`)); }],
    ['process(): logged field nested d deep (does not fit the schema)', (d) => () => {
      const ev = request(0);
      ev.logged.set('input', record([['invoice', 'inv'], ['amount', long(1n)], ['memo', nest('x', d)]]));
      const out = buildEngine(base('permit (principal, action, resource);')).process(ev);
      return `returned: recorded=${out.recorded}, ${out.reason ?? 'no reason'}`.slice(0, 90);
    }],
    ['process(): entity attribute nested d deep (entities are not schema-checked)', (d) => () => {
      const ev = requestEvent(spec, 0, 0, 0);
      for (const data of ev.entities.values()) data.attrs.set('deep', nest('x', d));
      const out = buildEngine(base('permit (principal, action, resource);')).process(ev);
      return `returned: recorded=${out.recorded}, allowed=${out.decision?.allowed}`;
    }],
    ['process(): history-only event with context nested d deep (context is checked only on decisions)', (d) => () => {
      const ev = historyEvent(spec, 0, 0);
      ev.context.set('extra', nest('x', d));
      const out = buildEngine(base('permit (principal, action, resource);')).process(ev);
      return `returned: recorded=${out.recorded}${out.reason ? `, ${out.reason}` : ''}`;
    }],
  ];
  const table: Table = { title: 'Deeply nested input: what comes back', columns: ['input', 'depth', 'outcome', 'ms'], rows: [] };
  res.tables = [table];
  let overflows = 0, unclean = 0;
  for (const [name, make] of cases) {
    for (const d of depths) {
      io.phase(`nesting: ${name} at depth ${d}`);
      const r = outcome(make(d));
      table.rows.push([name, d, r.what, round(r.ms, 1)]);
      if (r.what.startsWith('RangeError')) overflows++;
      if (!r.what.startsWith('DogwoodError') && !r.what.startsWith('accepted') && !r.what.startsWith('loaded') && !r.what.startsWith('returned')) unclean++;
      io.partial(res);
    }
  }
  // Load time against nesting depth, below the depth where the stack overflows.
  const growth: Table = { title: 'Policy load time against parenthesis depth in a temporal condition', columns: ['depth', 'load ms (min of 3)', 'x previous'], rows: [] };
  const points: { x: number; y: number }[] = [];
  for (const d of sc.quick ? [100, 200, 400, 800] : [100, 200, 400, 800, 1600]) {
    const policy = `permit (principal, action, resource) when temporal { ${'('.repeat(d)}formerly within 1h ${pred}${')'.repeat(d)} };`;
    let best = Infinity;
    for (let r = 0; r < 3; r++) best = Math.min(best, outcome(() => { buildEngine(base(policy)); }).ms);
    const prev = points[points.length - 1];
    growth.rows.push([d, round(best, 1), prev ? `${(best / prev.y).toFixed(1)}x` : '']);
    points.push({ x: d, y: best });
  }
  res.tables.push(growth);
  const exponent = round(growthExponent(points.slice(-3)));
  res.notes.push(`loading a temporal condition wrapped in d parentheses grows like d^${exponent} over the largest three depths measured`);
  res.metrics = { stackOverflows: overflows, notACleanError: unclean, cases: table.rows.length, parenthesisLoadExponent: exponent };
  res.notes.push(`${overflows} of ${table.rows.length} cases overflowed the JavaScript stack (a RangeError, which is catchable, but is not a DogwoodError and is not a depth limit)`);
}

// ---------------------------------------------------------------- history limit

function historyLimit(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const policies = 'permit (principal, action, resource);';
  const table: Table = {
    title: 'Default retention limits with no `max_horizon`: where recording stops, and what a request gets afterwards',
    columns: ['case', 'events offered', 'first refusal at position', 'reason', 'refused append p50 ms', 'request on', 'decision p50 ms', 'that decision'],
    rows: [],
  };
  res.tables = [table];
  const offered = 100_500;
  /** Offer `offered` history events round-robin over `keys` keys to a default engine. */
  const fill = (keys: number) => {
    const driver = buildEngine({ policies, schema: cedarSchema(spec), eventSchema: eventSchema(spec) });
    let firstAt = -1, reason = '';
    const refused: number[] = [];
    let position = 0;
    outer: for (let i = 0; ; i++) {
      for (let k = 0; k < keys; k++, position++) {
        if (position === offered) break outer;
        const ev = historyEvent(spec, k, i);
        const t = now();
        const out = driver.process(ev);
        const ms = now() - t;
        if (!out.recorded) {
          if (firstAt < 0) { firstAt = position; reason = out.reason ?? ''; }
          refused.push(ms);
        }
      }
    }
    return { driver, firstAt, reason, refused, perKey: Math.ceil(offered / keys) };
  };
  const ask = (driver: Driver, key: number, at: number) => {
    const decisions = Array.from({ length: 50 }, (_, d) => {
      const ev = requestEvent(spec, key, at, d);
      const t = now();
      const out = driver.process(ev);
      const ms = now() - t;
      const error = out.decision?.errors[0] ?? out.reason ?? '';
      const code = out.decision?.code;
      return { ms, text: out.decision?.allowed === true ? 'allow' : `deny${code ? ` (code ${code})` : ''}${error ? `: ${error}` : ''}` };
    });
    return { p50: round(median(decisions.map((d) => d.ms)), 4), text: decisions[0]!.text };
  };
  const where = (at: number) => (at < 0 ? 'none refused' : at);

  io.phase('default limits with one key');
  const one = fill(1);
  const full = ask(one.driver, 0, one.perKey);
  table.rows.push(['one key', offered, where(one.firstAt), one.reason, one.refused.length ? round(median(one.refused), 4) : '', 'that key', full.p50, full.text]);
  res.metrics = { firstRefusalAt: one.firstAt, fullHistoryDecisionP50Ms: full.p50 };
  res.notes.push(one.firstAt < 0
    ? `one key took all ${offered} events`
    : `one key stops recording at event ${one.firstAt} ("${one.reason}"), and nothing is evicted without \`max_horizon\`; a request on that key then gets: ${full.text}`);
  io.partial(res);

  if (!sc.quick) {
    io.phase('default limits with one full key and one small key');
    // Key 1 gets ten events first, then key 0 is filled past its limit.
    const driver = buildEngine({ policies, schema: cedarSchema(spec), eventSchema: eventSchema(spec) });
    for (let i = 0; i < 10; i++) driver.process(historyEvent(spec, 1, i));
    let refusedAt = -1;
    for (let i = 0; i < offered && refusedAt < 0; i++) if (!driver.process(historyEvent(spec, 0, i)).recorded) refusedAt = i;
    const other = ask(driver, 1, 10);
    table.rows.push(['one full key beside a small one', offered, where(refusedAt), '', '', 'the small key', other.p50, other.text]);
    res.notes.push(`with one key full, a request on another key gets: ${other.text}`);
    io.partial(res);

    io.phase('default limits with 1000 keys');
    const many = fill(1000);
    const spread = ask(many.driver, 0, many.perKey);
    table.rows.push(['1,000 keys, round-robin', offered, where(many.firstAt), many.reason, many.refused.length ? round(median(many.refused), 4) : '', 'key 0', spread.p50, spread.text]);
    res.notes.push(many.firstAt < 0
      ? `${offered} events spread over 1,000 keys are all recorded: the limits are per key`
      : `${offered} events spread over 1,000 keys: recording stops at event ${many.firstAt} ("${many.reason}")`);
  }
}

export function runProbe(sc: ProbeScenario, io: Reporter): ScenarioResult {
  const started = now();
  const res = baseResult(sc, { probe: sc.probe, quick: sc.quick });
  if (sc.probe === 'step-budget') stepBudget(sc, res);
  else if (sc.probe === 'unticked-scan') untickedScan(sc, res, io);
  else if (sc.probe === 'like') like(sc, res, io);
  else if (sc.probe === 'nesting') nesting(sc, res, io);
  else historyLimit(sc, res, io);
  res.wallMs = Math.round(now() - started);
  return res;
}
