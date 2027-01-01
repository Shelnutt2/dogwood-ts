/** Replays Dogwood's own corpora. Usage: node test/conformance.ts <path to dogwood repo> */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Engine, parseTrace, type Options } from '../src/index.ts';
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

interface Tally { pass: number; unvalidated: string[]; wrong: string[]; unsupported: string[]; notes: string[]; gaps: string[]; scriptErrors: string[]; calls: number }
export function run(root: string, cases: string[], options: (dir: string) => Options, traces: (dir: string) => [string, string, string][], lenient = true): Tally {
  const t: Tally = { pass: 0, unvalidated: [], wrong: [], unsupported: [], notes: [], gaps: [], scriptErrors: [], calls: 0 };
  for (const name of cases) {
    const dir = join(root, name);
    let opts: Options;
    let relaxed = false;
    const provided = providers(dir);
    try {
      opts = { ...options(dir), ...provided.options };
      // The corpus marks a case that its own harness replays without validation, because
      // validation rejects it on purpose. It is replayed the same way, and listed with what
      // validation said here (or as a gap, if validation here accepted it).
      if (existsSync(join(dir, 'skip_validation.txt'))) {
        try { new Engine(opts); t.gaps.push(name); } catch (e) { t.notes.push(`${name}: ${(e as Error).message}`); }
        opts = { ...opts, unsafeSkipValidation: true };
      }
      try { new Engine(opts); } catch (e) {
        // The reference's corpus harness does not run validation; retry the same way.
        if (!lenient) throw e;
        opts = { ...opts, unsafeSkipValidation: true };
        new Engine(opts);
        relaxed = true;
        t.unvalidated.push(`${name}: ${(e as Error).message}`);
      }
    } catch (e) {
      t.unsupported.push(`${name}: ${(e as Error).message}`);
      continue;
    }
    let bad = '';
    for (const [label, log, expected] of traces(dir)) {
      const engine = new Engine(opts);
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
    if (limits.length) t.unsupported.push(`${name}: provider script not run: ${limits.join('; ')}`);
    else if (bad) t.wrong.push(bad);
    else if (!relaxed) t.pass++;
    else continue;
    if (relaxed && (limits.length || bad)) t.unvalidated.pop();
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
  }), numbered);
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
  console.log(`${name}: ${t.pass} pass, ${t.unvalidated.length} pass only with validation off, ${t.wrong.length} wrong verdict, ${t.unsupported.length} not loaded`);
  for (const line of [...t.wrong.slice(0, show), ...t.unvalidated.slice(0, show), ...t.unsupported.slice(0, show)]) console.log('   ', line.slice(0, 260));
  if (t.calls) console.log('   ', `provider scripts: ${t.calls} calls ran in the harness interpreter`);
  // A script error denies, as under the reference. Listed, so that none passes for an error the reference would not have.
  for (const line of t.scriptErrors) console.log('   ', `a provider script failed (which denies): ${line}`.slice(0, 330));
  // Cases the corpus itself replays without validation (skip_validation.txt), counted above as passing.
  for (const note of t.notes) console.log('   ', `replayed without validation as the corpus marks it; validation rejects it here too: ${note}`.slice(0, 330));
  for (const gap of t.gaps) console.log('   ', `replayed without validation as the corpus marks it; validation here does NOT reject it: ${gap}`);
}
console.log(`must-reject: ${refused} rejected, ${accepted.length} accepted`);
console.log('   ', accepted.slice(0, show).join(' '));

const wrong = Object.values(results).reduce((n, t) => n + t.wrong.length, 0);
const notLoaded = Object.values(results).reduce((n, t) => n + t.unsupported.length, 0);
if (wrong) process.exitCode = 1;
// A case that did not load was not checked: that is a failure too, with its own code.
else if (notLoaded) process.exitCode = 2;
