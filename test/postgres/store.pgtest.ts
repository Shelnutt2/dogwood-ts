/** The Postgres store's guarantees, one test each. Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh start). */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import pg from 'pg';
import { Engine, type Event } from '../../src/index.ts';
import { CommitOutcomeUnknownError, PostgresEngine, PostgresStore, type PgClient, type PostgresOutcome } from '../../src/postgres.ts';
import { identifier } from '../../src/postgres-store.ts';
import { unsafeSetTestHooks } from '../../src/internal/test-hooks.ts';
import type { HistoryWindow, Retention } from '../../src/store.ts';
import { approve, approved, base, pay, paid, pinned, plainEvent, randomEvent, randomTrace, rng, schema, threshold, unpinned } from '../store-fixtures.ts';
import { attach, cacheSwitch, cleanup, fresh, newPool, newPrefix, sleep, url, wrapPool } from './helpers.ts';

after(cleanup);

const admin = newPool(2);
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows as Record<string, string | null>[];
const count = async (table: string) => Number((await rows(`SELECT count(*)::text AS n FROM public."${table}"`))[0]!['n']);
const dbNow = async () => Number((await rows('SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS t'))[0]!['t']);
const verdict = (o: PostgresOutcome) => o.decision?.allowed;
const keyA = '[{"entity":["Ops::Agent","a"]}]';
const forever: Retention = { historyLimit: 100_000, monotonicTime: true };

test('migrate is idempotent, safe to run concurrently, and required', async () => {
  const prefix = newPrefix();
  const pool = newPool(8);
  const engines = Array.from({ length: 8 }, () => new PostgresEngine(base, { ...cacheSwitch, pool, prefix }));
  // Not migrated: every request is refused with the reason, nothing is created.
  const early = await engines[0]!.process(pay(0, 'a', 1));
  assert.equal(early.recorded, false);
  assert.equal(verdict(early), false);
  assert.match(early.reason!, /does not exist/);
  assert.equal((await engines[0]!.process(approved(0, 'a'))).recorded, false);

  await Promise.all(engines.map((e) => e.migrate()));
  await engines[0]!.migrate();
  assert.deepEqual(await rows(`SELECT schema_version::text AS v, fingerprint FROM public."${prefix}meta"`), [{ v: '1', fingerprint: engines[0]!.store.fingerprint }]);
  assert.equal((await engines[3]!.process(approved(0, 'a'))).recorded, true);
  await engines[5]!.migrate();
  assert.equal(await count(`${prefix}events`), 1, 'migrating again keeps the data');

  // A store written by newer code is refused, by migrate and by process.
  await admin.query(`UPDATE public."${prefix}meta" SET schema_version = 99`);
  await assert.rejects(engines[0]!.migrate(), /newer than this code/);
  const newer = await engines[0]!.process(pay(0, 'a', 1));
  assert.equal(verdict(newer), false);
  assert.match(newer.reason!, /schema version 99/);
  assert.equal(await count(`${prefix}events`), 1);

  // An old server is refused.
  const old = wrapPool(pool, (text) => (text.includes('server_version_num') ? Promise.resolve({ rows: [{ v: '130011' }] }) : undefined));
  await assert.rejects(new PostgresEngine(base, { pool: old.pool, prefix: newPrefix() }).migrate(), /PostgreSQL 14 or later/);
});

