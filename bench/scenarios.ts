/**
 * The scenario matrix. `full` is the matrix BRIEF.md asks for; `quick` is a
 * cut-down pass over the same code paths that finishes in a couple of minutes.
 *
 * Budgets are wall-clock limits for one scenario's process. A scenario that
 * cannot finish inside its budget is reported as such, with how far it got.
 */
import type { LatencyScenario, Limits, PostgresScenario, ProbeScenario, ReferenceScenario, Scenario, StreamScenario, WorkersScenario } from './lib/types.ts';
import { DEFAULT_SPEC, type WorkloadSpec } from './lib/workload.ts';

const S = 1000;
/** History is loaded past the default retention limits (100,000 events or 64 MiB a key) where a scenario needs it; the step budget stays at its default. */
const RAISED: Limits = { historyLimit: 'raised', stepBudget: 'default' };
const UNBUDGETED: Limits = { historyLimit: 'raised', stepBudget: 'raised' };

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

function latency(id: string, group: string, title: string, over: Partial<WorkloadSpec>, eventsPerKey: number, keys: number,
  run: { decisions: number; rounds: number; budgetS: number; limits?: Limits }): LatencyScenario {
  return { kind: 'latency', id, group, title, spec: spec(over), eventsPerKey, keys, limits: run.limits ?? RAISED, decisions: run.decisions, rounds: run.rounds, budgetMs: run.budgetS * S };
}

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
  const plan: [n: number, decisions: number, rounds: number, budgetS: number][] = quick
    ? [[100, 200, 2, 20], [1000, 200, 2, 20], [10_000, 40, 2, 30]]
    : [[100, 1000, 3, 60], [1000, 1000, 3, 90], [10_000, 300, 3, 180], [100_000, 30, 3, 300], [1_000_000, 10, 1, 420]];
  for (const f of FAMILIES) {
    if (quick && f.name === 'cedar') continue;
    if (quick && f.name !== 'mixed') {
      out.push(latency(`history-${f.name}-10k`, GROUPS.history, `${f.label}; 10,000 events`, f.over, 10_000, 1, { decisions: 40, rounds: 2, budgetS: 30 }));
      continue;
    }
    for (const [n, decisions, rounds, budgetS] of plan) {
      out.push(latency(`history-${f.name}-${size(n)}`, GROUPS.history, `${f.label}; ${n.toLocaleString('en-US')} events`, f.over, n, 1, { decisions, rounds, budgetS }));
    }
  }
  if (quick) {
    out.push(latency('history-mixed-100k', GROUPS.history, `${FAMILIES[0]!.label}; 100,000 events`, {}, 100_000, 1, { decisions: 8, rounds: 1, budgetS: 40 }));
  } else {
    // The same large histories with the step budget lifted, to see the raw cost where the default budget turns decisions into denies.
    for (const f of [FAMILIES[0]!, FAMILIES[2]!, FAMILIES[3]!]) {
      for (const [n, decisions, budgetS] of [[100_000, 20, 240], [1_000_000, 5, 600]] as const) {
        out.push(latency(`history-${f.name}-${size(n)}-unbudgeted`, GROUPS.history, `${f.label}; ${n.toLocaleString('en-US')} events; step budget lifted`, f.over, n, 1,
          { decisions, rounds: 1, budgetS, limits: UNBUDGETED }));
      }
    }
  }
  return out;
}

function ruleScenarios(quick: boolean): Scenario[] {
  const wide = (rules: number, decisions: number, budgetS: number) =>
    latency(`rules-wide-${size(rules)}`, GROUPS.rules, `${rules.toLocaleString('en-US')} rules, ten per action (a request is in scope of ten); 1,000 events`, { rules }, 1000, 1, { decisions, rounds: quick ? 1 : 3, budgetS });
  const dense = (rules: number, decisions: number, budgetS: number) =>
    latency(`rules-dense-${size(rules)}`, GROUPS.rules, `${rules.toLocaleString('en-US')} rules, all on one action (a request evaluates every one); 1,000 events`, { rules, shape: 'dense' }, 1000, 1, { decisions, rounds: quick ? 1 : 3, budgetS });
  if (quick) return [wide(100, 100, 20), wide(1000, 100, 30), dense(100, 30, 30)];
  return [wide(10, 500, 60), wide(100, 500, 60), wide(1000, 500, 120), wide(10_000, 300, 300), dense(100, 200, 120), dense(1000, 50, 240), dense(10_000, 10, 420)];
}

function keyScenarios(quick: boolean): Scenario[] {
  const many = (keys: number, perKey: number, decisions: number, budgetS: number, over: Partial<WorkloadSpec> = {}, tag = '', rounds = quick ? 1 : 3) =>
    latency(`keys-${size(keys)}x${size(perKey)}${tag}`, GROUPS.keys,
      `${keys.toLocaleString('en-US')} keys x ${perKey.toLocaleString('en-US')} events interleaved${over.pin === 'none' ? ', no partition pin (one shared history)' : ''}; typical set`,
      over, perKey, keys, { decisions, rounds, budgetS });
  if (quick) return [many(100, 100, 100, 30)];
  return [
    many(100, 1000, 200, 240), many(1000, 100, 200, 240), many(10_000, 10, 200, 240),
    many(1000, 300, 50, 420),
    // A million events in one engine, a hundred per key: what a small key pays for everyone else's history.
    many(10_000, 100, 10, 420, {}, '', 1),
    many(100, 1000, 50, 300, { pin: 'none' }, '-unpinned'),
  ];
}

