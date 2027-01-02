/**
 * The fuzz campaign's child process. run.ts (and the regression test) start it
 * through supervise.ts, which watches the progress file and kills the worker
 * when it stops making progress: that is how a true infinite loop is caught
 * and attributed. Not meant to be run by hand.
 *
 * Modes: `fuzz` (mutation campaign on one target), `families` (n/2n/4n timing
 * and the deep probe of each repeated-construct family), `replay` (check the
 * regression fixtures).
 */
import { appendFileSync, closeSync, openSync, writeSync } from 'node:fs';
import { FAMILIES, expand, familiesFor, type ExecTarget, type Family, type Recipe } from './families.ts';
import { loadFixtures, fixtureInput, type Fixture, type FindingKind } from './fixtures.ts';
import { makeInput, shapeKey, type GenConfig } from './mutators.ts';
import { loadPool, type Target } from './seeds.ts';
import { execute, findingKey, setTimeFactor, timeBudgetMs, type Result } from './targets.ts';

export interface WorkerConfig {
  mode: 'fuzz' | 'families' | 'replay';
  target?: Target;
  seed: number;
  /** fuzz: first iteration. replay: first fixture index. */
  start: number;
  seconds: number;
  maxNesting: number;
  maxLength: number;
  /** fuzz: stop after this many inputs even if there is time left (a fixed, repeatable set). */
  iterations?: number;
  /** Repetition count of the deep probe (100,000 unless --max-nesting lowers it). */
  probeCount: number;
  repo?: string;
  progressPath: string;
  resultsPath: string;
  /** families: names already measured or given up on. */
  skip?: string[];
  fixturesDir?: string;
  /** replay: take only the fixtures whose index is `lane` modulo `lanes`, so two workers can share the list. */
  lanes?: number;
  lane?: number;
  /** Every time bound is multiplied by this (1 when absent). */
  timeFactor?: number;
}

export interface FindingMsg {
  type: 'finding';
  key: string;
  kind: FindingKind;
  target: ExecTarget;
  cls: string;
  message: string;
  sig: string;
  input?: string;
  recipe?: Recipe;
  family?: string;
  where: string;
}
export interface FamilyRow {
  type: 'family';
  name: string;
  target: ExecTarget;
  n: number;
  /** Median milliseconds at n, 2n and 4n. */
  t1: number; t2: number; t4: number;
  ratio: number;
  flagged: boolean;
  status: 'ok' | 'super-linear' | 'crash' | 'skipped' | 'info';
  detail: string;
}
export interface Stats {
  type: 'stats';
  iteration: number;
  inputs: number; accepted: number; rejected: number;
  crashes: number; swallowed: number; sanity: number; slow: number;
  chars: number; maxMs: number; peakHeapMb: number; elapsedMs: number;
}
export interface ReplayMsg { type: 'replay'; index: number; name: string; ok: boolean; detail: string }
export type Msg = FindingMsg | FamilyRow | Stats | ReplayMsg | { type: 'done' };

/** Super-linear when the 4n run takes more than this many times the n run (linear is 4, quadratic 16)... */
export const RATIO_LIMIT = 9;
/** ...and the 4n run is long enough that the ratio is not timer noise. */
export const MIN_FLAG_MS = 20;
export const TIMING_RUNS = 3;
/** A flagged timing whose largest measurement is at least this long is not re-measured a third time. */
const SETTLED_MS = 250;
const REPLAY_LADDER = [40, 300, 3000];
/** Nesting that any depth limit still allows: where exponential work, cut short at the recorded size, would come back. */
const REPLAY_SHALLOW = [22, 31];
const CALIBRATE_MS = 6;
const MAX_TIMED_CHARS = 1_500_000;
const MAX_PROBE_CHARS = 800_000;
const MAX_LONG_PROBE_CHARS = 300_000;
/** Past this multiple of the time bound a rerun cannot be a GC pause; do not spend the time to confirm. */
const NO_RETRY = 10;
/** Nesting depths tried before timing; all at or under the reference's depth limit of 32. */
const SHALLOW_COUNTS = [8, 14, 18, 22, 25, 28, 31];

const gc: (() => void) | undefined = (globalThis as { gc?: () => void }).gc;

