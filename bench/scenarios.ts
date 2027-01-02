/**
 * The scenario matrix. `full` is the matrix BRIEF.md asks for; `quick` is a
 * cut-down pass over the same code paths that finishes in a couple of minutes.
 *
 * Every measured scenario comes twice: as the engine evaluates by default
 * (from per-key indexes), and, with the id suffix `@rescan`, by the evaluator
 * from before incremental evaluation (`incremental: false`; for Postgres,
 * `cache: false`). The report puts the two side by side.
 *
 * Budgets are wall-clock limits for one scenario's process. A scenario that
 * cannot finish inside its budget is reported as such, with how far it got.
 */
import type { LatencyScenario, Limits, PostgresScenario, ProbeScenario, ReferenceScenario, Scenario, StreamScenario, WorkersScenario } from './lib/types.ts';
import { RESCAN_SUFFIX } from './lib/report.ts';
import { DEFAULT_SPEC, type WorkloadSpec } from './lib/workload.ts';

const S = 1000;
/** History is loaded past the default retention limits (100,000 events or 64 MiB a key) where a scenario needs it; the step budget stays at its default. */
const RAISED: Limits = { historyLimit: 'raised', stepBudget: 'default' };
/**
 * The evaluator from before incremental evaluation (`incremental: false`). Its step budget is lifted so that it
 * finishes on large keys: under the default budget it is denied there, which `probe-step-budget` measures.
 */
const RESCAN: Limits = { historyLimit: 'raised', stepBudget: 'raised', evaluation: 'rescan' };

export const GROUPS = {
  history: '1. History size, one hot key',
  rules: '2. Policy set size',
  keys: '3. Many keys in one engine',
  workers: '4. One engine per worker thread',
  stream: '5. Live stream under max_horizon',
  worst: '6. Worst cases',
  reference: '7. Reference implementation',
  postgres: '8. Postgres store',
} as const;

const size = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : n >= 1000 ? `${n / 1000}k` : String(n));
const spec = (over: Partial<WorkloadSpec>): WorkloadSpec => ({ ...DEFAULT_SPEC, ...over });

interface Run { decisions: number; rounds: number; budgetS: number }
function latency(id: string, group: string, title: string, over: Partial<WorkloadSpec>, eventsPerKey: number, keys: number, run: Run): LatencyScenario {
  return { kind: 'latency', id, group, title, spec: spec(over), eventsPerKey, keys, limits: RAISED, decisions: run.decisions, rounds: run.rounds, budgetMs: run.budgetS * S };
}
/** The same scenario, on the same input, by the rescanning evaluator. Fewer decisions where one takes long: the first N are the same requests. */
const rescan = <T extends LatencyScenario | StreamScenario | WorkersScenario>(sc: T, over: Partial<T> = {}): T =>
  ({ ...sc, id: sc.id + RESCAN_SUFFIX, limits: RESCAN, ...over });
/** Both evaluators, the indexed one first. */
const both = (sc: LatencyScenario, run: Partial<Run> = {}): LatencyScenario[] =>
  [sc, rescan(sc, { ...(run.decisions ? { decisions: run.decisions } : {}), ...(run.rounds ? { rounds: run.rounds } : {}), ...(run.budgetS ? { budgetMs: run.budgetS * S } : {}) })];

const FAMILIES: { name: string; label: string; over: Partial<WorkloadSpec> }[] = [
  { name: 'mixed', label: 'typical 10-rule set (windows 1m, 1h, 1h, 24h, 8h)', over: {} },
  { name: 'short', label: 'typical set, every window 1m (60 events)', over: { windows: 'short' } },
  { name: 'long', label: 'typical set, every window covers the whole history', over: { windows: 'long' } },
  { name: 'aggregate', label: 'aggregation-heavy set (counts, sums, distinct counts; windows 1m, 1h and 24h)', over: { mix: 'aggregate' } },
  // No temporal rule at all: what a decision costs before any window is looked at.
  { name: 'cedar', label: 'plain Cedar 10-rule set, no temporal rules', over: { mix: 'cedar' } },
];

