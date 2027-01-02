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
 *   node test/validator-recorded.ts --render    rewrite docs/validator-audit.md from the committed recording
 *
 * `test/validator-parity.ts`, which needs the binary, checks that the
 * recording is what the binary answers today.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { referenceRunner, type Verdict } from './reference-validator.ts';
import { auditProblems, oursOn, renderAudit, type Recording } from './validator-cases/audit.ts';
import { HAND_WRITTEN } from './validator-cases/index.ts';
import { KNOWN } from './validator-cases/known.ts';

export const RECORDING = join(import.meta.dirname, 'fixtures/validator-reference.json');
export const AUDIT = join(import.meta.dirname, '../docs/validator-audit.md');
export const AUDIT_HEAD = join(import.meta.dirname, '../docs/validator-audit.head.md');
/** The reference commit the recording was made at (CONTRIBUTING.md pins it). */
export const REFERENCE_COMMIT = '51a1647ba86f7d6235d7ec6a8dc417de015abbb6';

export const readRecording = (): Recording => JSON.parse(readFileSync(RECORDING, 'utf8')) as Recording;
export const renderRecording = (cases: Record<string, Verdict>): string => JSON.stringify({
  note: 'What the reference validator (dogwood validate) answers for every hand-written case of test/typecheck-cases.ts and test/validator-cases/. Written by test/validator-recorded.ts --record.',
  reference: REFERENCE_COMMIT,
  cases,
} satisfies Recording, null, 1) + '\n';

/**
 * A verdict with what the reference does not say the same way twice taken
 * out. It reports some findings in hash order (which action of a cycle it
 * names, the order of two undeclared actions, the order of two findings), so
 * the names it quotes and the order of its messages are not compared; the
 * verdict, the classes and the wording are.
 */
export const stable = (v: Verdict | undefined): string => v === undefined ? 'absent' : JSON.stringify({
  accepted: v.accepted,
  classes: [...v.classes].sort(),
  messages: v.messages.map((m) => m.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/`[^`]*`/g, '``')).sort(),
});

/** Every way this package differs from the recording on the hand-written cases. */
export function differences(recording: Recording): string[] {
  const out: string[] = [];
  const known = new Set(HAND_WRITTEN.map((h) => h.id));
  for (const id of Object.keys(recording.cases)) if (!known.has(id)) out.push(`${id}: recorded, but no such case exists; record again`);
  for (const id of Object.keys(KNOWN)) if (!known.has(id)) out.push(`${id}: listed in test/validator-cases/known.ts, but no such case exists`);
  for (const h of HAND_WRITTEN) {
    const ref = recording.cases[h.id];
    if (!ref) { out.push(`${h.id}: no recorded reference verdict; record again`); continue; }
    if ((h.expected === null) !== ref.accepted) out.push(`${h.id}: the case expects the set to ${h.expected === null ? 'load' : 'be refused'}, and the reference ${ref.accepted ? 'accepts' : `refuses it (${ref.messages[0]})`}`);
    let us: Verdict;
    try { us = oursOn(h.id); } catch (e) { out.push(`${h.id}: ${(e as Error).message}`); continue; }
    const row = KNOWN[h.id];
    if (row !== undefined) {
      if (us.accepted === ref.accepted) out.push(`${h.id}: listed in test/validator-cases/known.ts under ${row}, but both now ${ref.accepted ? 'accept' : 'refuse'} it; remove the entry`);
    } else if (us.accepted !== ref.accepted) {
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
  // `--render` rewrites the audit from the committed recording, for a change to a row's text that no verdict depends on.
  if (process.argv.includes('--render')) writeFileSync(AUDIT, renderAudit(readRecording(), readFileSync(AUDIT_HEAD, 'utf8')) + '\n');
  const recording = readRecording();
  const found = [...differences(recording), ...auditProblems(recording).map((p) => `audit row ${p}`)];
  if (readFileSync(AUDIT, 'utf8') !== renderAudit(recording, readFileSync(AUDIT_HEAD, 'utf8')) + '\n') found.push('docs/validator-audit.md is out of date; run with --record');
  for (const f of found) console.log(f);
  const accepted = HAND_WRITTEN.filter((h) => recording.cases[h.id]?.accepted).length;
  console.log(`hand-written validator cases: ${HAND_WRITTEN.length} (the reference accepts ${accepted}, refuses ${HAND_WRITTEN.length - accepted}); ${found.length} differences from the recording`);
  if (found.length) process.exitCode = 1;
}