function main(cfg: WorkerConfig): void {
  if (cfg.timeFactor) setTimeFactor(cfg.timeFactor);
  const fd = openSync(cfg.progressPath, 'w');
  const buf = Buffer.alloc(512, 0x20);
  let seq = 0;
  /** One positioned write per call: cheap enough to do before every input. */
  const progress = (iteration: number, label: string): void => {
    buf.fill(0x20);
    buf.write(JSON.stringify({ seq: ++seq, iteration, label: label.slice(0, 200) }));
    writeSync(fd, buf, 0, buf.length, 0);
  };
  const emit = (m: Msg): void => appendFileSync(cfg.resultsPath, JSON.stringify(m) + '\n');
  try {
    if (cfg.mode === 'fuzz') fuzz(cfg, progress, emit);
    else if (cfg.mode === 'families') families(cfg, progress, emit);
    else replay(cfg, progress, emit);
    emit({ type: 'done' });
  } finally { closeSync(fd); }
}

// ---------------------------------------------------------------- mutation campaign

/** Shrink by deleting chunks while the same finding (same key) still reproduces. Time-capped. */
function minimize(target: ExecTarget, input: string, key: string, budgetMs: number, tick: () => void): string {
  const deadline = performance.now() + budgetMs;
  let cur = input;
  for (let chunk = Math.ceil(cur.length / 2); chunk >= 1 && performance.now() < deadline; chunk = chunk === 1 ? 0 : Math.ceil(chunk / 2)) {
    for (let i = 0; i < cur.length && performance.now() < deadline;) {
      const candidate = cur.slice(0, i) + cur.slice(i + chunk);
      tick();
      const r = execute(target, candidate);
      if (r.outcome === 'finding' && findingKey(target, r) === key) cur = candidate; else i += chunk;
    }
  }
  return cur;
}

function fuzz(cfg: WorkerConfig, progress: (i: number, label: string) => void, emit: (m: Msg) => void): void {
  const target = cfg.target!;
  const pool = loadPool(cfg.repo);
  const gen: GenConfig = { maxNesting: cfg.maxNesting, maxLength: cfg.maxLength };
  const s: Stats = { type: 'stats', iteration: cfg.start, inputs: 0, accepted: 0, rejected: 0, crashes: 0, swallowed: 0, sanity: 0, slow: 0, chars: 0, maxMs: 0, peakHeapMb: 0, elapsedMs: 0 };
  const seen = new Set<string>();
  const t0 = performance.now();
  const deadline = t0 + cfg.seconds * 1000;
  let nextFlush = t0 + 250, nextGc = t0 + 2000, baselineHeap = -1, memoryReported = false;
  for (let i = cfg.start; ; i++) {
    const now = performance.now();
    if (now >= deadline || (cfg.iterations !== undefined && i - cfg.start >= cfg.iterations)) break;
    s.iteration = i;
    if (now >= nextFlush) { s.elapsedMs = now - t0; emit(s); nextFlush = now + 250; }
    if (now >= nextGc) {
      gc?.();
      const heap = process.memoryUsage().heapUsed / 1048576;
      if (baselineHeap < 0) baselineHeap = heap;
      s.peakHeapMb = Math.max(s.peakHeapMb, heap);
      // After a forced collection the heap holds only the seed pool and the harness; growth means a leak.
      if (gc && !memoryReported && heap - baselineHeap > 256) {
        memoryReported = true;
        emit({ type: 'finding', key: `${target}|memory`, kind: 'memory', target, cls: 'memory', message: `heap after GC grew from ${baselineHeap.toFixed(0)} MB to ${heap.toFixed(0)} MB`, sig: 'heap growth', where: `seed ${cfg.seed}, by iteration ${i}` });
      }
      nextGc = performance.now() + 2000;
    }
    progress(i, 'fuzz');
    const input = makeInput(target, cfg.seed, i, pool, gen);
    let r = execute(target, input);
    s.inputs++;
    s.chars += input.length;
    if (r.ms > s.maxMs) s.maxMs = r.ms;
    const where = `seed ${cfg.seed}, iteration ${i}`;
    if (r.outcome === 'finding') {
      if (r.kind === 'sanity') s.sanity++; else if (r.kind === 'swallowed') s.swallowed++; else s.crashes++;
      const key = findingKey(target, r);
      if (seen.has(key)) continue;
      seen.add(key);
      const small = minimize(target, input, key, 1500, () => progress(i, 'minimize'));
      emit({ type: 'finding', key, kind: r.kind!, target, cls: r.cls!, message: r.message!, sig: r.sig!, input: small, where });
      continue;
    }
    if (r.outcome === 'accept') s.accepted++; else s.rejected++;
    const budget = timeBudgetMs(input.length);
    if (r.ms <= budget) continue;
    // Over the time bound: rule out a GC pause or a cold JIT before calling it a hang.
    for (let again = 0; again < 2 && r.ms > budget && r.ms < NO_RETRY * budget; again++) { progress(i, 'retime'); r = execute(target, input); }
    if (r.ms <= budget) continue;
    s.slow++;
    const shape = shapeKey(input);
    const key = `${target}|hang|${shape}`;
    if (seen.has(key)) continue;
    seen.add(key);
    emit({ type: 'finding', key, kind: 'hang', target, cls: 'slow', message: `${r.ms.toFixed(0)} ms for ${input.length} characters (bound ${budget.toFixed(0)} ms)`, sig: shape, input, where });
  }
  s.elapsedMs = performance.now() - t0;
  s.iteration++;
  gc?.();
  s.peakHeapMb = Math.max(s.peakHeapMb, process.memoryUsage().heapUsed / 1048576);
  emit(s);
}

