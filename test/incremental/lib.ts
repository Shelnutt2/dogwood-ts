/**
 * Shared by the incremental-evaluation tests: the reference corpora as cases,
 * and the rule for comparing what the incremental and the rescanning
 * evaluator decided.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BUDGET_MESSAGE, Budget, DEFAULT_STEP_BUDGET } from '../../src/budget.ts';
import { assertsIncremental } from '../../src/internal/assert-incremental.ts';
import { Engine, type Decision, type Options, type Outcome } from '../../src/index.ts';
import type { ConditionPlan } from '../../src/incremental.ts';
import { unvalidated } from '../../src/internal/unvalidated.ts';
import { corpusProviders } from '../rhai-providers.ts';

const read = (p: string) => readFileSync(p, 'utf8');
const opt = (p: string) => (existsSync(p) ? read(p) : undefined);
const dirs = (p: string) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

export interface CorpusCase {
  corpus: string;
  name: string;
  /** Fresh options each call: a case's providers keep state, and each engine gets its own. */
  options: () => Options;
  /** Load without validation when validation refuses the set, as test/conformance.ts does for these corpora. */
  lenient: boolean;
  traces: [label: string, log: string][];
}

/** Every case of the passing corpora and the documentation examples, as test/conformance.ts enumerates them. */
export function corpusCases(repo: string): CorpusCase[] {
  const tests = join(repo, 'dogwood-language/tests');
  const unpinned = read(join(tests, 'fixtures/request_response.dwschema'));
  const shared = read(join(tests, 'passing/temporal_only/shared_schema.cedarschema'));
  const policies = (dir: string) => readdirSync(dir).filter((f) => /^policy_.*\.dw$/.test(f)).sort().map((f) => read(join(dir, f))).join('\n');
  const providers = (dir: string): Pick<Options, 'providers'> => {
    const json = opt(join(dir, 'providers.json'));
    if (json === undefined) return {};
    return { providers: { declarations: json, implementations: corpusProviders(dir, json).implementations, evaluation: 'all' } };
  };
  const out: CorpusCase[] = [];
  for (const corpus of ['temporal_only', 'mixed', 'macros', 'provider_only']) {
    const root = join(tests, 'passing', corpus, 'corpus');
    const sharedHere = opt(join(tests, 'passing', corpus, 'shared_schema.cedarschema')) ?? shared;
    for (const name of dirs(root)) {
      const dir = join(root, name);
      out.push({
        corpus, name, lenient: true,
        options: () => ({
          policies: policies(dir),
          schema: opt(join(dir, 'schema.cedarschema')) ?? sharedHere,
          eventSchema: opt(join(dir, 'event.dwschema')) ?? unpinned,
          ...(existsSync(join(dir, 'macros.dw')) ? { macros: read(join(dir, 'macros.dw')) } : {}),
          ...providers(dir),
        }),
        traces: readdirSync(dir).filter((f) => /^trace_.*\.log$/.test(f)).sort().map((f) => [f, read(join(dir, f))]),
      });
    }
  }
  const examples = join(repo, 'dogwood-docs/examples');
  for (const name of dirs(examples).filter((n) => existsSync(join(examples, n, 'expected.out')))) {
    const dir = join(examples, name);
    const es = readdirSync(dir).find((f) => f.endsWith('.dwschema'));
    out.push({
      corpus: 'examples', name, lenient: false,
      options: () => ({
        policies: read(join(dir, 'policy.dw')),
        schema: read(join(dir, 'schema.cedarschema')),
        ...(es ? { eventSchema: read(join(dir, es)) } : {}),
        ...(existsSync(join(dir, 'macros.dw')) ? { macros: read(join(dir, 'macros.dw')) } : {}),
        experimentalArithmetic: existsSync(join(dir, 'requires-experimental-arithmetic')),
        ...providers(dir),
      }),
      traces: [['trace.log', read(join(dir, 'trace.log'))]],
    });
  }
  return out;
}

/** How a policy set loads: validated, or (for the corpora the reference replays unvalidated) without validation. Null: not at all. */
export function loader(options: Options, lenient: boolean): ((o: Options) => Engine) | null {
  try { new Engine(options); return (o) => new Engine(o); } catch {
    if (!lenient) return null;
    try { unvalidated(() => new Engine(options)); return (o) => unvalidated(() => new Engine(o)); } catch { return null; }
  }
}

/**
 * Whether the engines compute every decision both ways (assert mode:
 * test/assert-incremental.ts was loaded first). A decision then takes the
 * steps of both, so step counts say nothing about either evaluator.
 */
export const BOTH_WAYS = assertsIncremental();

const BUDGET = BUDGET_MESSAGE;
export { DEFAULT_STEP_BUDGET };

