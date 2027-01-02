/**
 * The Postgres store's window cache: what it saves, and that a cached window
 * is used only when it is the key's history. Needs DOGWOOD_PG_URL
 * (scripts/pg-test-cluster.sh start). These tests turn the cache on
 * themselves, whatever DOGWOOD_PG_CACHE says.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DogwoodError, Engine, type Event } from '../../src/index.ts';
import { PostgresEngine, type PostgresOutcome } from '../../src/postgres.ts';
import { SCHEMA_VERSION } from '../../src/postgres-store.ts';
import { approved, base, pay, pinned, randomTrace, rng, schema, threshold } from '../store-fixtures.ts';
import { attach, cleanup, fresh, newPool, newPrefix, wrapPool } from './helpers.ts';

after(cleanup);

const admin = newPool(2);
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows as Record<string, string | null>[];
const verdict = (o: PostgresOutcome) => o.decision?.allowed;
const on = { cache: {} };
const WINDOW_READ = /^\s*SELECT ts::text AS ts, event FROM/;
/** What an outcome says, without the store's stamps. */
const said = (o: PostgresOutcome) => ({ recorded: o.recorded, reason: o.reason, decision: o.decision });
/** Pay allowed for the first `k` requests within the hour; the counter is the whole history of the key. */
const counting = (k: number) => ({ policies: threshold(k), schema, eventSchema: pinned() });

test('a cached window is what decisions are made from: the key is read once', async () => {
  const seen = wrapPool(newPool());
  const { engine, hooks } = await fresh(counting(3), { ...on, pool: seen.pool });
  let now = 1000;
  hooks.now = () => now++;
  const verdicts: (boolean | undefined)[] = [];
  for (let i = 0; i < 6; i++) verdicts.push(verdict(await engine.process(pay(0, 'a', 1))));
  assert.deepEqual(verdicts, [true, true, true, false, false, false]);
  assert.equal(seen.log.filter((s) => WINDOW_READ.test(s.text)).length, 1, 'only the first decision read the window');
  assert.deepEqual(engine.store.cacheStats(), { keys: 1, events: 6, hits: 5, stale: 0, misses: 1, evicted: 0 });
  // History-only events go into the cached window too.
  assert.equal((await engine.process(approved(0, 'a'))).recorded, true);
  assert.equal(verdict(await engine.process(pay(0, 'a', 1))), false);
  assert.equal(seen.log.filter((s) => WINDOW_READ.test(s.text)).length, 1);
  assert.equal(engine.store.cacheStats()!.events, 8);

  // Without the cache: one read per decision, and the same verdicts.
  const plainSeen = wrapPool(newPool());
  const plain = await fresh(counting(3), { cache: false, pool: plainSeen.pool });
  now = 1000;
  plain.hooks.now = () => now++;
  const again: (boolean | undefined)[] = [];
  for (let i = 0; i < 6; i++) again.push(verdict(await plain.engine.process(pay(0, 'a', 1))));
  assert.deepEqual(again, verdicts);
  assert.equal(plainSeen.log.filter((s) => WINDOW_READ.test(s.text)).length, 6);
  assert.equal(plain.engine.store.cacheStats(), undefined);
  assert.deepEqual([engine.plan().summary.indexed, engine.plan().summary.rescan], [1, 0]);
  assert.deepEqual([plain.engine.plan().summary.indexed, plain.engine.plan().summary.rescan], [0, 1], 'without the cache every condition rescans, and the plan says so');
});

test('engines sharing a store never decide from a window another engine has written past', async () => {
  const first = await fresh(base, on);
  let now = 50_000;
  first.hooks.now = () => now;
  const second = attach(base, first.prefix, { now: () => now }, on);
  const third = attach(base, first.prefix, { now: () => now }, { cache: false });
  // The in-memory engine is the oracle: the same events in the same order, at the same times.
  const memory = new Engine(base);
  const engines = [first.engine, second, third];
  const r = rng(20260101);
  const trace = randomTrace(r, 400).sort((x, y) => x.ts - y.ts);
  for (const ev of trace) {
    now = 50_000 + ev.ts;
    const want = memory.process({ ...ev, ts: now });
    const got = await r.pick(engines).process(ev);
    assert.deepEqual(said(got), said(want), `at ${now}`);
  }
  for (const e of [first.engine, second]) {
    const s = e.store.cacheStats()!;
    assert.ok(s.hits > 0 && s.stale > 0, `both served from their cache and found it out of date at times: ${JSON.stringify(s)}`);
  }
});