function historyScenarios(quick: boolean): Scenario[] {
  const out: Scenario[] = [];
  const one = (f: (typeof FAMILIES)[number], n: number, run: Run) =>
    latency(`history-${f.name}-${size(n)}`, GROUPS.history, `${f.label}; ${n.toLocaleString('en-US')} events`, f.over, n, 1, run);
  if (quick) {
    const [mixed, ...others] = FAMILIES as [(typeof FAMILIES)[number], ...(typeof FAMILIES)];
    out.push(...both(one(mixed, 100, { decisions: 400, rounds: 2, budgetS: 20 })), one(mixed, 1000, { decisions: 400, rounds: 2, budgetS: 20 }),
      ...both(one(mixed, 10_000, { decisions: 400, rounds: 2, budgetS: 30 }), { decisions: 40 }),
      ...both(one(mixed, 100_000, { decisions: 400, rounds: 1, budgetS: 40 }), { decisions: 8 }));
    for (const f of others) {
      if (f.name === 'cedar') continue;
      out.push(one(f, 100, { decisions: 400, rounds: 2, budgetS: 20 }), ...both(one(f, 10_000, { decisions: 400, rounds: 2, budgetS: 30 }), { decisions: 40 }));
    }
    return out;
  }
  // [events, indexed decisions, rounds, budget; rescan decisions, rounds, budget]
  const plan: [n: number, run: Run, rescan: Run][] = [
    [100, { decisions: 1000, rounds: 3, budgetS: 60 }, { decisions: 1000, rounds: 3, budgetS: 60 }],
    [1000, { decisions: 1000, rounds: 3, budgetS: 90 }, { decisions: 1000, rounds: 3, budgetS: 90 }],
    [10_000, { decisions: 1000, rounds: 3, budgetS: 120 }, { decisions: 300, rounds: 3, budgetS: 180 }],
    [100_000, { decisions: 2000, rounds: 2, budgetS: 300 }, { decisions: 30, rounds: 1, budgetS: 300 }],
    [1_000_000, { decisions: 2000, rounds: 1, budgetS: 600 }, { decisions: 5, rounds: 1, budgetS: 600 }],
  ];
  for (const f of FAMILIES) for (const [n, run, slow] of plan) out.push(...both(one(f, n, run), slow));
  return out;
}

function ruleScenarios(quick: boolean): Scenario[] {
  const wide = (rules: number, run: Run, over: Partial<WorkloadSpec> = {}, tag = '') =>
    latency(`rules-wide-${size(rules)}${tag}`, GROUPS.rules,
      `${rules.toLocaleString('en-US')} rules, ${over.rulesPerAction ?? 'ten'} per action (a request is in scope of ${over.rulesPerAction ?? 'ten'})${over.pin === 'none' ? ', event schema with no partition pin' : ''}; 1,000 events`, { rules, ...over }, 1000, 1, run);
  const dense = (rules: number, run: Run) =>
    latency(`rules-dense-${size(rules)}`, GROUPS.rules, `${rules.toLocaleString('en-US')} rules, all on one action (a request evaluates every one); 1,000 events`, { rules, shape: 'dense' }, 1000, 1, run);
  if (quick) {
    return [...both(wide(100, { decisions: 200, rounds: 1, budgetS: 20 })), ...both(wide(1000, { decisions: 200, rounds: 1, budgetS: 30 })), ...both(dense(100, { decisions: 100, rounds: 1, budgetS: 30 }), { decisions: 30 })];
  }
  // One engine a round (100 decisions on 1,000 events): loading the large sets is what takes the time.
  const run = (budgetS: number): Run => ({ decisions: 100, rounds: 3, budgetS });
  return [
    ...both(wide(10, run(60))), ...both(wide(100, run(60))), ...both(wide(1000, run(120))), ...both(wide(5000, run(300))),
    // These rules are small enough that 10,000 of them stay under the reference's lowering budget, pinned or not (`probe-rule-limit` has a set that does not).
    ...both(wide(10_000, { decisions: 100, rounds: 2, budgetS: 420 })), ...both(wide(10_000, { decisions: 100, rounds: 2, budgetS: 420 }, { pin: 'none' }, '-unpinned')),
    // The same 10,000 rules over 50 actions instead of 1,000: load time follows the number of actions, and a request is in scope of 200 rules.
    ...both(wide(10_000, { decisions: 100, rounds: 2, budgetS: 420 }, { rulesPerAction: 200 }, '-50actions'), { decisions: 50 }),
    ...both(dense(100, run(120))), ...both(dense(1000, run(240)), { decisions: 50 }),
  ];
}

