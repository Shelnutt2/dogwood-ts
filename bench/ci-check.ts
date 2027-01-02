/**
 * Performance regression check for CI.
 *
 *   node bench/ci-check.ts            exit 0 if every check passes, 1 otherwise
 *   node bench/ci-check.ts --record   re-measure and rewrite bench/ci-thresholds.json
 *   node bench/ci-check.ts --json     print the checks as JSON as well
 *
 * Shared CI runners differ from each other and from one minute to the next,
 * so nothing here compares against a number of milliseconds. The signals are:
 *
 * 1. Step counts. The engine counts temporal evaluation steps and denies when
 *    a decision exceeds `stepBudget`. A fixed workload therefore either fits a
 *    given budget or does not, identically on every machine. The check runs
 *    fixed decisions under a budget of the recorded step count plus a
 *    tolerance; more steps than that is a regression.
 * 2. Scaling within one run. Time per decision at ten times the history,
 *    divided by time per decision at the base history, on the same machine in
 *    the same process. A change in complexity moves this ratio; a slow runner
 *    does not.
 * 3. Time relative to a calibration loop run in the same process. The loop
 *    does the kind of work the engine does (scan Map-based records, compare
 *    fields, add bigints). Decision time and policy load time are expressed
 *    in calibration units and compared with the recorded figure times a
 *    generous slack.
 * 4. Heap per retained event after a forced GC, against the recorded figure
 *    times a slack.
 *
 * Timing checks use the fastest of several batches and are retried: noise can
 * only make a run slower, so a real regression fails every attempt and a
 * noisy neighbour does not.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildEngine, engineOptions, injection, sources } from './lib/driver.ts';
import { forceGc, machine } from './lib/machine.ts';
import { preload } from './lib/measure.ts';
import { table } from './lib/report.ts';
import { median } from './lib/stats.ts';
import type { Limits } from './lib/types.ts';
import { DEFAULT_SPEC, requestEvent, type WorkloadSpec } from './lib/workload.ts';

const THRESHOLDS = fileURLToPath(new URL('./ci-thresholds.json', import.meta.url));
interface Thresholds {
  about: string;
  recorded: { commit: string; node: string; cpu: string; date: string };
  workload: { small: number; large: number; decisions: number; loadRules: number };
  steps: { small: number; large: number; tolerance: number };
  time: { maxScalingRatio: number; decisionPerCalibration: number; loadPerCalibration: number; slack: number; attempts: number };
  memory: { heapBytesPerEvent: number; slack: number };
}

const now = () => performance.now();
const FAR = Number.MAX_SAFE_INTEGER;
const spec: WorkloadSpec = { ...DEFAULT_SPEC };
const src = sources(spec);
const LIMITS: Limits = { historyLimit: 'default', stepBudget: 'default' };

// ---------------------------------------------------------------- 1. steps

/** Do the fixed decisions after `events` history events all complete within `budget` steps? */
function fitsBudget(events: number, decisions: number, budget: number): boolean {
  const driver = buildEngine(engineOptions(src, LIMITS, { stepBudget: budget }));
  preload(driver, spec, events, 1, FAR);
  for (let d = 0; d < decisions; d++) {
    const out = driver.process(requestEvent(spec, 0, events, d));
    if (out.decision?.errors.some((e) => e.includes('budget'))) return false;
  }
  return true;
}
/** The smallest budget the fixed decisions fit in: the most steps any one of them takes. */
function exactSteps(events: number, decisions: number): number {
  let hi = 1024;
  while (!fitsBudget(events, decisions, hi)) hi *= 2;
  let lo = hi / 2;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fitsBudget(events, decisions, mid)) hi = mid; else lo = mid;
  }
  return hi;
}

// ---------------------------------------------------------------- 2 and 3. time