test('schema and prefix are validated as identifiers, and nothing else reaches SQL text', async () => {
  const pool = newPool(2);
  const hostile = ['', 'Upper', 'has space', 'semi;colon', 'quote"', "apos'", 'dash-ed', '1leading', 'dot.ted', 'ünicode', 'a'.repeat(64), 'x"; DROP TABLE dogwood_events; --', 'a\u0000b', 'a\nb', 5, null, {}, ['a']];
  for (const name of hostile) {
    assert.throws(() => new PostgresEngine(base, { pool, schema: name as string }), /schema must match/, `schema ${JSON.stringify(name)}`);
    if (name !== 'a'.repeat(64)) assert.throws(() => identifier(name, 'x', 63), /must match/);
  }
  for (const name of [...hostile, 'a'.repeat(41)]) {
    assert.throws(() => new PostgresEngine(base, { pool, prefix: name as string }), /table prefix must match/, `prefix ${JSON.stringify(name)}`);
  }
  assert.throws(() => new PostgresEngine(base, { pool: undefined as never }), /pg Pool is required/);
  assert.throws(() => new PostgresEngine(base, { pool, lockTimeoutMs: 1.5 }), /lockTimeoutMs/);
  assert.throws(() => new PostgresEngine(base, { pool, lockTimeoutMs: -1 }), /lockTimeoutMs/);
  assert.throws(() => new PostgresEngine({ ...base, monotonicTime: false } as never, { pool }), /monotonicTime/);
  assert.throws(() => new PostgresEngine({ ...base, store: {} } as never, { pool }), /own store/);
  assert.equal(identifier('a_b1', 'x', 63), '"a_b1"');

  // A schema other than public works, and is used.
  const schemaName = `s_${newPrefix()}x`;
  await admin.query(`CREATE SCHEMA "${schemaName}"`);
  try {
    const engine = new PostgresEngine(base, { pool, schema: schemaName, prefix: 'h_' });
    await engine.migrate();
    assert.equal((await engine.process(approved(0, 'a'))).recorded, true);
    assert.deepEqual(await rows(`SELECT count(*)::text AS n FROM "${schemaName}".h_events`), [{ n: '1' }]);
  } finally {
    await admin.query(`DROP SCHEMA "${schemaName}" CASCADE`);
  }

  // Values are parameters, always: hostile strings appear in no statement's text, and do no harm.
  const nasty = `x'; DROP TABLE "dogwood_events"; -- \u0000 \ud800 "q" $1 \\`;
  const spied = wrapPool(newPool(2));
  const { engine, prefix } = await fresh(base, { pool: spied.pool });
  spied.log.length = 0;
  // The trace syntax cannot spell these strings, so put them into parsed events.
  const hostileEvent = (ev: Event): Event => {
    ev.principal = { type: 'Ops::Agent', id: nasty };
    ev.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: nasty });
    ev.logged.set('requestId', nasty);
    for (const side of [ev.logged, ev.context]) (side.get('input') as { fields: Map<string, unknown> }).fields.set('invoice', nasty);
    return ev;
  };
  assert.equal(verdict(await engine.process(hostileEvent(pay(0, 'a', 1)))), false);
  assert.equal((await engine.process(hostileEvent(approved(0, 'a')))).recorded, true);
  assert.equal(verdict(await engine.process(hostileEvent(pay(0, 'a', 1)))), true);
  await engine.prune();
  assert.ok(spied.log.length >= 15);
  for (const q of spied.log) {
    // (The random table prefix is the one place a long run of digits may legitimately appear.)
    assert.doesNotMatch(q.text.replaceAll(prefix, 'p_'), /DROP|x'|Ops::|inv|\d{6,}/, 'no event content, key or number in SQL text');
    const names = q.text.match(/"[^"]*"/g) ?? [];
    for (const n of names) assert.ok(['"public"', `"${prefix}meta"`, `"${prefix}keys"`, `"${prefix}events"`, `"${prefix}keys_hash_idx"`, '"C"'].includes(n), `unexpected identifier ${n}`);
  }
  const stored = await engine.history(engine.keyOf(hostileEvent(pay(0, 'a', 1))));
  assert.equal(stored.length, 3);
  assert.deepEqual(stored[0]!.event.principal, { type: 'Ops::Agent', id: nasty });
});

test('a store written under one event schema or partition is not reused under another', async () => {
  const { engine, prefix, pool } = await fresh(base);
  assert.equal((await engine.process(approved(0, 'a'))).recorded, true);

  for (const [what, eventSchema] of [['unpinned', unpinned()], ['another horizon', pinned('3h')], ['no horizon', pinned('')]] as const) {
    const other = attach({ ...base, eventSchema }, prefix, {}, { pool });
    const o = await other.process(pay(0, 'a', 1));
    assert.equal(o.recorded, false, what);
    assert.equal(verdict(o), false, what);
    assert.match(o.reason!, /different event schema or partition definition/);
    assert.equal((await other.process(approved(0, 'a'))).recorded, false, what);
    await assert.rejects(other.migrate(), /different event schema or partition definition/);
    await assert.rejects(other.prune(), /different event schema or partition definition/);
  }
  assert.equal(await count(`${prefix}events`), 1, 'the mismatched engines wrote nothing');

  // Different policies over the same event schema are the normal case: a deploy.
  const deploy = attach({ ...base, policies: threshold(1) }, prefix, {}, { pool });
  await deploy.migrate();
  assert.equal(verdict(await deploy.process(pay(0, 'a', 1))), true);

  // An operator can re-bind deliberately. The old engine is then the one refused.
  const rebound = attach({ ...base, eventSchema: pinned('3h') }, prefix, {}, { pool });
  await rebound.migrate({ allowDefinitionChange: true });
  assert.equal((await rebound.process(approved(0, 'a'))).recorded, true);
  assert.match((await engine.process(pay(0, 'a', 1))).reason!, /different event schema/);
  const meta = await rows(`SELECT fingerprint, definition FROM public."${prefix}meta"`);
  assert.equal(meta[0]!['fingerprint'], rebound.store.fingerprint);
  assert.equal(meta[0]!['definition'], rebound.store.definition);
});