function keyScenarios(quick: boolean): Scenario[] {
  const many = (keys: number, perKey: number, decisions: number, budgetS: number, over: Partial<WorkloadSpec> = {}, tag = '', rounds = quick ? 1 : 3) =>
    latency(`keys-${size(keys)}x${size(perKey)}${tag}`, GROUPS.keys,
      `${keys.toLocaleString('en-US')} keys x ${perKey.toLocaleString('en-US')} events interleaved${over.pin === 'none' ? ', no partition pin (one shared history)' : ''}; typical set`,
      over, perKey, keys, { decisions, rounds, budgetS });
  if (quick) return both(many(100, 100, 200, 30));
  return [
    ...both(many(100, 100, 500, 120)), ...both(many(100, 1000, 500, 240), { decisions: 200 }), ...both(many(1000, 100, 500, 240)), ...both(many(10_000, 10, 500, 240)), ...both(many(20_000, 10, 500, 300)),
    // A million events in one engine, a hundred per key: what a small key pays for everyone else's history.
    ...both(many(10_000, 100, 500, 420, {}, '', 1), { decisions: 100 }),
    ...both(many(100, 1000, 200, 300, { pin: 'none' }, '-unpinned'), { decisions: 50 }),
  ];
}

function workerScenarios(quick: boolean): Scenario[] {
  const make = (workers: number): WorkersScenario => ({
    kind: 'workers', id: `workers-${workers}`, group: GROUPS.workers,
    title: `${workers} worker thread(s), each with its own engine holding 10 keys x 1,000 events; typical set`,
    spec: spec({}), workers, eventsPerKey: 1000, keys: 10, limits: RAISED, decisions: quick ? 300 : 3000, budgetMs: (quick ? 30 : 180) * S,
  });
  if (quick) return [1, 4].map(make);
  return [1, 2, 4, 8, 12].flatMap((w) => [make(w), rescan(make(w), { decisions: 1000 })]);
}

function streamScenarios(quick: boolean): Scenario[] {
  const make = (id: string, title: string, events: number, keys: number, horizon: string, budgetS: number): StreamScenario => ({
    kind: 'stream', id, group: GROUPS.stream, title, spec: spec({ maxHorizon: horizon }), events, keys, requestShare: 0.25, limits: RAISED, budgetMs: budgetS * S,
  });
  // The rescanning evaluator is given less time: where it cannot finish the stream, how far it got is the result.
  const pair = (sc: StreamScenario, budgetS: number) => [sc, rescan(sc, { budgetMs: budgetS * S })];
  if (quick) return pair(make('stream-10m-1key', '20,000 events on one key, max_horizon = 10m (600 events retained), one in four a request', 20_000, 1, '10m', 40), 40);
  return [
    ...pair(make('stream-10m-1key-1M', '1,000,000 events on one key, max_horizon = 10m (600 events retained), one in four a request', 1_000_000, 1, '10m', 300), 120),
    ...pair(make('stream-1h-1key-1M', '1,000,000 events on one key, max_horizon = 1h (3,600 events retained), one in four a request', 1_000_000, 1, '1h', 300), 120),
    ...pair(make('stream-1h-100keys-1M', '1,000,000 events over 100 keys, max_horizon = 1h (up to 360,000 events retained), one in four a request', 1_000_000, 100, '1h', 300), 120),
  ];
}

function worstCases(quick: boolean): Scenario[] {
  const probe = (name: ProbeScenario['probe'], title: string, budgetS: number): ProbeScenario =>
    ({ kind: 'probe', id: `probe-${name}`, group: GROUPS.worst, title, probe: name, quick, budgetMs: budgetS * S });
  return [
    probe('step-budget', 'How long a decision that runs out of steps takes to come back', quick ? 60 : 600),
    probe('budget-worst', 'The slowest decision the default options allow, and the ordinary workloads the default budget admits', quick ? 120 : 600),
    probe('rule-limit', 'How many temporal rules a pinned event schema admits, and what a decision costs under them', quick ? 60 : 420),
    probe('rescan-read', 'What the rescanning evaluator pays for each stored event', quick ? 60 : 300),
    probe('load-actions', 'Policy load time against the number of actions', quick ? 60 : 300),
    probe('aggregate-rules', 'The aggregation rules one at a time, against the size of the key', quick ? 60 : 420),
    probe('like', '`like` against hostile patterns and inputs', quick ? 30 : 180),
    probe('nesting', 'Deeply nested policies, schemas, traces and events', quick ? 40 : 180),
    probe('history-limit', 'What happens at the default history limit', quick ? 40 : 120),
  ];
}