// ---------------------------------------------------------------- repeated-construct families

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const unitLength = (f: Family): number => Math.max(1, f.recipe.open.length + f.recipe.close.length);

interface Timing {
  n: number; t1: number; t2: number; t4: number; ratio: number; flagged: boolean;
  crash?: { count: number; r: Result };
  /** A single run far over the time bound while looking for a measurable n. */
  slow?: { count: number; ms: number; length: number };
}

/** Median time of the family at n, 2n and 4n, starting from the smallest n that takes a measurable time. */
function timeFamily(f: Family, nMax: number, tick: (label: string) => void, fixedN?: number): Timing {
  const run = (count: number): Result => { tick(`${f.name} n=${count}`); return execute(f.target, expand({ ...f.recipe, count })); };
  let n = fixedN ?? Math.min(8, nMax);
  const bad = (count: number, r: Result): Timing => ({ n: count, t1: 0, t2: 0, t4: 0, ratio: 0, flagged: false, crash: { count, r } });
  if (fixedN === undefined) {
    // Grow n until the size-dependent work dominates the target's fixed cost (building engines and so on).
    let r = run(n);
    if (r.outcome !== 'finding') r = run(n);
    const base = r.ms;
    for (;;) {
      if (r.outcome === 'finding') return bad(n, r);
      const length = unitLength(f) * n;
      if (r.ms > NO_RETRY * timeBudgetMs(length)) return { n, t1: 0, t2: 0, t4: 0, ratio: 0, flagged: false, slow: { count: n, ms: r.ms, length } };
      if (n * 2 > nMax) break;
      if (r.ms >= Math.max(CALIBRATE_MS, 3 * base)) {
        // Long enough to time, unless this one run was merely interrupted (a GC pause): check once more.
        const again = run(n);
        if (again.outcome === 'finding') return bad(n, again);
        if (again.ms >= Math.max(CALIBRATE_MS, 3 * base)) break;
      }
      n *= 2;
      r = run(n);
    }
  }
  const measure = (n: number): Timing => {
    const t: number[] = [];
    for (const count of [n, 2 * n, 4 * n]) {
      const times: number[] = [];
      for (let k = 0; k < TIMING_RUNS; k++) {
        const r = run(count);
        if (r.outcome === 'finding') return bad(count, r);
        times.push(r.ms);
      }
      t.push(median(times));
    }
    const ratio = t[2]! / Math.max(t[0]!, 0.001);
    return { n, t1: t[0]!, t2: t[1]!, t4: t[2]!, ratio, flagged: ratio > RATIO_LIMIT && t[2]! >= MIN_FLAG_MS };
  };
  const first = measure(n);
  if (!first.flagged || first.crash) return first;
  // Confirm one size up (2n, 4n, 8n) before reporting. Quadratic work keeps its ratio there; linear work
  // that just outgrew a processor cache between n and 4n (per-character cost steps up once) falls back to 4.
  gc?.();
  const second = measure(2 * n);
  if (second.crash) return second;
  if (!second.flagged) return { ...first, flagged: false };
  // Flagged twice, but on times of a few tens of milliseconds, where a loaded machine, a collection or code
  // that was still warming up at the smallest size decides the ratio. Go up once more (4n, 8n, 16n):
  // quadratic work is flagged there too, and linear work is not.
  if (second.t4 >= SETTLED_MS) return first;
  gc?.();
  const third = measure(4 * n);
  if (third.crash) return third;
  return third.flagged ? first : { ...first, flagged: false };
}

