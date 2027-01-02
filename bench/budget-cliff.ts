/**
 * A long open session, where the reference allows. Before incremental
 * evaluation the step budget turned this allow into a deny from 2,236 logins;
 * the default evaluator now decides it, and this prints what each says.
 *
 *   node bench/budget-cliff.ts [logins]          default 4000
 *
 * One principal logs in `logins` times and never logs out, then asks for a
 * tool that is permitted while a session is open. This prints what this engine
 * decides with the default step budget and with the budget lifted, and, when
 * the reference CLI is available (DOGWOOD_CLI, or DOGWOOD_REPO with
 * target/release/dogwood built), what `dogwood replay` decides on the same
 * files. Those files are written to a directory of this run alone, under
 * BENCH_SCRATCH or the system temp directory, and removed when it ends
 * (lib/scratch.ts).
 */
import { Engine, long, type Event } from '../src/index.ts';
import { unlimitedHistory } from './lib/driver.ts';
import { referenceCli, spawnTimed } from './lib/reference.ts';
import { newRunDir, writePrivate } from './lib/scratch.ts';
import { DEFAULT_SPEC, T0, cedarSchema, eventSchema, makeEvent, record, toTraceLine } from './lib/workload.ts';

if (process.argv[2] === '--help' || process.argv[2] === '-h') {
  console.log('usage: node bench/budget-cliff.ts [logins]');
  process.exit(0);
}
const logins = Number(process.argv[2] ?? 4000);
if (process.argv.length > 3 || !Number.isInteger(logins) || logins < 1) {
  console.error('usage: node bench/budget-cliff.ts [logins]');
  process.exit(2);
}
const spec = { ...DEFAULT_SPEC };
const act = (name: string) => `Bench::Action::"${name}"`;
const policies = `permit (principal, action == ${act('Tool0')}, resource)
when temporal { !${act('Logout')}::response{ callerPrincipal: principal } since within 30d ${act('Login')}::response{ callerPrincipal: principal } };
`;
const events: Event[] = [];
for (let i = 0; i < logins; i++) {
  events.push(makeEvent(spec, T0 + i, 0, 0, 'Login', 'response', record([['device', 'd0']]), record([['ok', true]]), `l${i}`));
}
events.push(makeEvent(spec, T0 + logins, 0, 0, 'Tool0', 'request', record([['invoice', 'inv'], ['amount', long(1n)], ['memo', 'probe']]), undefined, `q${logins}`));

const schema = cedarSchema(spec);
const eventSchemaText = eventSchema(spec);
console.log(`${logins} logins by one principal, no logout, then one request`);
for (const [label, stepBudget] of [['default step budget', undefined], ['step budget lifted', Number.MAX_SAFE_INTEGER]] as const) {
  const engine = new Engine({ policies, schema, eventSchema: eventSchemaText, ...unlimitedHistory(), ...(stepBudget === undefined ? {} : { stepBudget }) });
  for (const ev of events.slice(0, -1)) engine.process(ev);
  const start = performance.now();
  const decision = engine.process(events[events.length - 1]!).decision;
  const ms = performance.now() - start;
  const verdict = decision?.allowed ? 'ALLOW' : `DENY${decision?.errors.length ? ` (${decision.errors[0]})` : ''}`;
  console.log(`dogwood-ts, ${label}: ${verdict}, ${ms.toFixed(1)} ms`);
}

const found = referenceCli();
if ('missing' in found) {
  console.log(`reference: not run (${found.missing ? `no \`dogwood\` binary at ${found.missing}` : 'set DOGWOOD_CLI or DOGWOOD_REPO'})`);
} else {
  // Removed when this process ends, however it ends.
  const dir = newRunDir();
  const file = (name: string, text: string) => writePrivate(dir, name, text);
  const r = spawnTimed(found.path, ['replay', file('policies.dw', policies), '--policy-schema', file('schema.cedarschema', schema),
    '--event-schema', file('events.dwschema', eventSchemaText), '--trace', file('trace.log', events.map(toTraceLine).join('\n') + '\n')]);
  const out = (r.ok ? r.stdout : r.stderr).trim().replace(/\s+/g, ' ');
  console.log(`reference (${found.path}): ${out}, whole trace in ${r.ms.toFixed(0)} ms`);
}