test('events are stamped by the database; the client timestamp is ignored and never sent', async () => {
  const spied = wrapPool(newPool(2));
  const { engine, prefix } = await fresh(base, { pool: spied.pool });
  spied.log.length = 0;
  const CLIENT = 1234567;
  const before = await dbNow();
  const first = await engine.process({ ...approved(0, 'a'), ts: CLIENT });
  const second = await engine.process({ ...pay(0, 'a', 1), ts: CLIENT - 999 }); // "earlier" by the client's clock: irrelevant
  const third = await engine.process({ ...pay(0, 'a', 2), ts: Number.NaN }); // not even a number: irrelevant
  const afterwards = await dbNow();
  for (const o of [first, second, third]) {
    assert.equal(o.recorded, true);
    assert.ok(o.ts! >= before && o.ts! <= afterwards, `${o.ts} is the database's time (${before}..${afterwards})`);
  }
  assert.equal(verdict(second), true, 'approved a moment ago by the database clock');
  assert.deepEqual([first.seq, second.seq, third.seq], [1, 2, 3]);
  assert.ok(first.ts! <= second.ts! && second.ts! <= third.ts!);
  const stored = await rows(`SELECT ts::text AS ts, seq::text AS seq FROM public."${prefix}events" ORDER BY seq`);
  assert.deepEqual(stored.map((r) => Number(r['ts'])), [first.ts, second.ts, third.ts]);
  assert.deepEqual((await engine.history(keyA)).map((s) => s.event.ts), [first.ts, second.ts, third.ts]);

  // Nothing derived from the client's clock reached the database, in text or in parameters.
  const stamps = spied.log.filter((q) => /clock_timestamp\(\)/.test(q.text));
  assert.equal(stamps.length, 4, 'the key row is stamped once per event: UPDATE, or for a new key UPDATE then INSERT');
  for (const q of spied.log) {
    assert.doesNotMatch(q.text, /1234567|1233568/);
    for (const v of q.values) assert.doesNotMatch(String(v), /1234567|1233568|NaN/);
  }
  // The stamp statements take no time parameter at all: the key's hash and text, the event's size, and the hash the store-wide gap is looked up by.
  for (const q of stamps) {
    assert.equal(q.values.length, 4);
    assert.match(String(q.values[2]), /^[1-9][0-9]{2,3}$/);
    assert.match(String(q.values[3]), /^-?[0-9]+$/);
  }
});

test('a key\'s clock never runs backwards, and equal stamps keep their order', async () => {
  const { engine, prefix, hooks } = await fresh(base);
  let now = 5000;
  hooks.now = () => now;
  assert.equal((await engine.process(approved(0, 'a'))).ts, 5000);
  now = 4000; // the database clock steps back
  const back = await engine.process(pay(0, 'a', 1));
  assert.equal(back.ts, 5000, 'clamped to the key\'s last stamp');
  assert.equal(back.seq, 2);
  assert.equal(verdict(back), true);
  // Another key has its own clock.
  assert.equal((await engine.process(approved(0, 'b'))).ts, 4000);
  now = 5001;
  assert.equal((await engine.process(pay(0, 'a', 1))).ts, 5001);
  now = 0;
  assert.equal((await engine.process(pay(0, 'a', 1))).ts, 5001);
  const stored = await rows(`SELECT e.ts::text AS ts, e.seq::text AS seq FROM public."${prefix}events" e JOIN public."${prefix}keys" k USING (key_id) WHERE k.key = $1 ORDER BY e.seq`, [keyA]);
  assert.deepEqual(stored, [{ ts: '5000', seq: '1' }, { ts: '5000', seq: '2' }, { ts: '5001', seq: '3' }, { ts: '5001', seq: '4' }]);

  // Many events on one stamp: `previous` and the stored order follow submission order.
  now = 6000;
  const order: string[] = [];
  for (let i = 0; i < 12; i++) {
    const invoice = `i${i}`;
    order.push(invoice);
    await engine.process(i % 2 ? approved(0, 'c', invoice) : paid(0, 'c', 1, invoice));
  }
  const c = await engine.history(engine.keyOf(pay(0, 'c', 1)));
  assert.deepEqual(c.map((s) => (s.event.logged.get('input') as { fields: Map<string, string> }).fields.get('invoice')), order);
  assert.ok(c.every((s) => s.event.ts === 6000));
  assert.deepEqual(c.map((s) => s.seq), order.map((_, i) => i + 1));
  // The test clock refuses anything that is not an integer number of seconds.
  hooks.now = () => 1.5;
  assert.match((await engine.process(pay(0, 'a', 1))).reason!, /timestamp is not an integer/);
});

