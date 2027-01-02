/**
 * The scaling-shape check: what `compare.ts --shape` and `run.ts --shape` run,
 * and what CI runs.
 *
 * Nothing here is an absolute time. Every check is a ratio between two
 * figures of the same run, on the same machine, minutes apart: how much
 * slower a decision is on a key a hundred or a thousand times larger, on a
 * rule set ten times larger, or among a hundred other keys; how much longer a
 * ten times larger policy set takes to load. A shared runner that is three
 * times slower than the machine the baseline was recorded on moves both sides
 * of every ratio together. (There is no check of the default evaluator
 * against the rescanning one: making the rescanning one faster would fail it.
 * Losing the indexes shows in the size ratios, which go from about 1 to
 * hundreds.)
 *
 * The committed baseline (`bench/shape-baseline.json`) holds the ratio each
 * check gave when it was recorded (the median over the recording runs, with
 * the lowest and highest seen). A check fails when the run's ratio is above
 * `recorded x tolerance`. A uniform slowdown (every decision twice as slow)
 * is invisible to it by design; `compare.ts <before> <after>` on two runs
 * from one machine is the tool for that.
 *
 * It also fails when the two evaluators disagree on a verdict, because a
 * ratio between them means nothing then, and when a scenario it needs is
 * missing or did not finish: a check that cannot be made is not a pass.
 */
import { RESCAN_SUFFIX, sameVerdicts, table } from './report.ts';
import type { RunFile, ScenarioResult } from './types.ts';

type Metric = 'p50' | 'loadMs';
export interface ShapeCheck { name: string; top: string; bottom: string; metric: Metric; what: string }

/** Every check reads scenarios of the quick matrix, so a quick run and a full run can both be checked. */
export const CHECKS: ShapeCheck[] = [
  { name: 'mixed-100k-over-100', top: 'history-mixed-100k', bottom: 'history-mixed-100', metric: 'p50', what: 'typical rules: a decision on a key of 100,000 events against one of 100' },
  { name: 'mixed-10k-over-100', top: 'history-mixed-10k', bottom: 'history-mixed-100', metric: 'p50', what: 'typical rules: 10,000 events against 100' },
  { name: 'short-10k-over-100', top: 'history-short-10k', bottom: 'history-short-100', metric: 'p50', what: 'one-minute windows: 10,000 events against 100' },
  { name: 'long-10k-over-100', top: 'history-long-10k', bottom: 'history-long-100', metric: 'p50', what: 'windows over the whole history: 10,000 events against 100' },
  { name: 'aggregate-10k-over-100', top: 'history-aggregate-10k', bottom: 'history-aggregate-100', metric: 'p50', what: 'counts, sums and distinct counts: 10,000 events against 100' },
  { name: 'rules-1k-over-100', top: 'rules-wide-1k', bottom: 'rules-wide-100', metric: 'p50', what: 'a decision under 1,000 rules against 100 (ten in scope either way)' },
  { name: 'keys-100-over-1', top: 'keys-100x100', bottom: 'history-mixed-100', metric: 'p50', what: 'a key of 100 events among 100 keys against the same key alone' },
  { name: 'load-1k-over-100', top: 'rules-wide-1k', bottom: 'rules-wide-100', metric: 'loadMs', what: 'loading 1,000 rules against 100 (ten times the text)' },
];

export interface ShapeBaseline {
  format: 'dogwood-ts-bench-shape/1';
  /** A run's ratio may be this many times the recorded one. */
  tolerance: number;
  recorded: { commit: string; date: string; node: string; cpu: string; runs: number; workload: number };
  /** Per check: the median ratio over the recording runs, and the lowest and highest. */
  ratios: Record<string, { ratio: number; low: number; high: number }>;
}

const value = (r: ScenarioResult | undefined, metric: Metric): number | undefined => (metric === 'p50' ? r?.latency?.p50 : r?.load?.ms.p50);

/** The ratio a check gives on a run, or why it cannot be computed. */
export function ratioOf(check: ShapeCheck, byId: Map<string, ScenarioResult>): { ratio?: number; problem?: string } {
  for (const id of [check.top, check.bottom]) {
    const r = byId.get(id);
    if (r === undefined) return { problem: `scenario ${id} is not in the run` };
    if (r.status !== 'ok') return { problem: `scenario ${id} ended as ${r.status}` };
  }
  const top = value(byId.get(check.top), check.metric), bottom = value(byId.get(check.bottom), check.metric);
  if (top === undefined || bottom === undefined || !(bottom > 0)) return { problem: `no ${check.metric} figure for ${check.top} or ${check.bottom}` };
  return { ratio: top / bottom };
}

