/** Idempotent retries through the Postgres store. Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh start). */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { PostgresOutcome } from '../../src/postgres.ts';
import type { Retention } from '../../src/store.ts';
import { approved, base, declarations, guarded, pay, pinned, schema, threshold } from '../store-fixtures.ts';
import { attach, cleanup, fresh, newPool, wrapPool } from './helpers.ts';

after(cleanup);

const admin = newPool(2);
const count = async (table: string) => Number(((await admin.query(`SELECT count(*)::text AS n FROM public."${table}"`)).rows as { n: string }[])[0]!.n);
const keyA = '[{"entity":["Ops::Agent","a"]}]';
const ALLOW = { allowed: true, rules: [0], errors: [] };
const forever: Retention = { historyLimit: 100_000, monotonicTime: true };

test('a retry with the same idempotency key returns what was committed, and records and decides nothing', async () => {
  // At most one payment request per hour: deciding a second copy of the request would deny it.
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(1) });
  let now = 1000;
  hooks.now = () => now;
  const ev = pay(0, 'a', 1);
  const first = await engine.process(ev, { idempotencyKey: 'req-1' });
  assert.deepEqual(first, { recorded: true, ts: 1000, seq: 1, decision: ALLOW });
  now = 1300;
  const again = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'req-1' });
  assert.deepEqual(again, { recorded: true, ts: 1000, seq: 1, decision: ALLOW, replayed: true }, 'the stored verdict, stamp and sequence');
  // From another engine on the same store (another process, after a restart), too.
  const other = attach({ ...base, policies: threshold(1) }, prefix, { now: () => now });
  assert.deepEqual(await other.process(pay(0, 'a', 1), { idempotencyKey: 'req-1' }), again);
  assert.equal(await count(`${prefix}events`), 1);
  // Nothing about the key moved: not its clock, not its sequence.
  assert.deepEqual((await admin.query(`SELECT last_ts::text, last_seq::text, live::text FROM public."${prefix}keys"`)).rows, [{ last_ts: '1000', last_seq: '1', live: '1' }]);
  // The next real request is the second of the hour, not the fourth.
  const next = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'req-2' });
  assert.equal(next.seq, 2);
  assert.equal(next.decision?.allowed, false);
  assert.equal(next.replayed, undefined);
  // A denied request replays as denied.
  assert.deepEqual(await engine.process(pay(0, 'a', 1), { idempotencyKey: 'req-2' }), { ...next, replayed: true });
  // Without a key every call is a new event, as before.
  assert.equal((await engine.process(pay(0, 'a', 1))).seq, 3);
  assert.equal((await engine.process(pay(0, 'a', 1))).seq, 4);
  // A history-only event is not duplicated either.
  const fact = await engine.process(approved(0, 'a'), { idempotencyKey: 'fact-1' });
  assert.deepEqual(fact, { recorded: true, ts: 1300, seq: 5 });
  assert.deepEqual(await engine.process(approved(0, 'a'), { idempotencyKey: 'fact-1' }), { recorded: true, ts: 1300, seq: 5, replayed: true });
  assert.equal(await count(`${prefix}events`), 5);
});

test('a replay asks no provider', async () => {
  const calls: string[] = [];
  const { engine } = await fresh({
    policies: guarded(5), schema, eventSchema: pinned(),
    providers: { declarations, implementations: { 'Risk::Check': async ([invoice]) => { calls.push(String(invoice)); return { ok: true }; } } },
  });
  assert.deepEqual((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).decision, ALLOW);
  assert.equal((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).replayed, true);
  assert.deepEqual(calls, ['inv1']);
});

test('an idempotency key names one event of one partition key', async () => {
  const { engine, prefix } = await fresh({ ...base, policies: threshold(100) });
  assert.equal((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).seq, 1);
  // The same key with another event is a caller's bug: refused, not replayed and not recorded.
  for (const different of [pay(0, 'a', 2), pay(0, 'a', 1, 'inv2'), approved(0, 'a')]) {
    const o = await engine.process(different, { idempotencyKey: 'k' });
    assert.equal(o.recorded, false);
    assert.match(o.reason!, /idempotency key was already used for a different event/);
    if (different.kind === 'request') assert.equal(o.decision?.allowed, false);
  }
  // Another partition key has its own names.
  const b = await engine.process(pay(0, 'b', 1), { idempotencyKey: 'k' });
  assert.deepEqual([b.seq, b.replayed], [1, undefined]);
  assert.equal(await count(`${prefix}events`), 2);
  // The client's timestamp is not part of the event: a retry stamped later by the caller is still the same event.
  assert.equal((await engine.process({ ...pay(0, 'a', 1), ts: 999 }, { idempotencyKey: 'k' })).replayed, true);
  // Keys are checked before anything is sent.
  for (const bad of ['', 'x'.repeat(129), 'tab\there', 'nul\u0000', 'é', 7, null]) {
    const o = await engine.process(pay(0, 'a', 1), { idempotencyKey: bad as string });
    assert.equal(o.recorded, false, JSON.stringify(bad));
    assert.match(o.reason!, /idempotency key must be 1 to 128 printable ASCII characters/);
  }
  assert.equal((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'x'.repeat(128) })).seq, 2);
  assert.equal(await count(`${prefix}events`), 3);
  // The database enforces it as well, whatever this code does: one event per (partition key, idempotency key).
  await assert.rejects(admin.query(`INSERT INTO public."${prefix}events" (key_id, seq, ts, event, size, idem) SELECT key_id, 99, 0, 'x', 1, 'k' FROM public."${prefix}keys" WHERE key = $1`, [keyA]), /duplicate key value/);
});

