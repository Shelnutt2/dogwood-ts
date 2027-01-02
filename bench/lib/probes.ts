/**
 * Worst-case probes. Each one builds a small adversarial input, measures what
 * the engine does with it, and reports a table. They measure; they do not
 * assert. The scaling-shape check (`compare.ts --shape`) is where thresholds live.
 */
import { DEFAULT_EVENT_SCHEMA, DogwoodError, long, parseTraceLine, type Event, type Options, type Value } from '../../src/index.ts';
import { budgetWorst } from './budget-worst.ts';
import { UNLIMITED_PER_KEY, buildEngine, type Driver } from './driver.ts';
import { baseResult, summaryText } from './measure.ts';
import { Rng } from './prng.ts';
import { referenceCli, spawnTimed } from './reference.ts';
import { removeScratch, scratchDir, writePrivate } from './scratch.ts';
import { growthExponent, median, summarize } from './stats.ts';
import type { ProbeScenario, Reporter, ScenarioResult, Table } from './types.ts';
import { DEFAULT_SPEC, T0, cedarSchema, eventSchema, historyEvent, makeEvent, policies, record, requestEvent, toTraceLine, type WorkloadSpec } from './workload.ts';

const now = () => performance.now();
const round = (n: number, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);
const spec: WorkloadSpec = { ...DEFAULT_SPEC };
const act = (name: string) => `Bench::Action::"${name}"`;
const base = (policies: string, overrides: Partial<Options> = {}): Options =>
  ({ policies, schema: cedarSchema(spec), eventSchema: eventSchema(spec), ...UNLIMITED_PER_KEY, ...overrides });

const login = (i: number, device = 'd0'): Event => makeEvent(spec, T0 + i, 0, 0, 'Login', 'response', record([['device', device]]), record([['ok', true]]), `l${i}`);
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

const EVALUATIONS = ['indexed', 'rescan'] as const;
const evaluationOptions = (e: (typeof EVALUATIONS)[number]): Partial<Options> => (e === 'rescan' ? { incremental: false } : {});

/**
 * How long a decision takes when it is the step budget that ends it, under
 * the default budget, by both evaluators. The cases are the ones that used to
 * run for seconds or minutes: `since` re-checking its left side after every
 * anchor (about n^2 steps), the same with a `formerly` inside (work the old
 * budget did not count), and three nested windows (about n^3).
 */
