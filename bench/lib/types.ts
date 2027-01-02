/** The shapes written to `bench/results/*.json`. `compare.ts` and `report.ts` read nothing else. */
import type { Event, Options } from '../../src/index.ts';
import type { Machine } from './machine.ts';
import type { Summary } from './stats.ts';
import type { WorkloadSpec } from './workload.ts';

/** `default` leaves the engine option unset; `raised` lifts it out of the way so it is not what is measured. */
/** `historyLimit: 'raised'` lifts every retention limit (events and bytes per key, and the in-memory store's caps), not only `Options.historyLimit`. */
/**
 * `evaluation`: `indexed` is the engine's default (`incremental: true`: plans over per-key indexes and a policy index);
 * `rescan` is `incremental: false`, the evaluator from before incremental evaluation, which walks the window and
 * considers every policy. Absent means `indexed`.
 */
export interface Limits { historyLimit: 'default' | 'raised'; stepBudget: 'default' | 'raised'; evaluation?: 'indexed' | 'rescan' }
export const DEFAULT_LIMITS: Limits = { historyLimit: 'default', stepBudget: 'default' };

interface Base {
  id: string;
  /** Section of the report. */
  group: string;
  title: string;
  /** Wall-clock budget for the whole scenario, in milliseconds. The runner kills the scenario's process after it. */
  budgetMs: number;
}
export interface LatencyScenario extends Base {
  kind: 'latency';
  spec: WorkloadSpec;
  eventsPerKey: number;
  keys: number;
  limits: Limits;
  /** Measured decisions wanted per round. */
  decisions: number;
  rounds: number;
  /** The policy set is expected to be refused at load with an error containing this; loading it is then the failure. */
  expectLoadError?: string;
}
export interface StreamScenario extends Base {
  kind: 'stream';
  spec: WorkloadSpec;
  /** Events in the stream, over all keys. */
  events: number;
  keys: number;
  /** Fraction of stream positions that are decision requests. */
  requestShare: number;
  limits: Limits;
}
export interface WorkersScenario extends Base {
  kind: 'workers';
  spec: WorkloadSpec;
  workers: number;
  eventsPerKey: number;
  /** Keys held by each worker's engine. */
  keys: number;
  limits: Limits;
  /** Measured decisions per worker. */
  decisions: number;
}
export interface ProbeScenario extends Base {
  kind: 'probe';
  probe: 'step-budget' | 'like' | 'nesting' | 'history-limit' | 'rule-limit' | 'rescan-read' | 'load-actions' | 'aggregate-rules' | 'budget-worst';
  /** Smaller sizes, for `--quick`. */
  quick: boolean;
}
export interface ReferenceScenario extends Base {
  kind: 'reference';
  target: 'cli' | 'wasm';
  quick: boolean;
}
export interface PostgresScenario extends Base {
  kind: 'postgres';
  /** `latency`: one caller, one key. `writers`: `clients` calls in flight at once. */
  test: 'latency' | 'writers';
  spec: WorkloadSpec;
  /** Live events on each key before anything is measured. */
  eventsPerKey: number;
  keys: number;
  clients: number;
  /** Separate operating-system processes the clients are spread over, each with its own engine, window cache and pool; 0 keeps them all in the scenario's own process. */
  processes: number;
  /** The engine's per-process window cache, which is also what indexes are kept on. Off is `cache: false`: every decision reads and rescans its key's window. */
  cache: boolean;
  /** Retention limits lifted on the engine (a key above 100,000 events or 64 MiB). */
  raiseLimits?: boolean;
  /** Every client writes to key 0. Otherwise no two calls in flight share a key. */
  hot: boolean;
  /** `latency`: decisions measured. `writers`: events sent, over all clients. */
  operations: number;
  /** `latency` only: history-only appends measured after the decisions. */
  appends: number;
  /** `writers` only: share of events that are decision requests. */
  requestShare: number;
}
/** No scenario is a placeholder any more; the kind stays so that older result files still read. */
export interface PlaceholderScenario extends Base { kind: 'placeholder'; reason: string }
export type Scenario = LatencyScenario | StreamScenario | WorkersScenario | ProbeScenario | ReferenceScenario | PostgresScenario | PlaceholderScenario;