/**
 * Steps charged by the evaluation that ran last (one decision, when it waits
 * for no provider). Tests read it to report how much of the budget decisions
 * use; the engine has no such counter of its own.
 */
export const steps = { last: 0 };
const charge = Budget.prototype.charge;
Budget.prototype.charge = function (this: Budget, n: number): void {
  try { charge.call(this, n); } finally { steps.last = this.steps; }
};
/** The most steps one decision took, and where. */
export interface Most { steps: number; at: string }
export function stepsOf<T>(most: Most, at: string, run: () => T): T {
  steps.last = 0;
  const out = run();
  if (steps.last > most.steps) { most.steps = steps.last; most.at = at; }
  return out;
}
const outOfSteps = (d: Decision | undefined) => Boolean(d?.errors.some((e) => e.endsWith(BUDGET)));
/** The gap a refusal left, as both outcomes must report it. */
const gapOf = (o: Outcome) => JSON.stringify([o.gap, o.gapError].map((g) => (g ? Object.entries(g).sort(([x], [y]) => (x < y ? -1 : 1)) : null)));
const same = (a: Outcome, b: Outcome) =>
  a.recorded === b.recorded && a.reason === b.reason && gapOf(a) === gapOf(b) && (a.decision === undefined) === (b.decision === undefined)
  && (!a.decision || !b.decision || (a.decision.allowed === b.decision.allowed && a.decision.rules.join() === b.decision.rules.join()
    && a.decision.errors.join('\n') === b.decision.errors.join('\n') && a.decision.code === b.decision.code));

export type Compared = 'same' | 'unverified' | { differ: string };
/**
 * The comparison rule. `incremental` and `rescan` ran with the same step
 * budget, `roomy` is the rescanning evaluator with a much larger one (or
 * `rescan` again when there is only one budget).
 *
 * The incremental evaluator takes a subset of the rescanning evaluator's
 * steps, so it may finish where the rescan runs out. Hence:
 * - neither ran out: the outcomes must be identical;
 * - only the rescan ran out: the incremental outcome must be identical to
 *   the roomy rescan's, and if that ran out as well the decision is counted
 *   as unverified, never as the same;
 * - the incremental evaluator ran out: so must the rescan have, and (errors
 *   deny) both must be denies unless `skip` lets an out-of-steps policy be
 *   ignored, when which policies ran out may differ and only that is checked.
 */
export function compare(incremental: Outcome, rescan: Outcome, roomy: Outcome, skip: boolean): Compared {
  const show = () => `incremental ${JSON.stringify(incremental)} rescan ${JSON.stringify(rescan)}${roomy === rescan ? '' : ` roomy rescan ${JSON.stringify(roomy)}`}`;
  if (!outOfSteps(incremental.decision)) {
    if (!outOfSteps(rescan.decision)) return same(incremental, rescan) ? 'same' : { differ: show() };
    if (!outOfSteps(roomy.decision)) return same(incremental, roomy) ? 'same' : { differ: show() };
    return 'unverified';
  }
  if (!outOfSteps(rescan.decision)) return { differ: `the incremental evaluator ran out of steps and the rescan did not: ${show()}` };
  if (incremental.recorded !== rescan.recorded || incremental.reason !== rescan.reason || gapOf(incremental) !== gapOf(rescan) || incremental.decision!.code !== rescan.decision!.code) return { differ: show() };
  if (!skip && (incremental.decision!.allowed || rescan.decision!.allowed || incremental.decision!.rules.length || rescan.decision!.rules.length)) return { differ: show() };
  return 'same';
}

export interface PlanTally { conditions: number; indexed: number; enumerating: number; partial: number; rescan: number; reasons: Map<string, number> }
export const newPlanTally = (): PlanTally => ({ conditions: 0, indexed: 0, enumerating: 0, partial: 0, rescan: 0, reasons: new Map() });
export function tallyPlans(t: PlanTally, conditions: readonly ConditionPlan[]): void {
  for (const c of conditions) {
    t.conditions++;
    t[c.mode]++;
    if (c.mode !== 'indexed') {
      const why = `${c.mode}: ${c.reason.replace(/^\d+ of \d+ loops/, 'N of M loops').replace(/and (one aggregate reads|\d+ aggregates read)/, 'and N aggregates read')}`;
      t.reasons.set(why, (t.reasons.get(why) ?? 0) + 1);
    }
  }
}
export const percent = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(1)}%` : 'n/a');
export const planLine = (t: PlanTally) =>
  `${t.conditions} temporal conditions: ${t.indexed} indexed (${percent(t.indexed, t.conditions)}), ${t.enumerating} enumerating (${percent(t.enumerating, t.conditions)}), ${t.partial} partial (${percent(t.partial, t.conditions)}), ${t.rescan} rescanning (${percent(t.rescan, t.conditions)})`;
