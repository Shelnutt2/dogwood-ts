/**
 * The hand-written validator cases against a recording of the reference.
 *
 * Every case of `test/typecheck-cases.ts` and `test/validator-cases/*.ts` was
 * given to the reference CLI (`dogwood validate`), and what it answered is
 * recorded in `fixtures/validator-reference.json`, so the comparison runs
 * without the reference binary (the test suite runs it on every `npm test`):
 *
 *   node test/validator-recorded.ts             compare this package with the recording; exit 1 on a difference
 *   DOGWOOD_BIN=<reference binary> node test/validator-recorded.ts --record
 *                                               record again, and rewrite docs/validator-audit.md
 *
 * `test/validator-parity.ts`, which needs the binary, checks that the
 * recording is what the binary answers today.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { referenceRunner, type Verdict } from './reference-validator.ts';
import { auditProblems, oursOn, renderAudit, type Recording } from './validator-cases/audit.ts';
import { HAND_WRITTEN } from './validator-cases/index.ts';

export const RECORDING = join(import.meta.dirname, 'fixtures/validator-reference.json');
export const AUDIT = join(import.meta.dirname, '../docs/validator-audit.md');
export const AUDIT_HEAD = join(import.meta.dirname, '../docs/validator-audit.head.md');
/** The reference commit the recording was made at (BRIEF.md pins it). */
export const REFERENCE_COMMIT = '51a1647ba86f7d6235d7ec6a8dc417de015abbb6';

export const readRecording = (): Recording => JSON.parse(readFileSync(RECORDING, 'utf8')) as Recording;
export const renderRecording = (cases: Record<string, Verdict>): string => JSON.stringify({
  note: 'What the reference validator (dogwood validate) answers for every hand-written case of test/typecheck-cases.ts and test/validator-cases/. Written by test/validator-recorded.ts --record.',
  reference: REFERENCE_COMMIT,
  cases,
} satisfies Recording, null, 1) + '\n';

/** Every way this package differs from the recording on the hand-written cases. */
export function differences(recording: Recording): string[] {
  const out: string[] = [];
  const known = new Set(HAND_WRITTEN.map((h) => h.id));
  for (const id of Object.keys(recording.cases)) if (!known.has(id)) out.push(`${id}: recorded, but no such case exists; record again`);
  for (const h of HAND_WRITTEN) {
    const ref = recording.cases[h.id];
    if (!ref) { out.push(`${h.id}: no recorded reference verdict; record again`); continue; }
    if ((h.expected === null) !== ref.accepted) out.push(`${h.id}: the case expects the set to ${h.expected === null ? 'load' : 'be refused'}, and the reference ${ref.accepted ? 'accepts' : `refuses it (${ref.messages[0]})`}`);
    let us: Verdict;
    try { us = oursOn(h.id); } catch (e) { out.push(`${h.id}: ${(e as Error).message}`); continue; }
    if (us.accepted !== ref.accepted) {
      out.push(`${h.id}: the reference ${ref.accepted ? 'accepts' : `refuses (${ref.messages[0]})`}; this package ${us.accepted ? 'accepts' : `refuses (${us.messages[0]})`}`);
    } else if (h.expected !== null && !us.accepted && !us.messages.join('\n').includes(h.expected)) {
      out.push(`${h.id}: refused, but not with a diagnostic containing "${h.expected}": ${us.messages.join(' | ')}`);
    }
  }
  return out;
}

if (process.argv[1]?.endsWith('validator-recorded.ts')) {
  if (process.argv.includes('--record')) {
    const bin = process.env['DOGWOOD_BIN'];
    if (!bin) throw new Error('set DOGWOOD_BIN to the reference binary');
    const { reference, close } = referenceRunner(bin);
    const verdicts: Verdict[] = new Array<Verdict>(HAND_WRITTEN.length);
    try {
      let next = 0;
      await Promise.all(Array.from({ length: 6 }, async () => {
        for (let i = next++; i < HAND_WRITTEN.length; i = next++) verdicts[i] = await reference(HAND_WRITTEN[i]!.run);
      }));
    } finally { close(); }
    const cases: Record<string, Verdict> = {};
    HAND_WRITTEN.forEach((h, i) => { cases[h.id] = verdicts[i]!; });
    writeFileSync(RECORDING, renderRecording(cases));
    writeFileSync(AUDIT, renderAudit(readRecording(), readFileSync(AUDIT_HEAD, 'utf8')) + '\n');
    console.log(`recorded ${HAND_WRITTEN.length} cases (the reference accepts ${verdicts.filter((v) => v.accepted).length}) and rewrote docs/validator-audit.md`);
  }
  const recording = readRecording();
  const found = [...differences(recording), ...auditProblems(recording).map((p) => `audit row ${p}`)];
  if (readFileSync(AUDIT, 'utf8') !== renderAudit(recording, readFileSync(AUDIT_HEAD, 'utf8')) + '\n') found.push('docs/validator-audit.md is out of date; run with --record');
  for (const f of found) console.log(f);
  const accepted = HAND_WRITTEN.filter((h) => recording.cases[h.id]?.accepted).length;
  console.log(`hand-written validator cases: ${HAND_WRITTEN.length} (the reference accepts ${accepted}, refuses ${HAND_WRITTEN.length - accepted}); ${found.length} differences from the recording`);
  if (found.length) process.exitCode = 1;
}