function families(cfg: WorkerConfig, progress: (i: number, label: string) => void, emit: (m: Msg) => void): void {
  const skip = new Set(cfg.skip ?? []);
  const list = familiesFor(cfg.target!).filter((f) => !skip.has(f.name));
  list.forEach((f, index) => {
    const tick = (label: string) => progress(index, label);
    const none: Timing = { n: 0, t1: 0, t2: 0, t4: 0, ratio: 0, flagged: false };
    const row = (t: Timing, status: FamilyRow['status'], detail: string): void =>
      emit({ type: 'family', name: f.name, target: f.target, n: t.n, t1: t.t1, t2: t.t2, t4: t.t4, ratio: t.ratio, flagged: t.flagged, status, detail });
    const finding = (kind: FindingKind, count: number, cls: string, message: string, sig: string): void =>
      emit({ type: 'finding', key: `family|${f.name}|${kind}`, kind, target: f.target, cls, message, sig, recipe: { ...f.recipe, count }, family: f.name, where: `family ${f.name}, count ${count}` });
    /** One instance: a finding, over the time bound (measured up to three times), or fine. Returns what went wrong, or ''. */
    const probe = (count: number): string => {
      const input = expand({ ...f.recipe, count });
      tick(`${f.name} n=${count}`);
      let r = execute(f.target, input);
      if (r.outcome === 'finding') { finding(r.kind!, count, r.cls!, r.message!, r.sig!); return `${r.cls}: ${r.message} (${r.sig}) at count ${count}`; }
      const budget = timeBudgetMs(input.length);
      // Measured again only when close to the bound, where a busy machine could be the cause.
      for (let again = 0; again < 2 && r.ms > budget && r.ms < 2 * budget; again++) { tick(`${f.name} n=${count}`); r = execute(f.target, input); }
      if (r.ms <= budget) { lastProbe = `${r.outcome} in ${r.ms.toFixed(1)} ms`; return ''; }
      finding('hang', count, 'slow', `${r.ms.toFixed(0)} ms for ${input.length} characters at count ${count} (bound ${budget.toFixed(0)} ms)`, 'over the time bound');
      return `${r.ms.toFixed(0)} ms at count ${count}: over the time bound of ${budget.toFixed(0)} ms`;
    };
    let lastProbe = '';
    let nMax = Math.floor(MAX_TIMED_CHARS / (4 * unitLength(f)));
    if (f.nests) nMax = Math.min(nMax, Math.floor(cfg.maxNesting / 4));
    if (nMax < 8) { row(none, 'skipped', `--max-nesting ${cfg.maxNesting} leaves nothing to time`); return; }
    const deep = probeCount(f, cfg);
    let bad = '';
    if (f.nests) {
      // Shallow probes first: exponential backtracking shows at a few dozen levels, long before n/2n/4n
      // timing starts, and stays reachable however strict the depth limit is.
      for (const count of SHALLOW_COUNTS.filter((c) => c <= cfg.maxNesting)) {
        bad = probe(count);
        if (bad) { row({ ...none, n: count }, 'crash', bad); return; }
      }
      // Then the deep probe, before any timing: a very deep instance must end, within the time bound, with
      // nothing but a DogwoodError. The timing below still runs, so a family can be both too deep and too slow.
      bad = probe(deep);
    }
    const t = timeFamily(f, nMax, tick);
    if (t.crash) {
      const r = t.crash.r;
      if (!bad) finding(r.kind!, t.crash.count, r.cls!, r.message!, r.sig!);
      row({ ...none, n: t.crash.count }, 'crash', bad || `${r.cls}: ${r.message} (${r.sig}) at count ${t.crash.count}`);
      return;
    }
    if (t.slow) {
      finding('hang', t.slow.count, 'slow', `${t.slow.ms.toFixed(0)} ms at count ${t.slow.count} (bound ${timeBudgetMs(t.slow.length).toFixed(0)} ms)`, 'over the time bound');
      row({ ...none, n: t.slow.count, t1: t.slow.ms }, 'crash', `${t.slow.ms.toFixed(0)} ms at count ${t.slow.count}: over the time bound`);
      return;
    }
    if (t.flagged) {
      if (f.info) { row(t, 'info', f.info); return; }
      finding('superlinear', t.n, 'super-linear', `${t.t1.toFixed(2)} ms at n=${t.n}, ${t.t2.toFixed(2)} ms at 2n, ${t.t4.toFixed(2)} ms at 4n: ratio ${t.ratio.toFixed(1)}`, 'n/2n/4n timing');
      row(t, 'super-linear', `4n/n time ratio ${t.ratio.toFixed(1)} is over ${RATIO_LIMIT}${bad ? `; also ${bad}` : ''}`);
      return;
    }
    // A long (not nested) family is probed at large sizes only once its timing looks linear. Three sizes,
    // because the largest is often refused outright by a size limit, which would hide slow work just under it.
    let probed = 0;
    if (!f.nests && !f.info) {
      for (const count of [Math.floor(deep / 16), Math.floor(deep / 4), deep]) {
        if (count <= 4 * t.n) continue;
        bad = probe(count);
        probed = count;
        if (bad) break;
      }
    } else if (f.nests) probed = deep;
    if (bad) row(t, 'crash', bad);
    else row(t, f.info ? 'info' : 'ok', f.info ?? (lastProbe ? `probe at ${probed}: ${lastProbe}` : ''));
  });
}