test('a failure anywhere in the transaction rolls it back: the event is absent and the request denied', async () => {
  // Gaps are reported here, not recorded, so that "nothing changed" can be checked row for row (hardening.pgtest.ts has the gaps).
  const { engine, prefix, hooks } = await fresh({ ...base, onHistoryGap: 'report' });
  assert.equal((await engine.process(approved(0, 'a'))).recorded, true);
  const snapshot = () => rows(`SELECT k.key, k.last_ts::text, k.last_seq::text, k.live::text, (SELECT count(*) FROM public."${prefix}events" e WHERE e.key_id = k.key_id)::text AS n FROM public."${prefix}keys" k ORDER BY k.key`);
  const beforeAll = await snapshot();

  for (const point of ['locked', 'stamped', 'inserted', 'committing'] as const) {
    for (const who of ['a', 'new-key']) {
      let reached = false;
      hooks.at = (p) => { if (p === point) { reached = true; throw new Error(`injected at ${point}`); } };
      const request = await engine.process(pay(0, who, 1));
      assert.ok(reached);
      assert.deepEqual(request, { recorded: false, reason: `injected at ${point}`, decision: { allowed: false, rules: [], errors: [`injected at ${point}`] } }, `${point}, ${who}`);
      const fact = await engine.process(approved(0, who));
      assert.deepEqual(fact, { recorded: false, reason: `injected at ${point}` }, 'a history-only event reports the loss, with no decision');
      assert.deepEqual(await snapshot(), beforeAll, `${point}, ${who}: nothing changed, not the event, not the key's clock or counters`);
    }
  }
  // "inserted" really is after the INSERT: the row exists inside the transaction and is gone after it.
  let seenInside = -1;
  hooks.at = async (p, client) => {
    if (p !== 'inserted') return;
    seenInside = Number((await client.query(`SELECT count(*)::text AS n FROM public."${prefix}events"`)).rows[0]!['n']);
    throw new Error('after insert');
  };
  assert.equal(verdict(await engine.process(pay(0, 'a', 1))), false);
  assert.equal(seenInside, 2);
  assert.equal(await count(`${prefix}events`), 1);

  // The engine works again at once, and the rolled-back sequence number was not consumed.
  delete hooks.at;
  const ok = await engine.process(pay(0, 'a', 1));
  assert.equal(verdict(ok), true);
  assert.equal(ok.seq, 2);

  // A statement that fails on the server aborts the transaction; COMMIT then answers ROLLBACK, which is not a commit.
  hooks.at = async (p, client) => { if (p === 'inserted') await client.query('SELECT 1/0').catch(() => undefined); };
  const aborted = await engine.process(pay(0, 'a', 1));
  assert.equal(verdict(aborted), false);
  assert.equal(aborted.recorded, false);
  assert.match(aborted.reason!, /COMMIT answered ROLLBACK/);
  assert.equal(await count(`${prefix}events`), 2);

  // An event that is not made of values never opens a transaction: it is refused where it is copied.
  delete hooks.at;
  const spied = wrapPool(newPool(1));
  const careful = attach(base, prefix, {}, { pool: spied.pool });
  const junk = pay(0, 'a', 1);
  junk.logged.set('undeclared', 5 as never);
  const refused = await careful.process(junk);
  assert.equal(verdict(refused), false);
  assert.match(refused.reason!, /not a value: a number/);
  assert.equal(spied.log.length, 0);
});

test('a decide step that throws or rejects rolls back too', async () => {
  const { engine, prefix } = await fresh(base);
  const ev = pay(0, 'a', 1);
  const request = (decide: (w: HistoryWindow, e: Event) => never | Promise<never>) => engine.store.record({ key: keyA, event: ev, decide, retention: forever });
  await assert.rejects(request(() => { throw new Error('sync boom'); }), /sync boom/);
  await assert.rejects(request(() => Promise.reject(new Error('async boom'))), /async boom/);
  assert.equal(await count(`${prefix}events`), 0);
  assert.equal(await count(`${prefix}keys`), 0);
});

test('an allow is returned only after a confirmed commit', async () => {
  const inner = newPool(4);
  let mode: 'ok' | 'lost-before' | 'lost-after' | 'no-connection' = 'ok';
  const spied = wrapPool({ connect: () => (mode === 'no-connection' ? Promise.reject(new Error('connection refused')) : inner.connect()) }, (text, _values, run) => {
    if (text !== 'COMMIT' || mode === 'ok') return undefined;
    // The connection dies with COMMIT in flight: before the server saw it, or after it committed.
    if (mode === 'lost-before') return Promise.reject(new Error('socket hang up'));
    return run().then(() => { throw new Error('socket hang up'); });
  });
  const { engine, prefix } = await fresh({ ...base, policies: threshold(100), onHistoryGap: 'report' }, { pool: spied.pool });

  mode = 'lost-before';
  const lost = await engine.process(pay(0, 'a', 1));
  assert.deepEqual(lost, { recorded: false, reason: 'commit outcome unknown: socket hang up', decision: { allowed: false, rules: [], errors: ['commit outcome unknown: socket hang up'] }, commitUnknown: true });
  assert.equal(spied.released.at(-1), true, 'the connection is not reused');
  assert.equal(await count(`${prefix}events`), 0, 'this time it was not committed');

  mode = 'lost-after';
  const unknown = await engine.process(pay(0, 'a', 1));
  assert.equal(verdict(unknown), false, 'the policy would allow it, the database did commit it, and the caller is still told no');
  assert.equal(unknown.recorded, false);
  assert.equal(unknown.commitUnknown, true);
  assert.equal(await count(`${prefix}events`), 1, 'this time it was committed: unknown means unknown');
  assert.equal((await engine.history(keyA))[0]!.decision!.allowed, true, 'the stored decision is what was decided; the caller never got it');
  const fact = await engine.process(approved(0, 'a'));
  assert.deepEqual(fact, { recorded: false, reason: 'commit outcome unknown: socket hang up', commitUnknown: true });

  mode = 'no-connection';
  assert.deepEqual(await engine.process(pay(0, 'a', 1)), { recorded: false, reason: 'connection refused', decision: { allowed: false, rules: [], errors: ['connection refused'] } });
  assert.deepEqual(await engine.process(approved(0, 'a')), { recorded: false, reason: 'connection refused' });

  mode = 'ok';
  const fine = await engine.process(pay(0, 'a', 1));
  assert.equal(verdict(fine), true);
  assert.equal(fine.seq, 3);
  // The store-level error is typed, for callers who use the store directly.
  mode = 'lost-before';
  await assert.rejects(engine.store.record({ key: keyA, event: pay(0, 'a', 1), decide: null, retention: forever }), CommitOutcomeUnknownError);
});