test('after an unknown commit, the retry finds out which it was', async () => {
  const inner = newPool(4);
  let mode: 'ok' | 'lost-before' | 'lost-after' = 'ok';
  const spied = wrapPool(inner, (text, _values, run) => {
    if (text !== 'COMMIT' || mode === 'ok') return undefined;
    if (mode === 'lost-before') return Promise.reject(new Error('socket hang up'));
    return run().then(() => { throw new Error('socket hang up'); });
  });
  const { engine, prefix } = await fresh({ ...base, policies: threshold(1) }, { pool: spied.pool });

  // The commit did happen; the caller was told "unknown", retries, and gets the verdict that was committed.
  mode = 'lost-after';
  const unknown = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'r1' });
  assert.equal(unknown.commitUnknown, true);
  assert.equal(unknown.decision?.allowed, false);
  mode = 'ok';
  const retried = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'r1' });
  assert.deepEqual([retried.recorded, retried.replayed, retried.seq, retried.decision], [true, true, 1, ALLOW]);
  assert.equal(await count(`${prefix}events`), 1, 'recorded once');

  // The commit did not happen; the retry is the first and only recording.
  mode = 'lost-before';
  const lost = await engine.process(pay(0, 'b', 1), { idempotencyKey: 'r2' });
  assert.equal(lost.commitUnknown, true);
  mode = 'ok';
  const fresh2 = await engine.process(pay(0, 'b', 1), { idempotencyKey: 'r2' });
  assert.deepEqual([fresh2.recorded, fresh2.replayed, fresh2.seq, fresh2.decision], [true, undefined, 1, ALLOW]);
  assert.equal(await count(`${prefix}events`), 2);

  // A replay whose own commit is not confirmed is not an answer either.
  mode = 'lost-before';
  const shaky = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'r1' });
  assert.deepEqual([shaky.recorded, shaky.commitUnknown, shaky.decision?.allowed], [false, true, false]);
});

test('a call that was rolled back or refused leaves nothing to replay', async () => {
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(100) });
  hooks.at = (point) => { if (point === 'inserted') throw new Error('injected'); };
  assert.equal((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).recorded, false);
  delete hooks.at;
  const o = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' });
  assert.deepEqual([o.recorded, o.replayed, o.seq], [true, undefined, 1]);
  assert.equal(await count(`${prefix}events`), 1);
});

test('concurrent duplicates from several pools record one event and all get its verdict', async () => {
  const opts = { ...base, policies: threshold(1) };
  const { engine, prefix } = await fresh(opts);
  const engines = [engine, attach(opts, prefix), attach(opts, prefix, {}, { queueLocally: false })];
  for (let round = 0; round < 20; round++) {
    const who = `agent-${round}`;
    const outcomes = await Promise.all(Array.from({ length: 12 }, (_, i) => engines[i % engines.length]!.process(pay(0, who, 1), { idempotencyKey: `dup-${round}` })));
    assert.equal(outcomes.filter((o) => !o.replayed).length, 1, `round ${round}: exactly one call recorded the event`);
    for (const o of outcomes) assert.deepEqual([o.recorded, o.seq, o.decision], [true, 1, ALLOW], `round ${round}`);
    assert.equal((await engine.history(engine.keyOf(pay(0, who, 1)))).length, 1);
  }
  assert.equal(await count(`${prefix}events`), 20);
});

test('an idempotency key is remembered as long as its event is kept', async () => {
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(100) }); // max_horizon = 2h
  let now = 10_000;
  hooks.now = () => now;
  assert.equal((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).seq, 1);
  now += 7200;
  assert.equal((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).replayed, true, 'at the horizon the event is still kept');
  now += 1;
  // Past the horizon, but nothing has written to the key or pruned it: the row is still there, and still the answer.
  assert.equal((await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).replayed, true);
  assert.deepEqual(await engine.prune(), { events: 1, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  const o: PostgresOutcome = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' });
  assert.deepEqual([o.recorded, o.replayed, o.seq], [true, undefined, 2], 'once the event is gone, the name is free: this is a new event');
  assert.equal(await count(`${prefix}events`), 1);
  // Expiry on write frees the name in the same transaction, so the new event can take it.
  now += 7201;
  const again = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'other' });
  assert.equal(again.seq, 3);
  assert.equal(await count(`${prefix}events`), 1);
});

test('the store takes the idempotency key directly too', async () => {
  const { engine } = await fresh(base);
  const request = { key: keyA, event: approved(0, 'a'), decide: null, retention: forever, idempotencyKey: 'direct' };
  const first = await engine.store.record(request);
  assert.equal(first.recorded && first.replayed, undefined);
  const second = await engine.store.record(request);
  assert.equal(second.recorded && second.replayed, true);
  // Stored as a fact, asked for as a decision: not the same event.
  assert.deepEqual(await engine.store.record({ ...request, decide: () => ({ allowed: true, rules: [], errors: [] }) }), { recorded: false, reason: 'the event recorded under this idempotency key was stored as another kind' });
});
