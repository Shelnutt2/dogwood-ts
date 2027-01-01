/**
 * The fail-closed and name-resolution cases of test/reference-differential.ts,
 * through the Postgres store. Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh start).
 *
 * Those cases pin down which events enter history: a decision event that does
 * not conform to the event schema is refused, one whose request does not
 * conform (or has no principal or resource in scope, where the event schema
 * allows that) is recorded and denied, and a later `forbid ... formerly ...`
 * shows which it was. For every case the Postgres engine must give what the
 * in-memory engine gives, event by event, store the same number of events, and
 * print what the reference CLI printed (test/fixtures/replay-reference.json).
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Engine, MemoryStore, parseTrace, type Options } from '../../src/index.ts';
import { PostgresEngine, type PostgresOutcome } from '../../src/postgres.ts';
import { CASES, comparable, recorded, type Case } from '../reference-differential.ts';
import { cleanup, fresh, newPool } from './helpers.ts';

after(cleanup);

const pool = newPool(2);
const count = async (table: string) => Number(((await pool.query(`SELECT count(*)::text AS n FROM public."${table}"`)).rows as { n: string }[])[0]!.n);
const optionsOf = (c: Case): Options => ({ policies: c.policies, schema: c.schema, ...(c.eventSchema === undefined ? {} : { eventSchema: c.eventSchema }) });

/** What the Postgres engine prints for a case, in the reference CLI's layout (`ours` in reference-differential.ts, for this engine). */
async function throughPostgres(c: Case): Promise<{ output: string; events: number; decisions: number; recorded: number }> {
  const options = optionsOf(c);
  const store = new MemoryStore();
  let memory: Engine;
  try { memory = new Engine({ ...options, store }); } catch (e) {
    // What does not load in memory does not load here, for the same reason.
    assert.throws(() => new PostgresEngine(options, { pool, prefix: 'unused_' }), { message: (e as Error).message });
    return { output: `FAILED: ${(e as Error).message}`, events: 0, decisions: 0, recorded: 0 };
  }
  const { engine, prefix } = await fresh(options, { pool }, { now: (ev) => ev!.ts });
  const lines: string[] = [];
  let n = 0, events = 0, stored = 0;
  for (const ev of parseTrace(c.trace.join('\n'))) {
    const want = memory.process(ev);
    const have: PostgresOutcome = await engine.process(ev);
    events++;
    // The same event is recorded or refused, for the same reason, with the same verdict.
    assert.deepEqual({ recorded: have.recorded, reason: have.reason, decision: have.decision }, { recorded: want.recorded, reason: want.reason, decision: want.decision }, `${c.name}: event at @${ev.ts}`);
    if (have.recorded) stored++;
    const d = have.decision;
    if (!d) continue;
    lines.push(`@${ev.ts} (time point ${n++}): ${d.allowed ? 'ALLOW' : 'DENY'}${d.rules.length ? `  [rules: ${d.rules.join(', ')}]` : ''}`);
    for (const e of d.errors) lines.push(`    error: ${e}`);
  }
  // And the table holds exactly the events the in-memory store holds.
  assert.equal(await count(`${prefix}events`), store.size, `${c.name}: events stored`);
  assert.equal(stored, store.size, `${c.name}: events reported as recorded`);
  return { output: lines.join('\n'), events, decisions: n, recorded: stored };
}

test('the reference differential cases, through Postgres: the same events recorded, the same verdicts, the reference\'s output', async (t) => {
  const reference = recorded().outputs;
  const tally = { same: 0, 'by design': 0, different: 0 };
  const total = { events: 0, decisions: 0, recorded: 0 };
  const different: string[] = [];
  for (const c of CASES) {
    const r = await throughPostgres(c);
    total.events += r.events; total.decisions += r.decisions; total.recorded += r.recorded;
    // As `compare` in reference-differential.ts: a case that differs by design must differ in exactly the way it says.
    const want = comparable(reference[c.name] ?? '(not recorded)'), mine = comparable(r.output);
    const verdict = c.differsByDesign === undefined ? (mine === want ? 'same' : 'different')
      : mine === comparable(c.differsByDesign.output) && mine !== want && reference[c.name] !== undefined ? 'by design' : 'different';
    tally[verdict]++;
    if (verdict === 'different') different.push(`${c.name}\n  reference: ${want}\n  postgres:  ${mine}`);
  }
  t.diagnostic(`reference differential through Postgres: ${tally.same} of ${CASES.length} cases match the reference, ${tally['by design']} differ by design, ${tally.different} differ unexpectedly; ` +
    `${total.events} events, ${total.decisions} decisions, ${total.recorded} recorded and ${total.events - total.recorded} refused, each as in memory`);
  assert.deepEqual(different, []);
  assert.equal(tally.same + tally['by design'], CASES.length);
  // The cases are there to tell recorded from refused: both must occur, or this checks nothing.
  assert.ok(total.recorded > 0 && total.recorded < total.events);
});