test('retention follows max_horizon: expired events are never visible and are deleted', async () => {
  const { engine, prefix, hooks } = await fresh(base); // max_horizon = 2h
  let now = 100_000;
  hooks.now = () => now;
  const seen: number[][] = [];
  const retention: Retention = { maxHorizon: 7200, historyLimit: 100_000, monotonicTime: true };
  const put = async (who = 'a') => {
    const key = engine.keyOf(pay(0, who, 1));
    return engine.store.record({ key, event: pay(0, who, 1), decide: (w) => { seen.push(w.events.slice(w.start).map((e) => e.ts)); return { allowed: true, rules: [], errors: [] }; }, retention });
  };
  const stored = async (who = 'a') => (await engine.history(engine.keyOf(pay(0, who, 1)))).map((s) => s.event.ts);
  const live = async (who = 'a') => Number((await rows(`SELECT live::text FROM public."${prefix}keys" WHERE key = $1`, [engine.keyOf(pay(0, who, 1))]))[0]!['live']);

  await put(); now = 100_100; await put(); now = 107_200; await put();
  assert.deepEqual(seen.at(-1), [100_000, 100_100, 107_200], 'exactly on the horizon is still visible');
  assert.deepEqual(await stored(), [100_000, 100_100, 107_200]);
  now = 107_201; await put();
  assert.deepEqual(seen.at(-1), [100_100, 107_200, 107_201], 'one second past it is not');
  assert.deepEqual(await stored(), [100_100, 107_200, 107_201], 'and it was deleted by the write');
  assert.equal(await live(), 3);
  now = 200_000; await put();
  assert.deepEqual(seen.at(-1), [200_000]);
  assert.deepEqual(await stored(), [200_000]);
  assert.equal(await live(), 1);

  // The verdicts agree: an approval counts for an hour, and is gone after two.
  now = 300_000;
  await engine.process(approved(0, 'b'));
  now = 303_600;
  assert.equal(verdict(await engine.process(pay(0, 'b', 1))), true);
  now = 307_201;
  assert.equal(verdict(await engine.process(pay(0, 'b', 1, 'inv2'))), false);
  assert.deepEqual(await stored('b'), [303_600, 307_201]);

  // Visibility does not depend on deletion: an expired row that is still in the table is not shown.
  now = 400_000;
  await put('c'); now = 400_001; await put('c'); now = 400_002; await put('c');
  await admin.query(`UPDATE public."${prefix}events" e SET ts = 1 FROM public."${prefix}keys" k WHERE k.key_id = e.key_id AND k.key = $1 AND e.seq = 2`, [engine.keyOf(pay(0, 'c', 1))]);
  // A row changed by hand is the one thing a cached window cannot notice: whoever does it gives the store a new epoch (docs/incremental.md).
  await engine.invalidateCaches();
  now = 400_003; await put('c');
  assert.deepEqual(seen.at(-1), [400_000, 400_002, 400_003], 'the tampered row sits behind a live one, so it was not deleted, and it is still not visible');
  assert.deepEqual(await stored('c'), [400_000, 1, 400_002, 400_003]);

  // prune(): keys nobody writes to are cleaned by an explicit call, relative to the database clock.
  now = 500_000;
  await put('idle1'); await put('idle1'); await put('idle2');
  now = 503_000;
  await put('recent');
  assert.deepEqual(await engine.prune(), { events: 7, keys: 0, gaps: 0, gapOnlyKeys: 0 }, 'everything a, b and c still held has expired; the idle keys and the recent one have not');
  assert.deepEqual([await stored(), await stored('b'), await stored('c')], [[], [], []]);
  assert.deepEqual([await stored('idle1'), await stored('idle2'), await stored('recent')], [[500_000, 500_000], [500_000], [503_000]]);
  now = 507_201;
  const eventsBefore = await count(`${prefix}events`);
  const pruned = await engine.prune({ batch: 1 });
  assert.deepEqual(pruned, { events: 3, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  assert.equal(await count(`${prefix}events`), eventsBefore - 3);
  assert.deepEqual(await stored('idle1'), []);
  assert.deepEqual(await stored('idle2'), []);
  assert.deepEqual(await stored('recent'), [503_000], 'an event inside the horizon survives');
  assert.equal(await live('idle1'), 0);
  assert.deepEqual(await engine.prune(), { events: 0, keys: 0, gaps: 0, gapOnlyKeys: 0 }, 'nothing left to do');

  // A pruned key remembers its clock: if the database clock then steps back, a new event is not stamped before what was pruned.
  now = 500_500;
  const again = await put('idle1');
  assert.equal(again.recorded && again.ts, 507_201);
  assert.deepEqual(seen.at(-1), [507_201]);

  // dropEmptyKeys removes the bookkeeping rows of keys with nothing left, and only those.
  now = 600_000;
  const keysBefore = await count(`${prefix}keys`);
  const dropped = await engine.prune({ dropEmptyKeys: true, batch: 3 });
  assert.equal(dropped.keys, keysBefore, 'every key had expired');
  assert.equal(await count(`${prefix}keys`), 0);
  assert.equal(await count(`${prefix}events`), 0);
  const reborn = await put('idle1');
  assert.deepEqual(reborn.recorded && [reborn.ts, reborn.seq], [600_000, 1]);
  assert.deepEqual(await engine.prune({ dropEmptyKeys: true }), { events: 0, keys: 0, gaps: 0, gapOnlyKeys: 0 }, 'a key with a live event is kept');
});

test('without max_horizon nothing is deleted, and a full key refuses instead of forgetting', async () => {
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(100), eventSchema: pinned(''), historyLimit: 3, onHistoryGap: 'report' });
  let now = 1000;
  hooks.now = () => now;
  for (let i = 0; i < 3; i++) { now += 10_000_000; assert.equal(verdict(await engine.process(pay(0, 'a', 1))), true); }
  assert.deepEqual(await engine.prune({ dropEmptyKeys: true }), { events: 0, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  assert.equal(await count(`${prefix}events`), 3, 'ten million seconds apart and all still there');

  const full = await engine.process(pay(0, 'a', 1));
  assert.deepEqual(full, { recorded: false, reason: 'history is full', decision: { allowed: false, rules: [], errors: ['history is full'] } });
  assert.deepEqual(await engine.process(approved(0, 'a')), { recorded: false, reason: 'history is full' });
  assert.equal(await count(`${prefix}events`), 3, 'nothing was forgotten to make room');
  assert.deepEqual(await rows(`SELECT last_seq::text, live::text, last_ts::text FROM public."${prefix}keys"`), [{ last_seq: '3', live: '3', last_ts: String(1000 + 30_000_000) }], 'a refusal changes nothing');
  // The limit is per key in Postgres: another key is not affected.
  assert.equal(verdict(await engine.process(pay(0, 'b', 1))), true);
  // The counter is a shortcut, not the authority: if it is wrong, the window itself still stops at the limit.
  await admin.query(`UPDATE public."${prefix}keys" SET live = 0 WHERE key = $1`, [keyA]);
  const spied = wrapPool(newPool(1));
  const second = attach({ ...base, policies: threshold(100), eventSchema: pinned(''), historyLimit: 3 }, prefix, { now: () => now }, { pool: spied.pool });
  assert.equal((await second.process(pay(0, 'a', 1))).reason, 'history is full');
  assert.deepEqual(spied.log.find((q) => /LIMIT/.test(q.text))!.values.at(-2), '3', 'and no more than the limit is ever read');
  assert.equal(await count(`${prefix}events`), 4);

  // With a horizon, room appears when events expire.
  const h = await fresh({ ...base, policies: threshold(100), historyLimit: 2 });
  let t = 1000;
  h.hooks.now = () => t;
  assert.equal((await h.engine.process(pay(0, 'a', 1))).recorded, true);
  assert.equal((await h.engine.process(pay(0, 'a', 1))).recorded, true);
  assert.equal((await h.engine.process(pay(0, 'a', 1))).reason, 'history is full');
  t = 1000 + 7201;
  const roomy = await h.engine.process(pay(0, 'a', 1));
  assert.equal(roomy.recorded, true);
  assert.equal(await count(`${h.prefix}events`), 1);
});

test('two engines on two pools share one history and agree with the in-memory engine', async () => {
  const one = await fresh(base);
  const two = attach(base, one.prefix, one.hooks);
  assert.equal(verdict(await one.engine.process(pay(0, 'a', 1))), false);
  assert.equal((await two.process(approved(0, 'a'))).recorded, true, 'the approval goes to one replica');
  assert.equal(verdict(await one.engine.process(pay(0, 'a', 1))), true, 'and the payment is allowed by the other');
  assert.equal(verdict(await two.process(pay(0, 'b', 1))), false, 'another key is another history');

  // A long random trace, each event sent to a replica picked at random, with the trace's own clock:
  // every outcome is the in-memory engine's outcome.
  for (const [name, options] of [['pinned', base], ['unpinned', { ...base, eventSchema: unpinned() }]] as const) {
    const a = await fresh(options);
    const engines = [a.engine, attach(options, a.prefix, a.hooks), attach(options, a.prefix, a.hooks, { queueLocally: false })];
    const memory = new Engine(options);
    const r = rng(21);
    let ts = 0, decisions = 0, allowed = 0;
    const trace = randomTrace(rng(20), 400).map((ev) => ({ ...ev, ts: (ts = Math.max(ts, ev.ts)) }));
    for (const [i, ev] of trace.entries()) {
      const want = memory.process(ev);
      a.hooks.now = () => ev.ts;
      const got = await r.pick(engines).process(ev);
      assert.equal(got.recorded, want.recorded, `${name}, event ${i}`);
      assert.deepEqual(got.decision, want.decision, `${name}, event ${i}`);
      if (got.recorded) assert.equal(got.ts, ev.ts);
      if (got.decision) { decisions++; if (got.decision.allowed) allowed++; }
    }
    assert.ok(decisions > 150 && allowed > 20 && allowed < decisions - 20, `${name}: ${allowed} of ${decisions} allowed`);
  }
});

test('a restarted engine sees prior history without any replay', async () => {
  const first = await fresh(base);
  assert.equal((await first.engine.process(approved(0, 'a'))).recorded, true);
  assert.equal(verdict(await first.engine.process(pay(0, 'a', 600))), true);
  await first.pool.end(); // the process is gone

  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const restarted = new PostgresEngine(base, { ...cacheSwitch, pool, prefix: first.prefix });
    // No migrate, no replay: the first request already sees the approval and the earlier payment.
    const again = await restarted.process(pay(0, 'a', 600, 'inv1'));
    assert.equal(verdict(again), false, 'the earlier 600 is in history: 1200 in the hour is over the cap');
    assert.deepEqual(again.decision!.rules, [1, 2]);
    assert.equal(again.seq, 3);
    const history = await restarted.history(keyA);
    assert.deepEqual(history.map((s) => [s.seq, s.event.kind, s.decision?.allowed ?? null]), [[1, 'response', null], [2, 'request', true], [3, 'request', false]]);
  } finally { await pool.end(); }
});

test('colliding key hashes share a lock and nothing else', async () => {
  const { engine, prefix, hooks } = await fresh(base);
  hooks.hash = () => 42n;
  const memory = new Engine(base);
  const r = rng(31);
  let ts = 0;
  for (const [i, ev] of randomTrace(r, 300, ['a', 'b', 'c', 'd']).map((e) => ({ ...e, ts: (ts = Math.max(ts, e.ts)) })).entries()) {
    hooks.now = () => ev.ts;
    const want = memory.process(ev), got = await engine.process(ev);
    assert.equal(got.recorded, want.recorded, `event ${i}`);
    assert.deepEqual(got.decision, want.decision, `event ${i}`);
  }
  const keys = await rows(`SELECT key, key_hash::text AS h FROM public."${prefix}keys" ORDER BY key`);
  assert.equal(keys.length, 4, 'four keys, four histories');
  assert.ok(keys.every((k) => k['h'] === '42'), 'one hash');
  // Each stored history holds only its own key's events.
  for (const who of ['a', 'b', 'c', 'd']) {
    const history = await engine.history(engine.keyOf(pay(0, who, 1)));
    assert.ok(history.length > 0);
    assert.ok(history.every((s) => s.event.principal!.id === who));
  }
});

test('different keys do not wait for each other; the same key does, up to the lock timeout', async () => {
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(100) });
  const impatient = attach({ ...base, policies: threshold(100) }, prefix, {}, { lockTimeoutMs: 150 });
  const patient = attach({ ...base, policies: threshold(100) }, prefix, {});
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let isolation = '';
  hooks.at = async (p, client) => {
    if (p !== 'inserted') return;
    isolation = String((await client.query('SHOW transaction_isolation')).rows[0]!['transaction_isolation']);
    await gate;
  };
  const held = engine.process(pay(0, 'a', 1)); // holds key a inside its transaction
  await sleep(100);

  const other = await patient.process(pay(0, 'b', 1));
  assert.equal(verdict(other), true, 'key b is decided while key a is held');

  const started = performance.now();
  const timedOut = await impatient.process(pay(0, 'a', 1));
  assert.equal(verdict(timedOut), false);
  assert.equal(timedOut.recorded, false);
  assert.match(timedOut.reason!, /lock timeout/);
  assert.ok(performance.now() - started < 5000);

  let waited = false;
  const waiting = patient.process(pay(0, 'a', 1)).then((o) => { waited = true; return o; });
  await sleep(300);
  assert.equal(waited, false, 'the same key waits');
  release();
  const [first, second] = await Promise.all([held, waiting]);
  assert.deepEqual([first.seq, second.seq], [1, 2]);
  assert.equal(isolation, 'read committed');
});

