/** Replays Dogwood's own corpora. Usage: node test/conformance.ts <path to dogwood repo> */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Engine, parseTrace, type Options } from '../src/index.ts';
import { UNVALIDATED } from '../src/internal/unvalidated.ts';
import { corpusProviders, type CorpusProviders } from './rhai-providers.ts';

const repo = process.argv[2] ?? process.env['DOGWOOD_REPO'];
if (!repo) throw new Error('pass the path to a dogwood checkout');
const tests = join(repo, 'dogwood-language/tests');
const read = (p: string) => readFileSync(p, 'utf8');
const opt = (p: string) => (existsSync(p) ? read(p) : undefined);
const dirs = (p: string) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

/**
 * The options that load a case's providers: its `providers.json`, and its Rhai
 * scripts run by the test harness's interpreter (see docs/providers.md).
 * `DOGWOOD_PROVIDER_EVALUATION=reached` replays with lazy provider evaluation.
 */
function providers(dir: string, stubs = false): { options: Pick<Options, 'providers'>; corpus?: CorpusProviders } {
  const json = opt(join(dir, 'providers.json'));
  if (json === undefined) return { options: {} };
  const corpus = corpusProviders(dir, json, stubs);
  const evaluation = process.env['DOGWOOD_PROVIDER_EVALUATION'] === 'reached' ? 'reached' as const : 'all' as const;
  return { options: { providers: { declarations: json, implementations: corpus.implementations, evaluation } }, corpus };
}

/**
 * `bothReject`: verdicts match, but the policy set is rejected by both this
 * validator and the reference's, so it was replayed through the test-only
 * no-validation path, as the reference's corpus harness replays it (it does not
 * validate the temporal, mixed and macro corpora, and skips validation for the
 * provider cases the corpus marks with `skip_validation.txt`).
 * `unvalidated`: verdicts match with validation off, but the reference
 * validator accepts the set: this validator is stricter, which is a defect.
 * `gaps`: the reference validator rejects the set and this one loads it: a defect too.
 */
