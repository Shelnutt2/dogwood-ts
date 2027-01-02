/**
 * One small, hand-written reproducer per documented difference from the
 * reference (test/differential/known/<label>/, explained in docs/testing.md).
 *
 * Each must still be classified as exactly that difference, and each case
 * under closed/ (a difference that no longer exists) must agree. A case that
 * starts to agree is a failure on purpose: the entry in compare.ts and the
 * directory here must then be deleted, so that a fixed gap cannot linger as
 * an excuse for a new disagreement.
 *
 * What the reference does with each case is recorded in
 * test/fixtures/differential-known-reference.json, with a digest of the
 * case's files, so every test here runs where there is no reference binary
 * (`npm test` on a CI runner) and none is skipped. With a reference CLI
 * available (DOGWOOD_BIN, or DOGWOOD_REPO with a built CLI) each test also
 * runs it and fails if the recording is not what it answers now;
 *
 *   UPDATE=1 DOGWOOD_BIN=<reference binary> node --test test/differential/known.test.ts
 *
 * records again.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readIfPresent, type Case, type Outcome } from './case.ts';
import { compare } from './compare.ts';
import { splitStatements, traceLines } from './corpus.ts';
import { oursOutcome } from './ours.ts';
import { REFERENCE_COMMIT, digest, pack, unpack } from './recorded.ts';
import { referenceOnCase } from './reference.ts';

const KNOWN = join(dirname(fileURLToPath(import.meta.url)), 'known');
const bin = process.env['DOGWOOD_BIN'] ?? (process.env['DOGWOOD_REPO'] ? join(process.env['DOGWOOD_REPO'], 'target/release/dogwood') : '');
const haveReference = Boolean(bin) && existsSync(bin);

export function readCase(dir: string): Case {
  const opt = (f: string) => readIfPresent(join(dir, f));
  const eventSchema = opt('event.dwschema'), macros = opt('macros.dw');
  return {
    id: `known:${dir}`,
    statements: splitStatements(readFileSync(join(dir, 'policy.dw'), 'utf8')),
    schema: readFileSync(join(dir, 'schema.cedarschema'), 'utf8'),
    ...(eventSchema !== undefined ? { eventSchema } : {}),
    ...(macros !== undefined ? { macros } : {}),
    trace: traceLines(opt('trace.log') ?? ''),
    features: ['known'],
  };
}

const labels = readdirSync(KNOWN, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

// ---------------------------------------------------------------- the recording of the reference

const RECORDING = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/differential-known-reference.json');
interface Recording { note: string; reference: string; cases: Record<string, { digest: string; outcome: string }> }
// Read at once. A recording that is not there yet (before the first UPDATE=1) is an empty one: every case is then unrecorded, and fails.
const recordedText = readIfPresent(RECORDING);
const recording: Recording = recordedText === undefined ? { note: '', reference: '', cases: {} } : JSON.parse(recordedText) as Recording;
const updating = Boolean(process.env['UPDATE']) && haveReference;
const fresh: Recording['cases'] = {};
/**
 * What the reference does with the case: the recorded answer, which must belong to the files as they are now.
 * With a reference CLI it is also asked, and the recording must be what it says (or, with UPDATE=1, becomes it).
 */
async function referenceOutcome(group: 'known' | 'closed', label: string, c: Case): Promise<Outcome> {
  // The name a case is recorded under, with a digest of its files.
  const name = `${group}/${label}`;
  const files = digest([{ ...c, id: name }]);
  let live: Outcome | undefined;
  if (haveReference) {
    const scratch = mkdtempSync(join(tmpdir(), 'dogwood-known-'));
    try { live = await referenceOnCase(c, scratch, { bin, timeoutMs: 30_000 }); } finally { rmSync(scratch, { recursive: true, force: true }); }
    assert.notEqual(live.kind, 'error', live.kind === 'error' ? live.message : '');
    fresh[name] = { digest: files, outcome: pack(live) };
  }
  if (updating) return live!;
  const again = 'record again: UPDATE=1 DOGWOOD_BIN=<reference binary> node --test test/differential/known.test.ts';
  const r = recording.cases[name];
  assert.ok(r, `${name}: the reference's answer is not recorded; ${again}`);
  assert.equal(r.digest, files, `${name}: the case's files changed since the reference's answer was recorded; ${again}`);
  if (live) assert.equal(pack(live), r.outcome, `${name}: the reference no longer answers what is recorded; ${again}`);
  return unpack(r.outcome);
}

