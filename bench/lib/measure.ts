/**
 * The measured loops: decision latency at a fixed history size, a mixed live
 * stream, and several engines in worker threads.
 *
 * Every figure comes from `performance.now()` deltas around a single
 * `process` call (event generation is outside the timed region). Samples are
 * kept exactly and percentiles are nearest-rank, so there is no bucket error.
 */
import { Worker } from 'node:worker_threads';
import type { Event, Outcome } from '../../src/index.ts';
import { buildEngine, engineOptions, injection, sources, type Driver, type Sources } from './driver.ts';
import { memoryAfterGc, peakRss } from './machine.ts';
import { fnv1a, mix32 } from './prng.ts';
import { Samples, summarize } from './stats.ts';
import type { LatencyScenario, Limits, Reporter, Scenario, ScenarioResult, StreamScenario, WorkersScenario } from './types.ts';
import { historyEvent, requestEvent, seconds, streamEvent, type WorkloadSpec } from './workload.ts';

const now = () => performance.now();
const MB = 2 ** 20;
/** Stop loading history when the process reaches this resident size, and say so. */
export const RSS_CAP_BYTES = Number(process.env['BENCH_RSS_CAP_MB'] ?? 2600) * MB;
const BATCH = 256;
const round = (n: number, digits = 3) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);

export function baseResult(sc: Scenario, params: ScenarioResult['params']): ScenarioResult {
  const notes = injection ? [`the benchmark wrapper was slowed on purpose (${injection}); these are not real measurements`] : [];
  return { id: sc.id, group: sc.group, title: sc.title, kind: sc.kind, params, status: 'ok', notes, wallMs: 0, budgetMs: sc.budgetMs };
}

export const specParams = (spec: WorkloadSpec, limits: Limits): ScenarioResult['params'] => ({
  rules: spec.rules, shape: spec.shape, mix: spec.mix, windows: spec.windows, pin: spec.pin,
  maxHorizon: spec.maxHorizon ?? 'none', seed: spec.seed, historyLimit: limits.historyLimit, stepBudget: limits.stepBudget,
  evaluation: limits.evaluation ?? 'indexed',
});

/**
 * A plan summary in words. `enumerating` is a condition whose loops all read
 * an index and which holds a count or a sum that reads every matching event
 * in its window (a count of distinct values): its cost follows the window.
 */
export function summaryText(s: ReturnType<Driver['plan']>['summary']): string {
  return `${s.indexed} indexed, ${s.enumerating} enumerating, ${s.partial} partial, ${s.rescan} rescanned`;
}
/** How the engine says it will evaluate the temporal conditions of its policy set. */
export function planText(driver: Driver): string {
  const s = driver.plan().summary;
  return `${s.conditions} temporal conditions: ${summaryText(s)}`;
}

// ---------------------------------------------------------------- verdicts

/** Tallies verdicts and digests the first N of them, with their determining rules. */
/** Prefix lengths at which the digest is kept, so that runs of different lengths can be compared on what they share. */
const MARKS = new Set([5, 8, 10, 20, 30, 40, 50, 100, 200, 300, 400, 500, 1000, 2000]);
export class Verdicts {
  decisions = 0; allow = 0; deny = 0; forbidden = 0; errors = 0;
  firstError: string | undefined;
  private hash = 0x811c9dc5;
  private marks: Record<string, string> = {};
  add(out: Outcome): void {
    const d = out.decision;
    if (!d) throw new Error('a decision event returned no decision');
    const tag = d.allowed ? 'A' : d.errors.length ? 'E' : 'D';
    if (d.allowed) this.allow++; else this.deny++;
    if (d.errors.length) { this.errors++; this.firstError ??= d.errors[0]; }
    else if (!d.allowed && d.rules.length) this.forbidden++;
    this.hash = fnv1a(`${tag}${d.rules.join(',')};`, this.hash);
    this.decisions++;
    if (MARKS.has(this.decisions)) this.marks[String(this.decisions)] = this.hex();
  }
  private hex(): string { return this.hash.toString(16).padStart(8, '0'); }
  digest(): Record<string, string> { return { ...this.marks, [String(this.decisions)]: this.hex() }; }
  result(): NonNullable<ScenarioResult['verdicts']> {
    const out: NonNullable<ScenarioResult['verdicts']> = { decisions: this.decisions, allow: this.allow, deny: this.deny, forbidden: this.forbidden, errors: this.errors, digest: this.digest() };
    if (this.firstError !== undefined) out.firstError = this.firstError;
    return out;
  }
}

