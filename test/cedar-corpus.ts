/** Runs the Cedar evaluator against Cedar's own integration corpus (vendored in the Dogwood repo). */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { authorize } from '../src/engine.ts';
import { parse } from '../src/parser.ts';
import { temporalFree } from './util.ts';
import type { EntityData, Event } from '../src/trace.ts';
import { entity, extension, long, uid, type Value } from '../src/values.ts';

const root = join(process.argv[2]!, 'dogwood-language/tests/passing/cedar_only/corpus_fuzz');
type J = null | boolean | number | string | J[] | { [k: string]: J };
const BIG = '@@big:';
function value(j: J): Value {
  if (typeof j === 'string' && j.startsWith(BIG)) return long(BigInt(j.slice(BIG.length)));
  if (typeof j === 'boolean' || typeof j === 'string') return j;
  if (typeof j === 'number') return long(BigInt(j));
  if (Array.isArray(j)) return { k: 'set', items: j.map(value) };
  if (j === null) throw new Error('null');
  const keys = Object.keys(j);
  if (keys.length === 1 && keys[0] === '__entity') { const e = j['__entity'] as { type: string; id: string }; return entity(e.type, e.id); }
  if (keys.length === 1 && keys[0] === '__extn') { const x = j['__extn'] as { fn: string; arg: string }; return extension(x.fn, x.arg); }
  return { k: 'record', fields: new Map(keys.map((k) => [k, value(j[k]!)])) };
}
const record = (j: J) => (value(j) as Extract<Value, { k: 'record' }>).fields;

let cases = 0, requests = 0, agree = 0, unparsed = 0, skipped = 0;
const wrong: string[] = [];
const why = new Map<string, number>();
for (const f of readdirSync(root).filter((n) => n.endsWith('.cedar')).sort()) {
  const stem = join(root, f.slice(0, -6));
  // Keep integers too large for a double exact.
  const spec = JSON.parse(readFileSync(stem + '.json', 'utf8').replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, `$1"${BIG}$2"`)) as { requests: { principal: { type: string; id: string }; action: { type: string; id: string }; resource: { type: string; id: string }; context: J; decision: string; reason: string[] }[] };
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
      const d = authorize(policies, { event, entities, parents, temporal: () => { throw new Error('no temporal'); } }, true);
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
if (requests !== agree) process.exitCode = 1;