interface Tally { pass: number; bothReject: string[]; unvalidated: string[]; wrong: string[]; unsupported: string[]; gaps: string[]; scriptErrors: string[]; calls: number }
/** Cases of the passing corpora the reference validator rejects, as recorded (and re-checked) by validator-parity.ts. */
const referenceRejects = new Set(Object.keys((JSON.parse(readFileSync(join(import.meta.dirname, 'reference-validator-rejections.json'), 'utf8')) as { rejections: Record<string, string[]> }).rejections));
export function run(root: string, cases: string[], options: (dir: string) => Options, traces: (dir: string) => [string, string, string][], lenient = true, corpus = ''): Tally {
  const t: Tally = { pass: 0, bothReject: [], unvalidated: [], wrong: [], unsupported: [], gaps: [], scriptErrors: [], calls: 0 };
  for (const name of cases) {
    const dir = join(root, name);
    let opts: Options;
    let relaxed = '';
    const provided = providers(dir);
    try {
      opts = { ...options(dir), ...provided.options };
      try { new Engine(opts); } catch (e) {
        // The reference's corpus harness does not run validation; retry the same way.
        if (!lenient) throw e;
        new Engine(opts, UNVALIDATED);
        relaxed = `${name}${existsSync(join(dir, 'skip_validation.txt')) ? ' (marked skip_validation.txt by the corpus)' : ''}: ${(e as Error).message.split('\n')[0]}`;
      }
    } catch (e) {
      t.unsupported.push(`${name}: ${(e as Error).message}`);
      continue;
    }
    let bad = '';
    for (const [label, log, expected] of traces(dir)) {
      const engine = relaxed ? new Engine(opts, UNVALIDATED) : new Engine(opts);
      const got: string[] = [], why: string[] = [];
      const examples = /ALLOW|DENY/.test(expected);
      const lines = expected.split('\n').map((l) => l.trim()).filter(Boolean);
      const wantErrors = new Set(lines.flatMap((l, k) => (l.startsWith('error:') && !lines[k - 1]!.startsWith('error:') ? [k - 1] : [])));
      let n = 0;
      let events;
      try { events = parseTrace(log); } catch (e) { bad = `${name}/${label}: trace: ${(e as Error).message}`; break; }
      events.forEach((ev, i) => {
        const d = engine.process(ev).decision;
        if (!d) return;
        got.push(`@${ev.ts} (time point ${examples ? n++ : i}): ${examples ? (d.allowed ? 'ALLOW' : 'DENY') : d.allowed}`);
        why.push(d.errors.join('; '));
        // Where the expected output gives a decision's errors, ours must be the same ones.
        if (wantErrors.has(got.length - 1)) for (const e of d.errors) { got.push(`error: ${e}`); why.push(''); }
      });
      const want = expected.split('\n').map((l) => l.replace(/\s*\[rules.*$/, '').trim()).filter(Boolean);
      if (got.join('\n') !== want.join('\n')) {
        const k = want.findIndex((w, j) => w !== got[j]);
        bad = `${name}/${label}: want "${want[k]}" got "${got[k]}" ${why[k] ?? ''}`;
        break;
      }
    }
    // A case whose scripts the harness could not run faithfully has not been checked.
    const limits = [...new Set(provided.corpus?.unsupported ?? [])];
    t.calls += provided.corpus?.calls ?? 0;
    const failed = [...new Set(provided.corpus?.scriptErrors ?? [])];
    if (failed.length) t.scriptErrors.push(`${name}: ${failed.join('; ')}`);
    const recorded = referenceRejects.has(`${corpus}/${name}`);
    if (limits.length) t.unsupported.push(`${name}: provider script not run: ${limits.join('; ')}`);
    else if (bad) t.wrong.push(bad);
    else if (relaxed) (recorded ? t.bothReject : t.unvalidated).push(relaxed);
    else if (recorded) t.gaps.push(name);
    else t.pass++;
  }
  return t;
}

const numbered = (dir: string): [string, string, string][] =>
  readdirSync(dir).filter((f) => /^trace_.*\.log$/.test(f)).sort()
    .map((f) => [f, read(join(dir, f)), read(join(dir, f.replace('trace_', 'expected_').replace('.log', '.out')))]);
const policies = (dir: string) => readdirSync(dir).filter((f) => /^policy_.*\.dw$/.test(f)).sort().map((f) => read(join(dir, f))).join('\n');

const unpinned = read(join(tests, 'fixtures/request_response.dwschema'));
const shared = read(join(tests, 'passing/temporal_only/shared_schema.cedarschema'));
// The provider corpus has its own shared schema.
const sharedFor = (corpus: string) => opt(join(tests, 'passing', corpus, 'shared_schema.cedarschema')) ?? shared;
const results: Record<string, Tally> = {};
for (const corpus of ['temporal_only', 'mixed', 'macros', 'provider_only']) {
  const root = join(tests, 'passing', corpus, 'corpus');
  results[corpus] = run(root, dirs(root), (dir) => ({
    policies: policies(dir),
    schema: opt(join(dir, 'schema.cedarschema')) ?? sharedFor(corpus),
    eventSchema: opt(join(dir, 'event.dwschema')) ?? unpinned,
    ...(existsSync(join(dir, 'macros.dw')) ? { macros: read(join(dir, 'macros.dw')) } : {}),
  }), numbered, true, corpus);
}
const examples = join(repo, 'dogwood-docs/examples');
results['examples'] = run(examples, dirs(examples).filter((n) => existsSync(join(examples, n, 'expected.out'))), (dir) => {
  const es = readdirSync(dir).find((f) => f.endsWith('.dwschema'));
  return {
    policies: read(join(dir, 'policy.dw')),
    schema: read(join(dir, 'schema.cedarschema')),
    ...(es ? { eventSchema: read(join(dir, es)) } : {}),
    ...(existsSync(join(dir, 'macros.dw')) ? { macros: read(join(dir, 'macros.dw')) } : {}),
    experimentalArithmetic: existsSync(join(dir, 'requires-experimental-arithmetic')),
  };
}, (dir) => [['trace.log', read(join(dir, 'trace.log')), read(join(dir, 'expected.out'))]], false);

const rejected = join(tests, 'expected_failures/corpus');
let refused = 0;
const accepted: string[] = [];
for (const name of dirs(rejected)) {
  const dir = join(rejected, name);
  try {
    // Providers are stubbed, so a case is never rejected merely for having nothing to run.
    new Engine({ policies: policies(dir), schema: opt(join(dir, 'schema.cedarschema')) ?? shared, eventSchema: opt(join(dir, 'event.dwschema')) ?? unpinned, ...providers(dir, true).options });
    accepted.push(name);
  } catch { refused++; }
}

const show = Number(process.env['SHOW'] ?? 8);
for (const [name, t] of Object.entries(results)) {
  console.log(`${name}: ${t.pass} pass, ${t.unvalidated.length} pass only with validation off, ${t.wrong.length} wrong verdict, ${t.unsupported.length} not loaded, ${t.bothReject.length} verdicts match; policy set rejected by both validators (evaluated via the test-only no-validation path)`);
  for (const line of [...t.wrong.slice(0, show), ...t.unvalidated.slice(0, show), ...t.unsupported.slice(0, show)]) console.log('   ', line.slice(0, 260));
  if (t.calls) console.log('   ', `provider scripts: ${t.calls} calls ran in the harness interpreter`);
  // A script error denies, as under the reference. Listed, so that none passes for an error the reference would not have.
  for (const line of t.scriptErrors) console.log('   ', `a provider script failed (which denies): ${line}`.slice(0, 330));
  for (const line of t.bothReject.slice(0, show)) console.log('    rejected by both validators:', line.slice(0, 230));
  for (const gap of t.gaps) console.log('   ', `the reference validator rejects this policy set; validation here does NOT: ${gap}`);
}
console.log(`must-reject: ${refused} rejected, ${accepted.length} accepted`);
console.log('   ', accepted.slice(0, show).join(' '));

// 1: a wrong verdict, a must-reject case that loads, or a policy set on which this validator and the
// reference's disagree. 2: a case that did not load was not checked, which is a failure too.
const count = (f: (t: Tally) => string[]) => Object.values(results).reduce((n, t) => n + f(t).length, 0);
if (count((t) => t.wrong) + count((t) => t.unvalidated) + count((t) => t.gaps) + accepted.length) process.exitCode = 1;
else if (count((t) => t.unsupported)) process.exitCode = 2;