test('lockTimeoutMs also bounds the wait in this process\'s own queue for the key', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(100) }, { lockTimeoutMs: 150 });
  let first = true;
  hooks.at = async (p) => { if (p === 'inserted' && first) { first = false; await gate; } };
  const held = engine.process(pay(0, 'a', 1));
  await sleep(50);
  const started = performance.now();
  const shed = await engine.process(pay(0, 'a', 1));
  assert.deepEqual(shed, { recorded: false, reason: 'gave up after waiting 150 ms for earlier calls on the same key', decision: { allowed: false, rules: [], errors: ['gave up after waiting 150 ms for earlier calls on the same key'] } });
  assert.ok(performance.now() - started < 3000);
  assert.equal(verdict(await engine.process(pay(0, 'b', 1))), true, 'another key is not held up');
  release();
  assert.equal(verdict(await held), true);
  assert.equal(await count(`${prefix}events`), 2, 'the call that gave up recorded nothing');
  assert.equal((await engine.process(pay(0, 'a', 1))).seq, 2);
});

test('the transaction is READ COMMITTED whatever the connection defaults to', async () => {
  // A pool whose sessions default to SERIALIZABLE: with that level a waiter's snapshot would predate the lock.
  const strict = new pg.Pool({ connectionString: url, max: 8, options: '-c default_transaction_isolation=serializable' });
  try {
    assert.equal((await strict.query('SHOW transaction_isolation')).rows[0].transaction_isolation, 'serializable');
    const { engine } = await fresh({ ...base, policies: threshold(3) }, { pool: strict, queueLocally: false });
    for (let round = 0; round < 20; round++) {
      const outcomes = await Promise.all(Array.from({ length: 8 }, () => engine.process(pay(0, `k${round}`, 1))));
      assert.deepEqual(outcomes.map((o) => o.reason), Array(8).fill(undefined), 'no serialization failures');
      assert.deepEqual(outcomes.filter((o) => verdict(o)).map((o) => o.seq).sort(), [1, 2, 3]);
    }
  } finally { await strict.end(); }
});