/**
 * Say so when a scenario's decisions are not what they look like: denied with
 * errors, or all one way. Latency of a deny for a refused request says nothing
 * about evaluation, so nobody should have to find that out from the counts.
 */
export function noteVerdicts(res: ScenarioResult): void {
  const v = res.verdicts;
  if (!v) return;
  if (v.errors) res.notes.push(`${v.errors} of ${v.decisions} decisions were denied with an error: "${v.firstError}"`);
  if (v.decisions >= 30 && v.errors < v.decisions && (v.allow === 0 || v.allow === v.decisions)) {
    res.notes.push(`one-sided verdicts: all ${v.decisions} decisions were ${v.allow ? 'allowed' : 'denied'}`);
  }
}

// ---------------------------------------------------------------- history loading

export interface Preload {
  /** Events offered, over all keys. */
  events: number;
  recorded: number;
  rejected: number;
  firstRejection?: string;
  firstRejectionAt?: number;
  engineMs: number;
  /** History rounds completed (events per key reached). */
  reached: number;
  stopped?: 'deadline' | 'memory';
}

/** Feed `eventsPerKey` history events for each of `keys` keys, interleaved by key, one second apart per key. */
export function preload(driver: Driver, spec: WorkloadSpec, eventsPerKey: number, keys: number, deadline: number, firstKey = 0): Preload {
  const out: Preload = { events: 0, recorded: 0, rejected: 0, engineMs: 0, reached: 0 };
  const batch: Event[] = [];
  const flush = () => {
    const start = now();
    for (const ev of batch) {
      const o = driver.process(ev);
      if ((o as unknown) instanceof Promise) throw new Error('Engine.process is asynchronous now: update bench/lib/measure.ts to await it');
      if (o.recorded) out.recorded++;
      else {
        if (out.rejected === 0) { out.firstRejection = o.reason ?? 'no reason given'; out.firstRejectionAt = out.events; }
        out.rejected++;
      }
      out.events++;
    }
    out.engineMs += now() - start;
    batch.length = 0;
  };
  for (let i = 0; i < eventsPerKey; i++) {
    for (let k = 0; k < keys; k++) {
      batch.push(historyEvent(spec, firstKey + k, i));
      if (batch.length === BATCH) {
        flush();
        if (now() > deadline) { out.stopped = 'deadline'; out.reached = i; return out; }
        if ((out.events & 0x3fff) < BATCH && process.memoryUsage.rss() > RSS_CAP_BYTES) { out.stopped = 'memory'; out.reached = i; return out; }
      }
    }
  }
  flush();
  out.reached = eventsPerKey;
  return out;
}

function ingestResult(p: Preload): NonNullable<ScenarioResult['ingest']> {
  const out: NonNullable<ScenarioResult['ingest']> = {
    events: p.events, recorded: p.recorded, rejected: p.rejected, engineMs: round(p.engineMs, 1), eventsPerSec: Math.round(p.events / (p.engineMs / 1000)),
  };
  if (p.firstRejection !== undefined) { out.firstRejection = p.firstRejection; out.firstRejectionAt = p.firstRejectionAt!; }
  return out;
}

/** Events the engine still holds after a stream of `perKey` one-per-second events per key. */
function retained(spec: WorkloadSpec, recorded: number, perKey: number, keys: number): number {
  if (!spec.maxHorizon) return recorded;
  return Math.min(recorded, keys * Math.min(perKey, seconds(spec.maxHorizon) + 1));
}