const reference = (target: ReferenceScenario['target'], title: string, quick: boolean): ReferenceScenario =>
  ({ kind: 'reference', id: `reference-${target}`, group: GROUPS.reference, title, target, quick, budgetMs: (quick ? 120 : 900) * S });

/**
 * `PostgresEngine` against the server at DOGWOOD_PG_URL; skipped, with the reason, when that is unset. Each comes with
 * the engine's window cache on (its default: decisions are evaluated from indexes kept on the cached window) and, as
 * `@rescan`, with `cache: false` (every decision reads its key's whole window and rescans it).
 */
function postgresScenarios(quick: boolean): Scenario[] {
  const base = { kind: 'postgres', group: GROUPS.postgres, spec: spec({}) } as const;
  const pair = (sc: PostgresScenario, off: Partial<PostgresScenario> = {}): PostgresScenario[] =>
    [sc, { ...sc, id: sc.id + RESCAN_SUFFIX, cache: false, title: `${sc.title}; window cache off`, ...off }];
  const one = (events: number, decisions: number, budgetS: number): PostgresScenario => ({
    ...base, id: `postgres-latency-${size(events)}`, test: 'latency', eventsPerKey: events, keys: 1, clients: 1, processes: 0, hot: false, cache: true, raiseLimits: events >= 50_000,
    operations: decisions, appends: quick ? 50 : 200, requestShare: 1, budgetMs: budgetS * S,
    title: `one caller, one key holding ${events.toLocaleString('en-US')} events${events >= 50_000 ? ' (retention limits lifted)' : ''}: decisions, then history-only appends; typical set`,
  });
  const writers = (hot: boolean, clients: number, processes = 0): PostgresScenario => {
    const keys = hot ? 1 : 64, operations = quick ? 400 : hot ? 1000 : 4000;
    return {
      ...base, id: `postgres-${hot ? 'hot-key' : 'many-keys'}-c${clients}${processes ? `-p${processes}` : ''}`, test: 'writers', eventsPerKey: 100, keys, clients, processes, hot, cache: true,
      operations, appends: 0, requestShare: 0.25, budgetMs: (quick ? 40 : 180) * S,
      title: `${clients} call(s) in flight${processes ? ` from ${processes} processes, each with its own engine, cache and pool` : ''}, ${hot
        ? `all on one key that grows from 100 to ${(100 + operations).toLocaleString('en-US')} events`
        : '64 keys of 100 events, no two calls on one key'}; ${operations.toLocaleString('en-US')} events, one in four a request`,
    };
  };
  if (quick) return [...pair(one(100, 100, 40)), ...pair(one(1000, 100, 60), { operations: 50 }), ...pair(writers(false, 4)), ...pair(writers(false, 4, 2)), ...pair(writers(true, 4))];
  return [
    ...pair(one(100, 500, 120)), ...pair(one(1000, 500, 180)), ...pair(one(10_000, 500, 420), { operations: 100 }), ...pair(one(100_000, 500, 600), { operations: 10, appends: 20 }),
    ...[1, 4, 16, 64].flatMap((c) => pair(writers(false, c))), ...pair(writers(false, 16, 4)), ...pair(writers(false, 64, 4)),
    ...[1, 4, 16, 64].flatMap((c) => pair(writers(true, c))), ...pair(writers(true, 16, 4)),
  ];
}

export interface Matrix { scenarios: Scenario[]; notRun: string[] }

export function matrix(mode: 'quick' | 'full'): Matrix {
  const quick = mode === 'quick';
  const scenarios: Scenario[] = [
    ...historyScenarios(quick), ...ruleScenarios(quick), ...keyScenarios(quick), ...workerScenarios(quick), ...streamScenarios(quick), ...worstCases(quick),
    ...(quick ? [] : [reference('cli', 'Reference CLI (`dogwood replay`), whole-trace', false), reference('wasm', '@aws/dogwood-wasm live authorizer, per call', false)]),
    ...postgresScenarios(quick),
  ];
  const notRun = quick
    ? [
      'histories of 1,000,000 events, 1,000,000-event streams, rule sets above 1,000 rules (with the 10,000-rule set the validator refuses), 20,000 keys, 8/12 worker threads and the rescanning evaluator on worker threads: full mode only',
      'reference CLI and wasm comparison: full mode only (`node --expose-gc bench/run.ts --only reference`)',
    ]
    : [];
  return { scenarios, notRun };
}