test('every value type and every entity round-trips through the database exactly', async () => {
  const { engine } = await fresh(base);
  const r = rng(41);
  const events = Array.from({ length: 250 }, () => randomEvent(r));
  for (const [i, ev] of events.entries()) {
    const done = await engine.store.record({ key: `k${i % 3}`, event: ev, decide: null, retention: forever });
    assert.equal(done.recorded, true);
  }
  for (const k of [0, 1, 2]) {
    const back = await engine.store.read(`k${k}`);
    const sent = events.filter((_, i) => i % 3 === k);
    assert.equal(back.length, sent.length);
    back.forEach((s, i) => {
      assert.deepStrictEqual({ ...plainEvent(s.event), ts: 0 }, { ...sent[i]!, ts: 0 });
      assert.deepStrictEqual([...s.event.logged.keys()], [...sent[i]!.logged.keys()]);
      assert.equal(s.decision, null);
    });
  }
  // And the window a later decision is given holds those same events.
  let window: Event[] = [];
  await engine.store.record({ key: 'k0', event: events[0]!, decide: (w) => { window = w.events.slice(w.start); return { allowed: false, rules: [7], errors: ['e'] }; }, retention: forever });
  const sent = [...events.filter((_, i) => i % 3 === 0), events[0]!];
  assert.equal(window.length, sent.length);
  window.forEach((ev, i) => assert.deepStrictEqual({ ...plainEvent(ev), ts: 0 }, { ...sent[i]!, ts: 0 }));
  assert.deepEqual((await engine.store.read('k0')).at(-1)!.decision, { allowed: false, rules: [7], errors: ['e'] }, 'the decision is stored with the event');
  // Keys must be the engine's canonical ones.
  await assert.rejects(engine.store.record({ key: 'naïve', event: events[0]!, decide: null, retention: forever }), /printable ASCII/);
});