export type Status =
  /** Ran to completion. */
  | 'ok'
  /** Produced measurements but not everything asked for; `notes` says what is missing. */
  | 'partial'
  /** Ran out of its wall-clock budget before producing the measurement; `notes` says where. */
  | 'did-not-finish'
  /** The scenario's process crashed or threw; `notes` has the error. */
  | 'failed'
  | 'not-implemented'
  /** A prerequisite outside this repository was missing (for example the reference CLI). */
  | 'skipped';

export interface Table { title: string; columns: string[]; rows: (string | number)[][] }

export interface ScenarioResult {
  id: string;
  group: string;
  title: string;
  kind: Scenario['kind'];
  params: Record<string, string | number | boolean>;
  status: Status;
  notes: string[];
  wallMs: number;
  budgetMs: number;
  /** The last phase the scenario reported (useful when it did not finish). */
  phase?: string;
  /** `new Engine(...)`, milliseconds. */
  load?: { rules: number; policyBytes: number; ms: Summary; /** `heapUsed` growth from building one engine, after a forced GC. */ heapMB?: number };
  ingest?: {
    events: number;
    recorded: number;
    rejected: number;
    firstRejection?: string;
    /** Zero-based position in the stream of the first refused event. */
    firstRejectionAt?: number;
    /** Time inside `process`, excluding event generation. */
    engineMs: number;
    eventsPerSec: number;
  };
  memory?: {
    /** Events the engine still holds, computed from the stream and `max_horizon` (the engine does not expose it). */
    retainedEvents: number;
    /** 0 when too few events are retained for the figure to mean anything. */
    heapBytesPerEvent: number;
    rssBytesPerEvent: number;
    heapUsedMB: number;
    rssMB: number;
    peakRssMB: number;
  };
  /** Decision latency in milliseconds, pooled over rounds, with each round's own figures for the spread. */
  latency?: Summary & { rounds: { n: number; p50: number; p99: number }[] };
  throughput?: { decisionsPerSec: number; eventsPerSec?: number };
  verdicts?: {
    decisions: number;
    allow: number;
    deny: number;
    /** Denies decided by a `forbid` rule that held (no error). The rest of the error-free denies had no `permit` that held. */
    forbidden?: number;
    /** Denies that carry an error: an evaluation error (for example an exhausted step budget) or a request that was refused. */
    errors: number;
    firstError?: string;
    /** Digest of the first N verdicts and their determining rules, keyed by N. Equal workloads must give equal digests. */
    digest: Record<string, string>;
  };
  tables?: Table[];
  /** Named scalars a before/after comparison can line up. */
  metrics?: Record<string, number>;
}

export interface RunFile {
  format: 'dogwood-ts-bench/1';
  /** `WORKLOAD_VERSION` of the generators that made the input. Absent in files from before it existed (version 1). */
  workload?: number;
  mode: 'quick' | 'full';
  machine: Machine;
  /** Load averages when the run finished. */
  loadAverageEnd: number[];
  wallSeconds: number;
  /** Anything deliberately not run in this mode, so nothing is skipped silently. */
  notRun: string[];
  results: ScenarioResult[];
}

/** Messages from a scenario's process to the runner. */
export type ChildMessage =
  | { type: 'phase'; phase: string }
  | { type: 'partial'; result: ScenarioResult }
  | { type: 'result'; result: ScenarioResult };

export interface Reporter {
  phase(name: string): void;
  /** Hand the runner what has been measured so far, in case the budget ends the process. */
  partial(result: ScenarioResult): void;
}

/** One decision to measure: the last event of `trace` is decided; the ones before it are its history. */
export interface Shaped {
  name: string; schema: string; policies: string; trace: () => Event[]; options?: Partial<Options>;
  /** A key filled as far as the default limits allow with `history(i)`, one event a second; then `decide(n)` is decided on it. */
  long?: { history: (i: number) => Event; decide: (n: number) => Event };
}
