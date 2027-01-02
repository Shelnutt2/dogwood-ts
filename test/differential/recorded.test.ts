/**
 * The generated differential against a recording of the reference
 * (test/fixtures/differential-reference.json, see recorded.ts), so that it
 * runs on every `npm test` and in CI, where there is no reference binary.
 *
 * Every generated case is run three ways, as in run.ts: as the reference's
 * CLI reports (`onPolicyError: 'skip'`, `onHistoryGap: 'report'`), with the
 * fail-closed default for erroring policies, and with every default. The
 * first two must give the recorded verdicts at every decision, but for the
 * documented difference (compare.ts), whose cases are named here; the third
 * may differ from them only by denials for a history gap.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compare } from './compare.ts';
import { generateCase } from './gen.ts';
import { oursOutcome } from './ours.ts';
import { RECORDED, REFERENCE_COMMIT, digest, pack, unpack, type Recorded } from './recorded.ts';

const recorded = JSON.parse(readFileSync(RECORDED, 'utf8')) as Recorded;
const cases = Array.from({ length: recorded.cases }, (_, i) => generateCase(recorded.seed, i));

test('the recording belongs to the generator and to the pinned reference', () => {
  assert.equal(recorded.reference, REFERENCE_COMMIT);
  assert.equal(recorded.outcomes.length, recorded.cases);
  assert.equal(digest(cases), recorded.digest, `the generator changed: run \`node test/differential/run.ts --seed ${recorded.seed} --cases ${recorded.cases} --mode gen --record\` with DOGWOOD_BIN set`);
  for (const o of recorded.outcomes) assert.equal(pack(unpack(o)), o);
});

test('generated cases get the verdicts the reference recorded, at every decision', () => {
  const wrong: string[] = [], known: string[] = [];
  let accepted = 0, mixed = 0, decisions = 0, allows = 0, gapDenials = 0;
  cases.forEach((c, i) => {
    const ref = unpack(recorded.outcomes[i]!);
    const cmp = compare(ref, oursOutcome(c, { onPolicyError: 'skip' }), oursOutcome(c, { onPolicyError: 'deny' }), { strict: false }, oursOutcome(c, { onPolicyError: 'deny', onHistoryGap: 'deny', defaultLimits: true }));
    if (cmp.class === 'known-difference') known.push(c.id);
    else if (cmp.class !== 'agree' || cmp.budgetDenials) { wrong.push(`${c.id}: ${cmp.class}: ${cmp.detail}`); return; }
    if (!cmp.bothAccept) return;
    accepted++;
    if (cmp.allows && cmp.denies) mixed++;
    decisions += cmp.allows + cmp.denies;
    allows += cmp.allows;
    gapDenials += cmp.gapDenials;
  });
  assert.deepEqual(wrong, []);
  // Denied here as `unordered-history`: backwards timestamps on a pinned key, and a policy using `previous` or `since`.
  assert.deepEqual(known, ['gen-1-29']);
  // The recording is only evidence if most cases load and the verdicts go both ways.
  assert.ok(accepted > cases.length * 0.6, `${accepted} of ${cases.length} cases are accepted by both`);
  assert.ok(mixed > accepted * 0.3, `${mixed} of ${accepted} accepted cases have both ALLOW and DENY`);
  assert.ok(allows > decisions * 0.25 && allows < decisions * 0.75, `${allows} ALLOW of ${decisions} decisions`);
  assert.ok(gapDenials > 0, 'no case shows the default denying for a history gap');
});