function workerScenarios(quick: boolean): Scenario[] {
  const make = (workers: number): WorkersScenario => ({
    kind: 'workers', id: `workers-${workers}`, group: GROUPS.workers,
    title: `${workers} worker thread(s), each with its own engine holding 10 keys x 1,000 events; typical set`,
    spec: spec({}), workers, eventsPerKey: 1000, keys: 10, limits: RAISED, decisions: quick ? 150 : 1500, budgetMs: (quick ? 30 : 180) * S,
  });
  return (quick ? [1, 4] : [1, 2, 4, 8, 12]).map(make);
}

function streamScenarios(quick: boolean): Scenario[] {
  const make = (id: string, title: string, events: number, keys: number, horizon: string, budgetS: number): StreamScenario => ({
    kind: 'stream', id, group: GROUPS.stream, title, spec: spec({ maxHorizon: horizon }), events, keys, requestShare: 0.25, limits: RAISED, budgetMs: budgetS * S,
  });
  if (quick) return [make('stream-10m-1key', '20,000 events on one key, max_horizon = 10m (600 events retained), one in four a request', 20_000, 1, '10m', 40)];
  return [
    make('stream-10m-1key-1M', '1,000,000 events on one key, max_horizon = 10m (600 events retained), one in four a request', 1_000_000, 1, '10m', 300),
    make('stream-1h-1key-1M', '1,000,000 events on one key, max_horizon = 1h (3,600 events retained), one in four a request', 1_000_000, 1, '1h', 300),
    make('stream-1h-100keys-1M', '1,000,000 events over 100 keys, max_horizon = 1h (up to 360,000 events retained), one in four a request', 1_000_000, 100, '1h', 300),
  ];
}

function worstCases(quick: boolean): Scenario[] {
  const probe = (name: ProbeScenario['probe'], title: string, budgetS: number): ProbeScenario =>
    ({ kind: 'probe', id: `probe-${name}`, group: GROUPS.worst, title, probe: name, quick, budgetMs: budgetS * S });
  return [
    probe('step-budget', 'How long a step-budget deny takes to come back', quick ? 40 : 120),
    probe('unticked-scan', 'Work the step budget does not count', quick ? 40 : 300),
    probe('like', '`like` against hostile patterns and inputs', quick ? 30 : 180),
    probe('nesting', 'Deeply nested policies, schemas, traces and events', quick ? 40 : 180),
    probe('history-limit', 'What happens at the default history limit', quick ? 40 : 120),
  ];
}

const reference = (target: ReferenceScenario['target'], title: string, quick: boolean): ReferenceScenario =>
  ({ kind: 'reference', id: `reference-${target}`, group: GROUPS.reference, title, target, quick, budgetMs: (quick ? 120 : 900) * S });

/** `PostgresEngine` against the server at DOGWOOD_PG_URL; skipped, with the reason, when that is unset. */
function postgresScenarios(quick: boolean): Scenario[] {
  const base = { kind: 'postgres', group: GROUPS.postgres, spec: spec({}) } as const;
  const one = (events: number, decisions: number, budgetS: number): PostgresScenario => ({
    ...base, id: `postgres-latency-${size(events)}`, test: 'latency', eventsPerKey: events, keys: 1, clients: 1, threads: 0, hot: false,
    operations: decisions, appends: quick ? 50 : 200, requestShare: 1, budgetMs: budgetS * S,
    title: `one caller, one key holding ${events.toLocaleString('en-US')} events: decisions, then history-only appends; typical set`,
  });
  const writers = (hot: boolean, clients: number, threads = 0): PostgresScenario => {
    const keys = hot ? 1 : 64, operations = quick ? 400 : hot ? 1000 : 4000;
    return {
      ...base, id: `postgres-${hot ? 'hot-key' : 'many-keys'}-c${clients}${threads ? `-t${threads}` : ''}`, test: 'writers', eventsPerKey: 100, keys, clients, threads, hot,
      operations, appends: 0, requestShare: 0.25, budgetMs: (quick ? 40 : 180) * S,
      title: `${clients} call(s) in flight${threads ? ` from ${threads} threads, each with its own engine and pool` : ''}, ${hot
        ? `all on one key that grows from 100 to ${(100 + operations).toLocaleString('en-US')} events`
        : '64 keys of 100 events, no two calls on one key'}; ${operations.toLocaleString('en-US')} events, one in four a request`,
    };
  };
  if (quick) return [one(100, 100, 40), one(1000, 50, 60), writers(false, 4), writers(true, 4)];
  return [
    one(100, 300, 120), one(1000, 300, 180), one(10_000, 100, 420),
    ...[1, 4, 16, 64].map((c) => writers(false, c)), writers(false, 64, 4),
    ...[1, 4, 16, 64].map((c) => writers(true, c)), writers(true, 16, 4),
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
      'histories above 10,000 events (except one 100,000-event scenario), 1,000,000-event streams, 10,000-rule sets and 8/12 worker threads: full mode only',
      'reference CLI and wasm comparison: full mode only (`node --expose-gc bench/run.ts --only reference`)',
    ]
    : [];
  return { scenarios, notRun };
}
