/**
 * Validator differential: runs the reference `dogwood validate` and this
 * package's load-time validation on every corpus case and compares accept or
 * reject, and for the must-reject corpus the class of the diagnostic.
 *
 *   DOGWOOD_REPO=<dogwood checkout> DOGWOOD_BIN=<dogwood binary> node test/validator-parity.ts
 *
 * The reference binary only reads the corpus files (as data); nothing from a
 * corpus is executed. `SHOW=all` lists every case, `UPDATE=1` rewrites
 * `test/reference-validator-rejections.json`, the record `test/conformance.ts`
 * uses to tell "rejected by both validators" from "we are stricter".
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Engine, DogwoodError, type Options } from '../src/index.ts';
import { TypecheckError, describeFinding } from '../src/typecheck.ts';
import { corpusProviders } from './rhai-providers.ts';
import { FAMILIES } from './typecheck-cases.ts';

const repo = process.env['DOGWOOD_REPO'] ?? process.argv[2];
if (!repo) throw new Error('set DOGWOOD_REPO to a dogwood checkout');
const bin = process.env['DOGWOOD_BIN'] ?? join(repo, 'target/release/dogwood');
if (!existsSync(bin)) throw new Error(`reference binary not found at ${bin}; set DOGWOOD_BIN`);
const tests = join(repo, 'dogwood-language/tests');
const read = (p: string) => readFileSync(p, 'utf8');
const opt = (p: string) => (existsSync(p) ? read(p) : undefined);
const dirs = (p: string) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const RECORD = join(import.meta.dirname, 'reference-validator-rejections.json');

/** One policy set as both validators are given it. The inputs mirror the reference's own corpus harnesses. */
interface Case {
  corpus: string;
  name: string;
  policies: string;
  schema: string;
  /** Absent: each side uses its built-in event schema. */
  eventSchema?: string;
  /** A macro library passed beside the policies (the macros corpus). */
  macros?: string;
  /** Path of a `providers.json`, when the case has one. */
  providers?: string;
  /** For this repository's own cases: whether the reference is expected to accept. */
  expectAccept?: boolean;
}

const fixture = read(join(tests, 'fixtures/request_response.dwschema'));
const temporalShared = read(join(tests, 'passing/temporal_only/shared_schema.cedarschema'));
const policyFiles = (dir: string) => readdirSync(dir).filter((f) => /^policy_.*\.dw$/.test(f)).sort().map((f) => read(join(dir, f))).join('\n');
/** The corpora whose every case is meant to load. */
const PASSING = ['temporal_only', 'mixed', 'macros', 'provider_only', 'cedar_handwritten', 'examples'];

