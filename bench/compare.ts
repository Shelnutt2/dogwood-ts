/**
 * Before/after comparison of two benchmark result files.
 *
 *   node bench/compare.ts <before.json> <after.json>
 *
 * Scenarios are matched by id. "x" columns are after / before for latency
 * (below 1 is faster) and for throughput (above 1 is faster). The verdict
 * column compares the digest of the decisions both runs made on the same
 * input: a change there is a change in behaviour, not in speed, and makes
 * this command exit with status 1 unless one side was failing with errors
 * (for example an exhausted step budget) or `--allow-verdict-changes` is given.
 *
 *   node bench/compare.ts --shape bench/shape-baseline.json <run.json>
 *
 * The scaling-shape check that CI runs (lib/shape.ts): ratios inside one run
 * against the committed baseline. Exits with status 1 when a ratio is more
 * than the baseline's tolerance times the recorded one, when the two
 * evaluators disagree on a verdict, or when a scenario it needs is missing.
 *
 *   node bench/compare.ts --record-shape bench/shape-baseline.json <run.json> [<run.json> ...] [--tolerance 3]
 *
 * Writes the baseline from runs on one commit: the median of each ratio.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { STATUS_TEXT, fmt, table } from './lib/report.ts';
import { checkShape, recordShape, type ShapeBaseline } from './lib/shape.ts';
import type { RunFile, ScenarioResult } from './lib/types.ts';

const args = process.argv.slice(2);
const OPTIONS = ['--shape', '--record-shape', '--tolerance', '--allow-verdict-changes'];
const toleranceAt = args.indexOf('--tolerance');
const toleranceGiven = toleranceAt >= 0 ? Number(args[toleranceAt + 1]) : undefined;
const files = args.filter((a, i) => !a.startsWith('--') && (toleranceAt < 0 || i !== toleranceAt + 1));
const shape = args.includes('--shape'), record = args.includes('--record-shape');
const usage = (): never => {
  console.error('usage: node bench/compare.ts <before.json> <after.json> [--allow-verdict-changes]\n'
    + '       node bench/compare.ts --shape <baseline.json> <run.json>\n'
    + '       node bench/compare.ts --record-shape <baseline.json> <run.json> [<run.json> ...] [--tolerance <factor>]');
  process.exit(2);
};
if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: node bench/compare.ts <before.json> <after.json> [--allow-verdict-changes]\n'
    + '       node bench/compare.ts --shape <baseline.json> <run.json>\n'
    + '       node bench/compare.ts --record-shape <baseline.json> <run.json> [<run.json> ...] [--tolerance <factor>]');
  process.exit(0);
}
// An option this does not know is refused, not ignored.
const unknown = args.find((a) => a.startsWith('-') && !OPTIONS.includes(a));
if (unknown !== undefined) {
  console.error(`bench/compare.ts: unknown option ${unknown}`);
  usage();
}
if (shape || record ? files.length < 2 || (shape && files.length !== 2) : files.length !== 2) usage();
const load = (path: string): RunFile => {
  try {
    const run = JSON.parse(readFileSync(path, 'utf8')) as RunFile;
    if (run.format !== 'dogwood-ts-bench/1') throw new Error('not a dogwood-ts benchmark result file');
    return run;
  } catch (err) {
    console.error(`cannot read ${path}: ${(err as Error).message}`);
    process.exit(2);
  }
};
if (shape) {
  let baseline: ShapeBaseline;
  try {
    baseline = JSON.parse(readFileSync(files[0]!, 'utf8')) as ShapeBaseline;
    if (baseline.format !== 'dogwood-ts-bench-shape/1') throw new Error('not a scaling-shape baseline');
  } catch (err) {
    console.error(`cannot read ${files[0]}: ${(err as Error).message}`);
    process.exit(2);
  }
  const report = checkShape(baseline, load(files[1]!));
  console.log(report.text);
  process.exit(report.ok ? 0 : 1);
}
if (record) {
  // The default tolerance is argued in docs/performance.md, from the spread of each ratio over repeated runs.
  const baseline = recordShape(files.slice(1).map(load), toleranceGiven !== undefined && toleranceGiven > 1 ? toleranceGiven : 3);
  writeFileSync(files[0]!, JSON.stringify(baseline, null, 1) + '\n');
  console.log(`wrote ${files[0]} from ${files.length - 1} run(s):`);
  for (const [name, r] of Object.entries(baseline.ratios)) console.log(`  ${name}: ${r.ratio}x (${r.low} to ${r.high}), limit ${fmt(r.ratio * baseline.tolerance, 3)}x`);
  process.exit(0);
}

/** A per-event figure of zero or less means "not measured" (too few events retained to divide by). */
const perEvent = (n: number | undefined): number | undefined => (n !== undefined && n > 0 ? n : undefined);
const [before, after] = [load(files[0]!), load(files[1]!)];
/** Verdicts are the same input's verdicts only when the same generators made the input. */
const sameWorkload = (before.workload ?? 1) === (after.workload ?? 1);

