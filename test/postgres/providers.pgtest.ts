/** Information providers through the Postgres store. Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh start). */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Engine, MemoryStore, type Outcome, type ProviderFunction, type ProviderOptions } from '../../src/index.ts';
import type { PostgresEngineOptions, PostgresOutcome } from '../../src/postgres.ts';
import { declarations, gate, guarded, pay, pinned, policiesWithProvider, randomTrace, rng, schema } from '../store-fixtures.ts';
import { attach, cleanup, fresh, newPool, sleep } from './helpers.ts';

after(cleanup);

const admin = newPool(2);
const count = async (table: string) => Number(((await admin.query(`SELECT count(*)::text AS n FROM public."${table}"`)).rows as { n: string }[])[0]!.n);
type Implementation = NonNullable<ProviderOptions['implementations']>[string];
const options = (policies: string, implementation: Implementation, more: Partial<ProviderOptions> = {}): PostgresEngineOptions =>
  ({ policies, schema, eventSchema: pinned(), providers: { declarations, implementations: { 'Risk::Check': implementation }, ...more } });
/** What both engines must agree on: everything but the database's stamp and sequence. */
const plain = ({ ts: _ts, seq: _seq, ...rest }: PostgresOutcome): Outcome => rest;
const keyA = '[{"entity":["Ops::Agent","a"]}]';
const ALLOW = { allowed: true, rules: [0], errors: [] };

test('an asynchronous provider decides through Postgres, and so does a synchronous one', async () => {
  const answer = (invoice: unknown) => ({ ok: invoice !== 'bad' });
  for (const implementation of [(args: readonly unknown[]) => answer(args[0]), (args: readonly unknown[]) => sleep(5).then(() => answer(args[0]))]) {
    const { engine } = await fresh(options(guarded(2), implementation));
    const memory = new Engine(options(guarded(2), implementation));
    const events = [pay(0, 'a', 1, 'good'), pay(0, 'a', 1, 'bad'), pay(0, 'a', 1, 'good'), pay(0, 'b', 1, 'good')];
    const got: PostgresOutcome[] = [];
    for (const ev of events) got.push(await engine.process(ev));
    assert.deepEqual(got.map((o) => o.decision), [ALLOW, { allowed: false, rules: [], errors: [] }, { allowed: false, rules: [], errors: [] }, ALLOW],
      'yes; the provider says no; the third payment request on the key is one too many; another key');
    // Exactly what the in-memory engine says of the same calls.
    const want: Outcome[] = [];
    for (const ev of events) want.push(await memory.processAsync(ev));
    assert.deepEqual(got.map(plain), want);
    // The stored decisions are the ones returned.
    assert.deepEqual((await engine.history(keyA)).map((s) => s.decision), got.slice(0, 3).map((o) => o.decision));
  }
});

test('a provider that runs out of time denies, and the denied request is recorded, as in memory', async () => {
  // Far slower than its budget, and it stops when told to (so the test does not wait for it either).
  const slow: ProviderFunction = (_args, info) => wait(5000, { ok: true }, { signal: info.signal });
  const { engine, prefix } = await fresh(options(guarded(5), slow, { timeoutMs: 40 }));
  const store = new MemoryStore();
  const memory = new Engine({ ...options(guarded(5), slow, { timeoutMs: 40 }), store });
  const started = performance.now();
  const got = await engine.process(pay(0, 'a', 1));
  assert.ok(performance.now() - started < 2500, 'the transaction did not wait for the provider beyond its time budget');
  const want = await memory.processAsync(pay(0, 'a', 1));
  assert.deepEqual(plain(got), want);
  assert.deepEqual(want, { recorded: true, decision: { allowed: false, rules: [], errors: ['provider `Risk::Check` timed out (the limit is 40 ms)'] } });
  // Recorded in both: a denied request is an attempt, and history records attempts.
  assert.equal(store.size, 1);
  assert.equal(await count(`${prefix}events`), 1);
  assert.deepEqual((await engine.history(keyA))[0]!.decision, got.decision);
  assert.equal(got.seq, 1);
  // It counts against the threshold like any other attempt, in both.
  const quick = () => ({ ok: true });
  const after = attach(options(guarded(1), quick), prefix);
  assert.equal((await after.process(pay(0, 'a', 1))).decision?.allowed, false, 'the timed-out attempt is the first payment request of the hour');
});

test('a provider that throws or rejects denies, and the denied request is recorded, as in memory', async () => {
  for (const failing of [() => { throw new Error('backend down'); }, () => Promise.reject(new Error('backend down'))]) {
    const { engine, prefix } = await fresh(options(guarded(5), failing));
    const memory = new Engine(options(guarded(5), failing));
    const got = await engine.process(pay(0, 'a', 1));
    assert.deepEqual(plain(got), await memory.processAsync(pay(0, 'a', 1)));
    assert.deepEqual(got.decision, { allowed: false, rules: [], errors: ['provider `Risk::Check` failed: backend down'] });
    assert.equal(got.recorded, true);
    assert.equal(await count(`${prefix}events`), 1);
  }
});

