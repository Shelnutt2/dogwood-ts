/**
 * The Postgres store's window cache: what it saves, and that a cached window
 * is used only when it is the key's history. Needs DOGWOOD_PG_URL
 * (scripts/pg-test-cluster.sh start). These tests turn the cache on
 * themselves, whatever DOGWOOD_PG_CACHE says.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DogwoodError, Engine, long, type Event } from '../../src/index.ts';
import { PostgresEngine, type ClockSkew, type PostgresOutcome } from '../../src/postgres.ts';
import { approved, base, pay, pinned, randomTrace, rng, schema, threshold } from '../store-fixtures.ts';
import { attach, cleanup, fresh, newPool, newPrefix, wrapPool } from './helpers.ts';

after(cleanup);

const admin = newPool(2);
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows as Record<string, string | null>[];
const verdict = (o: PostgresOutcome) => o.decision?.allowed;
const on = { cache: {} };
const WINDOW_READ = /^\s*SELECT ts::text AS ts, size::text AS size, (CASE WHEN run|event FROM)/;
/** What an outcome says, without the store's stamps. */
const said = (o: PostgresOutcome) => ({ recorded: o.recorded, reason: o.reason, decision: o.decision });
const ALLOW = { allowed: true, rules: [0], errors: [] };
const keyOf = (who: string) => `[{"entity":["Ops::Agent","${who}"]}]`;
/** A response that does not conform (its requestId is a Long), but names its agent correctly: refused, and it leaves a gap on the agent's key. */
const malformed = (who: string): Event => {
  const ev = approved(0, who);
  ev.logged.set('requestId', long(7n));
  return ev;
};
/** Pay allowed for the first `k` requests within the hour; the counter is the whole history of the key. */
const counting = (k: number) => ({ policies: threshold(k), schema, eventSchema: pinned() });

