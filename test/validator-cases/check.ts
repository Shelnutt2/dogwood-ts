/**
 * Check one stage file of the audit against the reference binary and this
 * package, while writing it:
 *
 *   DOGWOOD_BIN=<reference binary> node test/validator-cases/check.ts <stage file name without .ts> [--all]
 *
 * For every diagnostic row: the reference must refuse its `reject` case and
 * accept its `accept` case (otherwise the row is WRONG and proves nothing),
 * and this package is shown beside it. Rows that are not `match` or `fixed`
 * with both sides agreeing are listed; `--all` lists every row and every case.
 */
import { ours, referenceRunner, type Case as Run, type Verdict } from '../reference-validator.ts';
import { FAMILIES } from '../typecheck-cases.ts';
import type { Case, StageFile } from './types.ts';

const bin = process.env['DOGWOOD_BIN'];
if (!bin) throw new Error('set DOGWOOD_BIN to the reference binary');
const stage = process.argv[2];
if (!stage) throw new Error('usage: check.ts <stage> [--all]');
const all = process.argv.includes('--all');
const file = (await import(`./${stage}.ts`)) as StageFile;

const runs: (Run & { expected: string | null })[] = [];
const add = (families: Record<string, Case[]>, only?: Set<string>) => {
  for (const [family, cases] of Object.entries(families)) {
    for (const [name, schema, policies, expected, eventSchema, more] of cases) {
      if (only && !only.has(`${family}: ${name}`)) continue;
      runs.push({ corpus: stage, name: `${family}: ${name}`, schema, policies, expected, ...(eventSchema === undefined ? {} : { eventSchema }),
        ...(more?.macros === undefined ? {} : { macros: more.macros }), ...(more?.providers === undefined ? {} : { providersJson: more.providers }) });
    }
  }
};
add(file.CASES);
// A row may name a case that test/typecheck-cases.ts already has.
add(FAMILIES, new Set(file.DIAGNOSTICS.flatMap((d) => [d.reject ?? '', d.accept ?? ''])));
const names = new Set<string>();
for (const r of runs) { if (names.has(r.name)) throw new Error(`duplicate case name: ${r.name}`); names.add(r.name); }

const { reference, close } = referenceRunner(bin);
const result = new Map<string, { ref: Verdict; us: Verdict | Error; expected: string | null }>();
try {
  let next = 0;
  await Promise.all(Array.from({ length: Number(process.env['JOBS'] ?? 2) }, async () => {
    for (let i = next++; i < runs.length; i = next++) {
      const c = runs[i]!;
      let us: Verdict | Error;
      try { us = ours(c); } catch (e) { us = e as Error; }
      result.set(c.name, { ref: await reference(c), us, expected: c.expected });
    }
  }));
} finally { close(); }

const side = (v: Verdict | Error) => (v instanceof Error ? `CRASH ${v.message.slice(0, 400)}` : v.accepted ? 'accepts' : `rejects (${v.classes.join('+')}): ${v.messages.join(' | ').slice(0, 500)}`);
let wrong = 0, gaps = 0, caseProblems = 0;
const used = new Set<string>();
for (const d of file.DIAGNOSTICS) {
  const problems: string[] = [];
  const reachable = d.status !== 'unreachable';
  if (d.status !== 'match' && !d.note) problems.push('WRONG: a note is required for this status');
  if (reachable && d.stage !== 'limits' && (!d.accept || (!d.reject && !d.overStrict))) problems.push('WRONG: a reachable diagnostic needs a reject and an accept case');
  const rej = d.reject ? result.get(d.reject) : undefined;
  const acc = d.accept ? result.get(d.accept) : undefined;
  if (d.reject && !rej) problems.push(`WRONG: no case named ${d.reject}`);
  if (d.accept && !acc) problems.push(`WRONG: no case named ${d.accept}`);
  if (d.reject) used.add(d.reject);
  if (d.accept) used.add(d.accept);
  if (rej && rej.ref.accepted) problems.push('WRONG: the reference accepts the reject case');
  if (acc && !acc.ref.accepted) problems.push(`WRONG: the reference rejects the accept case: ${side(acc.ref)}`);
  const oursRejects = rej && !(rej.us instanceof Error) && !rej.us.accepted;
  const oursAccepts = acc && !(acc.us instanceof Error) && acc.us.accepted;
  const agree = (!rej || oursRejects) && (!acc || oursAccepts);
  if (rej && !oursRejects) problems.push(`gap: this package ${rej.us instanceof Error ? 'crashes on' : 'accepts'} the reject case`);
  if (acc && !oursAccepts) problems.push(`gap: this package does not accept the accept case: ${side(acc.us)}`);
  if ((d.status === 'match' || d.status === 'fixed') && !agree) problems.push('WRONG: status says the two agree, and they do not');
  if (d.status === 'gap' && agree && rej && acc) problems.push('note: status is gap but both sides agree on accept/reject (a gap in the reason given?)');
  wrong += problems.filter((p) => p.startsWith('WRONG')).length;
  if (d.status === 'gap' || problems.some((p) => p.startsWith('gap'))) gaps++;
  if (problems.length || all) {
    console.log(`${d.id} [${d.status}] ${d.ref}: ${d.meaning}`);
    for (const p of problems) console.log(`    ${p}`);
    if (rej) console.log(`    reject case ${d.reject}\n        reference ${side(rej.ref)}\n        ours      ${side(rej.us)}`);
    if (acc && (all || !acc.ref.accepted || !oursAccepts)) console.log(`    accept case ${d.accept}\n        reference ${side(acc.ref)}\n        ours      ${side(acc.us)}`);
  }
}
// Every case: accept/reject agreement, and the expectation written beside it.
for (const [name, r] of result) {
  const problems: string[] = [];
  if (r.us instanceof Error) problems.push('this package crashes');
  else {
    if (r.us.accepted !== r.ref.accepted) problems.push('accept/reject disagreement');
    if ((r.expected === null) !== r.ref.accepted) problems.push(`the expectation (${r.expected === null ? 'loads' : 'refused'}) is not what the reference does`);
    if (r.expected !== null && !r.us.accepted && !r.us.messages.join('\n').includes(r.expected)) problems.push(`this package's diagnostic does not contain the expected fragment "${r.expected}"`);
  }
  if (!used.has(name)) problems.push('note: no diagnostic row names this case');
  if (problems.some((p) => !p.startsWith('note'))) caseProblems++;
  if (problems.length || all) console.log(`case ${name}\n    ${problems.join('; ') || 'ok'}\n        reference ${side(r.ref)}\n        ours      ${side(r.us)}`);
}
const by = (s: string) => file.DIAGNOSTICS.filter((d) => d.status === s).length;
console.log(`\n${stage}: ${file.DIAGNOSTICS.length} diagnostics (match ${by('match')}, fixed ${by('fixed')}, gap ${by('gap')}, by design ${by('by design')}, unreachable ${by('unreachable')}, open ${by('open')}); ${runs.length} cases; ${wrong} wrong rows, ${gaps} rows with a gap, ${caseProblems} cases with a problem`);
if (wrong) process.exitCode = 1;