function stepBudget(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const L = (field = 'callerPrincipal: principal') => `${act('Login')}::response{ ${field} }`;
  const O = (field = 'callerPrincipal: principal') => `${act('Logout')}::response{ ${field} }`;
  const permit = `permit (principal, action == ${act('Tool0')}, resource)`;
  const nested = (a: string, b: string, c: string, extra = '') => `permit (principal, action, resource);
forbid (principal, action == ${act('Tool0')}, resource) when temporal { exists (d: String). ${extra}formerly within 24h (${L(`input.device: ${a}`)} && formerly within 24h (${L(`input.device: ${b}`)} && ${extra ? 'd != e && ' : ''}formerly within 24h (${L(`input.device: ${c}`)} && formerly within 1s ${O(`input.device: ${c}`)}))) };`;
  const cases: { name: string; policy: string; sizes: number[]; devices: number }[] = [
    { name: 'open session: `!Logout since within 30d Login`, n logins and no logout', policy: `${permit}\nwhen temporal { !${O()} since within 30d ${L()} };`, sizes: sc.quick ? [4000] : [4000, 16_000, 64_000], devices: 1 },
    { name: 'the same with `!(formerly within 1s Logout)` on the left', policy: `${permit}\nwhen temporal { !(formerly within 1s ${O()}) since within 30d ${L()} };`, sizes: sc.quick ? [2000] : [2000, 16_000, 64_000], devices: 1 },
    { name: 'three nested 24h windows over n logins from one device', policy: nested('d', 'd', 'd'), sizes: sc.quick ? [3000] : [3000, 30_000], devices: 1 },
    { name: 'three nested 24h windows over n logins from seven devices, nothing to look up by', policy: nested('d', 'e', 'd', 'exists (e: String). '), sizes: sc.quick ? [3000] : [3000, 30_000], devices: 7 },
  ];
  const table: Table = {
    title: 'Time until the decision comes back, default step budget (500,000 steps), by both evaluators',
    columns: ['case', 'history events', 'evaluation', 'plan', 'decision p50 ms', 'max ms', 'outcome'], rows: [],
  };
  res.tables = [table];
  const worst: Record<string, number[]> = { indexed: [], rescan: [] };
  for (const c of cases) {
    for (const evaluation of EVALUATIONS) {
      for (const n of c.sizes) {
        io.phase(`${c.name} at ${n}, ${evaluation}`);
        const driver = buildEngine(base(c.policy, evaluationOptions(evaluation)));
        for (let i = 0; i < n; i++) driver.process(login(i, `d${i % c.devices}`));
        const runs = Array.from({ length: sc.quick ? 3 : 5 }, (_, r) => timed(driver, request(n + r)));
        const ms = summarize(runs.map((r) => r.ms));
        const s = driver.plan().summary;
        table.rows.push([c.name, n, evaluation, summaryText(s), round(ms.p50), round(ms.max), verdict(runs[0]!)]);
        if (runs.some((r) => r.error.includes('budget'))) worst[evaluation]!.push(ms.max);
        io.partial(res);
        // Do not grow a history on which one decision already takes seconds.
        if (ms.max > 5000) { res.notes.push(`${c.name}, ${evaluation}: not tried above ${n} events, where one decision took ${Math.round(ms.max)} ms`); break; }
      }
    }
  }
  res.metrics = {};
  for (const evaluation of EVALUATIONS) {
    const all = worst[evaluation]!;
    if (!all.length) { res.notes.push(`${evaluation}: no case ran out of steps`); continue; }
    res.metrics[`budgetDenyWorstMs_${evaluation}`] = round(Math.max(...all));
    res.metrics[`budgetDenyBestMs_${evaluation}`] = round(Math.min(...all));
    res.notes.push(`${evaluation}: the decisions that ran out of steps came back after at most ${round(Math.min(...all))} to ${round(Math.max(...all))} ms (the slowest single decision of each case and size)`);
  }

  // Where the cliff is: the fewest logins (with no logout) at which the default budget turns the first case into a deny.
  const top = sc.quick ? 4000 : 64_000;
  for (const evaluation of EVALUATIONS) {
    io.phase(`cliff, ${evaluation}`);
    const denies = (logins: number): boolean => {
      const driver = buildEngine(base(cases[0]!.policy, evaluationOptions(evaluation)));
      for (let i = 0; i < logins; i++) driver.process(login(i));
      return timed(driver, request(logins)).error.includes('budget');
    };
    let lo = 100, hi = top;
    if (denies(lo)) { res.notes.push(`${evaluation}: the open-session rule is denied for budget with only ${lo} logins`); continue; }
    if (!denies(hi)) { res.notes.push(`${evaluation}: the open-session rule is still decided, not denied for budget, with ${hi} logins and no logout`); continue; }
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (denies(mid)) hi = mid; else lo = mid; }
    res.metrics[`firstBudgetDenyAtLogins_${evaluation}`] = hi;
    res.notes.push(`${evaluation}: the open-session rule starts denying every request for budget once the principal has ${hi} logins and no logout inside the window`);
  }
}

// ---------------------------------------------------------------- how many temporal rules a pinned event schema admits

/**
 * Five rule shapes over 50 actions, in the namespace of the reference's own
 * examples, under the default event schema (which pins the caller). The
 * reference rewrites every temporal condition to a key-local form under a
 * universal pin and charges the nodes of the rewrite to one budget of
 * 1,000,000 for the whole policy text; so does this validator. These rules
 * cost about 200 nodes each, so a set of 10,000 is refused at load by both,
 * and loads under the same event schema without its pin. The probe shows the
 * refusal, asks the reference validator the same question when its CLI is
 * there, and times decisions on the sets that load, by both evaluators.
 */