function memoryResult(before: { heapUsed: number; rss: number }, events: number): NonNullable<ScenarioResult['memory']> {
  const after = memoryAfterGc();
  return {
    retainedEvents: events,
    heapBytesPerEvent: events ? Math.round((after.heapUsed - before.heapUsed) / events) : 0,
    rssBytesPerEvent: events ? Math.round((after.rss - before.rss) / events) : 0,
    heapUsedMB: round(after.heapUsed / MB, 1),
    rssMB: round(after.rss / MB, 1),
    peakRssMB: round(peakRss() / MB, 1),
  };
}

/** Run some decisions on a small throwaway engine so the engine's code is compiled before anything is timed. */
function warmJit(src: Sources, spec: WorkloadSpec, limits: Limits, budgetMs: number): void {
  const stop = now() + budgetMs;
  const driver = buildEngine(engineOptions(src, limits));
  preload(driver, spec, 300, 1, stop);
  for (let d = 0; d < 300 && now() < stop; d++) driver.process(requestEvent(spec, 0, 300, d));
}

const keyFor = (spec: WorkloadSpec, keys: number, d: number): number => (keys === 1 ? 0 : mix32(spec.seed ^ 0x2545f491, d, 1) % keys);

// ---------------------------------------------------------------- decision latency

/** Decisions measured on one engine before it is rebuilt, so history grows by at most a tenth while measuring. */
const perEngine = (sc: LatencyScenario) => Math.max(10, Math.floor(0.1 * sc.eventsPerKey * sc.keys));
/** Unmeasured decisions on each fresh engine. Fixed, so the verdict sequence does not depend on timing. */
const ENGINE_WARMUP = 2;

