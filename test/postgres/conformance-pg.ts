/**
 * Replays Dogwood's corpora (temporal, mixed, macros, provider-only and the
 * documentation examples) through the Postgres store and checks two things
 * for every event of every trace:
 *
 *   1. the Postgres engine's outcome is identical to the in-memory engine's
 *      (recorded or not, allowed or not, the same determining rules, the same errors);
 *   2. the verdicts are the ones the corpus expects, as in test/conformance.ts.
 *
 * The corpora carry their own timestamps, so the store runs on the test-only
 * clock (`unsafeSetTestHooks`), which is the only thing here that differs
 * from production: locking, transactions, retention, encoding and decoding
 * are the real ones. Information providers are the corpus's own Rhai scripts,
 * run by the test harness's interpreter as in test/conformance.ts; here they
 * are asked inside the transaction, under the key's lock. The in-memory and
 * the Postgres engine each get their own instance of a case's providers.
 *
 * The case handling mirrors `run` in test/conformance.ts line for line
 * (the retry without validation and the categories it is counted under,
 * expected errors, the examples' ALLOW/DENY form); keep the two in step.
 *
 * Usage: DOGWOOD_PG_URL=... node test/postgres/conformance-pg.ts <path to dogwood repo>
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { Engine, parseTrace, type Options } from '../../src/index.ts';
import { PostgresEngine } from '../../src/postgres.ts';
import { unsafeSetTestHooks } from '../../src/internal/test-hooks.ts';
import { unvalidated } from '../../src/internal/unvalidated.ts';
import { corpusProviders, type CorpusProviders } from '../rhai-providers.ts';
import { cacheSwitch, cleanup, newPrefix, url } from './helpers.ts';

const repo = process.argv[2] ?? process.env['DOGWOOD_REPO'];
if (!repo) throw new Error('pass the path to a dogwood checkout');
const tests = join(repo, 'dogwood-language/tests');
const read = (p: string) => readFileSync(p, 'utf8');
const opt = (p: string) => (existsSync(p) ? read(p) : undefined);
const dirs = (p: string) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const policies = (dir: string) => readdirSync(dir).filter((f) => /^policy_.*\.dw$/.test(f)).sort().map((f) => read(join(dir, f))).join('\n');
const numbered = (dir: string): [string, string, string][] =>
  readdirSync(dir).filter((f) => /^trace_.*\.log$/.test(f)).sort()
    .map((f) => [f, read(join(dir, f)), read(join(dir, f.replace('trace_', 'expected_').replace('.log', '.out')))]);

const unpinned = read(join(tests, 'fixtures/request_response.dwschema'));
const shared = read(join(tests, 'passing/temporal_only/shared_schema.cedarschema'));

const pool = new pg.Pool({ connectionString: url, max: 2 });
pool.on('error', () => undefined);
/** One set of tables per distinct store definition, emptied between traces. */
const stores = new Map<string, string>();
/** The test clock: the timestamp of the trace event being replayed. */
const clock = { ts: 0 };
async function engineFor(options: Options, relaxed: boolean): Promise<PostgresEngine> {
  const build = (prefix: string) => (relaxed ? unvalidated(() => new PostgresEngine(options, { ...cacheSwitch, pool, prefix })) : new PostgresEngine(options, { ...cacheSwitch, pool, prefix }));
  let engine = build('probe_');
  let prefix = stores.get(engine.store.fingerprint);
  const isNew = prefix === undefined;
  if (prefix === undefined) stores.set(engine.store.fingerprint, (prefix = newPrefix()));
  engine = build(prefix);
  unsafeSetTestHooks(engine.store, { now: () => clock.ts });
  if (isNew) await engine.migrate();
  else await pool.query(`TRUNCATE public."${prefix}events", public."${prefix}keys" RESTART IDENTITY`);
  return engine;
}

/** As in test/conformance.ts: the options that load a case's providers, and the harness's record of what its scripts did. */
function providers(dir: string): { options: Pick<Options, 'providers'>; corpus?: CorpusProviders } {
  const json = opt(join(dir, 'providers.json'));
  if (json === undefined) return { options: {} };
  const corpus = corpusProviders(dir, json);
  const evaluation = process.env['DOGWOOD_PROVIDER_EVALUATION'] === 'reached' ? 'reached' as const : 'all' as const;
  return { options: { providers: { declarations: json, implementations: corpus.implementations, evaluation } }, corpus };
}