test('prune, a dropped key and a new epoch each make a cached window stale', async () => {
  const { engine, hooks, prefix } = await fresh(counting(2), on);
  const other = attach(counting(2), prefix, hooks, on);
  let now = 10_000;
  hooks.now = () => now;
  const key = engine.keyOf(pay(0, 'a', 1));
  const ask = async (e: PostgresEngine = engine) => verdict(await e.process(pay(0, 'a', 1)));
  assert.deepEqual([await ask(), await ask(), await ask()], [true, true, false]);

  // Another engine prunes the key after its events have expired (max_horizon is 2h). This engine's window still holds them.
  now = 30_000;
  assert.deepEqual(await other.prune(), { events: 3, keys: 0 });
  const before = engine.store.cacheStats()!.stale;
  assert.equal(await ask(), true, 'the count starts again: the pruned events are gone');
  assert.equal(engine.store.cacheStats()!.stale, before + 1);

  // The key's row is dropped and made again: same key, another row.
  now = 60_000;
  assert.deepEqual(await other.prune({ dropEmptyKeys: true }), { events: 1, keys: 1 });
  assert.deepEqual([await ask(), await ask(), await ask()], [true, true, false]);
  assert.equal((await engine.history(key)).length, 3);

  // A new epoch: every engine's cached windows are stale from then on.
  const stale = other.store.cacheStats()!.stale;
  assert.equal(await ask(other), false);   // `other` now holds the window
  await engine.invalidateCaches();
  assert.equal(await ask(other), false);
  assert.ok(other.store.cacheStats()!.stale > stale, 'the other engine saw the new epoch');
});

test('tables restored to an earlier state are noticed; a row edited by hand is not, until the epoch is changed', async () => {
  const { engine, hooks, prefix } = await fresh(counting(3), on);
  let now = 10_000;
  hooks.now = () => now++;
  const ask = async () => verdict(await engine.process(pay(0, 'a', 1)));
  assert.deepEqual([await ask(), await ask()], [true, true]);
  // A backup of both tables, then more writes, then the backup comes back.
  await admin.query(`CREATE TABLE public."${prefix}keys_bak" AS TABLE public."${prefix}keys"`);
  await admin.query(`CREATE TABLE public."${prefix}events_bak" AS TABLE public."${prefix}events"`);
  try {
    assert.deepEqual([await ask(), await ask()], [true, false]);
    await admin.query(`TRUNCATE public."${prefix}events", public."${prefix}keys"`);
    await admin.query(`INSERT INTO public."${prefix}keys" OVERRIDING SYSTEM VALUE SELECT * FROM public."${prefix}keys_bak"`);
    await admin.query(`INSERT INTO public."${prefix}events" SELECT * FROM public."${prefix}events_bak"`);
    // The cached window says four payments; the table says two. Every write gave the key a generation no backup has.
    assert.equal(await ask(), true, 'decided from the restored history: the third payment');
    assert.equal(await ask(), false);
  } finally {
    await admin.query(`DROP TABLE public."${prefix}keys_bak", public."${prefix}events_bak"`);
  }

  // The documented limit: event rows deleted by hand, with the key's row left as it was. Nothing the store
  // reads under the lock has changed, so the cached window is still taken for the key's history...
  await admin.query(`DELETE FROM public."${prefix}events"`);
  assert.equal(await ask(), false, 'still decided from the cached window');
  // ...until the operator's step, after which it decides from the table.
  await admin.query(`DELETE FROM public."${prefix}events"`);
  await engine.invalidateCaches();
  assert.equal(await ask(), true);
  assert.equal(await ask(), true);
  // Rows deleted by hand with the key's count corrected are noticed without it: the window no longer has as many events as the key.
  await admin.query(`DELETE FROM public."${prefix}events"`);
  await admin.query(`UPDATE public."${prefix}keys" SET live = 0`);
  const stale = engine.store.cacheStats()!.stale;
  assert.equal(await ask(), true);
  assert.equal(engine.store.cacheStats()!.stale, stale + 1);
});

test('a transaction that fails or is refused leaves nothing in the cache', async () => {
  const { engine, hooks } = await fresh({ ...counting(2), historyLimit: 4 }, on);
  let now = 10_000;
  hooks.now = () => now++;
  const ask = async () => engine.process(pay(0, 'a', 1));
  assert.equal(verdict(await ask()), true);
  assert.equal(engine.store.cacheStats()!.keys, 1);

  // A failure after the window was extended: rolled back, and the window is not kept.
  hooks.at = (point) => { if (point === 'inserted') throw new Error('injected'); };
  const failed = await ask();
  assert.deepEqual([failed.recorded, verdict(failed)], [false, false]);
  assert.equal(engine.store.cacheStats()!.keys, 0);
  hooks.at = undefined;
  assert.equal(verdict(await ask()), true, 'the failed request is not in the history: this is the second payment');
  assert.equal(verdict(await ask()), false);

  // A commit whose outcome is unknown: the same.
  hooks.at = async (point, client) => { if (point === 'committing') await client.query('SELECT pg_terminate_backend(pg_backend_pid())').catch(() => undefined); };
  const unknown = await ask();
  assert.equal(verdict(unknown), false);
  assert.equal(engine.store.cacheStats()!.keys, 0);
  hooks.at = undefined;
  const after = await ask();
  assert.equal(verdict(after), false);
  const held = (await engine.history(engine.keyOf(pay(0, 'a', 1)))).length;
  assert.equal(engine.store.cacheStats()!.events, held, 'the cache holds what the table holds');

  // A refusal (history is full) is a rollback too.
  while ((await engine.history(engine.keyOf(pay(0, 'a', 1)))).length < 4) await ask();
  const full = await ask();
  assert.deepEqual([full.recorded, full.reason], [false, 'history is full']);
  const again = await ask();
  assert.deepEqual([again.recorded, again.reason], [false, 'history is full']);
  assert.equal(engine.store.cacheStats()!.events, 4, 'refused before the window was touched: it is still the key\'s history');
});