/** A stand-in for the engine's inner loop, so time can be expressed in units this machine defines. */
function makeCalibration(): () => number {
  type Cell = string | { id: string } | { v: bigint };
  const records: Map<string, Cell>[] = [];
  for (let i = 0; i < 3000; i++) {
    records.push(new Map<string, Cell>([['kind', i % 3 ? 'response' : 'request'], ['who', { id: `agent-${i % 7}` }], ['amount', { v: BigInt(i % 500) }], ['invoice', `inv-${i >> 3}`]]));
  }
  let sink = 0n;
  return () => {
    const start = now();
    for (let rep = 0; rep < 20; rep++) {
      let total = 0n;
      for (const r of records) {
        if (r.get('kind') !== 'response') continue;
        if ((r.get('who') as { id: string }).id !== 'agent-3') continue;
        total += (r.get('amount') as { v: bigint }).v;
      }
      sink += total;
    }
    if (sink < 0n) throw new Error('unreachable');
    return (now() - start) / 20;
  };
}

/** Median decision time of one batch on a fresh engine, in milliseconds. */
function decisionBatch(events: number, decisions: number): number {
  const driver = buildEngine(engineOptions(src, LIMITS));
  preload(driver, spec, events, 1, FAR);
  const times: number[] = [];
  for (let d = 0; d < decisions + 3; d++) {
    const ev = requestEvent(spec, 0, events, d);
    const t = now();
    driver.process(ev);
    if (d >= 3) times.push(now() - t);
  }
  return median(times);
}

function loadMs(rules: number): number {
  const options = engineOptions(sources({ ...spec, rules }), LIMITS);
  let best = Infinity;
  for (let r = 0; r < 8; r++) { const t = now(); buildEngine(options); best = Math.min(best, now() - t); }
  return best;
}

interface Timing { small: number; large: number; calibration: number; load: number }
function timing(t: Thresholds): Timing {
  const calibrate = makeCalibration();
  const cal: number[] = [], small: number[] = [], large: number[] = [];
  for (let b = 0; b < 5; b++) {
    cal.push(calibrate());
    small.push(decisionBatch(t.workload.small, 30));
    cal.push(calibrate());
    large.push(decisionBatch(t.workload.large, 20));
  }
  cal.push(calibrate());
  return { small: Math.min(...small), large: Math.min(...large), calibration: median(cal), load: loadMs(t.workload.loadRules) };
}

// ---------------------------------------------------------------- 4. memory

function heapPerEvent(events: number): number {
  const driver = buildEngine(engineOptions(src, LIMITS));
  forceGc();
  const before = process.memoryUsage().heapUsed;
  preload(driver, spec, events, 1, FAR);
  forceGc();
  const after = process.memoryUsage().heapUsed;
  // Keep the engine alive past the second measurement.
  driver.process(requestEvent(spec, 0, events, 0));
  return (after - before) / events;
}

// ---------------------------------------------------------------- run

interface Check { name: string; measured: string; limit: string; pass: boolean; signal: string }

function warm(): void {
  const driver = buildEngine(engineOptions(src, LIMITS));
  preload(driver, spec, 300, 1, FAR);
  for (let d = 0; d < 300; d++) driver.process(requestEvent(spec, 0, 300, d));
}

function record(t: Thresholds): void {
  warm();
  const runs = Array.from({ length: 5 }, () => timing(t));
  const m = machine();
  const next: Thresholds = {
    ...t,
    recorded: { commit: m.commit, node: m.node, cpu: m.cpu, date: m.date },
    steps: { ...t.steps, small: exactSteps(t.workload.small, t.workload.decisions), large: exactSteps(t.workload.large, t.workload.decisions) },
    time: {
      ...t.time,
      decisionPerCalibration: Number(median(runs.map((r) => r.large / r.calibration)).toFixed(1)),
      loadPerCalibration: Number(median(runs.map((r) => r.load / r.calibration)).toFixed(1)),
    },
    memory: { ...t.memory, heapBytesPerEvent: Math.round(heapPerEvent(t.workload.large)) },
  };
  writeFileSync(THRESHOLDS, JSON.stringify(next, null, 2) + '\n');
  console.log(`recorded: steps ${next.steps.small} at ${t.workload.small} events and ${next.steps.large} at ${t.workload.large}; ` +
    `time scaling measured ${median(runs.map((r) => r.large / r.small)).toFixed(1)}x (limit ${t.time.maxScalingRatio}x, set by hand); ` +
    `decision ${next.time.decisionPerCalibration} and load ${next.time.loadPerCalibration} calibration units; ${next.memory.heapBytesPerEvent} heap bytes per event`);
}

