/**
 * The validator differential on generated policy sets: accept or reject, the
 * reference `dogwood validate` against this package, on cases from `gen.ts`.
 *
 *   DOGWOOD_BIN=<reference binary> node test/validator-gen/run.ts --seed 1 --cases 3000
 *
 * Prints the reference's accept rate (overall and by the kind of case), which
 * grammar constructs appeared in accepted and in refused cases, and every
 * disagreement, minimized. Exits 1 on a disagreement or a crash.
 *
 *   --case N        run only case N and print it in full
 *   --jobs N        reference processes at once (default 6)
 *   --minimize N    minimize at most N disagreements (default 40); the rest are printed as generated
 *   --dump FILE     write every disagreement (minimized where it was) to FILE as JSON, for probe.ts
 *   --record        write the reference's verdicts to test/fixtures/validator-gen-reference.json, which
 *                   test/validator-gen.test.ts compares this package with on every `npm test`
 */
import { writeFileSync } from 'node:fs';
import { RECORDED, digest, packBits } from './recorded.ts';
import { ours, referenceRunner, type Case, type Verdict } from '../reference-validator.ts';
import { generate, type GenCase } from './gen.ts';

const arg = (name: string, fallback: string): string => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1] ?? fallback; };
const seed = Number(arg('seed', '1')), count = Number(arg('cases', '3000')), jobs = Number(arg('jobs', '6')), minimizeLimit = Number(arg('minimize', '40'));
const only = process.argv.includes('--case') ? Number(arg('case', '0')) : undefined;
const dump = process.argv.includes('--dump') ? arg('dump', '') : undefined;
const bin = process.env['DOGWOOD_BIN'];
if (!bin) throw new Error('set DOGWOOD_BIN to the reference binary');

type Ours = Verdict | { crash: string };
const runOurs = (c: Case): Ours => { try { return ours(c); } catch (e) { return { crash: (e as Error).message }; } };
const asCase = (g: GenCase): Case => ({ corpus: 'generated', name: g.name, schema: g.schema, policies: g.policies, ...(g.eventSchema === undefined ? {} : { eventSchema: g.eventSchema }), ...(g.macros === undefined ? {} : { macros: g.macros }) });
const side = (v: Ours) => ('crash' in v ? `CRASHES: ${v.crash.slice(0, 400)}` : v.accepted ? 'accepts' : `rejects (${v.classes.join('+')}): ${v.messages.join(' | ').slice(0, 400)}`);
const show = (c: Case) => [['policies', c.policies], ['schema', c.schema], ['event schema', c.eventSchema], ['macros', c.macros]]
  .filter(([, text]) => text !== undefined).map(([label, text]) => `    --- ${label}\n${text!.trimEnd().split('\n').map((l) => `    ${l}`).join('\n')}`).join('\n');

const { reference, close } = referenceRunner(bin);

/** The same disagreement: both sides give the verdicts they gave on the original. */
const agrees = (us: Ours, ref: Verdict) => !('crash' in us) && us.accepted === ref.accepted;
async function stillDisagrees(c: Case, want: { ref: boolean; us: boolean | 'crash' }): Promise<boolean> {
  const us = runOurs(c);
  if (('crash' in us ? 'crash' : us.accepted) !== want.us) return false;
  return (await reference(c)).accepted === want.ref;
}
const TOKEN = /"(?:\\.|[^"\\])*"|[A-Za-z_][A-Za-z0-9_]*|[0-9]+|::|==|!=|<=|>=|&&|\|\||\.\.\.|\/\/[^\n]*|\s+|./gsu;
/** Delta debugging over the tokens of each text in turn, keeping the disagreement. */
async function minimize(c: Case, ref: Verdict, us: Ours): Promise<Case> {
  const want = { ref: ref.accepted, us: 'crash' in us ? 'crash' as const : us.accepted };
  let best = { ...c };
  for (const field of ['policies', 'eventSchema', 'macros', 'schema'] as const) {
    if (best[field] === undefined) continue;
    let budget = 400;
    if (field !== 'policies' && field !== 'schema') {
      // First try without the optional text altogether.
      const without = { ...best }; delete without[field];
      if (budget-- > 0 && await stillDisagrees(without, want)) { best = without; continue; }
    }
    let toks: string[] = [...(best[field]!.match(TOKEN) ?? [])];
    for (let size = Math.ceil(toks.length / 2); size >= 1 && budget > 0; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      for (let at = 0; at < toks.length && budget > 0;) {
        const trial = [...toks.slice(0, at), ...toks.slice(at + size)];
        budget--;
        if (await stillDisagrees({ ...best, [field]: trial.join('') }, want)) { toks = trial; best = { ...best, [field]: trial.join('') }; } else at += size;
      }
    }
  }
  return best;
}