function corpusCases(): Case[] {
  const out: Case[] = [];
  const add = (corpus: string, root: string, sharedSchema: string | undefined) => {
    for (const name of dirs(root)) {
      const dir = join(root, name);
      if (!readdirSync(dir).some((f) => /^policy_.*\.dw$/.test(f))) continue;
      out.push({
        corpus, name,
        policies: policyFiles(dir),
        // The reference harnesses fall back to a shared schema where the corpus has one, else to an empty schema.
        schema: opt(join(dir, 'schema.cedarschema')) ?? sharedSchema ?? '',
        eventSchema: opt(join(dir, 'event.dwschema')) ?? fixture,
        macros: opt(join(dir, 'macros.dw')),
        providers: existsSync(join(dir, 'providers.json')) ? join(dir, 'providers.json') : undefined,
      });
    }
  };
  for (const corpus of ['temporal_only', 'mixed', 'macros', 'provider_only']) {
    add(corpus, join(tests, 'passing', corpus, 'corpus'), opt(join(tests, 'passing', corpus, 'shared_schema.cedarschema')));
  }
  add('cedar_handwritten', join(tests, 'passing/cedar_only/corpus_handwritten'), undefined);
  const examples = join(repo!, 'dogwood-docs/examples');
  for (const name of dirs(examples)) {
    const dir = join(examples, name);
    if (!existsSync(join(dir, 'policy.dw')) || !existsSync(join(dir, 'schema.cedarschema'))) continue;
    const macros = opt(join(dir, 'macros.dw'));
    out.push({
      corpus: 'examples', name,
      // The examples harness prepends an example's macros to its policies.
      policies: (macros === undefined ? '' : macros + '\n') + read(join(dir, 'policy.dw')),
      schema: read(join(dir, 'schema.cedarschema')),
      eventSchema: opt(join(dir, 'event.dwschema')) ?? fixture,
      providers: existsSync(join(dir, 'providers.json')) ? join(dir, 'providers.json') : undefined,
    });
  }
  add('must-reject', join(tests, 'expected_failures/corpus'), undefined);
  // Cedar's own integration corpus: plain Cedar policy sets, each with its schema.
  const fuzz = join(tests, 'passing/cedar_only/corpus_fuzz');
  for (const f of readdirSync(fuzz).filter((n) => n.endsWith('.cedar')).sort()) {
    const stem = f.slice(0, -'.cedar'.length);
    out.push({ corpus: 'cedar_fuzz', name: stem, policies: read(join(fuzz, f)), schema: read(join(fuzz, stem + '.cedarschema')) });
  }
  // This repository's hand-written type-check cases: the unit tests' expectations are checked against the reference here.
  for (const [family, cases] of Object.entries(FAMILIES)) {
    for (const [name, schema, policies, expected, eventSchema] of cases) {
      out.push({ corpus: 'typecheck_cases', name: `${family}: ${name}`, policies, schema, expectAccept: expected === null, ...(eventSchema === undefined ? {} : { eventSchema }) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- the reference

/**
 * A verdict and where the validator stopped. For the reference: `parse`
 * (syntax or macro error, from `check-parse`), `lower` (a fatal error after
 * parsing), or the codes of its validation findings (`extension` for temporal
 * and provider findings, `cedar`, `context`, `schema`).
 */
interface Verdict { accepted: boolean; classes: string[]; messages: string[] }

const scratch = mkdtempSync(join(tmpdir(), 'dogwood-parity-'));
let scratchDirs = 0;
async function reference(c: Case): Promise<Verdict> {
  const dir = join(scratch, String(scratchDirs++));
  mkdirSync(dir);
  const file = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p; };
  const common = ['--format', 'json', ...(c.eventSchema === undefined ? [] : ['--event-schema', file('event.dwschema', c.eventSchema)]),
    ...(c.macros === undefined ? [] : ['--macros', file('macros.dw', c.macros)]),
    ...(c.providers ? ['--providers', c.providers] : [])];
  const policies = file('policies.dw', c.policies);
  type Report = { passed?: boolean; message?: string; errors?: { code: string; message: string }[] };
  const run = (args: string[]) => new Promise<{ status: number | null; json?: Report; raw: string }>((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') { reject(error); return; }
      let json: Report | undefined;
      try { json = JSON.parse(stdout) as Report; } catch { json = undefined; }
      resolve({ status: error ? (error.code as number) : 0, json, raw: (stdout + stderr).trim() });
    });
  });
  try {
    const v = await run(['validate', '--policy-schema', file('schema.cedarschema', c.schema), ...common, policies]);
    if (v.status === 0 && v.json?.passed === true) return { accepted: true, classes: [], messages: [] };
    if (v.status === 0) throw new Error(`${c.corpus}/${c.name}: the reference exited 0 without accepting: ${v.raw.slice(0, 300)}`);
    if (v.json?.errors?.length) {
      return { accepted: false, classes: [...new Set(v.json.errors.map((e) => e.code))].sort(), messages: v.json.errors.map((e) => `${e.code}: ${e.message}`) };
    }
    if (v.json?.message === undefined) throw new Error(`${c.corpus}/${c.name}: the reference exited ${v.status} without a diagnostic: ${v.raw.slice(0, 300)}`);
    const parsed = await run(['check-parse', ...common, policies]);
    return { accepted: false, classes: [parsed.status === 0 ? 'lower' : 'parse'], messages: [v.json.message] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- this package

/**
 * Where this package stopped: `lexer`, `parser`, `macro`, `schema`,
 * `temporal` (validate.ts), `provider` (providers.ts, provider-validate.ts),
 * or for the type checker the kinds of its findings (`cedar-syntax`,
 * `cedar-type`, `cedar-promoted`, `cedar-context`, `cedar-schema`).
 */
function ours(c: Case): Verdict {
  const options: Options = { policies: c.policies, schema: c.schema, ...(c.eventSchema === undefined ? {} : { eventSchema: c.eventSchema }), ...(c.macros === undefined ? {} : { macros: c.macros }) };
  if (c.providers) {
    // Stub implementations: nothing of a corpus's scripts is read or run, and a case is not rejected for having nothing to run.
    const declarations = read(c.providers);
    options.providers = { declarations, implementations: corpusProviders(dirname(c.providers), declarations, true).implementations };
  }
  try {
    new Engine(options);
    return { accepted: true, classes: [], messages: [] };
  } catch (e) {
    if (!(e instanceof DogwoodError)) throw new Error(`${c.corpus}/${c.name}: crashed instead of rejecting: ${(e as Error).stack}`);
    if (e instanceof TypecheckError) return { accepted: false, classes: [...new Set(e.findings.map((f) => `cedar-${f.kind}`))].sort(), messages: e.findings.map(describeFinding) };
    return { accepted: false, classes: [stage(e)], messages: [e.message] };
  }
}
/** The module that raised the error names the stage; tokens are read lazily, so a lexer frame wins. */
function stage(e: DogwoodError): string {
  const frames = (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l));
  if (frames.some((l) => /\bat lex \(/.test(l))) return 'lexer';
  for (const l of frames) {
    const file = /\/src\/([a-z-]+)\.ts/.exec(l)?.[1];
    if (file === 'parser') return 'parser';
    if (file === 'providers' || file === 'provider-validate') return 'provider';
    if (file === 'macros' || file === 'engine') return 'macro';
    if (file === 'validate') return 'temporal';
    if (file === 'schema' || file === 'cedar-schema') return 'schema';
  }
  return 'unknown';
}

// ---------------------------------------------------------------- comparison

/** The reference classes each of our classes may correspond to. */
const SAME_CLASS: Record<string, string[]> = {
  lexer: ['parse'],
  parser: ['parse'],
  // The reference expands macros while parsing; a use it cannot type is found when lowering.
  macro: ['parse', 'lower'],
  // validate.ts covers what the reference splits between its temporal well-formedness
  // check (fatal, before lowering) and its temporal type checker (`extension` findings).
  temporal: ['parse', 'lower', 'extension'],
  'cedar-syntax': ['parse', 'lower'],
  'cedar-type': ['cedar'],
  'cedar-promoted': ['cedar'],
  // The reference reports its context-read and enumerated-type findings under the code `extension`.
  'cedar-context': ['extension'],
  'cedar-schema': ['extension', 'lower'],
  schema: ['lower', 'schema'],
  // Provider declarations and argument forms are refused before validation (fatal); the rest are validation findings.
  provider: ['parse', 'lower', 'extension'],
};
const sameClass = (ref: Verdict, us: Verdict) => us.classes.some((k) => (SAME_CLASS[k] ?? []).some((x) => ref.classes.includes(x)));

/**
 * Differences that are understood, by case: each needs a reason here or the
 * run fails. `verdict` explains an accept/reject disagreement, `class` a
 * different class of diagnostic. `schema`, when given, is a schema under which
 * the explanation claims both sides report the same class; that is re-checked.
 */
const EXPLAINED: Record<string, { verdict?: string; class?: string; schema?: string }> = {
  'must-reject/1135_array_predicate_arg': {
    class: 'The case has no schema, so the reference harness gives it an empty one. Both diagnostics are true of that input: the reference stops at its fatal '
      + 'lowering error (an array in a predicate argument) before Cedar validation runs; this package type checks first and reports the scope, which names an '
      + 'action an empty schema does not declare. Under the shared temporal schema both report the array.',
    schema: temporalShared,
  },
};

interface Row { c: Case; ref: Verdict; us: Verdict }
const cases = corpusCases();
const rows: Row[] = new Array<Row>(cases.length);
const recheck = new Map<string, Row>();
try {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, async () => {
    for (let i = next++; i < cases.length; i = next++) rows[i] = { c: cases[i]!, ref: await reference(cases[i]!), us: ours(cases[i]!) };
  }));
  for (const [key, e] of Object.entries(EXPLAINED)) {
    const c = cases.find((x) => `${x.corpus}/${x.name}` === key);
    if (c && e.schema !== undefined) recheck.set(key, { c, ref: await reference({ ...c, schema: e.schema }), us: ours({ ...c, schema: e.schema }) });
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const id = (r: Row) => `${r.c.corpus}/${r.c.name}`;
const side = (v: Verdict) => `(${v.accepted ? 'accepts' : v.classes.join('+')}): ${v.messages.join(' | ').slice(0, 400)}`;
const detail = (r: Row) => `      reference ${side(r.ref)}\n      ours ${side(r.us)}`;

let unexplained = 0;
console.log('corpus              cases  both accept  both reject  ref only rejects  we only reject');
for (const corpus of [...new Set(rows.map((r) => r.c.corpus))]) {
  const mine = rows.filter((r) => r.c.corpus === corpus);
  const n = (f: (r: Row) => boolean) => String(mine.filter(f).length);
  console.log([corpus.padEnd(18), String(mine.length).padStart(6), n((r) => r.ref.accepted && r.us.accepted).padStart(12), n((r) => !r.ref.accepted && !r.us.accepted).padStart(12),
    n((r) => !r.ref.accepted && r.us.accepted).padStart(17), n((r) => r.ref.accepted && !r.us.accepted).padStart(15)].join(' '));
}
const withProviders = rows.filter((r) => r.c.providers);
console.log(`\ncases with provider declarations (each given to the reference with --providers): ${withProviders.length}, of which the reference accepts ${withProviders.filter((r) => r.ref.accepted).length} and rejects ${withProviders.filter((r) => !r.ref.accepted).length}`);

const disagreements = rows.filter((r) => r.ref.accepted !== r.us.accepted);
console.log(`\naccept/reject disagreements: ${disagreements.length}`);
for (const r of disagreements) {
  const why = EXPLAINED[id(r)]?.verdict;
  if (!why) unexplained++;
  console.log(`  ${id(r)}: ${why ? `explained: ${why}` : 'UNEXPLAINED'}\n${detail(r)}`);
}

const drifted = rows.filter((r) => r.c.expectAccept !== undefined && r.c.expectAccept !== r.ref.accepted);
console.log(`\nexpectations in test/typecheck-cases.ts the reference does not bear out: ${drifted.length}`);
for (const r of drifted) { unexplained++; console.log(`  ${id(r)}: expected to ${r.c.expectAccept ? 'load' : 'be refused'}\n${detail(r)}`); }

// Where both reject with Cedar findings alone, do they report the same ones? Informational: the wording is not pinned.
const cedarText = (m: string) => m.replace(/^cedar: /, '').replace(/^for policy `policy_\d+`, /, '');
const texts = (v: Verdict) => [...new Set(v.messages.map(cedarText))].sort().join('\n');
const bothCedar = rows.filter((r) => !r.ref.accepted && !r.us.accepted && r.ref.classes.join() === 'cedar' && r.us.classes.every((k) => k === 'cedar-type' || k === 'cedar-promoted'));
const reworded = bothCedar.filter((r) => texts(r.ref) !== texts(r.us));
console.log(`\nCedar findings: of ${bothCedar.length} sets both reject with Cedar validation findings alone, ${bothCedar.length - reworded.length} report the same set of messages and ${reworded.length} differ in wording`);
if (process.env['SHOW'] === 'all') for (const r of reworded) console.log(`  ${id(r)}\n${detail(r)}`);

// The class of diagnostic, for the cases that must be rejected.
const must = rows.filter((r) => r.c.corpus === 'must-reject' && !r.ref.accepted && !r.us.accepted);
const table = new Map<string, number>();
for (const r of must) {
  const key = `${r.ref.classes.join('+').padEnd(18)} ${r.us.classes.join('+')}`;
  table.set(key, (table.get(key) ?? 0) + 1);
}
console.log(`\nmust-reject diagnostic class (reference -> ours), ${must.length} cases rejected by both:`);
for (const [key, count] of [...table].sort()) console.log(`  ${String(count).padStart(4)}  ${key}`);
const classDiffs = must.filter((r) => !sameClass(r.ref, r.us));
console.log(`must-reject cases rejected for a different class of reason: ${classDiffs.length}`);
for (const r of classDiffs) {
  const e = EXPLAINED[id(r)];
  const again = recheck.get(id(r));
  const holds = e?.class !== undefined && (!again || (!again.ref.accepted && !again.us.accepted && sameClass(again.ref, again.us)));
  if (!holds) unexplained++;
  console.log(`  ${id(r)}: ${holds ? `explained: ${e!.class}` : e?.class ? 'THE EXPLANATION DOES NOT HOLD' : 'UNEXPLAINED'}\n${detail(r)}`);
  if (again) console.log(`      under the schema the explanation names:\n      reference ${side(again.ref)}\n      ours ${side(again.us)}`);
}
for (const [key, e] of Object.entries(EXPLAINED)) {
  const r = rows.find((x) => id(x) === key);
  const stale = !r || (e.verdict !== undefined && r.ref.accepted === r.us.accepted) || (e.class !== undefined && !classDiffs.includes(r));
  if (stale) { unexplained++; console.log(`  stale explanation for ${key}: the difference it explains is gone`); }
}

// What the reference validator rejects among the corpora that must pass: conformance.ts reads this record.
const rejections: Record<string, string[]> = {};
for (const r of rows) if (PASSING.includes(r.c.corpus) && !r.ref.accepted) rejections[id(r)] = r.ref.messages;
const record = JSON.stringify({ note: 'Cases of the passing corpora that the reference validator (dogwood validate) rejects, with its diagnostics. Written by test/validator-parity.ts with UPDATE=1.', rejections }, null, 2) + '\n';
console.log(`\npassing-corpus cases the reference validator rejects: ${Object.keys(rejections).length}`);
for (const [name, messages] of Object.entries(rejections)) {
  const r = rows.find((x) => id(x) === name)!;
  console.log(`  ${name}\n      reference: ${messages.join(' | ').slice(0, 300)}\n      ours: ${r.us.accepted ? 'ACCEPTS' : r.us.messages.join(' | ').slice(0, 300)}`);
}
if (process.env['UPDATE']) writeFileSync(RECORD, record);
else if (opt(RECORD) !== record) { unexplained++; console.log(`${RECORD} does not match the reference binary; rerun with UPDATE=1 and review the change`); }

if (process.env['SHOW'] === 'all') for (const r of rows) if (r.c.corpus !== 'cedar_fuzz' && r.c.corpus !== 'typecheck_cases') console.log(`${id(r)}\n${detail(r)}`);
console.log(`\nvalidator parity: ${rows.length} cases, ${disagreements.length} accept/reject disagreements, ${classDiffs.length} class differences, ${unexplained} unexplained`);
if (unexplained) process.exitCode = 1;