test('a provider is asked inside the key\'s lock: the same key waits for it, other keys and lock timeouts do not', async () => {
  const g = gate(['slow']);
  const first = await fresh(options(guarded(1), g.implementation));
  // Another process's engine on the same store, with its own providers and a bound on the lock wait.
  const g2 = gate([]);
  const second = attach(options(guarded(1), g2.implementation), first.prefix);
  const impatient = attach(options(guarded(1), g2.implementation), first.prefix, {}, { lockTimeoutMs: 150 });

  const held = first.engine.process(pay(0, 'a', 1, 'slow'));
  while (g.waiting('slow') === 0) await sleep(5);
  // In the database the key is locked and the transaction is open, waiting for the provider.
  const open = (await admin.query(`SELECT state FROM pg_stat_activity WHERE application_name = 'dogwood-ts-test' AND state = 'idle in transaction'`)).rows;
  assert.equal(open.length, 1);

  assert.deepEqual((await second.process(pay(0, 'b', 1, 'fast'))).decision, ALLOW, 'another key is decided meanwhile');
  const shed = await impatient.process(pay(0, 'a', 1, 'fast'));
  assert.equal(shed.recorded, false);
  assert.match(shed.reason!, /lock timeout/);

  let decided = false;
  const waiting = second.process(pay(0, 'a', 1, 'fast')).then((o) => { decided = true; return o; });
  await sleep(250);
  assert.equal(decided, false, 'the same key waits for the first decision\'s provider');
  assert.deepEqual(g2.calls, ['fast'], 'and its provider is not asked until it holds the key; nor was the shed call\'s');
  g.release('slow');
  const [a, b] = await Promise.all([held, waiting]);
  assert.deepEqual(g2.calls, ['fast', 'fast']);
  assert.deepEqual([a.seq, b.seq], [1, 2]);
  assert.deepEqual(a.decision, ALLOW);
  assert.equal(b.decision?.allowed, false, 'the second payment request of the hour: it saw the first, which committed before it was decided');
  assert.equal(await count(`${first.prefix}events`), 3);
});

test('each provider is asked once per decision, and never for a history-only event or a refused one', async () => {
  const calls: string[] = [];
  const implementation = async ([invoice]: readonly unknown[]) => { calls.push(String(invoice)); await sleep(2); return { ok: true }; };
  // Two policies read the same call; in `all` mode it is made whether or not evaluation reaches it.
  const policies = `${guarded(5)}
    forbid (principal, action == Ops::Action::"Pay", resource) unless { Risk::Check(context.input.invoice).ok };`;
  const { engine } = await fresh(options(policies, implementation));
  assert.deepEqual((await engine.process(pay(0, 'a', 1, 'one'))).decision, ALLOW);
  assert.deepEqual(calls, ['one']);
  const junk = pay(0, 'a', 1, 'two');
  junk.logged.delete('callerPrincipal');
  assert.equal((await engine.process(junk)).recorded, false);
  assert.deepEqual(calls, ['one'], 'a non-conforming event never reaches a provider');
});

test('if the database gives up on the transaction while a provider is awaited, the request is denied and nothing is recorded', async () => {
  const slow = () => sleep(600).then(() => ({ ok: true }));
  const { engine, prefix, hooks } = await fresh(options(guarded(5), slow));
  // The server ends sessions that sit idle in a transaction, as many production databases are set to.
  hooks.at = async (point, client) => { if (point === 'stamped') await client.query(`SET LOCAL idle_in_transaction_session_timeout = '100ms'`); };
  const o = await engine.process(pay(0, 'a', 1));
  assert.equal(o.recorded, false);
  assert.equal(o.decision?.allowed, false);
  assert.ok(o.reason, 'with a reason');
  assert.equal(await count(`${prefix}events`), 0);
  assert.equal(await count(`${prefix}keys`), 0);
  // And the engine is usable again.
  delete hooks.at;
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
});

test('a random trace with asynchronous providers: Postgres and the in-memory engine agree on every outcome', async () => {
  const answer = (invoice: unknown) => ({ ok: invoice !== 'inv2' });
  const implementation = ([invoice]: readonly unknown[]) => sleep(1).then(() => answer(invoice));
  const opts = options(policiesWithProvider, implementation);
  const { engine, hooks } = await fresh(opts);
  const events = randomTrace(rng(42), 150).filter((ev, i, all) => i === 0 || ev.ts >= Math.max(...all.slice(0, i).map((e) => e.ts)));
  hooks.now = (ev) => ev!.ts;
  const memory = new Engine(opts);
  let allowed = 0, denied = 0;
  for (const [i, ev] of events.entries()) {
    const want = await memory.processAsync(ev);
    const got = await engine.process(ev);
    assert.deepEqual(plain(got), want, `event ${i}`);
    if (want.decision) want.decision.allowed ? allowed++ : denied++;
  }
  assert.ok(allowed > 10 && denied > 10, `${allowed} allowed, ${denied} denied`);
});