test('a retry with an idempotency key answers from the stored row and leaves the cached window alone', async () => {
  const { engine, hooks } = await fresh(counting(2), on);
  let now = 10_000;
  hooks.now = () => now++;
  const first = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k1' });
  const second = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k2' });
  const stats = engine.store.cacheStats()!;
  const retry = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k1' });
  assert.deepEqual([retry.decision, retry.ts, retry.seq], [first.decision, first.ts, first.seq]);
  assert.deepEqual(engine.store.cacheStats(), stats, 'nothing was taken from or put into the cache');
  assert.equal(verdict(second), true);
  assert.equal(verdict(await engine.process(pay(0, 'a', 1))), false, 'two payments are on the key, not three');
  assert.equal(engine.store.cacheStats()!.hits, stats.hits + 1);
});

test('the cache is bounded by keys and by events, least recently used first', async () => {
  const { engine, hooks } = await fresh(counting(1000), { cache: { maxKeys: 3, maxEvents: 12 } });
  let now = 10_000;
  hooks.now = () => now++;
  const send = async (who: string, n: number) => { for (let i = 0; i < n; i++) assert.equal(verdict(await engine.process(pay(0, who, 1))), true); };
  await send('a', 2); await send('b', 2); await send('c', 2); await send('d', 2);
  assert.deepEqual([engine.store.cacheStats()!.keys, engine.store.cacheStats()!.events], [3, 6], 'the key used longest ago went');
  await send('b', 1);
  assert.equal(engine.store.cacheStats()!.hits, 5, 'b was still cached');
  await send('a', 1);
  assert.equal(engine.store.cacheStats()!.misses, 5, 'a was not');
  // A key grows until all the others have had to go, and then is too large to keep at all.
  await send('e', 14);
  const s = engine.store.cacheStats()!;
  assert.deepEqual([s.keys, s.events], [0, 0]);
  await send('e', 2);
  assert.ok(engine.store.cacheStats()!.events <= 12);
  assert.equal((await engine.history(engine.keyOf(pay(0, 'e', 1)))).length, 16);

  for (const cache of [{ maxEvents: 0 }, { maxKeys: -1 }, { maxEvents: 1.5 }]) {
    assert.throws(() => new PostgresEngine(base, { pool: newPool(1), cache }), DogwoodError);
  }
});

test('a cached window is evicted with max_horizon exactly as the table is', async () => {
  const { engine, hooks, prefix } = await fresh(base, on); // max_horizon = 2h
  const plain = await fresh(base, { cache: false });
  const memory = new Engine(base);
  let now = 0;
  hooks.now = plain.hooks.now = () => now;
  const r = rng(7);
  const events: Event[] = randomTrace(r, 300, ['a', 'b']).sort((x, y) => x.ts - y.ts);
  for (const ev of events) {
    now = 100_000 + ev.ts;
    const want = said(await plain.engine.process(ev));
    assert.deepEqual(said(await engine.process(ev)), want, `at ${now}`);
    assert.deepEqual(said(memory.process({ ...ev, ts: now })), want, `memory at ${now}`);
  }
  const s = engine.store.cacheStats()!;
  assert.equal(s.stale, 0);
  const live = Number((await rows(`SELECT sum(live)::text AS n FROM public."${prefix}keys"`))[0]!['n']);
  assert.equal(s.events, live, 'the cache holds the live events and no others');
});

test('a store at schema version 1 is refused until migrated, and keeps its history', async () => {
  const { engine, hooks, prefix } = await fresh(counting(2), on);
  let now = 10_000;
  hooks.now = () => now++;
  assert.equal(verdict(await engine.process(pay(0, 'a', 1))), true);
  // Back to what version 1 had: no epoch, no generations.
  await admin.query(`ALTER TABLE public."${prefix}meta" DROP COLUMN epoch`);
  await admin.query(`ALTER TABLE public."${prefix}keys" DROP COLUMN gen`);
  await admin.query(`UPDATE public."${prefix}meta" SET schema_version = 1`);
  const old = attach(counting(2), prefix, hooks, on);
  const refused = await old.process(pay(0, 'a', 1));
  assert.deepEqual([refused.recorded, verdict(refused)], [false, false]);
  assert.match(refused.reason!, /schema version 1, this code needs 2; run migrate\(\)/);
  await old.migrate();
  assert.deepEqual(await rows(`SELECT schema_version::text AS v FROM public."${prefix}meta"`), [{ v: String(SCHEMA_VERSION) }]);
  assert.equal(verdict(await old.process(pay(0, 'a', 1))), true, 'the payment from before the migration still counts: this is the second');
  assert.equal(verdict(await old.process(pay(0, 'a', 1))), false);
  assert.equal(old.store.cacheStats()!.hits, 1);
});
