/**
 * Fuzz every parser for crashes, hangs and super-linear behaviour.
 *
 *   node test/fuzz/run.ts --target policy|schema|event-schema|trace|all --seconds N --seed S
 *
 * Options:
 *   --max-nesting K   keep every generated nesting depth / repetition at or under K per mutation
 *                     (default 100000, which is also the size of the deep probe)
 *   --max-length N    truncate mutated inputs to N characters (default 100000)
 *   --hang-ms N       kill and record an input that makes no progress for N ms (default 10000;
 *                     never less than 1.5 times the time bound of a --max-length input)
 *   --time-factor K   multiply every time bound by K (default 1), for a machine slower than the
 *                     one the bounds were set on; the growth ratios are not affected
 *   --out DIR         where new regression fixtures are written (default test/fuzz/regressions)
 *   --no-save         report findings without writing fixtures
 *   --table           print the n/2n/4n timing of every repeated-construct family
 *   --no-families     skip the family timing and deep probes (mutation campaign only)
 *
 * With DOGWOOD_REPO set, the reference corpora are read (as data) as extra
 * seeds. FUZZ_SCRATCH names the directory for temporary files.
 *
 * First every target's repeated-construct families are timed at n, 2n and 4n
 * and probed at a very large size (this part takes as long as it takes). The
 * rest of the seconds, and at least half of them, go to mutating seeds, split
 * evenly across the targets.
 *
 * What counts as a finding (each distinct one is saved as a fixture and makes
 * the exit status non-zero):
 *   crash        anything but a DogwoodError escapes a parser or the Engine
 *                constructor, `Engine.process` throws or reports an internal
 *                JavaScript error as its deny reason, or the worker dies
 *   sanity       a parser returns something that is not what its type says
 *                (a NaN window, a Long outside i64, a type that never resolves)
 *   hang         an input takes longer than 100 ms + 0.01 ms per character
 *                (measured three times), or the worker makes no progress for
 *                --hang-ms and is killed
 *   super-linear a family's time at 4n is more than 9 times its time at n, with
 *                at least 20 ms at 4n, and again one size up, at 2n and 8n
 *                (linear is 4, quadratic 16)
 *   memory       the heap after a full GC grows by more than 256 MB during a campaign
 */
import { FAMILIES, type ExecTarget } from './families.ts';
import { REGRESSIONS_DIR, saveFixture, type Fixture } from './fixtures.ts';
import { DEFAULT_CONFIG, makeInput, shapeKey, type GenConfig } from './mutators.ts';
import { TARGETS, loadPool, type Target } from './seeds.ts';
import { runWorker, scratchDir } from './supervise.ts';
import { setTimeFactor, timeBudgetMs } from './targets.ts';
import { MIN_FLAG_MS, RATIO_LIMIT, TIMING_RUNS, type FamilyRow, type FindingMsg, type Stats } from './worker.ts';

