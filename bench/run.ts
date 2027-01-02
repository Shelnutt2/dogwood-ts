/**
 * Benchmark runner.
 *
 *   node --expose-gc bench/run.ts            full matrix (the committed baseline)
 *   node --expose-gc bench/run.ts --quick    a short pass over the same code paths
 *   node --expose-gc bench/run.ts --only history-mixed,probe   scenarios whose id contains one of these
 *   node --expose-gc bench/run.ts --list     print scenario ids and exit
 *   node --expose-gc bench/run.ts --out <file.json>
 *   node bench/run.ts --help                 print the usage and exit
 *   node --expose-gc bench/run.ts --quick --shape bench/shape-baseline.json
 *       then check the run's scaling shape against the committed baseline
 *       (lib/shape.ts) and exit with status 1 if it fails. Scenarios behind a
 *       check that failed by less than twice its limit are run again, up to
 *       twice, before it counts: a timing ratio can be spoiled by one busy
 *       moment on a shared machine. A larger failure counts at once.
 *
 * Environment: BENCH_BUDGET_SCALE (multiplies every budget), BENCH_RSS_CAP_MB
 * (memory cap while loading history, default 2600), and for the reference
 * comparison DOGWOOD_CLI or DOGWOOD_REPO, DOGWOOD_WASM_DIR and BENCH_SCRATCH
 * (see lib/reference.ts), and for the Postgres scenarios DOGWOOD_PG_URL (see
 * lib/postgres.ts). A scenario whose prerequisite is missing is reported as
 * skipped, with the reason.
 *
 * An option this does not know is refused (exit status 2) rather than
 * ignored: a mistyped option must not start a 45-minute run.
 *
 * The files the reference CLI reads go in a directory of this run alone,
 * which is removed when the run ends, however it ends (lib/scratch.ts).
 *
 * Each scenario runs in its own process, one at a time, so its memory is its
 * own and a scenario that overruns its wall-clock budget can be stopped. A
 * stopped scenario is reported as "did not finish", with how far it got.
 *
 * Writes `bench/results/<date>-<commit>-<mode>.json` and a Markdown summary
 * beside it, and prints the summary.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, loadAverage, machine } from './lib/machine.ts';
import { baseResult, runLatency, runStream, runWorkers } from './lib/measure.ts';
import { runPostgres } from './lib/postgres.ts';
import { runProbe } from './lib/probes.ts';
import { runReference } from './lib/reference.ts';
import { oneLine, renderMarkdown } from './lib/report.ts';
import { newRunDir } from './lib/scratch.ts';
import { checkShape, type ShapeBaseline } from './lib/shape.ts';
import type { ChildMessage, Reporter, RunFile, Scenario, ScenarioResult } from './lib/types.ts';
import { WORKLOAD_VERSION } from './lib/workload.ts';
import { matrix } from './scenarios.ts';

const SELF = fileURLToPath(import.meta.url);
const GRACE_MS = 8000;
/** How many times the scaling-shape check may be attempted before a failure counts. */
const SHAPE_ATTEMPTS = 3;

async function runScenario(sc: Scenario, io: Reporter): Promise<ScenarioResult> {
  switch (sc.kind) {
    case 'latency': return runLatency(sc, io);
    case 'stream': return runStream(sc, io);
    case 'workers': return runWorkers(sc, io);
    case 'probe': return runProbe(sc, io);
    case 'reference': return runReference(sc, io);
    case 'postgres': return runPostgres(sc, io);
    case 'placeholder': {
      const res = baseResult(sc, {});
      res.status = 'not-implemented';
      res.notes.push(sc.reason);
      return res;
    }
  }
}

// ---------------------------------------------------------------- scenario process

function child(): void {
  const send = (m: ChildMessage) => { process.send!(m); };
  const io: Reporter = { phase: (phase) => send({ type: 'phase', phase }), partial: (result) => send({ type: 'partial', result }) };
  process.once('message', (sc: Scenario) => {
    runScenario(sc, io).then(
      (result) => { process.send!({ type: 'result', result } satisfies ChildMessage, () => process.exit(0)); },
      (e: unknown) => { console.error(e instanceof Error ? e.stack : e); process.exit(1); },
    );
  });
}

// ---------------------------------------------------------------- runner

/** The scenario process that is running now, so that it can be stopped if the runner is. */
let running: ChildProcess | undefined;

function inProcess(sc: Scenario): Promise<ScenarioResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    const proc = fork(SELF, ['--child'], { execArgv: process.execArgv, stdio: ['ignore', 'inherit', 'pipe', 'ipc'] });
    running = proc;
    let phase = 'starting', partial: ScenarioResult | undefined, final: ScenarioResult | undefined, stderr = '', timedOut = false;
    proc.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
    proc.on('message', (m: ChildMessage) => {
      if (m.type === 'phase') phase = m.phase;
      else if (m.type === 'partial') partial = m.result;
      else final = m.result;
    });
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, sc.budgetMs + GRACE_MS);
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (running === proc) running = undefined;
      if (final) return resolve(final);
      const res = partial ?? baseResult(sc, {});
      res.wallMs = Math.round(performance.now() - started);
      res.phase = phase;
      if (timedOut) {
        res.status = partial?.latency || partial?.tables?.length ? 'partial' : 'did-not-finish';
        res.notes.push(`did not finish within ${sc.budgetMs / 1000}s; stopped while: ${phase}${partial ? ' (figures shown are what had been measured by then)' : ''}`);
      } else {
        res.status = 'failed';
        res.notes.push(`the scenario's process ended with ${signal ? `signal ${signal}` : `exit code ${code}`} while: ${phase}`, ...(stderr.trim() ? [`stderr: ${stderr.trim().split('\n').slice(-6).join(' / ')}`] : []));
      }
      resolve(res);
    });
    proc.send(sc);
  });
}

