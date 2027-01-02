/**
 * Differential test driver: dogwood-ts against the reference implementation.
 *
 *   export DOGWOOD_REPO=/path/to/dogwood DOGWOOD_BIN=$DOGWOOD_REPO/target/release/dogwood
 *   node test/differential/run.ts --seed 1 --cases 5000 --mode gen
 *   node test/differential/run.ts --seed 1 --cases 2000 --mode mutate
 *   node test/differential/run.ts --mode corpus                 # the shipped cases, unmutated
 *   node test/differential/run.ts --replay <reproducer dir>
 *   node test/differential/run.ts --seed 1 --cases 5000 --out <dir>    # reproducers in a directory you name
 *   node test/differential/run.ts --seed 1 --cases 1000 --mode gen --record   # rewrite the recording `npm test` replays
 *
 * Case files go in a directory of this run alone, made with mkdtemp (a name nobody can predict,
 * mode 0700) under --scratch DIR or $DOGWOOD_SCRATCH, or under the system's temporary directory
 * when neither is given. Reproducers are written beneath it, or in --out DIR; each path is
 * printed. The run's directory is removed at the end unless a reproducer is in it.
 *
 * See docs/testing.md for what is generated, what is compared, and the
 * documented differences.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { assertsIncremental } from '../../src/internal/assert-incremental.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PRIVATE_FILE, policyText, readIfPresent, traceText, writeCase, type Case, type Outcome } from './case.ts';
import { compare, type Class, type Comparison } from './compare.ts';
import { loadCorpus, splitStatements, traceLines } from './corpus.ts';
import { generateCase } from './gen.ts';
import { minimize } from './minimize.ts';
import { mutateCase, mutateSchemaCase } from './mutate.ts';
import { oursOutcome } from './ours.ts';
import { Rng } from './prng.ts';
import { RECORDED, REFERENCE_COMMIT, digest, pack, type Recorded } from './recorded.ts';
import { Pool, referenceBin, referenceOutcome } from './reference.ts';
import { WasmOracle } from './wasm-oracle.ts';

interface Args {
  seed: string; cases: number; mode: 'gen' | 'mutate' | 'mutate-schema' | 'corpus'; oracle: 'cli' | 'wasm' | 'both';
  jobs: number; timeoutMs: number; strict: boolean; maxRepros: number; replay?: string; scratch?: string; out?: string;
  only?: string; verbose: boolean; minimize: boolean; record: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    seed: '1', cases: 1000, mode: 'gen', oracle: 'cli', jobs: 6, timeoutMs: 20_000, strict: false, maxRepros: 25,
    verbose: false, minimize: true, record: false,
  };
  if (process.env['DOGWOOD_SCRATCH']) a.scratch = process.env['DOGWOOD_SCRATCH'];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    const v = () => { const x = argv[++i]; if (x === undefined) throw new Error(`${k} needs a value`); return x; };
    if (k === '--seed') a.seed = v();
    else if (k === '--cases') a.cases = Number(v());
    else if (k === '--mode') a.mode = v() as Args['mode'];
    else if (k === '--oracle') a.oracle = v() as Args['oracle'];
    else if (k === '--jobs') a.jobs = Number(v());
    else if (k === '--timeout') a.timeoutMs = Number(v());
    else if (k === '--strict') a.strict = true;
    else if (k === '--max-repros') a.maxRepros = Number(v());
    else if (k === '--replay') a.replay = v();
    else if (k === '--scratch') a.scratch = v();
    else if (k === '--out') a.out = v();
    else if (k === '--only') a.only = v();
    else if (k === '--verbose') a.verbose = true;
    else if (k === '--no-minimize') a.minimize = false;
    else if (k === '--record') a.record = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!['gen', 'mutate', 'mutate-schema', 'corpus'].includes(a.mode)) throw new Error('--mode is gen, mutate, mutate-schema or corpus');
  if (!['cli', 'wasm', 'both'].includes(a.oracle)) throw new Error('--oracle is cli, wasm or both');
  if (!Number.isInteger(a.cases) || a.cases < 0) throw new Error('--cases must be a non-negative integer');
  // Other agents share this machine: never more than 6 reference processes.
  a.jobs = Math.max(1, Math.min(6, Math.floor(a.jobs) || 1));
  return a;
}

interface Evaluated { ref: Outcome; ours: Outcome; oursDefault: Outcome; oursStrict: Outcome; cmp: Comparison }

const FAILING: Class[] = ['verdict-disagree', 'accept-reject-disagree', 'ours-crash'];

function readRepro(dir: string): Case {
  const opt = (f: string) => readIfPresent(join(dir, f));
  const eventSchema = opt('event.dwschema'), macros = opt('macros.dw');
  return {
    id: `replay:${dir}`,
    statements: splitStatements(readFileSync(join(dir, 'policy.dw'), 'utf8')),
    schema: readFileSync(join(dir, 'schema.cedarschema'), 'utf8'),
    ...(eventSchema !== undefined ? { eventSchema } : {}),
    ...(macros !== undefined ? { macros } : {}),
    trace: traceLines(opt('trace.log') ?? ''),
    features: ['replay'],
  };
}

/**
 * This run's own directory. mkdtemp makes it under a name nobody can predict and with mode 0700, so
 * no other user of the machine can have put anything where this run writes, or read what it writes.
 */