test('every documented difference has a reproducer', () => {
  assert.deepEqual(labels, ['non-monotone-positional']);
});

// Differences that were closed: each of these once differed from the reference, and must now agree with it.
// What this engine does with each is written here, so the check means something without a reference too.
const CLOSED = join(dirname(fileURLToPath(import.meta.url)), 'closed');
const CLOSED_AS: Record<string, 'reject' | 'accept'> = {
  // Refused by Cedar's type checker, which this engine now has (src/typecheck.ts).
  'cedar-typecheck': 'reject',
  // An event-schema field whose type names nothing: the reference loads the schema and admits any value there, and so do we.
  'event-schema-type': 'accept',
  // The reference's node budget for pin-relativized `previous`/`since` (src/relativize-budget.ts).
  'relativization-budget': 'reject',
  'temporal-entity-typing': 'reject',
  'temporal-optional-read': 'reject',
  'temporal-scope-attribute': 'reject',
  'temporal-scope-typing': 'reject',
};
const closed = readdirSync(CLOSED, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
test('every closed difference says how it was closed', () => assert.deepEqual(closed, Object.keys(CLOSED_AS).sort()));
for (const label of closed) {
  test(`closed difference ${label}: ${CLOSED_AS[label] === 'accept' ? 'loaded' : 'refused'}, as the reference does`, async () => {
    const c = readCase(join(CLOSED, label));
    const ours = oursOutcome(c, { onPolicyError: 'skip' });
    assert.equal(ours.kind, CLOSED_AS[label], ours.kind === 'error' ? ours.message : ours.kind === 'reject' ? ours.messages[0] : ours.kind);
    const ref = await referenceOutcome('closed', label, c);
    assert.equal(ref.kind, CLOSED_AS[label]);
    const cmp = compare(ref, ours, oursOutcome(c, { onPolicyError: 'deny' }), { strict: true }, oursOutcome(c, { onPolicyError: 'deny', onHistoryGap: 'deny', defaultLimits: true }));
    assert.equal(cmp.class, 'agree', cmp.detail);
  });
}

for (const label of labels) {
  test(`known difference ${label}: this engine loads and replays the case without an internal error`, () => {
    const c = readCase(join(KNOWN, label));
    for (const onPolicyError of ['skip', 'deny'] as const) {
      const ours = oursOutcome(c, { onPolicyError });
      assert.notEqual(ours.kind, 'error', ours.kind === 'error' ? ours.message : '');
      assert.notEqual(ours.kind, 'trace-error');
    }
  });

  test(`known difference ${label}: still that difference, against the reference`, async () => {
    const c = readCase(join(KNOWN, label));
    const ref = await referenceOutcome('known', label, c);
    const cmp = compare(ref, oursOutcome(c, { onPolicyError: 'skip' }), oursOutcome(c, { onPolicyError: 'deny' }), { strict: false });
    assert.equal(cmp.class, 'known-difference',
      `${label} is now "${cmp.class}" (${cmp.detail}). If the gap was closed, delete test/differential/known/${label}/, its entry in compare.ts and its section in docs/testing.md.`);
    assert.ok(cmp.known?.startsWith(`${label}:`), `classified as: ${cmp.known}`);
    // And it is a real disagreement when the excuse is taken away.
    const strict = compare(ref, oursOutcome(c, { onPolicyError: 'skip' }), oursOutcome(c, { onPolicyError: 'deny' }), { strict: true });
    assert.ok(strict.class === 'accept-reject-disagree' || strict.class === 'verdict-disagree', strict.class);
  });
}

test('the recording holds the reference\'s answer for every case here, and for nothing else', () => {
  const names = [...labels.map((l) => `known/${l}`), ...closed.map((l) => `closed/${l}`)].sort();
  if (updating) {
    assert.deepEqual(Object.keys(fresh).sort(), names, 'a case was not asked of the reference');
    const cases = Object.fromEntries(names.map((n) => [n, fresh[n]!]));
    writeFileSync(RECORDING, JSON.stringify({
      note: 'What the reference CLI does with each case under test/differential/known/ and closed/ (see test/differential/recorded.ts for the encoding). Written by UPDATE=1 node --test test/differential/known.test.ts; do not edit.',
      reference: REFERENCE_COMMIT, cases,
    } satisfies Recording, null, 1) + '\n');
    return;
  }
  assert.equal(recording.reference, REFERENCE_COMMIT);
  assert.deepEqual(Object.keys(recording.cases).sort(), names);
});