test('history-only events, denied requests and non-conforming events', async () => {
  const { engine, prefix } = await fresh(base);
  const denied = await engine.process(pay(0, 'a', 1));
  assert.equal(verdict(denied), false);
  assert.equal(denied.recorded, true, 'a denied request is an attempt, and attempts are history');
  const bad = approved(0, 'a');
  bad.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'b' });
  assert.deepEqual(await engine.process(bad), { recorded: false, reason: 'field callerPrincipal does not match the request' });
  // An event of an unknown kind is denied, and may have been a fact: it leaves a gap on its own key (G-46).
  const unknown = await engine.process({ ...pay(0, 'z', 1), kind: 'mystery' });
  assert.deepEqual([verdict(unknown), unknown.recorded, unknown.gap!.key], [false, false, engine.keyOf(pay(0, 'z', 1))]);
  assert.equal(verdict(await engine.process({ ...pay(0, 'a', 1), action: 'Nope' })), false);
  assert.equal(await count(`${prefix}events`), 1);
  const ok = await engine.process(approve(0, 'a'));
  assert.deepEqual(Object.keys(ok).sort(), ['decision', 'recorded', 'seq', 'ts']);
  const fact = await engine.process(approved(0, 'a'));
  assert.deepEqual(Object.keys(fact).sort(), ['recorded', 'seq', 'ts']);
  assert.throws(() => engine.keyOf(bad), /does not match the request/);
  // An evaluation error is a deny that is still recorded, as in memory.
  const tiny = attach({ ...base, stepBudget: 1 }, prefix);
  const over = await tiny.process(pay(0, 'a', 1));
  assert.equal(over.recorded, true);
  assert.match(over.decision!.errors[0]!, /budget/);
  assert.match((await engine.history(keyA)).at(-1)!.decision!.errors[0]!, /budget/);
});

test('the pg driver\'s own types fit the structural pool interface', async () => {
  // Nothing here is type-checked by `npm run typecheck` (tests are not compiled), so check behaviour: a real pg.Pool, untouched.
  const pool = newPool(1);
  const store = new PostgresStore({ pool, prefix: newPrefix(), definition: 'test' });
  unsafeSetTestHooks(store, {});
  await store.migrate();
  const done = await store.record({ key: '[]', event: pay(0, 'a', 1), decide: null, retention: forever });
  assert.equal(done.recorded, true);
  const client: PgClient = await pool.connect();
  client.release();
});