function newRunDir(parent: string | undefined): string {
  if (parent === undefined) return mkdtempSync(join(tmpdir(), 'dogwood-ts-differential-'));
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(resolve(parent), 'run-'));
}

/** Removes what the run no longer needs: each worker's case files, and the directory itself unless a reproducer is in it. */
function tidy(runDir: string, slots: number): void {
  for (let slot = 0; slot < slots; slot++) rmSync(join(runDir, `slot-${slot}`), { recursive: true, force: true });
  for (const dir of [join(runDir, 'repro'), runDir]) {
    try { rmdirSync(dir); } catch { /* it holds reproducers, or was never made */ }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const runDir = newRunDir(args.scratch);
  // On every way out: the end of the run, an error, and an interrupt (reference.ts exits from its signal handlers).
  process.once('exit', () => tidy(runDir, args.jobs));
  await run(args, runDir);
}

async function run(args: Args, runDir: string): Promise<void> {
  const reproRoot = args.out !== undefined ? resolve(args.out) : join(runDir, 'repro');
  const pool = new Pool(args.jobs);
  const bin = args.oracle === 'wasm' ? '' : referenceBin();
  const wasm = args.oracle === 'cli' ? null : new WasmOracle({ timeoutMs: args.timeoutMs, scratch: runDir });

  const oracle = (c: Case, slot: number, which: 'cli' | 'wasm'): Promise<Outcome> =>
    which === 'cli'
      ? referenceOutcome(writeCase(c, join(runDir, `slot-${slot}`)), { bin, timeoutMs: args.timeoutMs })
      : wasm!.outcome(c);

  const evaluate = (c: Case, which: 'cli' | 'wasm' = args.oracle === 'wasm' ? 'wasm' : 'cli'): Promise<Evaluated> =>
    pool.use(async (slot) => {
      const ref = await oracle(c, slot, which);
      // The CLI reports Cedar's decision (an erroring policy is skipped); the wasm binding applies
      // the reference's fail-closed rule itself, which is this engine's default.
      const ours = oursOutcome(c, { onPolicyError: which === 'cli' ? 'skip' : 'deny' });
      const oursDefault = which === 'cli' ? oursOutcome(c, { onPolicyError: 'deny' }) : ours;
      // Every default of this engine: a refused history-only event locks its key (`onHistoryGap: 'deny'`).
      const oursStrict = oursOutcome(c, { onPolicyError: 'deny', onHistoryGap: 'deny', defaultLimits: true });
      return { ref, ours, oursDefault, oursStrict, cmp: compare(ref, ours, which === 'cli' ? oursDefault : null, { strict: args.strict }, oursStrict) };
    });

  const writeRepro = (name: string, c: Case, original: Case, e: Evaluated, note: string): string => {
    const dir = join(reproRoot, name.replace(/[^A-Za-z0-9_.-]+/g, '_'));
    writeCase(c, dir);
    writeCase(original, join(dir, 'original'));
    writeFileSync(join(dir, 'reference.json'), JSON.stringify(e.ref, null, 2), PRIVATE_FILE);
    writeFileSync(join(dir, 'ours.json'), JSON.stringify(e.ours, null, 2), PRIVATE_FILE);
    writeFileSync(join(dir, 'ours-default-mode.json'), JSON.stringify(e.oursDefault, null, 2), PRIVATE_FILE);
    writeFileSync(join(dir, 'ours-every-default.json'), JSON.stringify(e.oursStrict, null, 2), PRIVATE_FILE);
    writeFileSync(join(dir, 'README.txt'), [
      `case: ${original.id}`,
      `class: ${e.cmp.class}`,
      `detail: ${e.cmp.detail}`,
      `features: ${original.features.join(' ')}`,
      note,
      `rerun: node test/differential/run.ts --replay ${dir}`,
      '',
    ].join('\n'), PRIVATE_FILE);
    return dir;
  };

  if (args.replay) {
    const c = readRepro(resolve(args.replay));
    const e = await evaluate(c);
    console.log(`class: ${e.cmp.class}`);
    console.log(`detail: ${e.cmp.detail}`);
    if (args.verbose) console.log(JSON.stringify({ reference: e.ref, ours: e.ours }, null, 2));
    if (args.oracle === 'both') {
      const w = await evaluate(c, 'wasm');
      console.log(`wasm oracle class: ${w.cmp.class}`);
      console.log(`wasm oracle detail: ${w.cmp.detail}`);
    }
    await wasm?.close();
    process.exitCode = FAILING.includes(e.cmp.class) ? 1 : 0;
    return;
  }

  // ---- the case stream
  let corpus: ReturnType<typeof loadCorpus> = [];
  if (args.mode !== 'gen') {
    const repo = process.env['DOGWOOD_REPO'];
    if (!repo) throw new Error('--mode mutate and --mode corpus read the shipped corpora: set DOGWOOD_REPO');
    corpus = loadCorpus(repo);
  }
  const total = args.mode === 'corpus' ? corpus.length : args.cases;
  const caseAt = (i: number): Case => {
    if (args.mode === 'gen') return generateCase(args.seed, i);
    if (args.mode === 'corpus') return corpus[i]!;
    // Mutation walks the corpus round-robin so every shipped case is mutated before any is mutated twice.
    const usable = corpus.filter((c) => !c.todo);
    if (args.mode === 'mutate-schema') return mutateSchemaCase(usable[i % usable.length]!, new Rng(`${args.seed}:mutate-schema:${i}`), i);
    return mutateCase(usable[i % usable.length]!, new Rng(`${args.seed}:mutate:${i}`), i);
  };

  const referenceErrors: string[] = [];
  const referenceErrorIds: string[] = [];
  // ---- totals
  const counts = new Map<Class, number>();
  const known = new Map<string, number>();
  const todo = new Map<string, number>();
  const featureSeen = new Map<string, { n: number; accepted: number }>();
  let bothAccept = 0, agreeAccept = 0, bothReject = 0, mixed = 0, allAllow = 0, allDeny = 0, noDecisions = 0, decisions = 0, allows = 0, erroringDecisions = 0;
  let gapDenials = 0, gapCases = 0, budgetDenials = 0;
  const budgetRepros: string[] = [];
  let wasmAgree = 0, wasmDisagree = 0, wasmVersionSplit = 0, wasmError = 0, wasmAlone = 0;
  const failures: { c: Case; e: Evaluated }[] = [];
  const knownKept = new Map<string, number>();
  const knownRepros: string[] = [];
  const wasmGroups = new Map<string, { n: number; ids: string[] }>();
  const started = Date.now();

  const record = (c: Case, e: Evaluated) => {
    counts.set(e.cmp.class, (counts.get(e.cmp.class) ?? 0) + 1);
    if (e.cmp.known) known.set(e.cmp.known, (known.get(e.cmp.known) ?? 0) + 1);
    for (const f of c.features) {
      const s = featureSeen.get(f) ?? { n: 0, accepted: 0 };
      s.n++;
      if (e.ref.kind === 'accept') s.accepted++;
      featureSeen.set(f, s);
    }
    if (e.cmp.bothReject) bothReject++;
    if (e.cmp.bothAccept) {
      bothAccept++;
      if (e.cmp.class === 'agree') agreeAccept++;
      decisions += e.cmp.allows + e.cmp.denies;
      gapDenials += e.cmp.gapDenials;
      if (e.cmp.gapDenials) gapCases++;
      if (e.cmp.budgetDenials) {
        budgetDenials += e.cmp.budgetDenials;
        if (budgetRepros.length < 10) budgetRepros.push(writeRepro(`step-budget-${c.id}`, c, c, e, 'denied by the default step budget where the reference answers (not minimized)'));
      }
      allows += e.cmp.allows;
      erroringDecisions += e.cmp.erroring;
      if (e.cmp.allows && e.cmp.denies) mixed++;
      else if (e.cmp.allows) allAllow++;
      else if (e.cmp.denies) allDeny++;
      else noDecisions++;
    }
    if (e.cmp.class === 'known-difference' && e.cmp.known) {
      // Keep the first few of each documented difference on disk, so the claim can be checked.
      const label = e.cmp.known.split(':')[0]!;
      const kept = knownKept.get(label) ?? 0;
      if (kept < 3) { knownKept.set(label, kept + 1); knownRepros.push(writeRepro(`known-${label}-${c.id}`, c, c, e, 'a documented difference (not minimized)')); }
    }
    if (e.cmp.class === 'reference-error') {
      // Not a disagreement, but not a comparison either: keep the case and say so.
      referenceErrors.push(`${writeRepro(`reference-error-${c.id}`, c, c, e, 'the reference did not produce a result (not minimized)')}\n      ${e.cmp.detail.slice(0, 300)}`);
      referenceErrorIds.push(c.id);
    }
    if (FAILING.includes(e.cmp.class)) {
      failures.push({ c, e });
      if (args.verbose) console.log(`  ${e.cmp.class} ${c.id}: ${e.cmp.detail}`);
    } else if (args.verbose && e.cmp.class !== 'agree') console.log(`  ${e.cmp.class} ${c.id}: ${e.cmp.detail}`);
  };

  if (args.record && (args.mode !== 'gen' || args.oracle !== 'cli' || args.only)) throw new Error('--record takes generated cases and the reference CLI: --mode gen, no --oracle, no --only');
  const recording: Outcome[] = [];
  let next = 0, ran = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= total) return;
      const c = caseAt(i);
      if (args.only && !c.id.includes(args.only) && !c.features.some((f) => f.includes(args.only!))) continue;
      if (c.todo) { todo.set(c.todo, (todo.get(c.todo) ?? 0) + 1); continue; }
      const e = await evaluate(c);
      recording[i] = e.ref;
      record(c, e);
      ran++;
      if (args.oracle === 'both') {
        const w = await evaluate(c, 'wasm');
        if (w.cmp.class === 'reference-error') wasmError++;
        else if (FAILING.includes(w.cmp.class)) {
          // Ours agrees with the pinned CLI but not with the wasm build: the two reference builds differ.
          // Where the pinned CLI gave no result (a timeout), there is one reference to differ from, not two.
          const split = e.cmp.class === 'agree' || e.cmp.class === 'known-difference';
          const alone = e.cmp.class === 'reference-error';
          if (split) wasmVersionSplit++; else if (alone) wasmAlone++; else wasmDisagree++;
          // Grouped by what the two references disagree about, with names and numbers blanked out.
          const shape = `${split ? 'version split' : alone ? 'differs from wasm, and the pinned CLI gave no result' : 'DIFFERS FROM BOTH'}: vs wasm ${w.cmp.class}: ${w.cmp.detail.replace(/`[^`]*`/g, '`_`').replace(/"(?:[^"\\]|\\.)*"/g, '"_"').replace(/\d+/g, 'N').slice(0, 220)}`;
          const group = wasmGroups.get(shape) ?? { n: 0, ids: [] };
          group.n++;
          if (group.ids.length < 3) group.ids.push(c.id);
          wasmGroups.set(shape, group);
        } else wasmAgree++;
      }
    }
  };
  await Promise.all(Array.from({ length: args.jobs }, worker));

  // ---- reproducers
  const reproduced: string[] = [];
  for (const [k, { c, e }] of failures.entries()) {
    if (k >= args.maxRepros) break;
    let small = c, note = 'not minimized';
    if (args.minimize) {
      const want = e.cmp.class;
      // Keep the same kind of disagreement while shrinking, not merely "some" disagreement.
      const sameSide = (x: Comparison) => x.class === want && x.detail.startsWith('reference accepts') === e.cmp.detail.startsWith('reference accepts');
      small = await minimize(c, async (candidate) => sameSide((await evaluate(candidate)).cmp));
      note = `minimized from ${c.statements.length} statements / ${c.trace.length} events to ${small.statements.length} / ${small.trace.length}`;
    }
    const after = await evaluate(small);
    reproduced.push(`${writeRepro(`${c.id}`, small, c, after, note)}\n      ${after.cmp.class}: ${after.cmp.detail}`);
  }
  await wasm?.close();

  // ---- report
  const n = (k: Class) => counts.get(k) ?? 0;
  const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : 'n/a');
  const secs = (Date.now() - started) / 1000;
  console.log(`differential: mode=${args.mode} seed=${args.seed} oracle=${args.oracle} cases=${ran} (${secs.toFixed(1)}s, ${(ran / Math.max(secs, 0.001)).toFixed(0)} cases/s, ${args.jobs} jobs)`);
  console.log(`  agree:                   ${n('agree')}  (both accept and every decision agrees: ${agreeAccept}; both reject: ${n('agree') - agreeAccept})`);
  console.log(`  verdict-disagree:        ${n('verdict-disagree')}`);
  console.log(`  accept-reject-disagree:  ${n('accept-reject-disagree')}`);
  console.log(`  ours-crash:              ${n('ours-crash')}`);
  console.log(`  reference-error:         ${n('reference-error')}`);
  // Every one is named: a case that was not compared must not pass for one that was.
  for (const r of referenceErrors.slice(0, 20)) console.log(`      ${r}`);
  if (referenceErrors.length > 20) console.log(`      and ${referenceErrors.length - 20} more, kept beside those: ${referenceErrorIds.slice(20).join(' ')}`);
  console.log(`  generator-invalid:       ${n('generator-invalid')}`);
  console.log(`  known-difference:        ${n('known-difference')}`);
  for (const [k, v] of known) console.log(`      ${v} x ${k}`);
  if (knownRepros.length) console.log(`      examples kept: ${knownRepros.join(' ')}`);
  for (const [k, v] of todo) console.log(`  not run (TODO ${k}):     ${v}`);
  console.log(`  accepted by both:        ${bothAccept} of ${ran} (${pct(bothAccept, ran)})`);
  console.log(`  of those, mixed ALLOW and DENY: ${mixed} (${pct(mixed, bothAccept)}); all ALLOW: ${allAllow}; all DENY: ${allDeny}; no decisions: ${noDecisions}`);
  console.log(`  decisions compared:      ${decisions} (${allows} ALLOW, ${decisions - allows} DENY; ${erroringDecisions} with an evaluation error in the reference)`);
  console.log(`  compared under:          onHistoryGap 'report' (the reference's behaviour: a refused history event is reported and later decisions go ahead),`);
  console.log(`                           with onPolicyError 'skip' against the verdicts the ${args.oracle === 'wasm' ? 'binding' : 'CLI'} prints and 'deny' (the default) against its fail-closed rule`);
  console.log(`  every default:           a third pass with every option at its default differs in ${gapDenials} decisions of ${gapCases} cases, each a history-gap denial (anything else is a disagreement above)`);
  console.log(`  default step budget:     ${budgetDenials} decisions denied by it where the reference answers${budgetDenials ? ' (FINDING: the reference has no budget)' : ''}`);
  for (const r of budgetRepros) console.log(`    ${r}`);
  if (budgetDenials) process.exitCode = 1;
  if (assertsIncremental()) console.log('  incremental evaluation:  assert mode (test/assert-incremental.ts was loaded first): every decision was reached by the index and by the rescan, and a difference between them is a deny that shows above');
  if (args.oracle === 'both') {
    console.log(`  second oracle (wasm):    ${wasmAgree} agree, ${wasmVersionSplit} differ from wasm while agreeing with the pinned CLI (reference version split), ${wasmDisagree} differ from both, ${wasmAlone} differ from wasm where the pinned CLI gave no result, ${wasmError} wasm errors`);
    for (const [shape, g] of [...wasmGroups].sort((a, b) => b[1].n - a[1].n)) console.log(`      ${g.n} x ${shape}  (e.g. ${g.ids.join(', ')})`);
  }
  if (process.env['FEATURES'] || args.verbose) {
    console.log('  reference accept rate by generator feature:');
    for (const [f, s] of [...featureSeen].sort((a, b) => a[0].localeCompare(b[0]))) console.log(`      ${f.padEnd(34)} ${String(s.n).padStart(6)}  ${pct(s.accepted, s.n)}`);
  }
  if (failures.length) {
    console.log(`  ${failures.length} disagreement(s); reproducers${failures.length > args.maxRepros ? ` (first ${args.maxRepros})` : ''}:`);
    for (const r of reproduced) console.log(`    ${r}`);
    process.exitCode = 1;
  }
  if (args.record) {
    // Only a clean run is recorded: a disagreement is to be fixed or explained first, and a case the
    // reference gave no result for has nothing to record.
    if (failures.length || referenceErrors.length || todo.size || ran !== total) {
      console.log(`  not recorded: ${failures.length} disagreement(s), ${referenceErrors.length} case(s) without a reference result, ${total - ran} not run`);
      process.exitCode = 1;
    } else {
      const cases = Array.from({ length: total }, (_, i) => caseAt(i));
      const out: Recorded = {
        note: 'What the reference CLI (dogwood replay) answers for the cases test/differential/gen.ts generates from this seed. Written by test/differential/run.ts --record; replayed by test/differential/recorded.test.ts.',
        reference: REFERENCE_COMMIT, seed: args.seed, cases: total, digest: digest(cases), outcomes: recording.map(pack),
      };
      writeFileSync(RECORDED, JSON.stringify(out, null, 1) + '\n');
      console.log(`  recorded ${total} cases in ${RECORDED}`);
    }
  }
  // Silence: totals that do not add up would mean a case was dropped without being counted.
  const accounted = [...counts.values()].reduce((x, y) => x + y, 0);
  if (accounted !== ran) { console.log(`  INTERNAL: ${ran} cases ran but ${accounted} were classified`); process.exitCode = 1; }
  void policyText; void traceText;
}

main().catch((e) => { console.error(e); process.exitCode = 2; });