const USAGE = `usage: node --expose-gc bench/run.ts [--quick] [--only <part of an id>[,<part>...]] [--out <file.json>] [--shape <baseline.json>]
       node bench/run.ts --list [--quick]
       node bench/run.ts --help

  (no option)   the full matrix, about 45 minutes
  --quick       a short pass over the same code paths
  --only        only the scenarios whose id contains one of these
  --out         where to write the result (default: bench/results/<date>-<commit>-<mode>.json)
  --shape       then check the run's scaling shape against this baseline; exit status 1 if it fails
  --list        print the scenario ids, budgets and titles, and run nothing
  The environment it reads is described at the head of bench/run.ts.`;

interface Args { quick: boolean; list: boolean; only?: string[]; out?: string; shape?: string }

/** The options, or the usage and exit status 2 for anything that is not one: nothing is ignored. */
function parseArgs(argv: string[]): Args {
  const refuse = (why: string): never => {
    console.error(`bench/run.ts: ${why}\n${USAGE}`);
    process.exit(2);
  };
  const args: Args = { quick: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else if (a === '--quick') args.quick = true;
    else if (a === '--list') args.list = true;
    else if (a === '--only' || a === '--out' || a === '--shape') {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('-')) refuse(`${a} needs a value`);
      else if (a === '--only') args.only = v.split(',').filter(Boolean);
      else if (a === '--out') args.out = v;
      else args.shape = v;
    } else refuse(a.startsWith('-') ? `unknown option ${a}` : `unexpected argument ${a}`);
  }
  if (args.out !== undefined && !args.out.endsWith('.json')) refuse('--out takes the path of a .json file (the Markdown summary is written beside it)');
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.quick ? 'quick' : 'full';
  const only = args.only;
  const all = matrix(mode);
  // BENCH_BUDGET_SCALE stretches (or shrinks) every scenario's wall-clock budget, for a slower or busier machine.
  const scale = Number(process.env['BENCH_BUDGET_SCALE'] ?? '1');
  if (scale > 0 && scale !== 1) for (const s of all.scenarios) s.budgetMs = Math.round(s.budgetMs * scale);
  const scenarios = only ? all.scenarios.filter((s) => only.some((o) => s.id.includes(o))) : all.scenarios;
  if (args.list) { for (const s of all.scenarios) console.log(`${s.id}\t${s.budgetMs / 1000}s\t${s.title}`); return; }
  if (!scenarios.length) { console.error('no scenario matches --only'); process.exit(2); }
  const notRun = [...all.notRun];
  if (only) notRun.push(`every scenario whose id does not contain one of: ${only.join(', ')} (--only was given; ${all.scenarios.length - scenarios.length} scenarios left out)`);

  // This run's directory for the files another program reads, handed to every scenario process. On
  // the way out, whichever way that is, the scenario still running is stopped and the directory removed.
  newRunDir(() => { running?.kill('SIGKILL'); });

  const info = machine();
  const started = performance.now();
  console.error(`dogwood-ts benchmarks, ${mode} mode: ${scenarios.length} scenarios, one process each, on ${info.cpu} (${info.cores} cores), load ${info.loadAverage.join(' / ')}`);
  const results: ScenarioResult[] = [];
  for (const [i, sc] of scenarios.entries()) {
    process.stderr.write(`[${i + 1}/${scenarios.length}] ${sc.id} ... `);
    const r = await inProcess(sc);
    r.notes = [...new Set(r.notes)];
    results.push(r);
    console.error(oneLine(r));
  }
  const run: RunFile = {
    format: 'dogwood-ts-bench/1', workload: WORKLOAD_VERSION, mode, machine: info, loadAverageEnd: loadAverage(),
    wallSeconds: Math.round((performance.now() - started) / 1000), notRun, results,
  };
  const out = args.out ?? join(REPO_ROOT, 'bench', 'results', `${info.date.slice(0, 10)}-${info.commit.slice(0, 7)}-${mode}${only ? '-subset' : ''}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(run, null, 1) + '\n');
  const markdown = renderMarkdown(run);
  writeFileSync(out.replace(/\.json$/, '') + '.md', markdown + '\n');
  console.log(markdown);
  console.error(`\nwrote ${out}\n      ${out.replace(/\.json$/, '')}.md`);
  const bad = results.filter((r) => r.status === 'failed');
  if (bad.length) { console.error(`${bad.length} scenario(s) failed: ${bad.map((r) => r.id).join(', ')}`); process.exit(1); }

  const baselinePath = args.shape;
  if (baselinePath !== undefined) {
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as ShapeBaseline;
    let report = checkShape(baseline, run);
    for (let attempt = 2; !report.ok && report.retry.length && attempt <= SHAPE_ATTEMPTS; attempt++) {
      console.log(`\n${report.text}\n\nattempt ${attempt} of ${SHAPE_ATTEMPTS}: running again ${report.retry.join(', ')}`);
      for (const id of report.retry) {
        const sc = all.scenarios.find((s) => s.id === id);
        if (!sc) continue;
        const again = await inProcess(sc);
        console.error(`  ${id} ... ${oneLine(again)}`);
        run.results[run.results.findIndex((r) => r.id === id)] = again;
      }
      report = checkShape(baseline, run);
    }
    console.log(`\n${report.text}`);
    if (!report.ok) process.exit(1);
  }
}

if (process.argv.includes('--child')) child();
else await main();
