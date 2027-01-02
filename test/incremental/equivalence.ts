/**
 * The differential harness for incremental evaluation: every decision is
 * reached by the incremental evaluator and by the rescanning one, side by
 * side, and every outcome is compared (recorded or refused and why, allowed,
 * the determining rules, the errors). Zero differences is the only pass.
 *
 *   node test/incremental/equivalence.ts --corpora                 every trace of every reference corpus and docs example
 *   node test/incremental/equivalence.ts --corpora --postgres      the same through the Postgres store (needs DOGWOOD_PG_URL)
 *   node test/incremental/equivalence.ts --seed 1 --decisions 50000   generated policy sets and traces
 *
 * `--corpora` needs DOGWOOD_REPO (or the path as the last argument).
 * docs/incremental.md says what each mode does and does not show.
 */
import { parseTrace, type Options, type Outcome } from '../../src/index.ts';
import { DEFAULT_STEP_BUDGET, compare, corpusCases, loader, newPlanTally, percent, planLine, steps, stepsOf, tallyPlans, BOTH_WAYS, type Most, type PlanTally } from './lib.ts';
import { generated } from './generate.ts';

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const value = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

interface Tally { cases: number; notLoaded: string[]; traces: number; events: number; decisions: number; allowed: number; refused: number; unverified: number; differ: string[]; plans: PlanTally }
const newTally = (): Tally => ({ cases: 0, notLoaded: [], traces: 0, events: 0, decisions: 0, allowed: 0, refused: 0, unverified: 0, differ: [], plans: newPlanTally() });

/** What each corpus trace is replayed under, besides the engine's defaults. */
const VARIANTS: { label: string; extra: Partial<Options>; roomy?: Partial<Options> }[] = [
  // The default is `onHistoryGap: 'deny'`: after a refused history event, decisions on its key are denied before any policy is evaluated.
  { label: 'defaults', extra: {} },
  // The reference's behaviour, and what test/conformance.ts compares verdicts under: every decision is evaluated.
  { label: "onHistoryGap: 'report'", extra: { onHistoryGap: 'report' } },
  { label: 'onPolicyError: skip', extra: { onPolicyError: 'skip', onHistoryGap: 'report' } },
  // A budget most conditions exceed on the longer traces: both evaluators must run out, or the incremental one must agree with a rescan that had room.
  { label: 'stepBudget: 25', extra: { stepBudget: 25, onHistoryGap: 'report' }, roomy: { onHistoryGap: 'report' } },
  { label: 'stepBudget: 400', extra: { stepBudget: 400, onHistoryGap: 'report' }, roomy: { onHistoryGap: 'report' } },
];