function probeCount(f: Family, cfg: WorkerConfig): number {
  const limit = f.nests ? Math.min(cfg.probeCount, cfg.maxNesting) : cfg.probeCount;
  // A nested instance is refused at the depth limit, which is quick; a long one is accepted and fully processed.
  return Math.max(1, Math.min(limit, Math.floor((f.nests ? MAX_PROBE_CHARS : MAX_LONG_PROBE_CHARS) / unitLength(f))));
}

// ---------------------------------------------------------------- fixture replay

/** Does the engine now handle this fixture? Returns '' when it does, otherwise what went wrong. */
export function checkFixture(f: Fixture, tick: (label: string) => void): string {
  if (f.kind === 'memory') return '';
  if (f.kind === 'superlinear') {
    const family = FAMILIES.find((x) => x.name === f.family);
    if (!family || !f.recipe) return 'fixture names no known family';
    const t = timeFamily({ ...family, recipe: f.recipe }, Infinity, tick, f.recipe.count);
    if (t.crash) return `${t.crash.r.cls}: ${t.crash.r.message} at count ${t.crash.count}`;
    return t.flagged ? `still super-linear: ${t.t1.toFixed(2)} / ${t.t2.toFixed(2)} / ${t.t4.toFixed(2)} ms at n=${t.n}, 2n, 4n (ratio ${t.ratio.toFixed(1)}, limit ${RATIO_LIMIT})` : '';
  }
  // A recipe is also replayed at smaller sizes: a 100,000-deep input that overflowed in the parser
  // usually overflows somewhere later (validation, evaluation) at a few thousand levels.
  const counts = f.recipe ? [...REPLAY_LADDER.filter((c) => c < f.recipe!.count), f.recipe.count] : [0];
  // A stack overflow recorded at a few thousand levels sits right at the limit of one particular build: also
  // replay it far beyond that (100,000 repetitions, or as many as fit in 800,000 characters).
  if (f.recipe && f.kind !== 'hang') {
    const deep = Math.min(100_000, Math.floor(MAX_PROBE_CHARS / Math.max(1, expand({ ...f.recipe, count: 2 }).length - expand({ ...f.recipe, count: 1 }).length)));
    if (deep > f.recipe.count) counts.push(deep);
  }
  // Work that doubles per level is recorded at a small depth, and is only "fixed" if a few more levels stay fast.
  if (f.recipe && f.kind === 'hang' && f.recipe.count < 31) counts.push(...REPLAY_SHALLOW.filter((c) => c > f.recipe!.count));
  for (const count of counts) {
    const input = f.recipe ? expand({ ...f.recipe, count }) : fixtureInput(f);
    const at = f.recipe ? ` at count ${count}` : '';
    tick(`run${at}`);
    let r = execute(f.target, input);
    if (r.outcome === 'finding') return `${r.cls}: ${r.message} (${r.sig})${at}`;
    // A looser bound than the campaign's, so a loaded test machine does not fail the suite.
    const budget = 4 * timeBudgetMs(input.length);
    for (let again = 0; again < 2 && r.ms > budget; again++) { tick(`retime${at}`); r = execute(f.target, input); }
    if (r.ms > budget) return `took ${r.ms.toFixed(0)} ms for ${input.length} characters${at} (bound ${budget.toFixed(0)} ms)`;
  }
  return '';
}

function replay(cfg: WorkerConfig, progress: (i: number, label: string) => void, emit: (m: Msg) => void): void {
  const fixtures = loadFixtures(cfg.fixturesDir);
  for (let index = cfg.start; index < fixtures.length; index++) {
    if (cfg.lanes && index % cfg.lanes !== (cfg.lane ?? 0)) continue;
    const { name, fixture } = fixtures[index]!;
    progress(index, name);
    let detail: string;
    try { detail = checkFixture(fixture, (label) => progress(index, `${name} ${label}`)); } catch (e) { detail = `harness error: ${e instanceof Error ? e.message : String(e)}`; }
    emit({ type: 'replay', index, name, ok: detail === '', detail });
  }
}

const arg = process.argv[2];
if (arg && process.argv[1]?.endsWith('worker.ts')) main(JSON.parse(arg) as WorkerConfig);