const ratio = (a: number | undefined, b: number | undefined): string => (a && b && Number.isFinite(a) && Number.isFinite(b) ? `${fmt(b / a, 2)}x` : '');
const pair = (a: number | undefined, b: number | undefined, digits = 3): string => `${fmt(a, digits) || 'n/a'} -> ${fmt(b, digits) || 'n/a'}`;

type VerdictCheck = { text: string; changed: boolean };
function verdicts(a: ScenarioResult, b: ScenarioResult): VerdictCheck {
  if (!sameWorkload) return { text: 'not compared', changed: false };
  const da = a.verdicts?.digest, db = b.verdicts?.digest;
  if (!da || !db || !Object.keys(da).length || !Object.keys(db).length) return { text: '', changed: false };
  const common = Object.keys(da).filter((k) => k in db).map(Number).sort((x, y) => y - x);
  if (!common.length) return { text: 'no common prefix', changed: false };
  const n = common[0]!;
  if (da[String(n)] === db[String(n)]) return { text: `same (first ${n})`, changed: false };
  // Find the longest prefix on which they still agree, to say where they part.
  const agree = common.find((k) => da[String(k)] === db[String(k)]);
  const where = agree ? `same for the first ${agree}, different by ${n}` : `different within the first ${common[common.length - 1]}`;
  const errors = (a.verdicts?.errors ?? 0) + (b.verdicts?.errors ?? 0);
  if (errors) return { text: `differ, with error denies before: ${a.verdicts?.errors}, after: ${b.verdicts?.errors} (${where})`, changed: false };
  return { text: `DIFFERENT (${where})`, changed: true };
}

const byId = (run: RunFile) => new Map(run.results.map((r) => [r.id, r]));
const A = byId(before), B = byId(after);
const shared = before.results.filter((r) => B.has(r.id));

const out: string[] = [];
const describe = (run: RunFile) => `${run.machine.commit}${run.machine.dirty ? '+changes' : ''}, ${run.mode}, ${run.machine.date}, ${run.machine.cpu}, Node ${run.machine.node}, load ${run.machine.loadAverage.join('/')}`;
out.push('# dogwood-ts benchmark comparison', '', `- before: ${describe(before)}`, `- after: ${describe(after)}`, '');
if (!sameWorkload) {
  out.push(`**The two runs used different workload generators (version ${before.workload ?? 1} and ${after.workload ?? 1}).** Scenarios with the same id have the same sizes and rule shapes but not the same events or thresholds: `
    + 'read the latency ratios as a rough guide, and note that verdicts are not compared.', '');
}
if (before.machine.cpu !== after.machine.cpu || before.machine.node !== after.machine.node) {
  out.push('**The two runs are from different machines or Node versions: ratios between them are not meaningful; compare shapes, not values.**', '');
}
if (before.mode !== after.mode) out.push('**The two runs used different modes (quick and full); scenarios with the same id may have different sample counts.**', '');

