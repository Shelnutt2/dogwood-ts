/**
 * Validator differential: runs the reference `dogwood validate` and this
 * package's load-time validation on every corpus case and compares accept or
 * reject, and for the must-reject corpus the class of the diagnostic.
 *
 *   DOGWOOD_REPO=<dogwood checkout> DOGWOOD_BIN=<dogwood binary> node test/validator-parity.ts
 *
 * Besides the corpora it runs every hand-written case of
 * `test/typecheck-cases.ts` and `test/validator-cases/`, and checks that
 * `test/fixtures/validator-reference.json` (the recording the test suite
 * compares those cases with) is what the binary answers today.
 *
 * The reference binary only reads the corpus files (as data); nothing from a
 * corpus is executed. `SHOW=all` lists every case, `UPDATE=1` rewrites
 * `test/reference-validator-rejections.json`, the record `test/conformance.ts`
 * uses to tell "rejected by both validators" from "we are stricter".
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { ours, referenceRunner, sameClass, type Case, type Verdict } from './reference-validator.ts';
import { DIAGNOSTICS, HAND_WRITTEN } from './validator-cases/index.ts';
import { KNOWN } from './validator-cases/known.ts';
import { RECORDING as HAND_WRITTEN_RECORDING, readRecording, stable } from './validator-recorded.ts';

const repo = process.env['DOGWOOD_REPO'] ?? process.argv[2];
if (!repo) throw new Error('set DOGWOOD_REPO to a dogwood checkout');
const bin = process.env['DOGWOOD_BIN'] ?? join(repo, 'target/release/dogwood');
if (!existsSync(bin)) throw new Error(`reference binary not found at ${bin}; set DOGWOOD_BIN`);
const tests = join(repo, 'dogwood-language/tests');
const read = (p: string) => readFileSync(p, 'utf8');
const opt = (p: string) => (existsSync(p) ? read(p) : undefined);
const dirs = (p: string) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const RECORD = join(import.meta.dirname, 'reference-validator-rejections.json');

// The inputs of a corpus case mirror the reference's own corpus harnesses.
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
  // This repository's hand-written cases (test/typecheck-cases.ts, test/validator-cases/): their expectations are checked against the reference here.
  for (const h of HAND_WRITTEN) out.push(h.run);
  return out;
}

// ---------------------------------------------------------------- comparison

const { reference, close } = referenceRunner(bin);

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
  close();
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

// A hand-written case under an audit row marked `by design` or `open` (docs/validator-audit.md) differs knowingly.
const knownRow = (r: Row) => (r.c.corpus === 'hand_written' ? KNOWN[r.c.name] : undefined);
const differing = rows.filter((r) => r.ref.accepted !== r.us.accepted);
const known = differing.filter((r) => knownRow(r) !== undefined);
const byRow = new Map<string, number>();
for (const r of known) byRow.set(knownRow(r)!, (byRow.get(knownRow(r)!) ?? 0) + 1);
console.log(`\nknown differences on hand-written cases, by the audit row that explains each: ${known.length}`);
for (const [row, n] of [...byRow].sort()) console.log(`  ${row} (${DIAGNOSTICS.find((d) => d.id === row)?.status ?? 'NO SUCH ROW'}): ${n}`);
for (const r of rows) if (knownRow(r) !== undefined && r.ref.accepted === r.us.accepted) { unexplained++; console.log(`  stale: ${r.c.name} is listed under ${knownRow(r)} and no longer differs`); }

const disagreements = differing.filter((r) => knownRow(r) === undefined);
console.log(`\naccept/reject disagreements: ${disagreements.length}`);
for (const r of disagreements) {
  const why = EXPLAINED[id(r)]?.verdict;
  if (!why) unexplained++;
  console.log(`  ${id(r)}: ${why ? `explained: ${why}` : 'UNEXPLAINED'}\n${detail(r)}`);
}

const drifted = rows.filter((r) => r.c.expectAccept !== undefined && r.c.expectAccept !== r.ref.accepted);
console.log(`\nexpectations of the hand-written cases the reference does not bear out: ${drifted.length}`);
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

// The recording the test suite compares the hand-written cases with: it must be what the binary answers today.
const handWritten: Record<string, Verdict> = {};
for (const r of rows) if (r.c.corpus === 'hand_written') handWritten[r.c.name] = r.ref;
const recordedCases = readRecording().cases;
// Compared without the names the reference quotes and the order of its messages, which it does not repeat from run to run.
const staleCases = [...new Set([...Object.keys(handWritten), ...Object.keys(recordedCases)])].filter((k) => stable(handWritten[k]) !== stable(recordedCases[k]));
const stale = staleCases.length > 0;
console.log(`\nrecorded reference verdicts for the ${Object.keys(handWritten).length} hand-written cases (${HAND_WRITTEN_RECORDING}): ${stale ? 'STALE' : 'current'}`);
if (stale) {
  unexplained++;
  for (const k of staleCases.slice(0, 20)) console.log(`  ${k}\n      recorded: ${JSON.stringify(recordedCases[k])?.slice(0, 400)}\n      today:    ${JSON.stringify(handWritten[k])?.slice(0, 400)}`);
  console.log(`  ${staleCases.length} cases differ; rerun \`node test/validator-recorded.ts --record\` with DOGWOOD_BIN set and review the change`);
}

if (process.env['SHOW'] === 'all') for (const r of rows) if (r.c.corpus !== 'cedar_fuzz' && r.c.corpus !== 'hand_written') console.log(`${id(r)}\n${detail(r)}`);
console.log(`\nvalidator parity: ${rows.length} cases, ${disagreements.length} accept/reject disagreements, ${classDiffs.length} class differences, ${unexplained} unexplained`);
if (unexplained) process.exitCode = 1;
