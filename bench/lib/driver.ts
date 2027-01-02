/**
 * The one seam between the benchmarks and the engine. Everything under
 * `bench/` reaches the engine through `buildEngine`, and only through the
 * package's public entry point, so a change to the engine's construction or
 * to `process` needs a change here and nowhere else.
 *
 * `process` is synchronous today. If it becomes asynchronous, the measured
 * loops in `measure.ts` must await it; they assert on the first call.
 */
import { Engine, MemoryStore, type Event, type Options, type Outcome } from '../../src/index.ts';
import type { Limits } from './types.ts';
import { cedarSchema, eventSchema, policies, type WorkloadSpec } from './workload.ts';

export interface Driver { process(ev: Event): Outcome; plan(): ReturnType<Engine['plan']> }

/** Large enough that no limit is reached by any scenario. */
const RAISED = Number.MAX_SAFE_INTEGER;

/**
 * Every retention limit lifted: events per key (`historyLimit`), bytes per
 * key (`maxWindowBytes`) and the in-memory store's caps over all keys. The
 * defaults stop a key at 100,000 events or 64 MiB, whichever comes first, and
 * the store at 1,000,000 events or 1 GiB; `probe-history-limit` measures
 * them. A scenario lifts them to time evaluation on a history the defaults
 * would refuse, and its report says so.
 */
export const unlimitedHistory = (): Pick<Options, 'historyLimit' | 'maxWindowBytes' | 'store'> =>
  ({ ...UNLIMITED_PER_KEY, store: unlimitedStore() });
/** The per-key part. `buildEngine` adds a store of its own to options that carry it. */
export const UNLIMITED_PER_KEY = { historyLimit: RAISED, maxWindowBytes: RAISED } as const;
const unlimitedStore = () => new MemoryStore({ maxEvents: RAISED, maxBytes: RAISED });

export interface Sources { policies: string; schema: string; eventSchema: string }
export const sources = (spec: WorkloadSpec): Sources => ({ policies: policies(spec), schema: cedarSchema(spec), eventSchema: eventSchema(spec) });

export function engineOptions(src: Sources, limits: Limits, overrides: Partial<Options> = {}): Options {
  const options: Options = { ...src };
  if (limits.historyLimit === 'raised') Object.assign(options, UNLIMITED_PER_KEY);
  if (limits.stepBudget === 'raised') options.stepBudget = RAISED;
  if (limits.evaluation === 'rescan' || forceRescan) options.incremental = false;
  return { ...options, ...overrides };
}

/**
 * Test hooks for the scaling-shape check, read once from the environment. They slow the
 * benchmark's calls into the engine from outside; nothing under `src/` changes.
 *
 * - `BENCH_INJECT_SLOWDOWN=<factor>`: every `process` call takes `factor`
 *   times as long (a uniform regression).
 * - `BENCH_INJECT_QUADRATIC=1`: every decision also spins for 0.1 ns times
 *   the square of the number of events already seen (a complexity regression:
 *   nothing at a few hundred events, 10 ms at 10,000, a second at 100,000).
 * - `BENCH_INJECT_RESCAN=1`: every engine is built with `incremental: false`,
 *   as if the indexes had stopped being used.
 */
const slowdown = Number(process.env['BENCH_INJECT_SLOWDOWN'] ?? '1');
const quadratic = process.env['BENCH_INJECT_QUADRATIC'] === '1';
const forceRescan = process.env['BENCH_INJECT_RESCAN'] === '1';
export const injection: string | null =
  slowdown > 1 ? `BENCH_INJECT_SLOWDOWN=${slowdown}` : quadratic ? 'BENCH_INJECT_QUADRATIC=1' : forceRescan ? 'BENCH_INJECT_RESCAN=1' : null;

function spinUntil(deadline: number): void { while (performance.now() < deadline); }

class Slowed implements Driver {
  private seen = 0;
  private inner: Engine;
  constructor(inner: Engine) { this.inner = inner; }
  plan(): ReturnType<Engine['plan']> { return this.inner.plan(); }
  process(ev: Event): Outcome {
    const start = performance.now();
    const out = this.inner.process(ev);
    const took = performance.now() - start;
    if (slowdown > 1) spinUntil(start + took * slowdown);
    if (quadratic && out.decision) spinUntil(performance.now() + this.seen * this.seen * 1e-7);
    this.seen++;
    return out;
  }
}

/** Build an engine; throws whatever the engine throws. */
export function buildEngine(options: Options): Driver {
  // A store holds history and options are reused from round to round, so every engine gets a store of its own.
  const engine = new Engine(options.historyLimit === RAISED && options.store === undefined ? { ...options, store: unlimitedStore() } : options);
  return slowdown > 1 || quadratic ? new Slowed(engine) : engine;
}