function ruleLimit(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const A = (i: number) => `App::Action::"A${i}"`;
  const schema = `namespace App { entity Team; entity User in [Team]; entity Doc;
 action ${Array.from({ length: 50 }, (_, i) => `"A${i}"`).join(', ')} appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String, amount: Long } } }; }`;
  const rule = (i: number): string => {
    const a = A((i * 7) % 50);
    switch (i % 5) {
      case 0: return `permit (principal, action == ${a}, resource) when temporal { count_within(1h, ${a}::request{ input.doc: context.input.doc }) <= ${1000 + i} };`;
      case 1: return `forbid (principal, action == ${a}, resource) when temporal { sum_within(x, 1h, ${a}::request{ input.amount: x }) > ${1_000_000_000 + i} };`;
      case 2: return `forbid (principal in App::Team::"t${i}", action == ${a}, resource) when { context.input.amount > ${i} };`;
      case 3: return `forbid (principal, action == ${a}, resource == App::Doc::"d${i}") when temporal { formerly within 2h ${a}::request{ input.doc: "never${i}" } };`;
      default: return `forbid (principal, action == ${a}, resource) when temporal { ${a}::request{ input.doc: "x${i}" } since within 30m ${a}::request{ input.doc: "y${i}" } };`;
    }
  };
  const unpinned = DEFAULT_EVENT_SCHEMA.replaceAll('pin callerPrincipal', 'callerPrincipal').replaceAll(' = principal,', ',');
  const user: Value = { k: 'entity', type: 'App::User', id: 'u' }, doc: Value = { k: 'entity', type: 'App::Doc', id: 'd' };
  const event = (ts: number, action: number, docName: string): Event => {
    const input = (): Value => record([['doc', docName], ['amount', long(1n)]]);
    return {
      ts, ns: 'App::Action', action: `A${action}`, kind: 'request',
      logged: new Map<string, Value>([['input', input()], ['callerPrincipal', user], ['callerResource', doc], ['requestId', 'r'], ['sessionId', 's']]),
      context: new Map<string, Value>([['input', input()]]), entities: new Map(),
      principal: { type: 'App::User', id: 'u' }, resource: { type: 'App::Doc', id: 'd' },
    };
  };
  const found = referenceCli();
  const cli = 'missing' in found ? undefined : found.path;
  if (cli === undefined) res.notes.push('the reference validator was not asked: set DOGWOOD_CLI or DOGWOOD_REPO (see lib/reference.ts)');
  const table: Table = {
    title: 'Five rule shapes over 50 actions (200 rules an action at 10,000); 2,000 events on the key',
    columns: ['rules', 'event schema', 'this validator', 'load ms (min of 3)', 'reference `dogwood validate`', 'plan', 'indexed p50 ms', 'indexed p99 ms', 'rescan p50 ms', 'rescan p99 ms', 'indexed: allow / deny / error'], rows: [],
  };
  res.tables = [table];
  res.metrics = {};
  const cases: [rules: number, pinned: boolean][] = sc.quick ? [[1000, true], [10_000, true]] : [[10, true], [100, true], [1000, true], [5000, true], [10_000, true], [10_000, false]];
  for (const [n, pinned] of cases) {
    const tag = `${n}${pinned ? '' : 'unpinned'}`;
    io.phase(`rule limit: ${n} rules, ${pinned ? 'default event schema' : 'no pin'}`);
    const policies = Array.from({ length: n }, (_, i) => rule(i)).join('\n');
    const options: Options = { schema, policies, ...(pinned ? {} : { eventSchema: unpinned }) };
    let refused: string | undefined;
    const loads: number[] = [];
    for (let k = 0; k < 3 && refused === undefined; k++) {
      const t = now();
      try { buildEngine(options); } catch (e) { refused = e instanceof Error ? e.message : String(e); }
      loads.push(now() - t);
    }
    const loadMs = round(Math.min(...loads), 1);
    let reference = 'not asked';
    if (cli !== undefined) {
      const dir = scratchDir('rule-limit');
      const p = writePrivate(dir, 'p.dogwood', policies), s = writePrivate(dir, 's.cedarschema', schema), e = writePrivate(dir, 'e.dwschema', unpinned);
      let r: ReturnType<typeof spawnTimed>;
      try {
        r = spawnTimed(cli, ['validate', '--policy-schema', s, ...(pinned ? [] : ['--event-schema', e]), p]);
      } finally {
        removeScratch(dir);
      }
      const said = `${r.stdout}\n${r.stderr}`.split('\n').map((l) => l.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
      reference = r.ok ? `accepted (${Math.round(r.ms)} ms, whole process)` : `refused: ${(said.find((l) => /budget|exceed/i.test(l)) ?? said[0] ?? 'no message').slice(0, 160)}`;
      if (r.ok === (refused !== undefined)) res.notes.push(`VALIDATORS DISAGREE at ${n} rules, ${pinned ? 'default event schema' : 'no pin'}: this one ${refused === undefined ? 'accepted' : 'refused'}, the reference ${r.ok ? 'accepted' : 'refused'}`);
    }
    const row: (string | number)[] = [n, pinned ? 'default (pins the caller)' : 'default without its pin', refused === undefined ? 'accepted' : `refused: ${refused.slice(0, 160)}`, loadMs, reference];
    table.rows.push(row);
    if (refused !== undefined) { res.metrics[`refusedAfterMs@${tag}`] = loadMs; io.partial(res); continue; }
    res.metrics[`loadMs@${tag}`] = loadMs;
    const rng = new Rng(n);
    const make = (i: number): Event => event(Math.floor(i / 10), rng.int(50), `doc${rng.int(100)}`);
    const measure = (evaluation: (typeof EVALUATIONS)[number], count: number) => {
      const driver = buildEngine({ ...options, ...evaluationOptions(evaluation), ...(evaluation === 'rescan' ? { stepBudget: Number.MAX_SAFE_INTEGER } : {}) });
      for (let i = 0; i < 2000; i++) driver.process(make(i));
      for (let i = 0; i < 20; i++) driver.process(make(2000 + i));
      const ms: number[] = [];
      let allow = 0, deny = 0, errors = 0;
      for (let i = 0; i < count; i++) {
        const r = timed(driver, make(2020 + i));
        ms.push(r.ms);
        if (r.allowed) allow++; else if (r.error) errors++; else deny++;
      }
      const p = driver.plan().summary;
      return { s: summarize(ms), mix: `${allow} / ${deny} / ${errors}`, plan: `${p.indexed} of ${p.conditions} conditions indexed${p.enumerating ? `, ${p.enumerating} enumerating` : ''}` };
    };
    const indexed = measure('indexed', sc.quick ? 300 : 2000), rescan = measure('rescan', n >= 5000 ? 50 : 200);
    row.push(indexed.plan, round(indexed.s.p50, 3), round(indexed.s.p99, 3), round(rescan.s.p50, 3), round(rescan.s.p99, 3), indexed.mix);
    res.metrics[`indexedP50Ms@${tag}`] = round(indexed.s.p50, 3);
    res.metrics[`indexedP99Ms@${tag}`] = round(indexed.s.p99, 3);
    res.metrics[`rescanP50Ms@${tag}`] = round(rescan.s.p50, 3);
    io.partial(res);
  }
}

// ---------------------------------------------------------------- what the rescanning evaluator pays per stored event

/**
 * The rescanning evaluator (`incremental: false`, and what a Postgres engine
 * with `cache: false` or a condition planned as `rescan` runs) on one key with
 * every window one minute wide. The window holds 60 events whatever the key
 * holds, so what grows with the key is the part of a decision that touches
 * every stored event: since the engine hardening each stored event is an
 * object without a prototype, and reading a field of one is several times
 * dearer than reading a plain object's. The second table times exactly that
 * read, outside the engine, on objects built both ways; the first is the
 * figure a fix should move.
 */
export function rescanRuleSets(spec: WorkloadSpec): [name: string, text: string][] {
  const all = policies(spec).trim().split('\n\n');
  const first = (what: string, test: (p: string) => boolean): string => {
    const found = all.find(test);
    if (found === undefined) throw new Error(`the typical rule set has no ${what} rule`);
    return found;
  };
  const cedar = first('plain Cedar permit', (p) => !p.includes('temporal') && p.includes('permit'));
  return [
    ['one plain Cedar rule (no temporal condition)', cedar],
    ['that rule and one `formerly within`', `${first('formerly', (p) => /formerly within/.test(p) && !/count|sum|since/.test(p))}\n\n${cedar}`],
    ['that rule and one `count`', `${first('count', (p) => /count/.test(p))}\n\n${cedar}`],
    ['that rule and one `since`', `${first('since', (p) => / since /.test(p))}\n\n${cedar}`],
    ['the typical ten-rule set', all.join('\n\n')],
  ];
}

function rescanRead(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const short: WorkloadSpec = { ...DEFAULT_SPEC, windows: 'short' };
  const sets = rescanRuleSets(short);
  const table: Table = {
    title: 'Rescanning evaluator (`incremental: false`, step budget lifted), one key, every window one minute (60 events): one decision',
    columns: ['events on the key', 'rules', 'decision p50 ms', 'max ms', 'ns per stored event (p50 / events)', 'first verdict'], rows: [],
  };
  res.tables = [table];
  res.metrics = {};
  for (const n of sc.quick ? [10_000, 100_000] : [10_000, 100_000, 1_000_000]) {
    for (const [name, text] of sets) {
      io.phase(`rescan read: ${n} events, ${name}`);
      const driver = buildEngine({ policies: text, schema: cedarSchema(short), eventSchema: eventSchema(short), ...UNLIMITED_PER_KEY, incremental: false, stepBudget: Number.MAX_SAFE_INTEGER });
      for (let i = 0; i < n; i++) {
        const out = driver.process(historyEvent(short, 0, i));
        if (!out.recorded) throw new Error(`a history event was refused at ${i}: ${out.reason}`);
      }
      const runs = Array.from({ length: n >= 1_000_000 ? 7 : 21 }, (_, d) => timed(driver, requestEvent(short, 0, n, d)));
      const ms = summarize(runs.map((r) => r.ms));
      table.rows.push([n, name, round(ms.p50, 3), round(ms.max, 3), Math.round((ms.p50 * 1e6) / n), verdict(runs[0]!)]);
      if (name.includes('formerly')) res.metrics[`formerlyDecisionMs@${n}`] = round(ms.p50, 3);
      if (name.includes('ten-rule')) res.metrics[`tenRulesDecisionMs@${n}`] = round(ms.p50, 3);
      io.partial(res);
    }
  }

  // The same read outside the engine: the `ts` of every object in an array, objects with and without a prototype.
  io.phase('rescan read: the control');
  const control: Table = {
    title: 'Control, no engine code: reading `ts` from every object of an array, built as a plain object and as `{ __proto__: null, ... }` with the same nine fields',
    columns: ['objects', 'plain: ns per object (min of 7 passes)', 'no prototype: ns per object', 'no prototype / plain'], rows: [],
  };
  res.tables.push(control);
  const fields = (i: number) => ({ ts: T0 + i, ns: 'Bench::Action', action: 'Tool0', kind: 'request', logged: null, context: null, entities: null, principal: null, resource: null });
  const scan = (xs: { ts: number }[]): number => {
    let best = Infinity, sink = 0;
    for (let pass = 0; pass < 7; pass++) {
      const t = now();
      for (let i = 0; i < xs.length; i++) sink += xs[i]!.ts;
      best = Math.min(best, now() - t);
    }
    if (sink === 0) throw new Error('the scan read nothing');
    return (best * 1e6) / xs.length;
  };
  for (const n of [100_000, 1_000_000]) {
    const plain = Array.from({ length: n }, (_, i) => fields(i));
    const bare = Array.from({ length: n }, (_, i) => ({ __proto__: null, ...fields(i) }) as { ts: number });
    const a = scan(plain), b = scan(bare);
    control.rows.push([n, round(a, 1), round(b, 1), `${(b / a).toFixed(1)}x`]);
    res.metrics[`plainNsPerObject@${n}`] = round(a, 1);
    res.metrics[`noPrototypeNsPerObject@${n}`] = round(b, 1);
  }
  const at = 100_000, f = res.metrics[`formerlyDecisionMs@${at}`], c = table.rows.find((r) => r[0] === at && String(r[1]).startsWith('one plain'));
  if (f !== undefined && c) {
    res.notes.push(`at ${at.toLocaleString('en-US')} events a decision with one \`formerly within 1m\` rule takes ${f} ms by the rescanning evaluator against ${c[2]} ms with no temporal rule: `
      + `${Math.round((f * 1e6) / at)} ns for each stored event, where the control reads a field of a prototype-less object in ${res.metrics[`noPrototypeNsPerObject@${at}`]} ns and of a plain one in ${res.metrics[`plainNsPerObject@${at}`]} ns`);
  }
}

// ---------------------------------------------------------------- policy load time against the number of actions

/**
 * `new Engine` on the same number of rules spread over more and more actions,
 * and on ten rules under a schema that declares many actions. Nothing is
 * decided: this is load time only.
 */
function loadActions(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const rules = sc.quick ? 2000 : 10_000;
  const table: Table = { title: `Policy load time (\`new Engine\`) against the number of actions in the Cedar schema`, columns: ['rules', 'actions declared', 'rules per action', 'policy text KB', 'schema text KB', 'load ms (min of 3)', 'x previous row'], rows: [] };
  res.tables = [table];
  res.metrics = {};
  const load = (spec: WorkloadSpec): { ms: number; policyKB: number; schemaKB: number } => {
    const src = { policies: policies(spec), schema: cedarSchema(spec), eventSchema: eventSchema(spec) };
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const t = now();
      buildEngine(src);
      best = Math.min(best, now() - t);
    }
    return { ms: best, policyKB: src.policies.length / 1024, schemaKB: src.schema.length / 1024 };
  };
  const points: { x: number; y: number }[] = [];
  const perAction = sc.quick ? [200, 40, 10] : [1000, 200, 50, 20, 10];
  let previous: number | undefined;
  for (const rulesPerAction of perAction) {
    const actions = rules / rulesPerAction;
    io.phase(`load: ${rules} rules over ${actions} actions`);
    const r = load({ ...DEFAULT_SPEC, rules, rulesPerAction });
    table.rows.push([rules, actions, rulesPerAction, Math.round(r.policyKB), Math.round(r.schemaKB), round(r.ms, 1), previous === undefined ? '' : `${(r.ms / previous).toFixed(1)}x`]);
    points.push({ x: actions, y: r.ms });
    res.metrics[`loadMs@${rules}rules/${actions}actions`] = round(r.ms, 1);
    previous = r.ms;
    io.partial(res);
  }
  // Is it the actions themselves, or the rules on them? Ten rules, and the largest schema.
  const most = rules / perAction[perAction.length - 1]!;
  for (const declared of [1, most]) {
    io.phase(`load: 10 rules, ${declared} actions declared`);
    const r = load({ ...DEFAULT_SPEC, rules: 10, declaredActions: declared });
    table.rows.push([10, declared, declared === 1 ? 10 : 'ten on one action, the rest unused', Math.round(r.policyKB), Math.round(r.schemaKB), round(r.ms, 1), '']);
    res.metrics[`loadMs@10rules/${declared}actions`] = round(r.ms, 1);
    io.partial(res);
  }
  const exponent = growthExponent(points.slice(-3));
  res.metrics['actionsExponent'] = round(exponent);
  res.notes.push(`with ${rules.toLocaleString('en-US')} rules, load time grows like (number of actions)^${round(exponent)} over the largest three action counts`);
  const unused = res.metrics[`loadMs@10rules/${most}actions`]!, small = res.metrics[`loadMs@10rules/1actions`]!;
  res.notes.push(`ten rules load in ${small} ms under a schema of one action and in ${unused} ms under one that declares ${most.toLocaleString('en-US')}: ${unused > small * 20 ? 'the schema\'s actions cost time on their own' : 'declared actions cost little on their own; the time goes where rules and actions meet'}`);
}

