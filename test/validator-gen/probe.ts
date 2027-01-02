/**
 * Run ad-hoc cases through both validators and print the verdicts:
 *
 *   DOGWOOD_BIN=<reference binary> node test/validator-gen/probe.ts cases.json [--all]
 *
 * `cases.json` is an array of `{ name, policies, schema, eventSchema?, macros?,
 * providersJson? }`. Only disagreements are printed unless `--all` is given.
 * The tool for checking a case before it is written into the hand-written
 * case files, and for minimizing a generator disagreement.
 */
import { readFileSync } from 'node:fs';
import { ours, referenceRunner, type Case, type Verdict } from '../reference-validator.ts';

const bin = process.env['DOGWOOD_BIN'];
if (!bin) throw new Error('set DOGWOOD_BIN to the reference binary');
const file = process.argv[2];
if (!file) throw new Error('usage: probe.ts cases.json [--all]');
const all = process.argv.includes('--all');
const cases = (JSON.parse(readFileSync(file, 'utf8')) as Omit<Case, 'corpus'>[]).map((c) => ({ corpus: 'probe', ...c }));
const { reference, close } = referenceRunner(bin);
const rows: { c: Case; ref: Verdict; us: Verdict | Error }[] = new Array(cases.length);
try {
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let i = next++; i < cases.length; i = next++) {
      const c = cases[i]!;
      let us: Verdict | Error;
      try { us = ours(c); } catch (e) { us = e as Error; }
      rows[i] = { c, ref: await reference(c), us };
    }
  }));
} finally { close(); }
const side = (v: Verdict | Error) => (v instanceof Error ? `CRASH ${v.message.slice(0, 300)}` : `${v.accepted ? 'accepts' : `rejects (${v.classes.join('+')}): ${v.messages.join(' | ').slice(0, 600)}`}`);
let differ = 0;
for (const r of rows) {
  const same = !(r.us instanceof Error) && r.us.accepted === r.ref.accepted;
  if (!same) differ++;
  if (same && !all) continue;
  console.log(`${same ? 'same  ' : 'DIFFER'} ${r.c.name}\n    reference ${side(r.ref)}\n    ours      ${side(r.us)}`);
}
console.log(`\n${rows.length} cases, ${differ} disagreements, reference accepts ${rows.filter((r) => r.ref.accepted).length}`);