let changed = 0;
const rows: (string | number)[][] = [];
for (const a of shared) {
  const b = B.get(a.id)!;
  if (!a.latency && !b.latency) continue;
  const v = verdicts(a, b);
  if (v.changed) changed++;
  rows.push([
    a.id,
    a.status === b.status ? STATUS_TEXT[a.status] : `${STATUS_TEXT[a.status]} -> ${STATUS_TEXT[b.status]}`,
    pair(a.latency?.p50, b.latency?.p50), ratio(a.latency?.p50, b.latency?.p50),
    pair(a.latency?.p99, b.latency?.p99), ratio(a.latency?.p99, b.latency?.p99),
    pair(a.latency?.max, b.latency?.max),
    pair(a.throughput?.decisionsPerSec, b.throughput?.decisionsPerSec, 1), ratio(a.throughput?.decisionsPerSec, b.throughput?.decisionsPerSec),
    pair(a.ingest?.eventsPerSec, b.ingest?.eventsPerSec, 0), ratio(a.ingest?.eventsPerSec, b.ingest?.eventsPerSec),
    pair(perEvent(a.memory?.heapBytesPerEvent), perEvent(b.memory?.heapBytesPerEvent), 0),
    pair(a.load?.ms.p50, b.load?.ms.p50, 2),
    v.text,
  ]);
}
out.push('## Measured scenarios', '');
out.push(rows.length
  ? table(['Scenario', 'Status', 'p50 ms', 'p50 x', 'p99 ms', 'p99 x', 'max ms', 'Decisions/s', 'Decisions/s x', 'Append events/s', 'Append x', 'Heap B/event', 'Load ms', 'Verdicts'], rows)
  : 'No scenario with latency figures is in both files.', '');

const metricRows: (string | number)[][] = [];
for (const a of shared) {
  const b = B.get(a.id)!;
  for (const name of Object.keys(a.metrics ?? {})) {
    const x = a.metrics![name], y = b.metrics?.[name];
    if (y === undefined) continue;
    metricRows.push([a.id, name, fmt(x), fmt(y), ratio(x, y)]);
  }
}
if (metricRows.length) out.push('## Other metrics', '', table(['Scenario', 'Metric', 'Before', 'After', 'x'], metricRows), '');

const statusRows = shared.filter((a) => !a.latency && !B.get(a.id)!.latency && a.status !== B.get(a.id)!.status).map((a) => [a.id, STATUS_TEXT[a.status], STATUS_TEXT[B.get(a.id)!.status]]);
if (statusRows.length) out.push('## Status changes', '', table(['Scenario', 'Before', 'After'], statusRows), '');

const onlyBefore = before.results.filter((r) => !B.has(r.id)).map((r) => r.id);
const onlyAfter = after.results.filter((r) => !A.has(r.id)).map((r) => r.id);
if (onlyBefore.length) out.push(`Only in the first file (${onlyBefore.length}): ${onlyBefore.join(', ')}`, '');
if (onlyAfter.length) out.push(`Only in the second file (${onlyAfter.length}): ${onlyAfter.join(', ')}`, '');

const noteChanges = shared.flatMap((a) => {
  const b = B.get(a.id)!;
  const gone = a.notes.filter((n) => /did not finish|refused|denied with an error|memory cap/.test(n) && !b.notes.includes(n));
  const fresh = b.notes.filter((n) => /did not finish|refused|denied with an error|memory cap/.test(n) && !a.notes.includes(n));
  return [...gone.map((n) => `- \`${a.id}\` before only: ${n}`), ...fresh.map((n) => `- \`${a.id}\` after only: ${n}`)];
});
if (noteChanges.length) out.push('## Limits hit in one run and not the other', '', ...noteChanges, '');

if (changed) out.push(`**${changed} scenario(s) gave different verdicts on the same input.** That is a behaviour change, not a performance change.`, '');
console.log(out.join('\n'));
if (changed && !args.includes('--allow-verdict-changes')) process.exit(1);