test('a cached window is what decisions are made from: the key is read once', async () => {
  const seen = wrapPool(newPool());
  const { engine, hooks, prefix } = await fresh(counting(3), { ...on, pool: seen.pool });
  let now = 1000;
  hooks.now = () => now++;
  const verdicts: (boolean | undefined)[] = [];
  for (let i = 0; i < 6; i++) verdicts.push(verdict(await engine.process(pay(0, 'a', 1))));
  assert.deepEqual(verdicts, [true, true, true, false, false, false]);
  assert.equal(seen.log.filter((s) => WINDOW_READ.test(s.text)).length, 1, 'only the first decision read the window');
  const bytes = Number((await rows(`SELECT bytes::text AS n FROM public."${prefix}keys"`))[0]!['n']);
  assert.deepEqual(engine.store.cacheStats(), { keys: 1, events: 6, bytes, hits: 5, stale: 0, misses: 1, evicted: 0 }, 'the cache counts the bytes the key\'s row counts');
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
  assert.deepEqual(await other.prune(), { events: 3, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  const before = engine.store.cacheStats()!.stale;
  assert.equal(await ask(), true, 'the count starts again: the pruned events are gone');
  assert.equal(engine.store.cacheStats()!.stale, before + 1);

  // The key's row is dropped and made again: same key, another row.
  now = 60_000;
  assert.deepEqual(await other.prune({ dropEmptyKeys: true }), { events: 1, keys: 1, gaps: 0, gapOnlyKeys: 0 });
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

test('the cache is bounded by keys, events and bytes over all keys, least recently used first; no key is too large for it', async () => {
  const { engine, hooks } = await fresh(counting(1000), { cache: { maxKeys: 3, maxEvents: 12 } });
  let now = 10_000;
  hooks.now = () => now++;
  const send = async (who: string, n: number, e = engine) => { for (let i = 0; i < n; i++) assert.equal(verdict(await e.process(pay(0, who, 1))), true); };
  await send('a', 2); await send('b', 2); await send('c', 2); await send('d', 2);
  assert.deepEqual([engine.store.cacheStats()!.keys, engine.store.cacheStats()!.events], [3, 6], 'the key used longest ago went');
  await send('b', 1);
  assert.equal(engine.store.cacheStats()!.hits, 5, 'b was still cached');
  await send('a', 1);
  assert.equal(engine.store.cacheStats()!.misses, 5, 'a was not');
  // A key grows past the bound on events: the others go, least recently used first, and it stays, whatever its size.
  await send('e', 14);
  let s = engine.store.cacheStats()!;
  assert.deepEqual([s.keys, s.events], [1, 14], 'alone, and over maxEvents: the key used last is never dropped for its size');
  const hits = s.hits;
  await send('e', 2);
  s = engine.store.cacheStats()!;
  assert.deepEqual([s.keys, s.events, s.hits], [1, 16, hits + 2], 'and it is decided from the cache');
  assert.equal((await engine.history(engine.keyOf(pay(0, 'e', 1)))).length, 16);
  // The next key used takes its place: the bound is on the total, so the large key goes.
  await send('a', 1);
  s = engine.store.cacheStats()!;
  assert.deepEqual([s.keys, s.events], [1, 4]);

  // The same by bytes: room for about three events of these.
  const one = (await fresh(counting(1000), on));
  one.hooks.now = () => now++;
  await send('a', 1, one.engine);
  const size = one.engine.store.cacheStats()!.bytes;
  const small = await fresh(counting(1000), { cache: { maxBytes: 3 * size + 10 } });
  small.hooks.now = () => now++;
  await send('a', 2, small.engine); await send('b', 1, small.engine);
  assert.deepEqual([small.engine.store.cacheStats()!.keys, small.engine.store.cacheStats()!.events], [2, 3]);
  await send('b', 1, small.engine);
  assert.deepEqual([small.engine.store.cacheStats()!.keys, small.engine.store.cacheStats()!.events], [1, 2], 'a went: four events are over maxBytes');
  await send('b', 4, small.engine);
  assert.deepEqual([small.engine.store.cacheStats()!.keys, small.engine.store.cacheStats()!.events, small.engine.store.cacheStats()!.bytes > 3 * size + 10], [1, 6, true]);

  for (const cache of [{ maxEvents: 0 }, { maxKeys: -1 }, { maxEvents: 1.5 }, { maxBytes: 0 }, { maxBytes: '1' as unknown as number }, null as unknown as false, 5 as unknown as false]) {
    assert.throws(() => new PostgresEngine(base, { pool: newPool(1), cache }), DogwoodError, JSON.stringify(cache));
  }
  // An option is an own property: nothing inherited is taken for one.
  const inherited = Object.create({ maxEvents: 1, maxKeys: 1, maxBytes: 1 }) as { maxEvents?: number };
  const roomy = await fresh(counting(1000), { cache: inherited });
  roomy.hooks.now = () => now++;
  await send('a', 2, roomy.engine); await send('b', 2, roomy.engine);
  assert.deepEqual([roomy.engine.store.cacheStats()!.keys, roomy.engine.store.cacheStats()!.events], [2, 4]);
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

test('a store made by a development build from before the cache fails closed: nothing is decided from it', async () => {
  const { engine, hooks, prefix } = await fresh(counting(2), on);
  let now = 10_000;
  hooks.now = () => now++;
  assert.equal(verdict(await engine.process(pay(0, 'a', 1))), true);
  // What such a build made under schema version 1: no epoch, no generations. There is no upgrade path (nothing was released).
  await admin.query(`ALTER TABLE public."${prefix}meta" DROP COLUMN epoch`);
  await admin.query(`ALTER TABLE public."${prefix}keys" DROP COLUMN gen`);
  for (const cache of [on, { cache: false as const }]) {
    const old = attach(counting(2), prefix, hooks, cache);
    await old.migrate(); // changes nothing: the version is the same
    const refused = await old.process(pay(0, 'a', 1));
    assert.deepEqual([refused.recorded, verdict(refused)], [false, false]);
    assert.match(refused.reason!, /column .*gen.* does not exist/);
  }
  assert.equal((await engine.history(engine.keyOf(pay(0, 'a', 1)))).length, 1, 'and nothing was recorded');
});

// ---------------------------------------------------------------- the cache holds events and nothing else
//
// What denies or refuses on account of a key's state (an open gap, a stale replay, the per-key limits, the
// clock) is read from the key's row, under its lock, by every call. A window held in the cache changes none of it.

test('an open gap denies a decision whose window is cached: opened and acknowledged by another engine, or by this one, or clearing by itself', async () => {
  const seen = wrapPool(newPool());
  const a = await fresh(counting(100), { ...on, pool: seen.pool });
  let now = 10_000;
  a.hooks.now = () => now++;
  const b = attach(counting(100), a.prefix, a.hooks, on);
  const ask = (e: PostgresEngine = a.engine, who = 'x') => e.process(pay(0, who, 1));
  const reads = () => seen.log.filter((q) => WINDOW_READ.test(q.text)).length;
  assert.deepEqual([(await ask()).decision, (await ask()).decision], [ALLOW, ALLOW]);
  assert.deepEqual([reads(), a.engine.store.cacheStats()!.hits], [1, 1], 'A holds the key\'s window');

  // B refuses a history event of the key: the gap is in the key's row, and nothing was written to the key's events.
  const lost = await b.process(malformed('x'));
  assert.deepEqual([lost.recorded, lost.gap?.key, lost.gap?.count], [false, keyOf('x'), 1]);
  const denied = await ask();
  assert.deepEqual([denied.recorded, denied.decision!.allowed, denied.decision!.rules, denied.decision!.code], [true, false, [], 'history-gap']);
  assert.deepEqual([reads(), a.engine.store.cacheStats()!.hits, a.engine.store.cacheStats()!.stale], [1, 2, 0], 'A still had the window, and denied: the gap is not something a cached window can hide');
  assert.deepEqual((await ask(a.engine, 'y')).decision, ALLOW, 'another key is not touched');
  assert.equal((await ask()).decision!.code, 'history-gap');

  // B acknowledges it: A allows again, from the same cached window.
  assert.equal((await b.acknowledgeGap(keyOf('x')))!.count, 1);
  assert.deepEqual((await ask()).decision, ALLOW);
  assert.deepEqual([reads(), a.engine.store.cacheStats()!.stale], [2, 0], 'one read for each of the two keys, and none since');

  // A gap A opens itself, and a second engine that holds the window too.
  assert.deepEqual((await ask(b)).decision, ALLOW);
  assert.deepEqual((await ask(b)).decision, ALLOW);
  const own = await a.engine.process(malformed('x'));
  assert.equal(own.gap!.count, 1);
  const hits = b.store.cacheStats()!.hits;
  assert.equal((await ask(b)).decision!.code, 'history-gap');
  assert.equal(b.store.cacheStats()!.hits, hits + 1, 'B decided from its cached window, and denied');
  assert.equal((await ask()).decision!.code, 'history-gap');

  // It clears by itself when the key's clock passes it: the decision at that time is made, from a window that has expired with the table.
  const staleBefore = a.engine.store.cacheStats()!.stale;
  now = own.gap!.clearsAt!;
  assert.deepEqual((await ask()).decision, ALLOW);
  assert.deepEqual((await ask()).decision, ALLOW);
  assert.equal(a.engine.store.cacheStats()!.stale, staleBefore, 'no cached window was found out of date on the way');
  assert.equal(await a.engine.gap(keyOf('x')), null);
  const left = (await a.engine.history(keyOf('x'))).length;
  assert.ok(left >= 2 && left < 9, `what the horizon had expired went from the table (${left} of 11 events are left)`);
  assert.equal(a.engine.store.cacheStats()!.events, left + 1, 'and from the cached window, which holds what the table holds (with one event of y)');
});

test('a replay is answered from the stored row, never from the cache: a stale allow is denied whatever window is held', async () => {
  const a = await fresh(counting(1), on);
  let now = 1000;
  a.hooks.now = () => now;
  const b = attach(counting(1), a.prefix, a.hooks, on);
  const first = await a.engine.process(pay(0, 'x', 1), { idempotencyKey: 'req-1' });
  assert.deepEqual(first, { recorded: true, ts: 1000, seq: 1, decision: ALLOW });
  const held = a.engine.store.cacheStats()!;
  assert.deepEqual([held.keys, held.events], [1, 1]);
  const replay = (e: PostgresEngine = a.engine) => e.process(pay(0, 'x', 1), { idempotencyKey: 'req-1' });
  const stale = (o: PostgresOutcome, why: RegExp) => {
    assert.deepEqual([o.recorded, o.replayed, o.ts, o.seq, o.decision!.allowed, o.decision!.rules, o.decision!.code], [true, true, 1000, 1, false, [], 'stale-replay']);
    assert.match(o.decision!.errors[0]!, why);
  };
  now = 1100;
  assert.deepEqual(await replay(), { ...first, replayed: true });
  // Other policies, with the window in that engine's own cache or not.
  const other = attach(counting(2), a.prefix, a.hooks, on);
  stale(await replay(other), /decided under different policies, schemas or engine options/);
  // A gap another engine opened on the key since.
  assert.equal((await b.process(malformed('x'))).gap!.key, keyOf('x'));
  stale(await replay(), /the history of this partition key has had a gap since/);
  assert.ok(await b.acknowledgeGap(keyOf('x')));
  assert.deepEqual(await replay(), { ...first, replayed: true });
  // Too old.
  now = 1301;
  stale(await replay(), /that was 301 seconds ago, more than maxReplayAgeSeconds \(300\)/);
  assert.deepEqual(a.engine.store.cacheStats(), held, 'no replay took anything from the cache or put anything into it');
  assert.equal((await a.engine.history(keyOf('x'))).length, 1, 'and none wrote or decided anything');
  // The window is still the key's history: the next request is the second payment.
  const next = await a.engine.process(pay(0, 'x', 1));
  assert.deepEqual([next.decision!.allowed, a.engine.store.cacheStats()!.hits], [false, held.hits + 1]);
});

test('the per-key limits are checked against the key\'s row, whatever window is cached', async () => {
  // Events: the key is full when it holds historyLimit events, whoever recorded them.
  const limited = { ...counting(1000), historyLimit: 4 };
  const a = await fresh(limited, on);
  let now = 10_000;
  a.hooks.now = () => now++;
  const b = attach(limited, a.prefix, a.hooks, on);
  const ask = (e: PostgresEngine) => e.process(pay(0, 'x', 1));
  assert.deepEqual([(await ask(a.engine)).decision, (await ask(a.engine)).decision], [ALLOW, ALLOW]);
  assert.equal(a.engine.store.cacheStats()!.events, 2, 'A holds a window of two');
  assert.deepEqual([(await ask(b)).decision, (await ask(b)).decision], [ALLOW, ALLOW]);
  const full = await ask(a.engine);
  assert.deepEqual([full.recorded, full.reason, full.decision!.allowed], [false, 'history is full', false]);
  assert.equal((await a.engine.history(keyOf('x'))).length, 4);
  // Once the horizon has passed the key has room again, and A decides from what the table holds.
  now += 7201;
  assert.deepEqual((await ask(a.engine)).decision, ALLOW);
  assert.deepEqual([a.engine.store.cacheStats()!.events, (await a.engine.history(keyOf('x'))).length], [1, 1]);

  // Bytes: the same, by maxWindowBytes.
  const size = Number((await rows(`SELECT bytes::text AS n FROM public."${a.prefix}keys"`))[0]!['n']);
  const small = { ...counting(1000), maxWindowBytes: 3 * size + 5 };
  const c = await fresh(small, on);
  c.hooks.now = () => now++;
  const d = attach(small, c.prefix, c.hooks, on);
  assert.deepEqual((await ask(c.engine)).decision, ALLOW);
  assert.deepEqual([(await ask(d)).decision, (await ask(d)).decision], [ALLOW, ALLOW]);
  const over = await ask(c.engine);
  assert.deepEqual([over.recorded, over.decision!.allowed], [false, false]);
  assert.match(over.reason!, /history is full: the key's events would take more than maxWindowBytes/);

  // A cached window is used only while it has the events and the bytes the key's counters say. Counters changed
  // by hand make it out of date, and the window is then read from the table, where the bound is enforced again.
  const e = await fresh(counting(1000), on);
  e.hooks.now = () => now++;
  assert.deepEqual([(await ask(e.engine)).decision, (await ask(e.engine)).decision], [ALLOW, ALLOW]);
  await admin.query(`UPDATE public."${e.prefix}keys" SET bytes = bytes - 1`);
  const before = e.engine.store.cacheStats()!;
  assert.deepEqual((await ask(e.engine)).decision, ALLOW);
  assert.deepEqual([e.engine.store.cacheStats()!.stale, e.engine.store.cacheStats()!.hits], [before.stale + 1, before.hits]);
});

test('the clock-skew signal comes from the key\'s row on every call, with the window cached or not', async () => {
  const skews: ClockSkew[] = [];
  const seen = wrapPool(newPool());
  const a = await fresh(counting(100), { ...on, pool: seen.pool, onClockSkew: (s) => { skews.push(s); }, clockSkewToleranceSeconds: 60 });
  let now = 10_000;
  a.hooks.now = () => now;
  const ask = (e: PostgresEngine = a.engine) => e.process(pay(0, 'x', 1));
  const reads = () => seen.log.filter((q) => WINDOW_READ.test(q.text)).length;
  assert.deepEqual(await ask(), { recorded: true, ts: 10_000, seq: 1, decision: ALLOW });
  // The database clock comes back: the key's time stands still, and the call says by how much, from a cached window.
  now = 9000;
  assert.deepEqual(await ask(), { recorded: true, ts: 10_000, seq: 2, decision: ALLOW, clockAheadSeconds: 1000 });
  assert.deepEqual([reads(), a.engine.store.cacheStats()!.hits], [1, 1]);
  assert.deepEqual(skews, [{ key: keyOf('x'), aheadSeconds: 1000, ts: 10_000 }]);
  // Another engine, whose database clock is ahead, stamps the key. A's next call carries that clock, and its window is reread.
  const b = attach(counting(100), a.prefix, { now: () => 20_000 }, on);
  assert.equal((await ask(b)).ts, 20_000);
  now = 9100;
  assert.deepEqual(await ask(), { recorded: true, ts: 20_000, seq: 4, decision: ALLOW, clockAheadSeconds: 10_900 });
  assert.deepEqual([reads(), a.engine.store.cacheStats()!.stale], [2, 1]);
  // And again from the cache: the signal does not depend on where the window came from.
  now = 9101;
  assert.deepEqual(await ask(), { recorded: true, ts: 20_000, seq: 5, decision: ALLOW, clockAheadSeconds: 10_899 });
  assert.deepEqual([reads(), a.engine.store.cacheStats()!.hits, skews.length], [2, 2, 3]);
  // Within the tolerance nothing is signalled, and the outcome still says.
  now = 19_990;
  assert.equal((await ask()).clockAheadSeconds, 10);
  assert.equal(skews.length, 3);
});