interface Row { g: GenCase; ref: Verdict; us: Ours }
const indexes = only === undefined ? Array.from({ length: count }, (_, i) => i) : [only];
const rows: Row[] = new Array<Row>(indexes.length);
try {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, indexes.length) }, async () => {
    for (let i = next++; i < indexes.length; i = next++) {
      const g = generate(seed, indexes[i]!);
      const c = asCase(g);
      rows[i] = { g, us: runOurs(c), ref: await reference(c) };
    }
  }));

  if (only !== undefined) {
    const r = rows[0]!;
    console.log(`${r.g.name}${r.g.fault ? ` [${r.g.fault}]` : ''}\n${show(asCase(r.g))}\n    reference ${side(r.ref)}\n    ours      ${side(r.us)}\n    constructs: ${r.g.tags.join(' ')}`);
  }

  const kindOf = (g: GenCase) => (g.fault === undefined ? 'no fault' : g.fault.startsWith('semantic') ? 'semantic fault' : 'token fault');
  const accepted = rows.filter((r) => r.ref.accepted).length;
  console.log(`seed ${seed}: ${rows.length} cases; the reference accepts ${accepted} (${(100 * accepted / rows.length).toFixed(1)}%) and refuses ${rows.length - accepted}`);
  for (const kind of ['no fault', 'semantic fault', 'token fault']) {
    const mine = rows.filter((r) => kindOf(r.g) === kind);
    if (mine.length) console.log(`  ${kind.padEnd(15)} ${String(mine.length).padStart(5)} cases, ${String(mine.filter((r) => r.ref.accepted).length).padStart(5)} accepted (${(100 * mine.filter((r) => r.ref.accepted).length / mine.length).toFixed(1)}%)`);
  }
  // Where the reference stops the cases it refuses.
  const classes = new Map<string, number>();
  for (const r of rows) if (!r.ref.accepted) for (const k of r.ref.classes) classes.set(k, (classes.get(k) ?? 0) + 1);
  console.log(`  refused by the reference at: ${[...classes].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}`);

  // Grammar constructs: how many accepted and refused cases used each.
  const tags = new Map<string, [number, number]>();
  for (const r of rows) for (const t of r.g.tags) { const e = tags.get(t) ?? [0, 0]; e[r.ref.accepted ? 0 : 1]++; tags.set(t, e); }
  const never = [...tags].filter(([, [a]]) => a === 0).map(([t]) => t).sort();
  console.log(`  constructs used: ${tags.size}; in no accepted case: ${never.length ? never.join(', ') : 'none'}`);
  if (process.argv.includes('--constructs')) for (const [t, [a, b]] of [...tags].sort()) console.log(`    ${t.padEnd(34)} accepted ${String(a).padStart(5)}  refused ${String(b).padStart(5)}`);

  const bad = rows.filter((r) => !agrees(r.us, r.ref));
  console.log(`\ndisagreements: ${bad.length} (this package accepts what the reference refuses: ${bad.filter((r) => !('crash' in r.us) && r.us.accepted).length}; refuses what it accepts: ${bad.filter((r) => !('crash' in r.us) && !r.us.accepted).length}; crashes: ${bad.filter((r) => 'crash' in r.us).length})`);
  const dumped: object[] = [];
  let minimized = 0;
  for (const r of bad) {
    let c = asCase(r.g), ref = r.ref, us = r.us;
    const small = minimized++ < minimizeLimit;
    if (small) { c = await minimize(c, r.ref, r.us); ref = await reference(c); us = runOurs(c); }
    console.log(`\n  ${r.g.name}${r.g.fault ? ` [${r.g.fault}]` : ''}${small ? ', minimized' : ''}\n${show(c)}\n    reference ${side(ref)}\n    ours      ${side(us)}`);
    dumped.push({ name: r.g.name, schema: c.schema, policies: c.policies, ...(c.eventSchema === undefined ? {} : { eventSchema: c.eventSchema }), ...(c.macros === undefined ? {} : { macros: c.macros }) });
  }
  if (dump) writeFileSync(dump, JSON.stringify(dumped, null, 1));
  if (process.argv.includes('--record') && only === undefined) {
    writeFileSync(RECORDED, JSON.stringify({
      note: 'The reference validator\'s accept (1) or reject (0) for each case of test/validator-gen/gen.ts at this seed, in order. Written by test/validator-gen/run.ts --record.',
      seed, cases: rows.length, digest: digest(rows.map((r) => r.g)), accepted: packBits(rows.map((r) => r.ref.accepted)),
    }, null, 1) + '\n');
    console.log(`recorded the reference's verdicts on ${rows.length} cases in ${RECORDED}`);
  }
  console.log(`\nvalidator-gen: seed ${seed}, ${rows.length} cases, accept rate ${(100 * accepted / rows.length).toFixed(1)}%, ${bad.length} disagreements`);
  if (bad.length) process.exitCode = 1;
} finally { close(); }
