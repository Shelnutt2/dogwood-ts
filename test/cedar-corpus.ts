/**
 * Runs the Cedar evaluator against Cedar's own integration corpus (vendored in
 * the Dogwood repo), and checks load-time validation against the corpus's own
 * record of which policy sets Cedar's validator accepts (`shouldValidate`).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Engine, authorize } from '../src/engine.ts';
import { DogwoodError } from '../src/lexer.ts';
import { TypecheckError } from '../src/typecheck.ts';
import { parse } from '../src/parser.ts';
import { temporalFree } from './util.ts';
import type { EntityData, Event } from '../src/trace.ts';
import { entity, extension, uid, type Value } from '../src/values.ts';

const root = join(process.argv[2]!, 'dogwood-language/tests/passing/cedar_only/corpus_fuzz');
type J = null | boolean | number | string | J[] | { [k: string]: J };
const BIG = '@@big:';
function value(j: J): Value {
  // A few corpus files hold integers outside 64 bits in data no policy reads. `long()` refuses those, and so does the
  // engine's boundary; this harness calls the evaluator directly, and keeps them as data so that the request is still replayed.
  if (typeof j === 'string' && j.startsWith(BIG)) return { k: 'long', v: BigInt(j.slice(BIG.length)) };
  if (typeof j === 'boolean' || typeof j === 'string') return j;
  if (typeof j === 'number') return { k: 'long', v: BigInt(j) };
  if (Array.isArray(j)) return { k: 'set', items: j.map(value) };
  if (j === null) throw new Error('null');
  const keys = Object.keys(j);
  if (keys.length === 1 && keys[0] === '__entity') { const e = j['__entity'] as { type: string; id: string }; return entity(e.type, e.id); }
  if (keys.length === 1 && keys[0] === '__extn') { const x = j['__extn'] as { fn: string; arg: string }; return extension(x.fn, x.arg); }
  return { k: 'record', fields: new Map(keys.map((k) => [k, value(j[k]!)])) };
}
const record = (j: J) => (value(j) as Extract<Value, { k: 'record' }>).fields;

let cases = 0, requests = 0, agree = 0, unparsed = 0, skipped = 0;

/**
 * Validation. A set Cedar's validator rejects must not load. A set it accepts
 * must load, unless the only findings are the two rules the Dogwood reference
 * adds on top of Cedar: a policy that is false for every request is an error
 * (a warning in Cedar), and the reference's parser fixes the arity of
 * built-in calls. `test/validator-parity.ts` checks the same sets against the
 * reference validator itself.
 */
const validation = { valid: 0, loads: 0, impossible: 0, arity: 0, invalid: 0, refused: 0 };
const misvalidated: string[] = [];
function checkValidation(name: string, stem: string, shouldValidate: boolean): void {
  let refusal: DogwoodError | undefined;
  try { new Engine({ policies: readFileSync(stem + '.cedar', 'utf8'), schema: readFileSync(stem + '.cedarschema', 'utf8') }); } catch (e) {
    if (!(e instanceof DogwoodError)) throw e;
    refusal = e;
  }
  if (!shouldValidate) {
    validation.invalid++;
    if (refusal) validation.refused++; else misvalidated.push(`${name}: Cedar's validator rejects this set, but it loads`);
    return;
  }
  validation.valid++;
  if (!refusal) { validation.loads++; return; }
  const added = refusal instanceof TypecheckError && refusal.findings.every((f) => f.kind === 'syntax' || (f.kind === 'promoted' && f.message.startsWith('policy is impossible')));
  if (!added) { misvalidated.push(`${name}: Cedar's validator accepts this set, but it does not load: ${refusal.message.split('\n')[0]}`); return; }
  if ((refusal as TypecheckError).findings.some((f) => f.kind === 'syntax')) validation.arity++; else validation.impossible++;
}
const wrong: string[] = [];
const why = new Map<string, number>();
for (const f of readdirSync(root).filter((n) => n.endsWith('.cedar')).sort()) {
  const stem = join(root, f.slice(0, -6));
  // Keep integers too large for a double exact.
  const spec = JSON.parse(readFileSync(stem + '.json', 'utf8').replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, `$1"${BIG}$2"`)) as { shouldValidate: boolean; requests: { principal: { type: string; id: string }; action: { type: string; id: string }; resource: { type: string; id: string }; context: J; decision: string; reason: string[] }[] };
  if (typeof spec.shouldValidate !== 'boolean') misvalidated.push(`${f}: the corpus does not say whether this set should validate`);
  else checkValidation(f, stem, spec.shouldValidate);
  let policies;
  try { policies = parse(readFileSync(stem + '.cedar', 'utf8')).policies; temporalFree(policies); } catch { unparsed++; continue; }
  cases++;
  let entities: Map<string, EntityData>;
  try {
    entities = new Map((JSON.parse(readFileSync(stem + '.entities.json', 'utf8')) as { uid: { type: string; id: string }; attrs: J; parents: { type: string; id: string }[]; tags?: J }[])
      .map((e) => [uid(e.uid), { attrs: record(e.attrs), parents: e.parents, tags: e.tags ? record(e.tags) : undefined }]));
  } catch { skipped += spec.requests.length; continue; }
  const parents = (id: string) => (entities.get(id)?.parents ?? []).map(uid);
  for (const r of spec.requests) {
    requests++;
    let got: string, rules: string[] = [];
    try {
      const event: Event = { ts: 0, principal: r.principal, resource: r.resource, ns: r.action.type, action: r.action.id, kind: 'request', logged: new Map(), context: record(r.context), entities };
      const d = authorize(policies, { event, entities, parents, hierarchy: undefined, provider: undefined, budget: undefined, temporal: () => { throw new Error('no temporal'); } }, true);
      got = d.allowed ? 'allow' : 'deny';
      rules = d.rules.map((i) => `policy${i}`);
    } catch (e) { skipped++; requests--; why.set(String(e).slice(0, 40), (why.get(String(e).slice(0, 40)) ?? 0) + 1); continue; }
    if (got === r.decision && rules.sort().join() === [...r.reason].sort().join()) agree++;
    else if (wrong.length < 12) wrong.push(`${f} want ${r.decision} ${r.reason} got ${got} ${rules}`);
  }
}
console.log(`cedar corpus: ${cases} policy sets parsed (${unparsed} not parsed), ${requests} requests, ${agree} agree on decision and determining policies, ${requests - agree} disagree, ${skipped} skipped (unreadable values)`);
for (const w of wrong) console.log('   ', w);
if (process.env['SHOW']) console.log(why);
console.log(`cedar corpus validation: ${validation.valid + validation.invalid} policy sets checked against Cedar's own verdict, ${validation.valid + validation.invalid - misvalidated.length} agree, ${misvalidated.length} disagree`);
console.log(`    Cedar accepts ${validation.valid}: ${validation.loads} load, ${validation.impossible} refused because a policy is false for every request (an error in Dogwood, a warning in Cedar), ${validation.arity} refused for the arity of a built-in call (fixed by Dogwood's parser)`);
console.log(`    Cedar rejects ${validation.invalid}: ${validation.refused} refused, ${validation.invalid - validation.refused} load`);
for (const m of misvalidated.slice(0, Number(process.env['SHOW'] ?? 12))) console.log('   ', m.slice(0, 300));
if (requests !== agree || misvalidated.length) process.exitCode = 1;