// ---------------------------------------------------------------- the aggregation rules, one at a time

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/**
 * Each rule of the aggregation-heavy set on its own beside one plain permit,
 * by the default evaluator, on keys of growing size. History events are one
 * second apart, so a window of w seconds holds min(n, w) of a key's n events:
 * a rule whose cost follows what is in its window stops growing once the key
 * is longer than the window, and one whose cost follows the key does not.
 */
function aggregateRules(sc: ProbeScenario, res: ScenarioResult, io: Reporter): void {
  const spec: WorkloadSpec = { ...DEFAULT_SPEC, mix: 'aggregate' };
  const all = policies(spec).trim().split('\n\n');
  const permit = all.find((p) => !p.includes('temporal') && p.includes('permit'));
  if (permit === undefined) throw new Error('the aggregation-heavy set has no plain permit');
  const describe = (p: string): { kind: string; window: string; seconds: number } => {
    const w = /within (\d+)([smhd])/.exec(p);
    if (!w) throw new Error(`no window in: ${p}`);
    const kind = /\(sum /.test(p) ? 'sum of an amount' : /count for \(inv: String\)/.test(p) ? 'count of distinct invoices' : /"Approve"/.test(p) ? 'count of approvals' : 'count of calls';
    return { kind, window: `${w[1]}${w[2]}`, seconds: Number(w[1]) * UNIT_SECONDS[w[2]!]! };
  };
  const rules = all.filter((p) => p.includes('temporal')).map((text) => ({ text, ...describe(text), note: '' }));
  // The set has a distinct count over a minute and over an hour. One over a day, to tell the window from the key.
  const hour = rules.find((r) => r.kind === 'count of distinct invoices' && r.window === '1h');
  if (hour === undefined) throw new Error('the aggregation-heavy set has no distinct count over an hour');
  rules.push({ ...hour, text: hour.text.replace('within 1h', 'within 1d'), window: '1d', seconds: 86_400, note: ' (the 1h rule with its window changed)' });
  const order = ['count of calls', 'count of approvals', 'sum of an amount', 'count of distinct invoices'];
  rules.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.seconds - b.seconds);

  const sizes = sc.quick ? [1000, 10_000] : [1000, 10_000, 100_000, 300_000];
  const label = (n: number) => n.toLocaleString('en-US');
  const table: Table = {
    title: 'Default evaluator: one plain permit and one aggregation rule, decision p50 ms by the number of events on the key (one a second, so a window holds at most its length in seconds)',
    columns: ['aggregate', 'window', 'plan', ...sizes.map((n) => `${label(n)} events`), `p99 at ${label(sizes[sizes.length - 1]!)}`, 'largest / smallest p50', `last step (${label(sizes[sizes.length - 1]!)} / ${label(sizes[sizes.length - 2]!)})`, 'denied with an error, of all decisions'],
    rows: [],
  };
  res.tables = [table];
  res.metrics = {};
  const cases = [{ text: '', kind: 'none: the permit alone', window: '', seconds: 0, note: '' }, ...rules];
  for (const rule of cases) {
    const text = rule.text === '' ? permit : `${rule.text}\n\n${permit}`;
    const p50: number[] = [];
    let plan = '', last = 0, errors = 0, decisions = 0;
    for (const n of sizes) {
      io.phase(`aggregate rules: ${rule.kind} ${rule.window}, ${n} events`);
      const driver = buildEngine({ policies: text, schema: cedarSchema(spec), eventSchema: eventSchema(spec), ...UNLIMITED_PER_KEY });
      const s = driver.plan().summary;
      plan = s.conditions === 0 ? 'no temporal condition' : s.indexed === s.conditions ? 'indexed' : s.rescan > 0 ? 'rescanned' : s.partial > 0 ? 'partial' : 'enumerating';
      for (let i = 0; i < n; i++) {
        const out = driver.process(historyEvent(spec, 0, i));
        if (!out.recorded) throw new Error(`a history event was refused at ${i}: ${out.reason}`);
      }
      for (let d = 0; d < 50; d++) timed(driver, requestEvent(spec, 0, n, 1000 + d)); // warm-up
      const runs = Array.from({ length: 300 }, (_, d) => timed(driver, requestEvent(spec, 0, n, d)));
      const ms = summarize(runs.map((r) => r.ms));
      errors += runs.filter((r) => r.error !== '').length;
      decisions += runs.length;
      p50.push(ms.p50);
      last = ms.p99;
      if (rule.text !== '') res.metrics[`${rule.kind} ${rule.window}@${n}`] = round(ms.p50, 3);
    }
    table.rows.push([`${rule.kind}${rule.note}`, rule.window, plan, ...p50.map((v) => round(v, 3)), round(last, 3), `${(Math.max(...p50) / Math.min(...p50)).toFixed(1)}x`, `${(p50[p50.length - 1]! / p50[p50.length - 2]!).toFixed(1)}x`, `${errors} of ${decisions}`]);
    io.partial(res);
  }
  res.notes.push('a window of 1m holds 60 events, of 1h 3,600 and of 1d 86,400 once the key is that long; before that it holds the whole key');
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
      what = one.evaluated ? `evaluated: ${verdict(one)}` : one.error;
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
  if (sc.probe === 'step-budget') stepBudget(sc, res, io);
  else if (sc.probe === 'like') like(sc, res, io);
  else if (sc.probe === 'rule-limit') ruleLimit(sc, res, io);
  else if (sc.probe === 'rescan-read') rescanRead(sc, res, io);
  else if (sc.probe === 'load-actions') loadActions(sc, res, io);
  else if (sc.probe === 'aggregate-rules') aggregateRules(sc, res, io);
  else if (sc.probe === 'budget-worst') budgetWorst(sc, res, io);
  else if (sc.probe === 'nesting') nesting(sc, res, io);
  else historyLimit(sc, res, io);
  res.wallMs = Math.round(now() - started);
  return res;
}