export function runLatency(sc: LatencyScenario, io: Reporter): ScenarioResult {
  const started = now();
  const deadline = started + sc.budgetMs * 0.9;
  const res = baseResult(sc, { ...specParams(sc.spec, sc.limits), eventsPerKey: sc.eventsPerKey, keys: sc.keys, decisionsPerRound: sc.decisions, rounds: sc.rounds });
  const finish = () => { res.wallMs = Math.round(now() - started); return res; };
  const { spec } = sc;
  const src = sources(spec);
  const options = engineOptions(src, sc.limits);

  if (sc.expectLoadError !== undefined) {
    io.phase('loading a policy set that should be refused');
    const t0 = now();
    let error: string | undefined;
    try { buildEngine(options); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    const ms = round(now() - t0, 1);
    res.params['loadRefused'] = error !== undefined;
    res.metrics = { loadRefusedAfterMs: ms };
    if (error === undefined) {
      res.status = 'failed';
      res.notes.push(`the policy set was expected to be refused at load ("${sc.expectLoadError}") and it loaded, in ${ms} ms`);
    } else if (!error.includes(sc.expectLoadError)) {
      res.status = 'failed';
      res.notes.push(`the policy set was refused at load for another reason than "${sc.expectLoadError}": ${error.slice(0, 300)}`);
    } else {
      res.notes.push(`refused at load after ${ms} ms, as expected: ${error.slice(0, 300)}`);
    }
    return finish();
  }

  io.phase('warm-up');
  warmJit(src, spec, sc.limits, Math.min(2000, sc.budgetMs * 0.05));

  const loadMs: number[] = [];
  const pooled = new Samples();
  const rounds: { n: number; p50: number; p99: number }[] = [];
  let verdicts: Verdicts | undefined;
  let disagreed = false;
  let reference: string | undefined;
  let policyHeapMB: number | undefined;

  for (let r = 0; r < sc.rounds; r++) {
    if (now() >= deadline) break;
    const roundDeadline = now() + (deadline - now()) / (sc.rounds - r);
    const samples = new Samples(sc.decisions);
    const tally = new Verdicts();
    let d = 0;
    while (samples.length < sc.decisions && now() < roundDeadline) {
      io.phase(`round ${r + 1}/${sc.rounds}: building the engine`);
      const first = r === 0 && samples.length === 0;
      const empty = first ? memoryAfterGc() : undefined;
      const t0 = now();
      const driver = buildEngine(options);
      loadMs.push(now() - t0);
      // Per-event memory is measured from here, so the policy set is not counted against the events.
      const before = first ? memoryAfterGc() : undefined;
      if (first) {
        policyHeapMB = round((before!.heapUsed - empty!.heapUsed) / MB, 2);
        res.params['plan'] = planText(driver);
      }

      io.phase(`round ${r + 1}/${sc.rounds}: loading ${sc.eventsPerKey} events for each of ${sc.keys} key(s)`);
      const loaded = preload(driver, spec, sc.eventsPerKey, sc.keys, first ? deadline : roundDeadline);
      if (first) {
        res.ingest = ingestResult(loaded);
        res.memory = memoryResult(before!, retained(spec, loaded.recorded, loaded.reached, sc.keys));
        if (loaded.rejected) res.notes.push(`${loaded.rejected} of ${loaded.events} history events were refused; the first, at position ${loaded.firstRejectionAt}, with "${loaded.firstRejection}"`);
      }
      if (loaded.stopped === 'memory') {
        res.notes.push(`stopped loading at ${loaded.reached} events per key: the process reached the ${Math.round(RSS_CAP_BYTES / MB)} MB memory cap; decisions below were measured at that size`);
        res.status = 'partial';
        res.params['eventsPerKeyReached'] = loaded.reached;
      } else if (loaded.stopped === 'deadline') {
        if (first) {
          res.status = 'did-not-finish';
          res.notes.push(`did not finish within ${sc.budgetMs / 1000}s at ${sc.eventsPerKey} events per key: still loading history (${loaded.events} events in)`);
          return finish();
        }
        break;
      }
      const at = loaded.reached;
      for (let w = 0; w < ENGINE_WARMUP; w++) {
        const t = now();
        driver.process(requestEvent(spec, keyFor(spec, sc.keys, d), at, d++));
        // The first decision on a key is where an index is built, when one is used: it is not in the latency figures.
        if (first && w === 0) res.metrics = { ...res.metrics, firstDecisionMs: round(now() - t) };
      }

      io.phase(`round ${r + 1}/${sc.rounds}: measuring`);
      const stopAt = Math.min(sc.decisions, samples.length + perEngine(sc));
      while (samples.length < stopAt) {
        const ev = requestEvent(spec, keyFor(spec, sc.keys, d), at, d++);
        const t = now();
        const out = driver.process(ev);
        samples.push(now() - t);
        tally.add(out);
        if (now() >= roundDeadline) break;
      }
      if (first) {
        // Indexes are built on first use, so memory is read again once decisions have been made.
        const held = res.memory!.retainedEvents + d;
        if (res.memory!.heapBytesPerEvent > 0) res.metrics = { ...res.metrics, heapBytesPerEventAfterDecisions: Math.round((memoryAfterGc().heapUsed - before!.heapUsed) / held) };
        // Enough for a first report if the budget ends this process before the round completes.
        res.latency = { ...summarize(samples.values()), rounds: [] };
        io.partial(res);
      }
    }
    if (samples.length === 0) break;
    const s = samples.summary();
    rounds.push({ n: s.n, p50: round(s.p50), p99: round(s.p99) });
    pooled.addAll(samples);
    // Every round replays the same requests on the same history, so the verdicts must repeat.
    const seen = JSON.stringify(tally.digest());
    if (!verdicts) { verdicts = tally; reference = seen; }
    else if (tally.decisions === verdicts.decisions && seen !== reference) {
      disagreed = true;
      res.notes.push(`round ${r + 1} gave different verdicts from round 1 on the same input: the engine, or the benchmark's use of it, is not deterministic, and the figures of this scenario mean nothing`);
    }
    if (samples.length < sc.decisions) res.notes.push(`round ${r + 1}: ${samples.length} of ${sc.decisions} decisions fitted in the time budget`);
  }

  if (pooled.length === 0) {
    res.status = 'did-not-finish';
    res.notes.push(`did not finish within ${sc.budgetMs / 1000}s at ${sc.eventsPerKey} events per key: no decision completed`);
    return finish();
  }
  if (rounds.length < sc.rounds) res.notes.push(`${rounds.length} of ${sc.rounds} rounds fitted in the ${sc.budgetMs / 1000}s budget`);
  if (rounds.length < sc.rounds || pooled.length < sc.decisions * sc.rounds) res.status = 'partial';
  if (disagreed) res.status = 'failed';
  const s = pooled.summary();
  res.latency = { n: s.n, min: round(s.min), p50: round(s.p50), p90: round(s.p90), p99: round(s.p99), max: round(s.max), mean: round(s.mean), rounds };
  res.throughput = { decisionsPerSec: round(pooled.length / (pooled.sum() / 1000), 1) };
  res.load = { rules: spec.rules, policyBytes: src.policies.length, ms: roundSummary(summarize(loadMs)) };
  if (policyHeapMB !== undefined) res.load.heapMB = policyHeapMB;
  res.verdicts = verdicts!.result();
  noteVerdicts(res);
  return finish();
}

export const roundSummary = (s: ReturnType<typeof summarize>) => ({ n: s.n, min: round(s.min), p50: round(s.p50), p90: round(s.p90), p99: round(s.p99), max: round(s.max), mean: round(s.mean) });

// ---------------------------------------------------------------- mixed live stream

export function runStream(sc: StreamScenario, io: Reporter): ScenarioResult {
  const started = now();
  const deadline = started + sc.budgetMs * 0.9;
  const res = baseResult(sc, { ...specParams(sc.spec, sc.limits), events: sc.events, keys: sc.keys, requestShare: sc.requestShare });
  const { spec } = sc;
  const src = sources(spec);

  io.phase('warm-up');
  warmJit(src, spec, sc.limits, Math.min(2000, sc.budgetMs * 0.05));

  const t0 = now();
  const driver = buildEngine(engineOptions(src, sc.limits));
  const loadMs = now() - t0;
  const before = memoryAfterGc();

  io.phase('streaming');
  const decisions = new Samples(1 << 16), appends = new Samples(1 << 16);
  const tally = new Verdicts();
  let processed = 0, recorded = 0, rejected = 0;
  let firstRejection: string | undefined, firstRejectionAt = -1;
  const batch: Event[] = [];
  const perKey = Math.ceil(sc.events / sc.keys);
  let position = 0;
  outer: for (let i = 0; i < perKey; i++) {
    for (let k = 0; k < sc.keys && position < sc.events; k++, position++) batch.push(streamEvent(spec, k, i, sc.requestShare));
    if (batch.length < BATCH && i + 1 < perKey) continue;
    for (const ev of batch) {
      const t = now();
      const out = driver.process(ev);
      const dt = now() - t;
      if (out.decision) { decisions.push(dt); tally.add(out); } else appends.push(dt);
      if (out.recorded) recorded++;
      else { if (!rejected) { firstRejection = out.reason ?? 'no reason given'; firstRejectionAt = processed; } rejected++; }
      processed++;
    }
    batch.length = 0;
    if (now() >= deadline) break outer;
    if ((i & 0xff) === 0 && process.memoryUsage.rss() > RSS_CAP_BYTES) {
      res.notes.push(`stopped at ${processed} events: the process reached the ${Math.round(RSS_CAP_BYTES / MB)} MB memory cap`);
      break outer;
    }
  }
  if (processed < sc.events) {
    res.status = processed ? 'partial' : 'did-not-finish';
    res.notes.push(`processed ${processed} of ${sc.events} events within the ${sc.budgetMs / 1000}s budget`);
  }
  const engineMs = decisions.sum() + appends.sum();
  res.ingest = { events: processed, recorded, rejected, engineMs: round(engineMs, 1), eventsPerSec: Math.round(processed / (engineMs / 1000)) };
  if (firstRejection !== undefined) {
    res.ingest.firstRejection = firstRejection;
    res.ingest.firstRejectionAt = firstRejectionAt;
    res.notes.push(`${rejected} of ${processed} events were refused; the first, at position ${firstRejectionAt}, with "${firstRejection}"`);
  }
  res.memory = memoryResult(before, retained(spec, recorded, Math.ceil(processed / sc.keys), sc.keys));
  // With a short horizon few events are retained, and the heap difference is mostly other garbage: not a per-event figure.
  if (res.memory.retainedEvents < 50_000) { res.memory.heapBytesPerEvent = 0; res.memory.rssBytesPerEvent = 0; }
  if (decisions.length) {
    // Thirds of the run stand in for rounds: they show whether latency drifted as the stream went on.
    const all = decisions.values();
    const third = Math.ceil(all.length / 3);
    const rounds = [0, 1, 2].map((j) => summarize(all.subarray(j * third, (j + 1) * third))).filter((s) => s.n).map((s) => ({ n: s.n, p50: round(s.p50), p99: round(s.p99) }));
    res.latency = { ...roundSummary(summarize(all)), rounds };
    res.throughput = { decisionsPerSec: round(decisions.length / (decisions.sum() / 1000), 1), eventsPerSec: Math.round(processed / (engineMs / 1000)) };
    res.verdicts = tally.result();
    noteVerdicts(res);
  }
  if (appends.length) {
    const a = roundSummary(appends.summary());
    res.tables = [{ title: 'History-only events (append latency, ms)', columns: ['n', 'p50', 'p90', 'p99', 'max'], rows: [[a.n, a.p50, a.p90, a.p99, a.max]] }];
    res.metrics = { appendP50Ms: a.p50, appendP99Ms: a.p99 };
  }
  res.load = { rules: spec.rules, policyBytes: src.policies.length, ms: roundSummary(summarize([loadMs])) };
  res.wallMs = Math.round(now() - started);
  return res;
}

// ---------------------------------------------------------------- worker threads

export interface WorkerJob { spec: WorkloadSpec; limits: Limits; eventsPerKey: number; keys: number; decisions: number; firstKey: number; budgetMs: number }
export interface WorkerDone { latencies: Float64Array; elapsedMs: number; allow: number; deny: number; forbidden: number; errors: number; firstError?: string; loadedEvents: number; stopped?: string }

/** Body of one worker thread: build, load, report ready, wait for `go`, decide. */
export function workerMain(job: WorkerJob, ready: () => Promise<void>): Promise<WorkerDone> {
  const { spec } = job;
  const stop = now() + job.budgetMs;
  const src = sources(spec);
  warmJit(src, spec, job.limits, 1000);
  const driver = buildEngine(engineOptions(src, job.limits));
  const loaded = preload(driver, spec, job.eventsPerKey, job.keys, stop, job.firstKey);
  let d = 0;
  const key = () => job.firstKey + keyFor(spec, job.keys, d);
  for (let w = 0; w < 20; w++) driver.process(requestEvent(spec, key(), loaded.reached, d++));
  return ready().then(() => {
    const samples = new Samples(job.decisions);
    const tally = new Verdicts();
    const t0 = now();
    while (samples.length < job.decisions && now() < stop) {
      const ev = requestEvent(spec, key(), loaded.reached, d++);
      const t = now();
      const out = driver.process(ev);
      samples.push(now() - t);
      tally.add(out);
    }
    const done: WorkerDone = { latencies: samples.values(), elapsedMs: now() - t0, allow: tally.allow, deny: tally.deny, forbidden: tally.forbidden, errors: tally.errors, loadedEvents: loaded.events };
    if (tally.firstError !== undefined) done.firstError = tally.firstError;
    if (loaded.stopped) done.stopped = loaded.stopped;
    return done;
  });
}

export async function runWorkers(sc: WorkersScenario, io: Reporter): Promise<ScenarioResult> {
  const started = now();
  const res = baseResult(sc, { ...specParams(sc.spec, sc.limits), workers: sc.workers, eventsPerKey: sc.eventsPerKey, keysPerWorker: sc.keys, decisionsPerWorker: sc.decisions });
  io.phase(`starting ${sc.workers} worker thread(s)`);
  const before = memoryAfterGc();
  const workers: Worker[] = [];
  const readied: Promise<void>[] = [];
  const finished: Promise<WorkerDone>[] = [];
  for (let w = 0; w < sc.workers; w++) {
    const job: WorkerJob = { spec: sc.spec, limits: sc.limits, eventsPerKey: sc.eventsPerKey, keys: sc.keys, decisions: sc.decisions, firstKey: w * sc.keys, budgetMs: sc.budgetMs * 0.8 };
    const worker = new Worker(new URL('../worker.ts', import.meta.url), { workerData: job });
    workers.push(worker);
    let markReady!: () => void, markDone!: (d: WorkerDone) => void, fail!: (e: unknown) => void;
    readied.push(new Promise<void>((ok) => { markReady = ok; }));
    finished.push(new Promise<WorkerDone>((ok, bad) => { markDone = ok; fail = bad; }));
    worker.on('message', (m: { type: 'ready' } | { type: 'done'; done: WorkerDone }) => { if (m.type === 'ready') markReady(); else markDone(m.done); });
    worker.on('error', fail);
  }
  try {
    await Promise.race([Promise.all(readied), Promise.all(finished)]);
    io.phase('measuring');
    const rssLoaded = process.memoryUsage.rss();
    const t0 = now();
    for (const w of workers) w.postMessage('go');
    const done = await Promise.all(finished);
    const wallMs = now() - t0;
    const pooled = new Samples();
    const rounds: { n: number; p50: number; p99: number }[] = [];
    let allow = 0, deny = 0, forbidden = 0, errors = 0, total = 0, loaded = 0;
    let firstError: string | undefined;
    for (const d of done) {
      const s = summarize(d.latencies);
      rounds.push({ n: s.n, p50: round(s.p50), p99: round(s.p99) });
      for (const v of d.latencies) pooled.push(v);
      allow += d.allow; deny += d.deny; forbidden += d.forbidden; errors += d.errors; total += d.latencies.length; loaded += d.loadedEvents;
      firstError ??= d.firstError;
      if (d.stopped) res.notes.push(`a worker stopped loading history early (${d.stopped})`);
      if (d.latencies.length < sc.decisions) { res.status = 'partial'; res.notes.push(`a worker completed ${d.latencies.length} of ${sc.decisions} decisions in its time budget`); }
    }
    // Here `rounds` holds one entry per worker thread.
    res.latency = { ...roundSummary(pooled.summary()), rounds };
    res.throughput = { decisionsPerSec: round(total / (wallMs / 1000), 1) };
    res.metrics = { wallMs: round(wallMs, 1), sumOfWorkerRates: round(done.reduce((a, d) => a + d.latencies.length / (d.elapsedMs / 1000), 0), 1) };
    res.verdicts = { decisions: total, allow, deny, forbidden, errors, digest: {} };
    if (firstError !== undefined) res.verdicts.firstError = firstError;
    noteVerdicts(res);
    res.memory = {
      retainedEvents: loaded,
      heapBytesPerEvent: 0,
      rssBytesPerEvent: loaded ? Math.round((rssLoaded - before.rss) / loaded) : 0,
      heapUsedMB: 0,
      rssMB: round(rssLoaded / MB, 1),
      peakRssMB: round(peakRss() / MB, 1),
    };
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
  res.wallMs = Math.round(now() - started);
  return res;
}