/** The categories of test/conformance.ts (`bothReject`, `unvalidated`, `gaps`: see there), and what is counted here on top. */
interface Tally {
  pass: number; bothReject: string[]; unvalidated: string[]; wrong: string[]; unsupported: string[]; gaps: string[]; scriptErrors: string[]; differ: string[];
  events: number; decisions: number; traces: number; providerCases: number; calls: number;
}
const results: Record<string, Tally> = {};
/** Cases of the passing corpora the reference validator rejects, as recorded (and re-checked) by validator-parity.ts. */
const referenceRejects = new Set(Object.keys((JSON.parse(read(join(import.meta.dirname, '../reference-validator-rejections.json'))) as { rejections: Record<string, string[]> }).rejections));

async function run(root: string, cases: string[], options: (dir: string) => Options, traces: (dir: string) => [string, string, string][], lenient = true, corpus = ''): Promise<Tally> {
  const t: Tally = { pass: 0, bothReject: [], unvalidated: [], wrong: [], unsupported: [], gaps: [], scriptErrors: [], differ: [], events: 0, decisions: 0, traces: 0, providerCases: 0, calls: 0 };
  for (const name of cases) {
    const dir = join(root, name);
    let opts: Options;
    let relaxed = '';
    // One instance of the case's providers for each engine, so neither sees the other's calls.
    const forMemory = providers(dir), forPostgres = providers(dir);
    try {
      // The corpus records what the reference does, and the reference carries on after a refused history event:
      // both engines run in that mode here. What the default (deny while a key has a gap) changes in the corpus
      // is counted and pinned by test/conformance.ts; the gaps themselves are tested in hardening.pgtest.ts.
      opts = { ...options(dir), ...forMemory.options, onHistoryGap: 'report' };
      try { new Engine(opts); } catch (e) {
        // The reference's corpus harness does not run validation; retry the same way, as test/conformance.ts does.
        if (!lenient) throw e;
        unvalidated(() => new Engine(opts));
        relaxed = `${name}${existsSync(join(dir, 'skip_validation.txt')) ? ' (marked skip_validation.txt by the corpus)' : ''}: ${(e as Error).message.split('\n')[0]}`;
      }
    } catch (e) {
      t.unsupported.push(`${name}: ${(e as Error).message}`);
      continue;
    }
    if (forMemory.corpus) t.providerCases++;
    let bad = '';
    for (const [label, log, expected] of traces(dir)) {
      const memory = relaxed ? unvalidated(() => new Engine(opts)) : new Engine(opts);
      const postgres = await engineFor({ ...opts, ...forPostgres.options }, Boolean(relaxed));
      const got: string[] = [], why: string[] = [];
      const examples = /ALLOW|DENY/.test(expected);
      const lines = expected.split('\n').map((l) => l.trim()).filter(Boolean);
      const wantErrors = new Set(lines.flatMap((l, k) => (l.startsWith('error:') && !lines[k - 1]!.startsWith('error:') ? [k - 1] : [])));
      let n = 0;
      let events;
      try { events = parseTrace(log); } catch (e) { bad = `${name}/${label}: trace: ${(e as Error).message}`; break; }
      t.traces++;
      for (const [i, ev] of events.entries()) {
        const want = memory.process(ev);
        clock.ts = ev.ts;
        const have = await postgres.process(ev);
        t.events++;
        try {
          assert.equal(have.recorded, want.recorded);
          assert.equal(have.reason, want.reason);
          assert.deepEqual(have.decision, want.decision);
          if (have.recorded) assert.equal(have.ts, ev.ts);
        } catch {
          t.differ.push(`${name}/${label} event ${i}: in-memory ${JSON.stringify(want)} postgres ${JSON.stringify(have)}`);
        }
        // What is checked against the corpus is what came out of Postgres.
        const d = have.decision;
        if (!d) continue;
        t.decisions++;
        got.push(`@${ev.ts} (time point ${examples ? n++ : i}): ${examples ? (d.allowed ? 'ALLOW' : 'DENY') : d.allowed}`);
        why.push(d.errors.join('; '));
        // Where the expected output gives a decision's errors, ours must be the same ones.
        if (wantErrors.has(got.length - 1)) for (const e of d.errors) { got.push(`error: ${e}`); why.push(''); }
      }
      const want = expected.split('\n').map((l) => l.replace(/\s*\[rules.*$/, '').trim()).filter(Boolean);
      if (got.join('\n') !== want.join('\n')) {
        const k = want.findIndex((w, j) => w !== got[j]);
        bad = `${name}/${label}: want "${want[k]}" got "${got[k]}" ${why[k] ?? ''}`;
        break;
      }
    }
    // A case whose scripts the harness could not run faithfully has not been checked.
    const limits = [...new Set([...(forMemory.corpus?.unsupported ?? []), ...(forPostgres.corpus?.unsupported ?? [])])];
    t.calls += forPostgres.corpus?.calls ?? 0;
    const failed = [...new Set(forPostgres.corpus?.scriptErrors ?? [])];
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

// The provider corpus has its own shared schema.
const sharedFor = (corpus: string) => opt(join(tests, 'passing', corpus, 'shared_schema.cedarschema')) ?? shared;
const started = performance.now();
try {
  for (const corpus of ['temporal_only', 'mixed', 'macros', 'provider_only']) {
    const root = join(tests, 'passing', corpus, 'corpus');
    results[corpus] = await run(root, dirs(root), (dir) => ({
      policies: policies(dir),
      schema: opt(join(dir, 'schema.cedarschema')) ?? sharedFor(corpus),
      eventSchema: opt(join(dir, 'event.dwschema')) ?? unpinned,
      ...(existsSync(join(dir, 'macros.dw')) ? { macros: read(join(dir, 'macros.dw')) } : {}),
    }), numbered, true, corpus);
  }
  const examples = join(repo, 'dogwood-docs/examples');
  results['examples'] = await run(examples, dirs(examples).filter((n) => existsSync(join(examples, n, 'expected.out'))), (dir) => {
    const es = readdirSync(dir).find((f) => f.endsWith('.dwschema'));
    return {
      policies: read(join(dir, 'policy.dw')),
      schema: read(join(dir, 'schema.cedarschema')),
      ...(es ? { eventSchema: read(join(dir, es)) } : {}),
      ...(existsSync(join(dir, 'macros.dw')) ? { macros: read(join(dir, 'macros.dw')) } : {}),
      experimentalArithmetic: existsSync(join(dir, 'requires-experimental-arithmetic')),
    };
  }, (dir) => [['trace.log', read(join(dir, 'trace.log')), read(join(dir, 'expected.out'))]], false);
} finally {
  await pool.end();
  await cleanup();
}

const show = Number(process.env['SHOW'] ?? 8);
console.log('Postgres store, test clock:');
for (const [name, t] of Object.entries(results)) {
  console.log(`${name}: ${t.pass} pass, ${t.unvalidated.length} pass only with validation off, ${t.wrong.length} wrong verdict, ${t.unsupported.length} not loaded, ${t.bothReject.length} verdicts match; policy set rejected by both validators (evaluated via the test-only no-validation path)`);
  console.log(`    ${t.traces} traces, ${t.events} events, ${t.decisions} decisions: ${t.events - t.differ.length} identical to the in-memory engine, ${t.differ.length} differ`);
  if (t.providerCases) console.log(`    ${t.providerCases} cases with providers: ${t.calls} provider script calls ran inside Postgres transactions`);
  for (const line of [...t.differ.slice(0, show), ...t.wrong.slice(0, show), ...t.unvalidated.slice(0, show), ...t.unsupported.slice(0, show)]) console.log('   ', line.slice(0, 260));
  for (const line of t.scriptErrors) console.log('   ', `a provider script failed (which denies): ${line}`.slice(0, 330));
  for (const line of t.bothReject.slice(0, show)) console.log('    rejected by both validators:', line.slice(0, 230));
  for (const gap of t.gaps) console.log('   ', `the reference validator rejects this policy set; validation here does NOT: ${gap}`);
}
console.log(`${stores.size} distinct store definitions; ${((performance.now() - started) / 1000).toFixed(1)} s`);
const sum = (f: (t: Tally) => number) => Object.values(results).reduce((n, t) => n + f(t), 0);
// 1: a wrong verdict, an outcome that is not the in-memory engine's, or a policy set on which this validator
// and the reference's disagree. 2: a case that did not load was not checked, which is a failure too.
if (sum((t) => t.wrong.length + t.differ.length + t.unvalidated.length + t.gaps.length)) process.exitCode = 1;
else if (sum((t) => t.unsupported.length)) process.exitCode = 2;