const x = (n: number) => `${Number(n.toPrecision(3))}x`;

export interface ShapeReport { ok: boolean; text: string; /** Scenarios behind the checks that failed narrowly, for a second attempt; empty when a failure is too large, or of a kind, that another attempt cannot change. */ retry: string[] }

export function checkShape(baseline: ShapeBaseline, run: RunFile): ShapeReport {
  const byId = new Map(run.results.map((r) => [r.id, r]));
  const rows: string[][] = [];
  const retry = new Set<string>();
  let failed = 0, gross = false;
  for (const check of CHECKS) {
    const base = baseline.ratios[check.name];
    const got = ratioOf(check, byId);
    const limit = base ? base.ratio * baseline.tolerance : undefined;
    let verdict: string;
    if (!base) { verdict = 'FAIL: not in the baseline (record it again)'; failed++; }
    else if (got.ratio === undefined) { verdict = `FAIL: ${got.problem}`; failed++; gross = true; }
    else if (got.ratio > limit!) {
      verdict = 'FAIL'; failed++; retry.add(check.top); retry.add(check.bottom);
      // Noise does not double a ratio that repeated runs held within a third of its median.
      if (got.ratio > limit! * 2) gross = true;
    }
    else verdict = 'ok';
    rows.push([check.name, check.what, got.ratio === undefined ? '' : x(got.ratio), base ? `${x(base.ratio)} (${x(base.low)} to ${x(base.high)})` : '', limit === undefined ? '' : x(limit), verdict]);
  }
  const out = [
    `Scaling shape against the baseline recorded at ${baseline.recorded.commit.slice(0, 7)} (${baseline.recorded.runs} runs, Node ${baseline.recorded.node}); a ratio may be ${baseline.tolerance} times the recorded one`, '',
    table(['Check', 'Ratio of', 'This run', 'Recorded (lowest to highest)', 'Limit', 'Result'], rows), '',
  ];
  // The two evaluators must agree wherever both ran: this needs no baseline.
  const disagree: string[] = [];
  let pairs = 0;
  for (const a of run.results) {
    const b = byId.get(a.id + RESCAN_SUFFIX);
    if (!b || !a.verdicts || !b.verdicts) continue;
    const same = sameVerdicts(a, b);
    if (!same.text.startsWith('yes') && !same.text.startsWith('no') && !same.differ) continue;
    pairs++;
    if (same.differ) disagree.push(`${a.id}: ${same.text}`);
  }
  out.push(disagree.length
    ? `FAIL: the default and the rescanning evaluator gave different verdicts on the same requests in ${disagree.length} of ${pairs} scenario pairs: ${disagree.join('; ')}`
    : `The default and the rescanning evaluator gave the same verdicts in all ${pairs} scenario pairs that ran both.`);
  if (pairs === 0) { out.push('FAIL: no scenario ran by both evaluators'); failed++; }
  failed += disagree.length;
  out.push('', failed ? `FAILED: ${failed} check(s)` : `passed: ${CHECKS.length} ratio checks`);
  return { ok: failed === 0, text: out.join('\n'), retry: gross || disagree.length ? [] : [...retry] };
}

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2; };

/** A baseline from one or more runs on one commit: the median of each ratio. Throws when a run lacks a check. */
export function recordShape(runs: RunFile[], tolerance: number): ShapeBaseline {
  const ratios: ShapeBaseline['ratios'] = {};
  for (const check of CHECKS) {
    const seen = runs.map((run, i) => {
      const got = ratioOf(check, new Map(run.results.map((r) => [r.id, r])));
      if (got.ratio === undefined) throw new Error(`run ${i + 1}: ${check.name}: ${got.problem}`);
      return got.ratio;
    });
    const digits = (n: number) => Number(n.toPrecision(4));
    ratios[check.name] = { ratio: digits(median(seen)), low: digits(Math.min(...seen)), high: digits(Math.max(...seen)) };
  }
  const m = runs[0]!.machine;
  return { format: 'dogwood-ts-bench-shape/1', tolerance, recorded: { commit: m.commit, date: m.date, node: m.node, cpu: m.cpu, runs: runs.length, workload: runs[0]!.workload ?? 1 }, ratios };
}