async function corpora(repo: string, postgres: boolean): Promise<number> {
  const pg = postgres ? await import('./postgres.ts') : undefined;
  const results = new Map<string, Tally>();
  // The most steps any decision took under the default options, by either evaluator.
  const most = { incremental: { steps: 0, at: '' } as Most, rescan: { steps: 0, at: '' } as Most };
  for (const c of corpusCases(repo)) {
    let t = results.get(c.corpus);
    if (!t) results.set(c.corpus, (t = newTally()));
    const load = loader(c.options(), c.lenient);
    if (!load) { t.notLoaded.push(c.name); continue; }
    t.cases++;
    tallyPlans(t.plans, load(c.options()).plan().conditions);
    for (const [label, log] of c.traces) {
      const events = parseTrace(log);
      t.traces++;
      // Through Postgres: under both gap settings.
      for (const v of pg ? VARIANTS.slice(0, 2) : VARIANTS) {
        const incremental = load({ ...c.options(), ...v.extra, incremental: true });
        const rescan = load({ ...c.options(), ...v.extra, incremental: false });
        const roomy = v.roomy ? load({ ...c.options(), ...v.roomy, incremental: false }) : undefined;
        // Through Postgres: the cached, indexed window against the store read afresh and rescanned, and both against memory.
        const stores = pg ? await pg.pair(() => ({ ...c.options(), ...v.extra })) : undefined;
        for (const [i, ev] of events.entries()) {
          const at = `${c.name}/${label} event ${i} (${v.label})`;
          const counted = v === VARIANTS[1];
          const a = counted ? stepsOf(most.incremental, at, () => incremental.process(ev)) : incremental.process(ev);
          const took = steps.last;
          const b = counted ? stepsOf(most.rescan, at, () => rescan.process(ev)) : rescan.process(ev);
          // Under the default budget neither runs out, and the incremental evaluator never takes more steps than the rescan.
          if (counted && !BOTH_WAYS && took > steps.last) t.differ.push(`${at}: the incremental evaluator took ${took} steps, the rescan ${steps.last}`);
          const r = roomy ? roomy.process(ev) : b;
          t.events++;
          if (a.decision) { t.decisions++; if (a.decision.allowed) t.allowed++; }
          if (!a.recorded) t.refused++;
          const result = compare(a, b, r, v.extra.onPolicyError === 'skip');
          if (result === 'unverified') t.unverified++;
          else if (result !== 'same') t.differ.push(`${at}: ${result.differ}`);
          if (stores) {
            const strip = (o: Outcome & { ts?: number; seq?: number }): Outcome => { const { ts: _ts, seq: _seq, ...rest } = o; return rest; };
            pg!.clock.ts = ev.ts;
            const cached = strip(await stores.cached.process(ev)), plain = strip(await stores.plain.process(ev));
            for (const [name, o] of [['Postgres, cached and indexed', cached], ['Postgres, no cache', plain]] as const) {
              const x = compare(o, b, b, false);
              if (x !== 'same') t.differ.push(`${at}: ${name}: ${x === 'unverified' ? 'ran out of steps' : x.differ}`);
            }
            t.decisions += a.decision ? 2 : 0;
          }
        }
        if (stores) stores.checkCacheUsed(t.differ, `${c.name}/${label}`);
      }
    }
  }
  const cacheLine = pg ? await pg.done() : undefined;
  let bad = 0;
  const all = newPlanTally();
  console.log(`incremental against rescanning evaluation, reference corpora${postgres ? ', in memory and through the Postgres store (cache on and off)' : ''}:`);
  for (const [name, t] of results) {
    console.log(`${name}: ${t.cases} cases, ${t.traces} traces, ${t.events} events, ${t.decisions} decisions compared (${t.allowed} allowed), ${t.refused} events refused: ${t.differ.length} differences, ${t.unverified} unverified (both rescans out of steps), ${t.notLoaded.length} not loaded`);
    console.log(`    ${planLine(t.plans)}`);
    for (const [why, n] of [...t.plans.reasons].sort((x, y) => y[1] - x[1]).slice(0, 6)) console.log(`      ${n} x ${why}`.slice(0, 220));
    for (const d of t.differ.slice(0, Number(process.env['SHOW'] ?? 6))) console.log(`    DIFFERS ${d}`.slice(0, 900));
    for (const n of t.notLoaded.slice(0, 6)) console.log(`    not loaded: ${n}`);
    bad += t.differ.length + t.notLoaded.length;
    for (const k of ['conditions', 'indexed', 'enumerating', 'partial', 'rescan'] as const) all[k] += t.plans[k];
  }
  console.log(`all corpora: ${planLine(all)}; not rescanning: ${percent(all.indexed + all.enumerating + all.partial, all.conditions)}`);
  if (cacheLine) console.log(cacheLine);
  for (const [name, m] of Object.entries(most)) {
    console.log(`most steps one decision took, ${name}: ${m.steps} of the default budget of ${DEFAULT_STEP_BUDGET} (1/${Math.floor(DEFAULT_STEP_BUDGET / Math.max(m.steps, 1))}), at ${m.at}`);
  }
  if (Math.max(most.incremental.steps, most.rescan.steps) * 10 > DEFAULT_STEP_BUDGET) { console.log('    WITHIN 10x OF THE DEFAULT BUDGET'); bad++; }
  console.log(bad ? `FAILED: ${bad} differences or cases not loaded` : 'OK: 0 differences');
  return bad;
}

let failed: number;
if (flag('corpora')) {
  const repo = argv.find((a, i) => !a.startsWith('--') && !['--seed', '--decisions', '--config'].includes(argv[i - 1] ?? '')) ?? process.env['DOGWOOD_REPO'];
  if (!repo) throw new Error('pass the path to a dogwood checkout, or set DOGWOOD_REPO');
  failed = await corpora(repo, flag('postgres'));
} else {
  const only = value('config');
  failed = generated(Number(value('seed') ?? 1), Number(value('decisions') ?? 50_000), { verbose: flag('verbose'), ...(only === undefined ? {} : { only: Number(only) }) });
}
process.exitCode = failed ? 1 : 0;