function check(t: Thresholds): Check[] {
  const checks: Check[] = [];
  const f = (n: number, d = 1) => n.toFixed(d);
  for (const which of ['small', 'large'] as const) {
    const events = t.workload[which], allowed = Math.floor(t.steps[which] * t.steps.tolerance);
    const pass = fitsBudget(events, t.workload.decisions, allowed);
    checks.push({
      name: `steps per decision at ${events} events`, signal: 'deterministic count',
      measured: pass ? `at most ${allowed}` : `more than ${allowed}`,
      limit: `${allowed} (recorded ${t.steps[which]} + ${Math.round((t.steps.tolerance - 1) * 100)}%)`,
      pass,
    });
  }
  warm();
  const decisionLimit = t.time.decisionPerCalibration * t.time.slack, loadLimit = t.time.loadPerCalibration * t.time.slack;
  let best: { scaling: number; decision: number; load: number } | undefined;
  let attempts = 0;
  // Keep the best figure seen for each signal: only a regression is slow on every attempt.
  while (attempts < t.time.attempts) {
    attempts++;
    const m = timing(t);
    const seen = { scaling: m.large / m.small, decision: m.large / m.calibration, load: m.load / m.calibration };
    best = best ? { scaling: Math.min(best.scaling, seen.scaling), decision: Math.min(best.decision, seen.decision), load: Math.min(best.load, seen.load) } : seen;
    if (best.scaling <= t.time.maxScalingRatio && best.decision <= decisionLimit && best.load <= loadLimit) break;
  }
  const tries = attempts > 1 ? `, best of ${attempts} attempts` : '';
  checks.push(
    { name: `time per decision, ${t.workload.large} events over ${t.workload.small}`, signal: 'ratio within one run', measured: `${f(best!.scaling)}x${tries}`, limit: `${t.time.maxScalingRatio}x`, pass: best!.scaling <= t.time.maxScalingRatio },
    { name: `time per decision at ${t.workload.large} events`, signal: 'calibration units', measured: `${f(best!.decision)}${tries}`, limit: `${f(decisionLimit)} (recorded ${t.time.decisionPerCalibration} x ${t.time.slack})`, pass: best!.decision <= decisionLimit },
    { name: `policy load, ${t.workload.loadRules} rules`, signal: 'calibration units', measured: `${f(best!.load)}${tries}`, limit: `${f(loadLimit)} (recorded ${t.time.loadPerCalibration} x ${t.time.slack})`, pass: best!.load <= loadLimit },
  );
  const heap = heapPerEvent(t.workload.large), heapLimit = t.memory.heapBytesPerEvent * t.memory.slack;
  checks.push({ name: 'heap per retained event', signal: 'bytes after forced GC', measured: `${Math.round(heap)} B`, limit: `${Math.round(heapLimit)} B (recorded ${t.memory.heapBytesPerEvent} x ${t.memory.slack})`, pass: heap <= heapLimit });
  return checks;
}

const thresholds = JSON.parse(readFileSync(THRESHOLDS, 'utf8')) as Thresholds;
if (process.argv.includes('--record')) {
  if (injection) { console.error(`refusing to record thresholds with ${injection} set`); process.exit(2); }
  record(thresholds);
} else {
  const started = now();
  const checks = check(thresholds);
  if (injection) console.log(`note: the benchmark wrapper is slowed on purpose (${injection})`);
  console.log(table(['Check', 'Signal', 'Measured', 'Limit', 'Result'], checks.map((c) => [c.name, c.signal, c.measured, c.limit, c.pass ? 'pass' : 'FAIL'])));
  if (process.argv.includes('--json')) console.log(JSON.stringify({ checks, injection, seconds: (now() - started) / 1000 }));
  const failed = checks.filter((c) => !c.pass);
  console.log(failed.length ? `\n${failed.length} of ${checks.length} checks FAILED (${((now() - started) / 1000).toFixed(1)} s)` : `\nall ${checks.length} checks passed (${((now() - started) / 1000).toFixed(1)} s)`);
  process.exit(failed.length ? 1 : 0);
}