function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);
function numberOption(name: string, fallback: number): number {
  const v = option(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} needs a non-negative number`);
  return n;
}

const targetArg = option('target') ?? 'all';
if (targetArg !== 'all' && !TARGETS.includes(targetArg as Target)) throw new Error(`--target must be one of ${TARGETS.join(', ')} or all`);
const targets: Target[] = targetArg === 'all' ? [...TARGETS] : [targetArg as Target];
const seconds = numberOption('seconds', 10);
const seed = numberOption('seed', 1);
const maxNesting = Math.max(1, Math.floor(numberOption('max-nesting', DEFAULT_CONFIG.maxNesting)));
const gen: GenConfig = { maxNesting, maxLength: Math.max(1, Math.floor(numberOption('max-length', DEFAULT_CONFIG.maxLength))) };
const timeFactor = Math.max(1, numberOption('time-factor', 1));
setTimeFactor(timeFactor);
// Never shorter than the time bound of the longest input, or a slow but legal input would be called a hang.
const hangMs = Math.max(timeFactor * numberOption('hang-ms', 10_000), 1.5 * timeBudgetMs(gen.maxLength));
const FAMILY_STALL_MS = timeFactor * 20_000;
const outDir = option('out') ?? REGRESSIONS_DIR;
const repo = process.env['DOGWOOD_REPO'] || undefined;

interface Tally {
  inputs: number; accepted: number; rejected: number; crashes: number; hangs: number; superlinear: number; sanity: number; memory: number;
  ms: number; peakHeapMb: number; rows: FamilyRow[];
}
const findings = new Map<string, FindingMsg>();
const scratch = scratchDir();
const pool = loadPool(repo);

function record(f: FindingMsg, tally: Tally, counted: boolean): void {
  const known = findings.has(f.key);
  if (!known) findings.set(f.key, f);
  if (counted || (known && f.key.startsWith('family|'))) return; // the worker's statistics already count mutation findings, one per occurrence
  if (f.kind === 'hang') tally.hangs++;
  else if (f.kind === 'superlinear') tally.superlinear++;
  else if (f.kind === 'sanity') tally.sanity++;
  else if (f.kind === 'memory') tally.memory++;
  else tally.crashes++;
}

async function familiesPhase(target: Target, tally: Tally): Promise<void> {
  const skip: string[] = [];
  for (;;) {
    const seg = await runWorker({ mode: 'families', target, seed, start: 0, seconds: 0, maxNesting, maxLength: gen.maxLength, probeCount: 100_000, repo, skip, timeFactor }, scratch.dir, FAMILY_STALL_MS);
    for (const m of seg.messages) {
      if (m.type === 'family') { tally.rows.push(m); skip.push(m.name); }
      else if (m.type === 'finding') record(m, tally, false);
    }
    if (!seg.stalled && !seg.died) return;
    // Stuck (or dead) inside one family: the label says which one and at what size.
    const m = /^(\S+) (?:n|probe)=(\d+)/.exec(seg.last?.label ?? '');
    const family = FAMILIES.find((f) => f.name === m?.[1]);
    if (!family || !m) throw new Error(`the families worker stopped with no attributable input (label ${JSON.stringify(seg.last?.label)}, exit ${seg.exitCode} ${seg.signal})`);
    const count = Number(m[2]);
    const what = seg.stalled ? `no progress for ${FAMILY_STALL_MS} ms` : `worker process died (exit ${seg.exitCode}, signal ${seg.signal})`;
    record({ type: 'finding', key: `family|${family.name}|${seg.stalled ? 'hang' : 'crash'}`, kind: seg.stalled ? 'hang' : 'crash', target: family.target, cls: seg.stalled ? 'hang' : 'process-died',
      message: `${what} at count ${count}`, sig: 'watchdog', recipe: { ...family.recipe, count }, family: family.name, where: `family ${family.name}` }, tally, false);
    tally.rows.push({ type: 'family', name: family.name, target: family.target, n: count, t1: 0, t2: 0, t4: 0, ratio: 0, flagged: false, status: 'crash', detail: `${what} at count ${count}` });
    skip.push(family.name);
  }
}

async function fuzzPhase(target: Target, budgetMs: number, tally: Tally): Promise<void> {
  const deadline = Date.now() + budgetMs;
  let start = 0;
  while (deadline - Date.now() > 200) {
    const seg = await runWorker({ mode: 'fuzz', target, seed, start, seconds: (deadline - Date.now()) / 1000, maxNesting, maxLength: gen.maxLength, probeCount: 100_000, repo, timeFactor }, scratch.dir, hangMs);
    let stats: Stats | undefined;
    for (const m of seg.messages) {
      if (m.type === 'stats') stats = m;
      else if (m.type === 'finding') record(m, tally, m.kind !== 'memory');
    }
    if (stats) {
      tally.inputs += stats.inputs; tally.accepted += stats.accepted; tally.rejected += stats.rejected;
      tally.crashes += stats.crashes + stats.swallowed; tally.sanity += stats.sanity; tally.hangs += stats.slow;
      tally.ms += stats.elapsedMs; tally.peakHeapMb = Math.max(tally.peakHeapMb, stats.peakHeapMb);
    }
    if (!seg.stalled && !seg.died) return;
    const iteration = seg.last?.iteration ?? start;
    // Inputs run after the last statistics flush are still inputs; their accept/reject split is unknown.
    if (stats) tally.inputs += Math.max(0, iteration - stats.iteration); else tally.inputs += Math.max(0, iteration - start);
    const input = makeInput(target, seed, iteration, pool, gen);
    const what = seg.stalled ? `no progress for ${hangMs} ms` : `worker process died (exit ${seg.exitCode}, signal ${seg.signal})`;
    const shape = shapeKey(input);
    record({ type: 'finding', key: `${target}|${seg.stalled ? 'hang' : 'died'}|${shape}`, kind: seg.stalled ? 'hang' : 'crash', target, cls: seg.stalled ? 'hang' : 'process-died',
      message: `${what} on an input of ${input.length} characters`, sig: shape, input, where: `seed ${seed}, iteration ${iteration}` }, tally, false);
    tally.inputs++;
    start = iteration + 1;
  }
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const ms = (n: number) => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));

console.log(`fuzz: seed ${seed}, ${seconds}s over ${targets.join(', ')}; seeds: ${Object.values(pool).reduce((a, p) => a + p.length, 0)} (${repo ? 'built-in + corpus from DOGWOOD_REPO' : 'built-in only; set DOGWOOD_REPO to add the corpora'}); max nesting ${maxNesting}${timeFactor === 1 ? '' : `; time bounds x ${timeFactor}`}`);
const totals: Record<string, Tally> = {};
const began = Date.now();
for (const target of targets) {
  totals[target] = { inputs: 0, accepted: 0, rejected: 0, crashes: 0, hangs: 0, superlinear: 0, sanity: 0, memory: 0, ms: 0, peakHeapMb: 0, rows: [] };
  if (!flag('no-families')) await familiesPhase(target, totals[target]!);
}
const familiesMs = Date.now() - began;
if (!flag('no-families')) console.log(`families: ${Object.values(totals).reduce((a, t) => a + t.rows.length, 0)} measured in ${(familiesMs / 1000).toFixed(1)}s`);
const share = Math.max(seconds * 1000 - familiesMs, seconds * 500) / targets.length;
for (const target of targets) {
  const tally = totals[target]!;
  await fuzzPhase(target, share, tally);
  const timed = tally.rows.filter((r) => r.status !== 'skipped').length;
  console.log(`${target.padEnd(12)} ${fmt(tally.inputs).padStart(10)} inputs (${fmt(tally.inputs / Math.max(tally.ms / 1000, 0.001))}/s): ${fmt(tally.accepted)} accepted, ${fmt(tally.rejected)} rejected with DogwoodError, ` +
    `${tally.crashes} crashes, ${tally.hangs} hangs, ${tally.superlinear} super-linear, ${tally.sanity} sanity; ` +
    `${timed} families timed${tally.rows.length - timed ? ` (${tally.rows.length - timed} skipped)` : ''}; peak heap after GC ${tally.peakHeapMb.toFixed(0)} MB${tally.memory ? ', MEMORY GROWTH' : ''}`);
}

const rows = Object.values(totals).flatMap((t) => t.rows);
if (flag('table') && rows.length) {
  console.log(`\nfamily timings (median of ${TIMING_RUNS} runs; flagged when t(4n)/t(n) > ${RATIO_LIMIT} and t(4n) >= ${MIN_FLAG_MS} ms):`);
  console.log(`${'family'.padEnd(30)} ${'target'.padEnd(12)} ${'n'.padStart(8)} ${'t(n) ms'.padStart(9)} ${'t(2n) ms'.padStart(9)} ${'t(4n) ms'.padStart(9)} ${'ratio'.padStart(6)}  status`);
  for (const r of rows) {
    console.log(`${r.name.padEnd(30)} ${r.target.padEnd(12)} ${String(r.n).padStart(8)} ${ms(r.t1).padStart(9)} ${ms(r.t2).padStart(9)} ${ms(r.t4).padStart(9)} ${r.ratio.toFixed(1).padStart(6)}  ${r.status}${r.detail ? `: ${r.detail}` : ''}`);
  }
}
for (const r of rows.filter((x) => x.status === 'info' && x.flagged)) {
  console.log(`note: ${r.name} is super-linear by design (ratio ${r.ratio.toFixed(1)}): ${r.detail}`);
}

const sum = (pick: (t: Tally) => number) => Object.values(totals).reduce((a, t) => a + pick(t), 0);
console.log(`\ntotal: ${fmt(sum((t) => t.inputs))} inputs, ${sum((t) => t.crashes)} crashes, ${sum((t) => t.hangs)} hangs, ${sum((t) => t.superlinear)} super-linear findings, ${sum((t) => t.sanity)} sanity findings, ${sum((t) => t.memory)} memory findings; ${findings.size} distinct`);
for (const [key, f] of findings) {
  const fixture: Fixture = { target: f.target as ExecTarget, kind: f.kind, note: `${f.cls}: ${f.message} [${f.sig}] (${f.where})`, ...(f.recipe ? { recipe: f.recipe } : { input: f.input ?? '' }), ...(f.family ? { family: f.family } : {}) };
  let where = '(not saved)';
  if (!flag('no-save') && f.kind !== 'memory') {
    const saved = saveFixture(outDir, fixture, key);
    where = `${saved.path}${saved.created ? ' (new)' : ''}`;
  }
  console.log(`  ${f.kind} [${f.target}] ${f.cls}: ${f.message.slice(0, 160)} [${f.sig.slice(0, 120)}]\n      ${f.where} -> ${where}`);
}
scratch.cleanup();
process.exitCode = findings.size ? 1 : 0;
