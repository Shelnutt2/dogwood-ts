/**
 * Regression tests for the store findings of the security review
 * (docs/security-review.md), and for history gaps in the Postgres store.
 * Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh start).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { Engine, MemoryStore, estimateBytes, long, type Event, type HistoryGap, type Outcome, type Value } from '../../src/index.ts';
import { MAX_KEY_LENGTH, encodeEvent, type ClockSkew, type PostgresOutcome } from '../../src/postgres.ts';
import { ATTRIBUTED, UNATTRIBUTED, ran } from '../lost-events.ts';
import { approved, base, pay, pinned, rng, schema, threshold, unpinned } from '../store-fixtures.ts';
import { attach, cleanup, fresh, newPool, sleep, wrapPool } from './helpers.ts';

after(cleanup);

const admin = newPool(2);
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows as Record<string, string | null>[];
const count = async (table: string) => Number((await rows(`SELECT count(*)::text AS n FROM public."${table}"`))[0]!['n']);
const keyOf = (who: string) => `[{"entity":["Ops::Agent","${who}"]}]`;
const ALLOW = { allowed: true, rules: [0], errors: [] };
const options = { ...base, policies: threshold(100) };
/** A response that does not conform (its requestId is a Long), but names its agent correctly. */
const malformed = (who: string): Event => {
  const ev = approved(0, who);
  ev.logged.set('requestId', long(7n));
  return ev;
};

// ---------------------------------------------------------------- G-02

test('G-02: the event is copied when process is called; what the caller does to its object afterwards reaches nothing', async () => {
  // At most one payment of "inv1" in the hour is what makes the stored content matter.
  const { engine, prefix, hooks } = await fresh(options);
  // Hold the key, so the call below is still waiting in the local queue when the caller mutates its event.
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  let first = true;
  hooks.at = async (p) => { if (p === 'locked' && first) { first = false; await held; } };
  const blocker = engine.process(pay(0, 'a', 1, 'blocker'));
  const ev = pay(0, 'a', 1, 'inv1');
  const before = encodeEvent(ev);
  const pending = engine.process(ev);
  // The reviewer's sequence: admitted as alice's small payment, then rewritten before the store reads it.
  ev.kind = 'response';
  (ev.logged.get('input') as Extract<Value, { k: 'record' }>).fields.set('amount', long(1_000_000n));
  (ev.context.get('input') as Extract<Value, { k: 'record' }>).fields.set('amount', long(1_000_000n));
  ev.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'mallory' });
  ev.principal = { type: 'Ops::Agent', id: 'mallory' };
  ev.logged.set('garbage', { k: 'long', v: 'not a bigint' } as unknown as Value);
  open();
  await blocker;
  const o = await pending;
  assert.deepEqual([o.recorded, o.decision], [true, ALLOW]);
  const stored = await rows(`SELECT e.event, e.decision, k.key FROM public."${prefix}events" e JOIN public."${prefix}keys" k USING (key_id) ORDER BY e.seq`);
  assert.equal(stored.length, 2);
  assert.equal(stored[1]!['event'], before, 'what was stored is what was admitted');
  assert.equal(stored[1]!['key'], keyOf('a'), 'under the key it was admitted for');
  assert.equal((await engine.history(keyOf('mallory'))).length, 0);
  // Nothing that is not an event gets into the history, and the promise does not reject. (The last one may have been a fact of a: a gap.)
  const spied = wrapPool(newPool(1));
  const watched = attach(options, prefix, {}, { pool: spied.pool });
  for (const bad of [null, undefined, 7, [], { ...pay(0, 'a', 1), logged: {} }, Object.defineProperty(pay(0, 'a', 1), 'kind', { get: () => 'request' })]) {
    const refused = await watched.process(bad as Event);
    assert.deepEqual([refused.recorded, refused.decision?.allowed ?? false, typeof refused.reason], [false, false, 'string']);
  }
  assert.ok(spied.log.every((q) => !/INSERT INTO .*events/.test(q.text)));
});

// ---------------------------------------------------------------- G-06

test('G-06: a stored allow is replayed only under the same policies, while it is fresh, and on a key without a gap', async () => {
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(1) });
  let now = 1000;
  hooks.now = () => now;
  const first = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'req-1' });
  assert.deepEqual(first, { recorded: true, ts: 1000, seq: 1, decision: ALLOW });
  const replay = (e = engine) => e.process(pay(0, 'a', 1), { idempotencyKey: 'req-1' });
  // Fresh, same engine: the stored allow, exactly.
  now = 1300;
  assert.deepEqual(await replay(), { ...first, replayed: true });
  const stale = (o: PostgresOutcome, why: RegExp) => {
    assert.deepEqual([o.recorded, o.replayed, o.ts, o.seq, o.decision!.allowed, o.decision!.rules, o.decision!.code], [true, true, 1000, 1, false, [], 'stale-replay']);
    assert.match(o.decision!.errors[0]!, why);
  };
  // One second past the default of 300: the event is still reported as recorded, the allow is not repeated.
  now = 1301;
  stale(await replay(), /that was 301 seconds ago, more than maxReplayAgeSeconds \(300\)/);
  // The bound is an option, and it is measured on the database clock, which a replay stamped "in the future" fails.
  const patient = attach({ ...base, policies: threshold(1) }, prefix, { now: () => now }, { maxReplayAgeSeconds: 10_000 });
  assert.deepEqual(await replay(patient), { ...first, replayed: true });
  now = 999;
  stale(await replay(patient), /stamped ahead of the database clock/);
  now = 1100;
  // Another policy set, another schema or another verdict-changing option: not this engine's allow to repeat.
  for (const changed of [{ policies: threshold(2) }, { stepBudget: 5000 }, { onPolicyError: 'skip' as const }, { onHistoryGap: 'report' as const }, { schema: `${schema}\n` }]) {
    stale(await replay(attach({ ...base, policies: threshold(1), ...changed }, prefix, { now: () => now })), /decided under different policies, schemas or engine options/);
  }
  // The same policies in another process: still a replay.
  assert.deepEqual(await replay(attach({ ...base, policies: threshold(1) }, prefix, { now: () => now })), { ...first, replayed: true });
  // A deny is always safe to repeat, whatever its age and whoever asks.
  const denied = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'req-2' });
  assert.equal(denied.decision!.allowed, false);
  now = 5000;
  assert.deepEqual(await attach({ ...base, policies: threshold(2) }, prefix, { now: () => now }).process(pay(0, 'a', 1), { idempotencyKey: 'req-2' }), { ...denied, replayed: true });
  // A history-only event replays as recorded, at any age.
  const fact = await engine.process(approved(0, 'a'), { idempotencyKey: 'fact-1' });
  now = 6000;
  assert.deepEqual(await engine.process(approved(0, 'a'), { idempotencyKey: 'fact-1' }), { ...fact, replayed: true });
  // A gap on the key since: the stored allow is not repeated.
  const recent = await engine.process(pay(0, 'b', 1), { idempotencyKey: 'req-b' });
  assert.deepEqual(recent.decision, ALLOW);
  assert.equal((await engine.process(malformed('b'))).gap!.key, keyOf('b'));
  stale(await engine.process(pay(0, 'b', 1), { idempotencyKey: 'req-b' }).then((o) => ({ ...o, ts: 1000, seq: 1 })), /the history of this partition key has had a gap since/);
  assert.equal(await count(`${prefix}events`), 4, 'no replay wrote or decided anything');
  assert.deepEqual((await rows(`SELECT DISTINCT policy FROM public."${prefix}events" WHERE decision IS NOT NULL`)).length, 1);
});

// ---------------------------------------------------------------- G-08

test('G-08: an event and a key\'s window are bounded in bytes, and the bound on what a decision loads is enforced in the database', async () => {
  // Sizes are the engine's estimate of the heap an event holds, as in the in-memory store: not the length of the stored text.
  const size = estimateBytes(pay(0, 'a', 1));
  assert.notEqual(size, encodeEvent(pay(0, 'a', 1)).length);
  const { engine, prefix, hooks } = await fresh({ ...options, maxEventBytes: size + 2000, maxWindowBytes: 10 * size + 5, onHistoryGap: 'report' });
  let now = 1000;
  hooks.now = () => now;
  const big = await engine.process(pay(0, 'a', 1, 'x'.repeat(2000)));
  assert.deepEqual([big.recorded, big.decision!.allowed], [false, false]);
  assert.equal(big.reason, `the event is larger than maxEventBytes (about ${estimateBytes(pay(0, 'a', 1, 'x'.repeat(2000)))} bytes; the limit is ${size + 2000})`);
  for (let i = 0; i < 10; i++) assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await rows(`SELECT live::text, bytes::text FROM public."${prefix}keys"`), [{ live: '10', bytes: String(10 * size) }]);
  const full = await engine.process(pay(0, 'a', 1));
  assert.deepEqual([full.recorded, full.decision!.allowed], [false, false]);
  assert.match(full.reason!, /history is full: the key's events would take more than maxWindowBytes/);
  assert.deepEqual(await rows(`SELECT live::text, bytes::text FROM public."${prefix}keys"`), [{ live: '10', bytes: String(10 * size) }], 'a refusal changes nothing');
  // Another key has its own room; and what expires gives its bytes back.
  assert.deepEqual((await engine.process(pay(0, 'b', 1))).decision, ALLOW);
  now += 7201;
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await rows(`SELECT live::text, bytes::text FROM public."${prefix}keys" WHERE key = $1`, [keyOf('a')]), [{ live: '1', bytes: String(size) }]);
  assert.deepEqual(await engine.prune(), { events: 1, keys: 0, gaps: 0, gapOnlyKeys: 0 }, 'the one event of b, which nobody wrote to since');
  now += 7201;
  assert.deepEqual(await engine.prune(), { events: 1, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  assert.deepEqual(await rows(`SELECT live::text, bytes::text FROM public."${prefix}keys" ORDER BY key`), [{ live: '0', bytes: '0' }, { live: '0', bytes: '0' }]);

  // The counter is a shortcut, not the authority. With it wrong, the window query itself stops at the bound:
  // the rows past it never leave the database.
  for (let i = 0; i < 10; i++) await engine.process(pay(0, 'c', 1));
  await admin.query(`UPDATE public."${prefix}keys" SET bytes = 0, live = 0 WHERE key = $1`, [keyOf('c')]);
  const returned: number[] = [];
  const spied = wrapPool(newPool(1), (text, _values, run) => (/OVER \(ORDER BY seq\)/.test(text) ? run().then((r) => { returned.push(r.rows.length, r.rows.filter((x) => x['event'] === null).length); return r; }) : undefined));
  const small = attach({ ...options, maxEventBytes: size + 2000, maxWindowBytes: 4 * size + 5, onHistoryGap: 'report' }, prefix, { now: () => now }, { pool: spied.pool });
  const refused = await small.process(pay(0, 'c', 1));
  assert.deepEqual([refused.recorded, refused.decision!.allowed], [false, false]);
  assert.match(refused.reason!, /history is full: the key's events take more than maxWindowBytes/);
  assert.deepEqual(returned, [4, 1], 'three events that fit, and one row without its event to say there is more: 10 were there');
  assert.equal(await count(`${prefix}events`), 10);
});

// ---------------------------------------------------------------- G-12

test('G-12: calls waiting for a key in this process are bounded', async () => {
  const { engine, hooks } = await fresh({ ...options, maxPendingPerKey: 2, maxPending: 3 });
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  hooks.at = async (p) => { if (p === 'locked') await held; };
  const waiting = [engine.process(pay(0, 'a', 1)), engine.process(pay(0, 'a', 1))];
  const third = await engine.process(pay(0, 'a', 1));
  assert.deepEqual(third, { recorded: false, reason: 'too many calls are waiting on this key (the limit is 2)', decision: { allowed: false, rules: [], errors: ['too many calls are waiting on this key (the limit is 2)'], code: 'queue-full' } });
  const other = engine.process(pay(0, 'b', 1));
  assert.match((await engine.process(pay(0, 'c', 1))).reason!, /the limit is 3 over all keys/);
  open();
  for (const o of await Promise.all([...waiting, other])) assert.deepEqual(o.decision, ALLOW);
});

// ---------------------------------------------------------------- G-14

test('G-14: no option, and no test switch, is read through the prototype chain', async () => {
  const spied = wrapPool(newPool(2));
  const { engine, prefix } = await fresh({ ...base, policies: threshold(1) }, { pool: spied.pool });
  const proto = Object.prototype as Record<string, unknown>;
  const polluted: Record<string, unknown> = {
    skipKeyLock: true, now: () => 5, hash: () => 42n, at: () => { throw new Error('inherited hook'); },
    idempotencyKey: 'inherited', queueLocally: false, maxReplayAgeSeconds: 1e12, allowDefinitionChange: true, dropEmptyKeys: true, batch: 1,
    schema: 'nowhere', lockTimeoutMs: 1, onHistoryGap: 'report', historyLimit: 0, store: {}, monotonicTime: false,
  };
  for (const [k, v] of Object.entries(polluted)) proto[k] = v;
  let outcomes: PostgresOutcome[], again: PostgresOutcome, pruned: unknown;
  try {
    spied.log.length = 0;
    // A second engine constructed while the prototype is polluted behaves as the first.
    const second = attach({ policies: threshold(1), schema: base.schema, eventSchema: base.eventSchema! }, prefix, undefined, { pool: spied.pool });
    outcomes = [await engine.process(pay(0, 'a', 1)), await second.process(pay(0, 'a', 1))];
    again = await second.process(pay(0, 'a', 1), {});
    pruned = await second.prune({});
  } finally {
    for (const k of Object.keys(polluted)) delete proto[k];
  }
  assert.deepEqual(outcomes.map((o) => [o.recorded, o.decision?.allowed, o.replayed]), [[true, true, undefined], [true, false, undefined]]);
  assert.deepEqual([again.recorded, again.replayed, again.seq], [true, undefined, 3], 'no inherited idempotency key');
  assert.deepEqual(pruned, { events: 0, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  // The key lock was taken and the database clock used, every time.
  assert.equal(spied.log.filter((q) => /pg_advisory_xact_lock/.test(q.text)).length, 3);
  assert.equal(spied.log.filter((q) => /^\s*UPDATE .*SET last_ts = GREATEST\(last_ts, floor\(extract\(epoch FROM clock_timestamp\(\)\)\)::bigint\)/.test(q.text)).length, 3);
  assert.ok(outcomes.every((o) => o.ts! > 1_600_000_000));
});

// ---------------------------------------------------------------- G-16

test('G-16: what the store is bound to is read with the key\'s lock held, not before the wait for it', async () => {
  const { engine, prefix, hooks } = await fresh(options);
  hooks.hash = () => 4242n;
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  // The lock statement reads nothing else.
  const spied = wrapPool(newPool(2));
  const second = attach(options, prefix, { hash: () => 4242n }, { pool: spied.pool });
  // Another session holds the key and, before letting go, rebinds the store to another definition.
  const holder = await admin.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(4242::bigint)');
    const waiting = second.process(pay(0, 'a', 1));
    for (let i = 0; i < 200 && !spied.log.some((q) => /pg_advisory_xact_lock/.test(q.text)); i++) await sleep(5);
    await sleep(100);
    await holder.query(`UPDATE public."${prefix}meta" SET fingerprint = 'someone-else'`);
    await holder.query('COMMIT');
    const o = await waiting;
    assert.deepEqual([o.recorded, o.decision!.allowed], [false, false]);
    assert.match(o.reason!, /written under a different event schema or partition definition/);
  } finally {
    holder.release();
  }
  const lock = spied.log.find((q) => /pg_advisory_xact_lock/.test(q.text))!;
  assert.equal(lock.text, 'SELECT pg_advisory_xact_lock($1::bigint)');
  assert.equal(await count(`${prefix}events`), 1, 'nothing was written to a store that is no longer this engine\'s');
  // Every other path that takes the lock checks the binding after it, too.
  assert.equal((await second.process(approved(0, 'a'))).recorded, false);
  await assert.rejects(second.acknowledgeGap(keyOf('a')), /different event schema/);
  await assert.rejects(second.prune(), /different event schema/);
  await assert.rejects(second.gaps(), /different event schema/);
  assert.match((await second.process(pay(0, 'a', 1), { idempotencyKey: 'k' })).reason!, /different event schema/);
});

// ---------------------------------------------------------------- G-17

test('G-17: a key stamped while the database clock was ahead keeps its time, and the excursion is signalled', async () => {
  const skews: ClockSkew[] = [];
  // At most one payment request in the hour, by the key's own time.
  const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(1) }, { onClockSkew: (s) => { skews.push(s); throw new Error('ignored'); }, clockSkewToleranceSeconds: 60 });
  let now = 10_000;
  hooks.now = () => now;
  assert.deepEqual(await engine.process(pay(0, 'a', 1)), { recorded: true, ts: 10_000, seq: 1, decision: ALLOW });
  // The database clock jumps a day ahead for one event, and comes back.
  now = 10_000 + 86_400;
  assert.equal((await engine.process(pay(0, 'a', 1))).ts, 96_400);
  assert.deepEqual(skews, []);
  now = 10_030;
  // The key's time does not run backwards: the stamp is the key's clock, the verdict is what that time gives,
  // and the outcome and the callback say how far ahead of the database the key is.
  const frozen = await engine.process(pay(0, 'a', 1));
  assert.deepEqual(frozen, { recorded: true, ts: 96_400, seq: 3, decision: { allowed: false, rules: [], errors: [] }, clockAheadSeconds: 86_370 });
  assert.deepEqual(skews, [{ key: keyOf('a'), aheadSeconds: 86_370, ts: 96_400 }]);
  // Another key is on the database's time. Within the tolerance the outcome still says so, and the callback is not called.
  assert.deepEqual(await engine.process(pay(0, 'b', 1)), { recorded: true, ts: 10_030, seq: 1, decision: ALLOW });
  now = 10_000;
  assert.deepEqual(await engine.process(pay(0, 'b', 1)), { recorded: true, ts: 10_030, seq: 2, decision: { allowed: false, rules: [], errors: [] }, clockAheadSeconds: 30 });
  assert.equal(skews.length, 1);
  // When the database clock has caught up, the key moves again and the signal stops.
  now = 96_401;
  const moving = await engine.process(approved(0, 'a'));
  assert.deepEqual([moving.ts, moving.clockAheadSeconds], [96_401, undefined]);
  assert.equal(await count(`${prefix}events`), 5, 'six recorded; the first expired when the key jumped a day');
});

// ---------------------------------------------------------------- G-04: gaps, in the database

test('G-04: a refused history event opens a gap in the database; every engine on the store denies the key until it clears', async () => {
  const refusals: [string, Outcome][] = [];
  const { engine, prefix, hooks } = await fresh({ ...options, onRefused: (_, reason, outcome) => { refusals.push([reason, outcome]); } });
  let now = 1000;
  hooks.now = () => now;
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await engine.gaps(), []);
  const lost = await engine.process(malformed('a'));
  const gap: HistoryGap = { key: keyOf('a'), cause: 'field requestId has the wrong type', at: 1000, clearsAt: 8201, count: 1 };
  assert.deepEqual(lost, { recorded: false, reason: 'field requestId has the wrong type', gap });
  assert.deepEqual(refusals, [['field requestId has the wrong type', lost]]);
  assert.deepEqual(await rows(`SELECT gap_at::text, gap_count::text, gap_cause, live::text FROM public."${prefix}keys"`), [{ gap_at: '1000', gap_count: '1', gap_cause: 'field requestId has the wrong type', live: '1' }]);

  // A new engine, on another pool (another process, after a restart), sees the gap and denies, with the code.
  let asked = 0;
  const other = attach(options, prefix, { now: () => now }, { pool: newPool(2) });
  assert.deepEqual(await other.gaps(), [gap]);
  assert.deepEqual(await other.gap(keyOf('a')), gap);
  assert.equal(await other.gap(keyOf('b')), null);
  now = 1500;
  const denied = await other.process(pay(0, 'a', 1));
  assert.deepEqual([denied.recorded, denied.seq, denied.decision!.allowed, denied.decision!.rules, denied.decision!.code], [true, 2, false, [], 'history-gap']);
  assert.match(denied.decision!.errors[0]!, /a history event was refused at 1000 \(field requestId has the wrong type\); decisions on the key are denied until the key's clock reaches 8201 or the gap is acknowledged/);
  assert.equal((await other.history(keyOf('a'))).at(-1)!.decision!.code, 'history-gap', 'the denied attempt is history, with its code');
  // Other keys are not affected.
  assert.deepEqual((await other.process(pay(0, 'b', 1))).decision, ALLOW);

  // Each way a history event can be refused in the store leaves the gap, though its own transaction rolled back.
  for (const point of ['locked', 'stamped', 'inserted', 'committing'] as const) {
    const who = `at-${point}`;
    let armed = true;
    hooks.at = (p) => { if (p === point && armed) { armed = false; throw new Error(`injected at ${point}`); } };
    const o = await engine.process(approved(0, who));
    assert.deepEqual([o.recorded, o.reason, o.gap], [false, `injected at ${point}`, { key: keyOf(who), cause: `injected at ${point}`, at: 1500, clearsAt: 8701, count: 1 }]);
    assert.equal((await engine.history(keyOf(who))).length, 0, 'the event is not there');
    assert.equal((await other.process(pay(0, who, 1))).decision!.code, 'history-gap');
  }
  delete hooks.at;
  // A decision event that is refused is already a deny and opens nothing; nor does an event nobody can attribute.
  const before = (await engine.gaps()).length;
  hooks.at = () => { throw new Error('injected'); };
  assert.equal((await engine.process(pay(0, 'c', 1))).gap, undefined);
  delete hooks.at;
  const forged = approved(0, 'mallory');
  forged.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'c' });
  for (const ev of [forged, { ...approved(0, 'c'), logged: new Map() }]) {
    const o = await engine.process(ev);
    assert.deepEqual([o.recorded, o.gap, o.gapError], [false, undefined, undefined]);
  }
  assert.equal((await engine.gaps()).length, before);
  assert.deepEqual((await engine.process(pay(0, 'c', 1))).decision, ALLOW);

  // The edge, by the key's clock: still denied at gap + max_horizon, cleared one second later.
  await engine.process(malformed('a'));
  assert.deepEqual(await engine.gap(keyOf('a')), { key: keyOf('a'), cause: 'field requestId has the wrong type', at: 1500, clearsAt: 8701, count: 2 });
  now = 8700;
  assert.equal((await engine.process(pay(0, 'a', 1))).decision!.code, 'history-gap');
  assert.equal((await other.gaps()).filter((g) => g.key === keyOf('a')).length, 1);
  now = 8701;
  assert.deepEqual(await other.gap(keyOf('a')), null, 'no longer listed, by the clock alone');
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await rows(`SELECT gap_at::text, gap_count::text, gap_cause FROM public."${prefix}keys" WHERE key = $1`, [keyOf('a')]), [{ gap_at: null, gap_count: '0', gap_cause: null }]);
  // Keys nobody writes to are cleared by prune, which never drops a key whose gap is open.
  await engine.process(malformed('idle'));
  assert.deepEqual((await engine.prune({ dropEmptyKeys: true })).keys, 6, 'b, c and the four at-* keys are empty by now and their gaps have passed; the key with an open gap stays');
  assert.equal((await engine.gaps()).filter((g) => g.key === keyOf('idle')).length, 1);
  now = 8701 + 7201;
  assert.equal((await engine.prune({ dropEmptyKeys: true })).keys >= 1, true);
  assert.deepEqual(await engine.gaps(), []);
});

test('G-04: without max_horizon a gap stays until it is acknowledged; \'report\' opens and honours none; no provider is asked', async () => {
  let asked = 0;
  const declarations = { availableProviders: { 'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } };
  const policies = `permit (principal, action == Ops::Action::"Pay", resource) when { Risk::Check(context.input.invoice).ok };\npermit (principal, action == Ops::Action::"Approve", resource);`;
  const guarded = { policies, schema, eventSchema: pinned(''), providers: { declarations, implementations: { 'Risk::Check': async () => { asked++; return { ok: true }; } } } };
  const { engine, prefix, hooks } = await fresh(guarded);
  let now = 1000;
  hooks.now = () => now;
  const gap: HistoryGap = { key: keyOf('a'), cause: 'field requestId has the wrong type', at: 1000, count: 1 };
  assert.deepEqual((await engine.process(malformed('a'))).gap, gap);
  now = 2 ** 40;
  const denied = await engine.process(pay(0, 'a', 1));
  assert.equal(denied.decision!.code, 'history-gap');
  assert.match(denied.decision!.errors[0]!, /denied until the gap is acknowledged \(acknowledgeGap\)$/);
  assert.equal(asked, 0, 'no provider was asked for a decision that a gap denies');
  assert.deepEqual(await engine.prune(), { events: 0, keys: 0, gaps: 1, gapOnlyKeys: 0 });
  // An engine in 'report' mode on the same store decides as if there were no gap, and opens none.
  const reporting = attach({ ...guarded, onHistoryGap: 'report' }, prefix, { now: () => now });
  assert.deepEqual((await reporting.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await reporting.process(malformed('b')), { recorded: false, reason: 'field requestId has the wrong type' });
  assert.equal(await engine.gap(keyOf('b')), null);
  assert.equal(asked, 1);
  // Acknowledging: transactional, returns what was cleared, and is seen by every engine.
  assert.deepEqual(await reporting.acknowledgeGap(keyOf('a')), gap);
  assert.equal(await engine.acknowledgeGap(keyOf('a')), null);
  assert.equal(await engine.acknowledgeGap(keyOf('never seen')), null);
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await engine.gaps(), []);
});

// ---------------------------------------------------------------- G-27: a gap that cannot be written is not lost

/** A pool that can be switched off: while `down`, no connection is to be had. */
function switchable(max = 4) {
  const inner = newPool(max);
  const state = { down: false };
  const pool = { connect: () => (state.down ? Promise.reject(Object.assign(new Error('the database is unreachable'), { code: 'ECONNREFUSED' })) : inner.connect()) };
  return { pool, state };
}
const until = async (what: () => Promise<boolean>, ms = 5000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (await what()) return true;
  return false;
};

test('G-27: a gap that cannot be written stays pending in the engine, which denies the key and writes the gap first in its next transaction', async () => {
  const { pool, state } = switchable();
  const told: string[] = [];
  const { engine, prefix } = await fresh({ ...options, onRefused: (_, reason) => { told.push(reason); } }, { pool });
  const other = attach(options, prefix);
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  state.down = true;
  // The database is unreachable: the response is lost, and so is the write of the gap it leaves. The outcome says so,
  // and says the gap is pending.
  const lost = await engine.process(approved(0, 'a'));
  assert.deepEqual(lost, { recorded: false, reason: 'the database is unreachable', gapError: { key: keyOf('a'), cause: 'the database is unreachable', error: 'the database is unreachable', pending: true } });
  assert.match(told[0]!, /^the database is unreachable; the gap this leaves on partition key \[\{"entity":\["Ops::Agent","a"\]\}\] could NOT be recorded yet \(the database is unreachable\): it is pending in this engine, which denies decisions on its account and keeps trying to record it; no other engine on the store is denying on its account until it is recorded$/);
  assert.deepEqual(engine.pendingGaps(), [{ key: keyOf('a'), cause: 'the database is unreachable', count: 1, error: 'the database is unreachable' }]);
  // While it is pending, this engine denies the key and names the gap; another key is denied for the outage alone.
  const during = await engine.process(pay(0, 'a', 1));
  assert.deepEqual([during.recorded, during.decision!.allowed, during.decision!.code, during.gap, during.gapError], [false, false, 'history-gap', undefined, undefined]);
  assert.equal(during.decision!.errors[0], 'the history of this partition key has a gap that is pending: a history event was refused (the database is unreachable); the gap could not be recorded in the database yet (the database is unreachable), '
    + 'so this engine denies decisions on the key until it is, and this call could not record it either: the database is unreachable');
  const elsewhere = await engine.process(pay(0, 'b', 1));
  assert.deepEqual([elsewhere.decision!.allowed, elsewhere.decision!.code], [false, undefined]);
  // A second lost event on the key is counted with the first.
  assert.equal((await engine.process(approved(0, 'a'))).gapError!.pending, true);
  assert.equal(engine.pendingGaps()[0]!.count, 2);
  // THE RESIDUAL, stated in docs/stores.md: an engine that did not see the event lost does not know of the gap until it is written.
  assert.deepEqual((await other.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await other.gaps(), []);

  // The database is back. The next call this engine gets on the key writes the gap in its own transaction,
  // under the key's lock, before it decides: so it is denied by the gap it wrote, and the gap is committed with it.
  state.down = false;
  const next = await engine.process(pay(0, 'a', 1));
  assert.deepEqual([next.recorded, next.decision!.allowed, next.decision!.code], [true, false, 'history-gap']);
  assert.match(next.decision!.errors[0]!, /^the history of this partition key has a gap: 2 history events were refused, the latest at \d+ \(the database is unreachable\)/);
  assert.deepEqual(engine.pendingGaps(), []);
  const gap = await other.gap(keyOf('a'));
  assert.deepEqual([gap!.key, gap!.cause, gap!.count], [keyOf('a'), 'the database is unreachable', 2]);
  // And now every engine denies.
  assert.equal((await other.process(pay(0, 'a', 1))).decision!.code, 'history-gap');
  assert.deepEqual((await engine.process(pay(0, 'b', 1))).decision, ALLOW);
  assert.deepEqual(await other.acknowledgeGap(keyOf('a')), gap);
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
});

test('G-27: the background retry writes a pending gap without waiting for traffic on the key; acknowledging writes and clears what is pending', async () => {
  const { pool, state } = switchable();
  const { engine, prefix } = await fresh(options, { pool });
  const other = attach(options, prefix);
  state.down = true;
  assert.equal((await engine.process(approved(0, 'a'))).gapError!.pending, true);
  assert.equal((await engine.process(approved(0, 'b'))).gapError!.pending, true);
  assert.deepEqual(engine.pendingGaps().map((g) => [g.key, g.count]), [[keyOf('a'), 1], [keyOf('b'), 1]]);
  state.down = false;
  // Nothing is sent on either key. The gaps arrive by themselves.
  assert.equal(await until(async () => (await other.gaps()).length === 2), true, 'both gaps were written by the retry');
  assert.equal(await until(async () => engine.pendingGaps().length === 0), true);
  assert.deepEqual((await other.gaps()).map((g) => [g.key, g.count]), [[keyOf('a'), 1], [keyOf('b'), 1]]);
  for (const who of ['a', 'b']) assert.equal((await other.process(pay(0, who, 1))).decision!.code, 'history-gap');

  // Acknowledging on the engine that holds a pending gap clears that too: it is written and cleared in one transaction.
  state.down = true;
  assert.equal((await engine.process(approved(0, 'c'))).gapError!.pending, true);
  state.down = false;
  const cleared = await engine.acknowledgeGap(keyOf('c'));
  assert.deepEqual([cleared!.key, cleared!.count], [keyOf('c'), 1]);
  assert.deepEqual(engine.pendingGaps(), []);
  assert.deepEqual((await engine.process(pay(0, 'c', 1))).decision, ALLOW);
});

test('G-27: a response that arrives while its key is busy waits longer for the gap than a decision waits for the key', async () => {
  // The reviewer's case A: lockTimeoutMs = 200, and a decision holds the key for longer than that.
  for (const gapLockTimeoutMs of [undefined, 300]) {
    const { engine, prefix, hooks } = await fresh(options, { lockTimeoutMs: 200, ...(gapLockTimeoutMs === undefined ? {} : { gapLockTimeoutMs }) });
    const other = attach(options, prefix);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let first = true;
    // Held after the key's row was read, as a decision is while it waits for a provider.
    hooks.at = async (p) => { if (p === 'stamped' && first) { first = false; await held; } };
    const busy = engine.process(pay(0, 'a', 1, 'inv1'));
    await sleep(100);
    const response = engine.process(approved(0, 'a'));
    // The slow decision takes 700 ms: longer than `lockTimeoutMs`, shorter than ten times that.
    setTimeout(release, 700);
    const lost = await response;
    assert.deepEqual([lost.recorded, lost.reason], [false, 'gave up after waiting 200 ms for earlier calls on the same key']);
    if (gapLockTimeoutMs === undefined) {
      // The gap waited for the key (up to ten times `lockTimeoutMs`) and is recorded: nothing was ever pending but the write.
      assert.deepEqual([lost.gap!.key, lost.gap!.count, lost.gapError], [keyOf('a'), 1, undefined]);
    } else {
      // With 300 ms for the gap it could not be written either: pending, and said so.
      assert.deepEqual([lost.gap, lost.gapError!.pending, lost.gapError!.key], [undefined, true, keyOf('a')]);
      assert.match(lost.gapError!.error, /lock timeout/);
      assert.equal(engine.pendingGaps().length, 1);
    }
    // The decision that was already being made when the response arrived is not affected: it came first.
    assert.deepEqual((await busy).decision, ALLOW);
    // The next one is denied, by this engine at once and by every engine once the gap is in the database.
    const next = await engine.process(pay(0, 'a', 1, 'inv1'));
    assert.deepEqual([next.recorded, next.decision!.allowed, next.decision!.code], [true, false, 'history-gap']);
    assert.deepEqual(engine.pendingGaps(), []);
    assert.equal((await other.process(pay(0, 'a', 1, 'inv1'))).decision!.code, 'history-gap');
    assert.equal((await other.gap(keyOf('a')))!.count, 1);
  }
});

test('G-27: close() stops the retry, tries once more, and reports the gaps that are still pending', async () => {
  const { pool, state } = switchable();
  const { engine, prefix } = await fresh(options, { pool });
  const other = attach(options, prefix);
  state.down = true;
  await engine.process(approved(0, 'a'));
  await engine.process(approved(0, 'a'));
  await engine.process(approved(0, 'b'));
  // Still unreachable when the engine is closed: the caller is told exactly what is about to be forgotten.
  assert.deepEqual(await engine.close(), [
    { key: keyOf('a'), cause: 'the database is unreachable', count: 2, error: 'the database is unreachable' },
    { key: keyOf('b'), cause: 'the database is unreachable', count: 1, error: 'the database is unreachable' },
  ]);
  // A closed engine records and decides nothing, and starts no retry.
  state.down = false;
  const after = await engine.process(pay(0, 'a', 1));
  assert.deepEqual(after, { recorded: false, reason: 'the engine is closed', decision: { allowed: false, rules: [], errors: ['the engine is closed'] } });
  await sleep(500);
  assert.deepEqual(await other.gaps(), []);
  // Closed while the database can be reached, the last attempt writes them, and nothing is reported.
  const second = attach(options, prefix, {}, { pool });
  state.down = true;
  await second.process(approved(0, 'c'));
  state.down = false;
  assert.deepEqual(await second.close(), []);
  assert.deepEqual((await other.gaps()).map((g) => [g.key, g.count]), [[keyOf('c'), 1]]);
  // An engine with nothing pending closes with nothing to say.
  assert.deepEqual(await other.close(), []);
});

test('G-27, G-32: pending gaps are bounded; the one there is no room for becomes the store-wide gap, which denies every key on every engine', async () => {
  const { pool, state } = switchable();
  const { engine, prefix, hooks } = await fresh(options, { pool, maxPendingGaps: 2 });
  let now = 5000;
  hooks.now = () => now;
  const other = attach(options, prefix, { now: () => now });
  // A key whose clock is ahead of the database clock from here on.
  assert.deepEqual((await engine.process(pay(0, 'ahead', 1))).decision, ALLOW);
  now = 1000;
  state.down = true;
  for (const who of ['a', 'b']) assert.equal((await engine.process(approved(0, who))).gapError!.key, keyOf(who));
  // No room for a third key. The loss is not dropped: it is kept as the pending store-wide gap, and the outcome says so.
  const third = await engine.process(approved(0, 'c'));
  assert.deepEqual(third.gapError, { key: '*', cause: 'the database is unreachable', error: 'the database is unreachable', pending: true });
  await engine.process(approved(0, 'd'));
  assert.deepEqual(engine.pendingGaps().map((g) => [g.key, g.count, g.storeWide]), [[keyOf('a'), 1, undefined], [keyOf('b'), 1, undefined], ['*', 2, true]]);
  const denied = await engine.process(pay(0, 'z', 1));
  assert.equal(denied.decision!.code, 'history-gap');
  assert.match(denied.decision!.errors[0]!, /^the history store has a store-wide gap that is pending, which covers this partition key: 2 history events were refused, the latest \(the database is unreachable\) when this engine had no room to keep another key pending; .* so this engine denies decisions on every key until it is/);

  // The database is back: the next call on any key writes the store-wide gap first, and is denied by it.
  state.down = false;
  const first = await engine.process(pay(0, 'z', 1));
  assert.deepEqual([first.recorded, first.decision!.code], [true, 'history-gap']);
  assert.match(first.decision!.errors[0]!, /^the history store has a store-wide gap, which covers this partition key: 2 history events were refused, the latest at 5000 and the store had no room to record on which key \(the database is unreachable\); decisions on every key it covers are denied until the key's clock reaches 12201 or the gap is acknowledged \(acknowledgeGap\)$/);
  // It is dated at the latest clock of any key, not at the database clock: the lost events may have been that key's.
  const wide = { key: '*', cause: 'the database is unreachable', at: 5000, clearsAt: 12201, count: 2, storeWide: true };
  assert.deepEqual(await other.gap(keyOf('never seen')), wide);
  assert.deepEqual(await other.gap('*'), wide);
  // Every engine on the store denies every key.
  assert.equal((await other.process(pay(0, 'y', 1))).decision!.code, 'history-gap');
  assert.equal(await until(async () => engine.pendingGaps().length === 0), true, 'the two keys that were kept have their own gaps by now');
  assert.deepEqual((await other.gaps()).map((g) => [g.key, g.count]).sort(), [['*', 2], [keyOf('a'), 1], [keyOf('b'), 1]].sort());
  // A replay of an allow made before it is not repeated while it is open.
  // It clears like any gap: when it is acknowledged,
  assert.deepEqual(await other.acknowledgeGap('*'), wide);
  assert.equal(await other.acknowledgeGap('*'), null);
  assert.deepEqual((await other.process(pay(0, 'y', 1))).decision, ALLOW);
  assert.equal((await other.process(pay(0, 'a', 1))).decision!.code, 'history-gap', 'a key with a gap of its own still has it');
  // or when every key's clock is more than the horizon past it: `prune` then removes it and its row.
  state.down = true;
  for (const who of ['e', 'f', 'g']) await engine.process(approved(0, who));
  state.down = false;
  assert.equal(await until(async () => (await other.gap('*')) !== null), true);
  now = 5000 + 7200;
  assert.equal((await other.process(pay(0, 'y', 1))).decision!.code, 'history-gap');
  now = 5000 + 7201;
  assert.deepEqual((await other.process(pay(0, 'y', 1))).decision, ALLOW);
  assert.equal(await other.gap('*'), null);
  await other.prune({ dropEmptyKeys: true });
  assert.deepEqual(await rows(`SELECT key FROM public."${prefix}keys" WHERE key = '*'`), []);
  // The name is not a partition key.
  await assert.rejects(other.store.record({ key: '*', event: pay(0, 'a', 1), retention: { historyLimit: 10, monotonicTime: true }, decide: null }), /'\*' is not a partition key/);
});

// ---------------------------------------------------------------- G-40: one refused event costs at most its own key

test('G-40: a refused event with a very long principal id costs no other key anything, with traffic on the engine and the database healthy', async () => {
  const told: string[] = [];
  const { engine, prefix } = await fresh({ ...options, onRefused: (_, reason) => { told.push(reason); } });
  const other = attach(options, prefix);
  const reason = `the partition key is longer than ${MAX_KEY_LENGTH} characters`;
  assert.deepEqual((await other.process(pay(0, 'bob', 1))).decision, ALLOW);
  let stop = false;
  const traffic = ['p1', 'p2', 'p3', 'p4'].map(async (who) => { while (!stop) await engine.process(pay(0, who, 1)); });
  // The reviewer's event (1,400,000 non-Latin characters, over `maxEventBytes`), and one that is over the key's bound and nothing else.
  const giant = await engine.process(approved(0, '\u4e2d'.repeat(1_400_000)));
  const long = await engine.process(approved(0, 'x'.repeat(MAX_KEY_LENGTH)));
  stop = true;
  await Promise.all(traffic);
  assert.deepEqual([giant.recorded, giant.gap, giant.gapError, giant.storeWideGap], [false, undefined, undefined, undefined]);
  assert.deepEqual(long, { recorded: false, reason });
  assert.equal(told.length, 2);
  assert.deepEqual([await other.gaps(), engine.pendingGaps()], [[], []]);
  assert.deepEqual((await other.process(pay(0, 'bob', 1))).decision, ALLOW);
  // The other half: no request on such a key is decided, so nothing that was lost on it can be missed.
  const denied = await engine.process(pay(0, 'x'.repeat(MAX_KEY_LENGTH), 1));
  assert.deepEqual([denied.recorded, denied.reason, denied.decision!.allowed], [false, reason, false]);
  // The longest key there is has a row, and a gap, like any other.
  const longest = 'x'.repeat(MAX_KEY_LENGTH - keyOf('').length);
  assert.deepEqual((await engine.process(pay(0, longest, 1))).decision, ALLOW);
  assert.equal((await engine.process(malformed(longest))).gap!.key, keyOf(longest));
  assert.equal((await other.process(pay(0, longest, 1))).decision!.code, 'history-gap');
  // Handed to the store directly, a longer key is refused before anything is kept or asked.
  const over = 'k'.repeat(MAX_KEY_LENGTH + 1);
  await assert.rejects(engine.store.openGap(over, 'why', {}), /partition key is longer/);
  await assert.rejects(engine.store.record({ key: over, event: pay(0, 'a', 1), retention: { historyLimit: 10, monotonicTime: true }, decide: null }), /partition key is longer/);
  assert.deepEqual(engine.pendingGaps(), []);
});

test('G-40: the longest keys there are can all be pending: it takes more than maxPendingGaps of them to reach the store-wide gap', async () => {
  const { pool, state } = switchable();
  const { engine } = await fresh(options, { pool, maxPendingGaps: 2500 });
  state.down = true;
  const tail = 'x'.repeat(MAX_KEY_LENGTH - keyOf('').length - 4);
  // 2,500 keys of 4,096 characters: 10 Mi characters, past the bound on text there used to be.
  for (let i = 0; i < 2500; i++) assert.equal((await engine.process(malformed(`${String(i).padStart(4, '0')}${tail}`))).storeWideGap, undefined);
  assert.equal(engine.pendingGaps().length, 2500);
  assert.equal((await engine.process(malformed('one more'))).storeWideGap, true);
});

// ---------------------------------------------------------------- G-46: whose history lacks a refused event

test('G-46: whatever a history event is refused for, it leaves its gap in the database when its principal can be read, and only then', async () => {
  const { engine, prefix } = await fresh(options);
  const other = attach(options, prefix);
  ran.count = 0;
  let i = 0;
  for (const { name, make, reason, clock } of ATTRIBUTED) {
    // The database stamps events: what is wrong with a timestamp alone is not looked at.
    if (clock) continue;
    const who = `w${i++}`;
    const o = await engine.process(make(approved(0, who)) as Event);
    assert.match(o.reason!, reason, name);
    assert.deepEqual([o.recorded, o.decision?.allowed ?? false, o.gap?.key, o.gap?.count, o.gapError], [false, false, keyOf(who), 1, undefined], name);
    assert.equal((await other.process(pay(0, who, 1))).decision!.code, 'history-gap', name);
    if (/kind/.test(name)) continue;
    const asked = await engine.process(make(pay(0, `r${i}`, 1)) as Event);
    assert.deepEqual([asked.recorded, asked.decision!.allowed, asked.gap, asked.gapError], [false, false, undefined, undefined], `a request: ${name}`);
  }
  const before = (await other.gaps()).length;
  assert.equal(before, i);
  for (const { name, make, reason } of UNATTRIBUTED) {
    const o = await engine.process(make(approved(0, 'a')) as Event);
    assert.match(o.reason!, reason, name);
    assert.deepEqual([o.recorded, o.decision?.allowed ?? false, o.gap, o.gapError, o.storeWideGap], [false, false, undefined, undefined, undefined], name);
  }
  assert.equal((await other.gaps()).length, before);
  assert.deepEqual((await other.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.equal(ran.count, 0, 'no accessor was run');
  // A closed engine records nothing. The fact it is handed is lost, and leaves its gap for the other engines.
  await engine.close();
  const late = await engine.process(approved(0, 'late')), unread = await engine.process({ ...approved(0, 'late'), ns: 7 } as unknown as Event);
  for (const [n, o] of [late, unread].entries()) assert.deepEqual([o.recorded, o.reason, o.gap?.key, o.gap?.count], [false, 'the engine is closed', keyOf('late'), n + 1]);
  const asked = await engine.process(pay(0, 'later', 1));
  assert.deepEqual([asked.recorded, asked.decision!.allowed, asked.gap, asked.gapError], [false, false, undefined, undefined]);
  assert.equal((await other.process(pay(0, 'late', 1))).decision!.code, 'history-gap');
});

// ---------------------------------------------------------------- G-39: acknowledging what was seen

test('G-39: a gap that has grown since it was looked at is not acknowledged by whoever says what they saw, in the database or pending', async () => {
  const { pool, state } = switchable();
  const { engine, prefix } = await fresh({ ...options, eventSchema: pinned('') }, { pool, maxPendingGaps: 2 });
  const other = attach({ ...options, eventSchema: pinned('') }, prefix);
  for (const who of ['a', 'b', 'c']) await engine.process(malformed(who));
  const seen = await engine.gaps();
  const find = (gaps: { key: string }[], who: string) => gaps.find((g) => g.key === (who === '*' ? '*' : keyOf(who))) as never;
  await engine.process(malformed('a'));
  assert.equal(await other.acknowledgeGap(keyOf('a'), find(seen, 'a')), null);
  assert.equal((await other.gap(keyOf('a')))!.count, 2);
  assert.equal((await other.acknowledgeGap(keyOf('b'), find(seen, 'b')))!.count, 1);
  assert.equal(await other.acknowledgeGaps({ seen }), 1, 'c; b is gone and a has grown');
  assert.deepEqual((await other.gaps()).map((g) => [g.key, g.count]), [[keyOf('a'), 2]]);
  assert.equal(await other.acknowledgeGaps({ seen: [] }), 0);
  assert.equal(await other.acknowledgeGaps({ seen: await other.gaps(), cause: 'no such cause' }), 0);
  await assert.rejects(other.acknowledgeGap(keyOf('b'), find(seen, 'a')), /is of another partition key/);
  await assert.rejects(other.acknowledgeGaps({ seen: [{}] as never }), /is not a gap/);

  // The outage of G-42: two keys are pending, a third loss goes store-wide, and its outcome names the key.
  state.down = true;
  await engine.process(malformed('d'));
  await engine.process(malformed('e'));
  const u1 = await engine.process(malformed('u1'));
  assert.deepEqual([u1.storeWideGap, u1.gapError!.key, u1.lostKey], [true, '*', keyOf('u1')]);
  const pending = engine.pendingGaps();
  await engine.process(malformed('d'));
  const u2 = await engine.process(malformed('u2'));
  assert.equal(u2.lostKey, keyOf('u2'));
  // While the database cannot be asked nothing is acknowledged, whatever was seen.
  await assert.rejects(engine.acknowledgeGap(keyOf('e'), find(pending, 'e')));
  assert.equal(engine.pendingGaps().length, 3);
  state.down = false;
  // In the same turn, before the background retry can write anything: what has grown stays pending, `*` with its unseen loss included.
  assert.equal(await engine.acknowledgeGaps({ seen: pending }), 1, 'e');
  for (const key of ['*', keyOf('d')]) assert.equal(await engine.acknowledgeGap(key, pending.find((g) => g.key === key)!), null);
  assert.equal(await until(async () => engine.pendingGaps().length === 0), true);
  assert.deepEqual((await other.gaps()).map((g) => [g.key, g.count]).sort(), [['*', 2], [keyOf('a'), 2], [keyOf('d'), 2]].sort());
  assert.equal((await other.process(pay(0, 'u2', 1))).storeWideGap, true);
  // Seen now, all of it.
  assert.equal(await other.acknowledgeGaps({ seen: await other.gaps() }), 3);
  assert.deepEqual((await other.process(pay(0, 'bob', 1))).decision, ALLOW);
});

// ---------------------------------------------------------------- G-42: recovering from many gaps at once

test('G-42: acknowledgeGaps clears every gap in the store in one call, the store-wide one and what is pending included', async () => {
  const { pool, state } = switchable();
  const spied = wrapPool(pool);
  const { engine, prefix } = await fresh({ ...options, eventSchema: pinned('') }, { pool: spied.pool as never, maxPendingGaps: 2 });
  const other = attach({ ...options, eventSchema: pinned('') }, prefix);
  for (const who of ['a', 'b', 'c']) assert.equal((await engine.process(malformed(who))).gap!.count, 1);
  // Two more that cannot be written, and one more than there is room for.
  state.down = true;
  for (const who of ['d', 'e']) assert.equal((await engine.process(approved(0, who))).storeWideGap, undefined);
  assert.deepEqual([(await engine.process(approved(0, 'f'))).storeWideGap, (await engine.process(pay(0, 'z', 1))).storeWideGap], [true, true]);
  state.down = false;
  // Written by the next call, which the store-wide gap denies; every engine on the store then says so.
  const denied = await engine.process(pay(0, 'z', 1));
  assert.deepEqual([denied.recorded, denied.decision!.code, denied.storeWideGap], [true, 'history-gap', true]);
  assert.equal((await other.process(pay(0, 'y', 1))).storeWideGap, true);
  assert.equal((await other.process(pay(0, 'a', 1))).storeWideGap, undefined, 'a key with a gap of its own is denied by that');
  assert.equal(await until(async () => engine.pendingGaps().length === 0), true);
  // Without a horizon nothing ages out. `prune` says what there is: a, b, c, d, e and the store-wide one; a has an event by now.
  assert.deepEqual(await other.prune(), { events: 0, keys: 0, gaps: 6, gapOnlyKeys: 4 });

  // A filter: by what the cause begins with, as text and not as a pattern. One that names nothing is refused.
  for (const bad of [{}, { cause: undefined }, { cause: '' }, null, 'field']) await assert.rejects(engine.acknowledgeGaps(bad as never), /a filter is an object with a string `cause`/);
  assert.equal(await other.acknowledgeGaps({ cause: '%' }), 0);
  assert.equal(await other.acknowledgeGaps({ cause: 'field requestId' }), 3);
  assert.deepEqual((await other.gaps()).map((g) => g.key).sort(), ['*', keyOf('d'), keyOf('e')].sort());
  state.down = true;
  await engine.process(approved(0, 'g'));
  state.down = false;
  spied.log.length = 0;
  assert.equal(await engine.acknowledgeGaps(), 4, 'three in the database and one that was pending');
  assert.equal(spied.log.filter((q) => /UPDATE/.test(q.text)).length, 1);
  assert.deepEqual([await other.gaps(), engine.pendingGaps(), await engine.acknowledgeGaps()], [[], [], 0]);
  for (const who of ['a', 'b', 'd', 'g', 'y', 'new']) assert.deepEqual((await other.process(pay(0, who, 1))).decision, ALLOW);
  // An engine bound to another definition clears nothing here.
  await assert.rejects(attach(options, prefix).acknowledgeGaps(), /different event schema/);
  // If the database cannot be asked, nothing was acknowledged.
  state.down = true;
  await engine.process(approved(0, 'h'));
  await assert.rejects(engine.acknowledgeGaps(), /unreachable/);
  assert.deepEqual(engine.pendingGaps().map((g) => [g.key, g.count]), [[keyOf('h'), 1]]);
});

test('G-42: an event lost while acknowledgeGaps runs, or after its commit, still denies', async () => {
  const { pool, state } = switchable();
  let onAck: (() => Promise<void>) | undefined;
  let clearing = false;
  // Runs `onAck` once the COMMIT of the acknowledging transaction has succeeded, before the engine hears of it.
  const spied = wrapPool(pool, (text, _values, run) => {
    if (/cleared AS/.test(text)) clearing = true;
    if (text !== 'COMMIT' || !clearing) return undefined;
    clearing = false;
    return (async () => { const r = await run(); await onAck?.(); return r; })();
  });
  const { engine, prefix } = await fresh(options, { pool: spied.pool as never });
  const other = attach(options, prefix);
  state.down = true;
  for (const who of ['a', 'a', 'b']) assert.equal((await engine.process(approved(0, who))).gapError!.pending, true);
  state.down = false;
  onAck = async () => {
    // Another loss on a key that is being acknowledged, and one on a new key; neither can be written.
    state.down = true;
    for (const who of ['a', 'c']) assert.equal((await engine.process(approved(0, who))).gapError!.pending, true);
  };
  assert.equal(await engine.acknowledgeGaps(), 2, 'a and b');
  onAck = undefined;
  assert.deepEqual(engine.pendingGaps().map((g) => [g.key, g.count]), [[keyOf('a'), 1], [keyOf('c'), 1]], 'the two that came after, and no other');
  assert.equal((await engine.process(pay(0, 'a', 1))).decision!.code, 'history-gap');
  state.down = false;
  for (const who of ['a', 'c']) assert.equal((await engine.process(pay(0, who, 1))).decision!.code, 'history-gap');
  assert.deepEqual((await engine.process(pay(0, 'b', 1))).decision, ALLOW);
  assert.deepEqual((await other.gaps()).map((g) => [g.key, g.count]), [[keyOf('a'), 1], [keyOf('c'), 1]]);
});

test('G-42: acknowledgeGaps with the background retry in flight: what the retry commits afterwards stands, and no later loss is forgotten', async () => {
  for (const had of [false, true]) {
    const { pool, state } = switchable();
    const { engine, prefix, hooks } = await fresh(options, { pool });
    const other = attach(options, prefix);
    // With a row for the key already there, the acknowledgement passes it over and then waits for its lock; without one it cannot see the retry's row.
    if (had) assert.equal((await engine.process(malformed('a'))).gap!.count, 1);
    state.down = true;
    assert.equal((await engine.process(approved(0, 'a'))).gapError!.pending, true);
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), there = new Promise<void>((r) => { reached = r; });
    let first = true;
    hooks.at = async (p) => { if (p === 'committing' && first) { first = false; reached(); await gate; } };
    state.down = false;
    await there; // the retry has written the gap and not committed
    const ack = engine.acknowledgeGaps();
    if (!had) assert.equal(await ack, 1);
    else await sleep(100);
    // A loss after the acknowledgement was asked for, while the retry still holds the key.
    state.down = true;
    assert.equal((await engine.process(approved(0, 'a'))).gapError!.pending, true);
    state.down = false;
    release();
    await ack;
    assert.equal(await until(async () => engine.pendingGaps().length === 0), true);
    for (const e of [engine, other]) assert.equal((await e.process(pay(0, 'a', 1))).decision!.code, 'history-gap', `with a row before: ${had}`);
    assert.equal(await other.acknowledgeGaps(), 1);
    assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  }
});

test('G-42: a loss kept store-wide that is then filed under its own key takes no other loss off the list with it', async () => {
  for (const acknowledged of [false, true]) {
    const { pool, state } = switchable();
    const { engine, prefix, hooks } = await fresh(options, { pool, maxPendingGaps: 0 });
    const other = attach(options, prefix);
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), there = new Promise<void>((r) => { reached = r; });
    let first = true;
    hooks.at = async (p) => { if (p === 'committing' && first) { first = false; reached(); await gate; } };
    // No room for any key: the loss is kept store-wide while its own gap is written, which is held before its commit.
    const one = engine.process(malformed('a'));
    await there;
    assert.deepEqual(engine.pendingGaps().map((g) => [g.key, g.count]), [['*', 1]]);
    if (acknowledged) assert.equal(await engine.acknowledgeGaps(), 1);
    state.down = true;
    assert.equal((await engine.process(malformed('b'))).storeWideGap, true);
    release();
    assert.equal((await one).gap!.key, keyOf('a'));
    // The second loss is still every key's.
    assert.deepEqual(engine.pendingGaps().map((g) => [g.key, g.count]), [['*', 1]], `acknowledged in between: ${acknowledged}`);
    state.down = false;
    assert.equal((await engine.process(pay(0, 'z', 1))).storeWideGap, true);
    assert.deepEqual((await other.gaps()).map((g) => [g.key, g.count]).sort(), [['*', 1], [keyOf('a'), 1]].sort());
  }
});

test('G-42: acknowledgeGaps clears every idle key without waiting for a busy one, then the busy one when its transaction ends', async () => {
  const { engine, prefix, hooks } = await fresh(options);
  const other = attach(options, prefix, {}, { lockTimeoutMs: 50, gapLockTimeoutMs: 200 });
  for (const who of ['a', 'b', 'c']) await engine.process(malformed(who));
  let release!: () => void, reached!: () => void;
  let gate = new Promise<void>((r) => { release = r; }), there = new Promise<void>((r) => { reached = r; });
  hooks.at = async (p) => { if (p === 'stamped') { reached(); await gate; } };
  let busy = engine.process(pay(0, 'b', 1));
  await there;
  // Not had in time: says so, with the idle keys cleared and the busy one not.
  await assert.rejects(other.acknowledgeGaps(), /lock timeout/);
  assert.deepEqual((await other.gaps()).map((g) => g.key), [keyOf('b')]);
  release();
  assert.equal((await busy).decision!.code, 'history-gap', 'it had read the gap');
  gate = new Promise<void>((r) => { release = r; }); there = new Promise<void>((r) => { reached = r; });
  busy = engine.process(pay(0, 'b', 1));
  await there;
  const ack = engine.acknowledgeGaps({ cause: 'field ' });
  setTimeout(release, 100);
  assert.equal(await ack, 1);
  assert.equal((await busy).decision!.code, 'history-gap');
  hooks.at = undefined as never;
  assert.deepEqual((await engine.process(pay(0, 'b', 1))).decision, ALLOW);
});

test('G-42: a loss that commits while acknowledgeGaps runs keeps its gap, also when the key had one already', async () => {
  const { engine, prefix } = await fresh(options);
  for (const who of ['a', 'b', 'c']) await engine.process(malformed(who));
  const admin = newPool(1);
  const client = await admin.connect();
  try {
    // Another loss on b, by a transaction that has written and not committed when the acknowledgement reads the table.
    await client.query('BEGIN');
    await client.query(`UPDATE public."${prefix}keys" SET gap_count = gap_count + 1 WHERE key = $1`, [keyOf('b')]);
    const ack = engine.acknowledgeGaps();
    await new Promise((r) => setTimeout(r, 200));
    await client.query('COMMIT');
    assert.equal(await ack, 2);
  } finally { client.release(); await admin.end(); }
  assert.deepEqual((await engine.gaps()).map((g) => [g.key, g.count]), [[keyOf('b'), 2]]);
  assert.equal((await engine.process(pay(0, 'b', 1))).decision!.code, 'history-gap');
  assert.equal(await engine.acknowledgeGaps(), 1);
  assert.deepEqual((await engine.process(pay(0, 'b', 1))).decision, ALLOW);
});

test('G-42: acknowledgeGaps, decisions, losses and prune at once: no deadlock, and every loss after the last acknowledgement denies', async () => {
  const { engine, prefix } = await fresh(options, { maxPendingGaps: 1 });
  const other = attach(options, prefix, {}, { maxPendingGaps: 1 });
  const who = ['a', 'b', 'c', 'd', 'e', 'f'];
  const r = rng(42);
  const errors: string[] = [];
  const note = (o: Outcome) => { for (const t of [o.reason, o.gapError?.error]) if (t !== undefined && !/^field requestId has the wrong type$/.test(t)) errors.push(t); };
  await Promise.all(Array.from({ length: 16 }, async (_, w) => {
    for (let i = 0; i < 100; i++) {
      const e = r.pick([engine, other]), k = r.pick(who);
      try {
        if (w < 2) await e.acknowledgeGaps();
        else if (w === 2) await e.prune({ dropEmptyKeys: true });
        else note(await e.process(r.int(3) === 0 ? malformed(k) : pay(0, k, 1)));
      } catch (err) { errors.push(String(err)); }
    }
  }));
  assert.deepEqual(errors, []);
  assert.equal(await until(async () => engine.pendingGaps().length + other.pendingGaps().length === 0), true);
  await engine.acknowledgeGaps();
  for (const k of who) assert.deepEqual((await other.process(pay(0, k, 1))).decision!.code, undefined);
  for (const k of who) await engine.process(malformed(k));
  for (const k of who) assert.equal((await other.process(pay(0, k, 1))).decision!.code, 'history-gap');
});

// ---------------------------------------------------------------- G-24, G-25: what process() promises

test('G-24: process does not reject, whatever is thrown at it, and a confirmed commit stays confirmed', async () => {
  const inner = newPool(2);
  let mode: 'ok' | 'connect' | 'statement' | 'release' = 'ok';
  const unprintable = () => Object.create(null) as Error;
  const pool = {
    async connect() {
      if (mode === 'connect') throw unprintable();
      const client = await inner.connect();
      return {
        query: (text: string, values?: unknown[]) => (mode === 'statement' && /^\s*UPDATE /.test(text) ? Promise.reject(unprintable()) : client.query(text, values)),
        release(destroy?: boolean | Error) { client.release(destroy); if (mode === 'release') throw new Error('Release called on client which has already been released to the pool'); },
      };
    },
  };
  const { engine, prefix } = await fresh({ ...options, onHistoryGap: 'report' }, { pool });
  for (const failing of ['connect', 'statement'] as const) {
    mode = failing;
    // A value that `String()` cannot convert was a rejected promise; it is a refusal with a reason.
    assert.deepEqual(await engine.process(pay(0, 'a', 1)), { recorded: false, reason: 'a thrown value that cannot be described', decision: { allowed: false, rules: [], errors: ['a thrown value that cannot be described'] } });
    assert.deepEqual(await engine.process(approved(0, 'a')), { recorded: false, reason: 'a thrown value that cannot be described' });
  }
  assert.equal(await count(`${prefix}events`), 0);
  // The pool throws when the connection is given back, after COMMIT was confirmed: the event is recorded, and the outcome says so.
  mode = 'release';
  const o = await engine.process(pay(0, 'a', 1));
  assert.deepEqual([o.recorded, o.decision, o.seq], [true, ALLOW, 1]);
  assert.equal(await count(`${prefix}events`), 1);
  mode = 'ok';
  // Not an event at all: a refusal, not a TypeError.
  for (const bad of [null, undefined, 'event']) assert.equal((await engine.process(bad as unknown as Event)).recorded, false);
});

// ---------------------------------------------------------------- G-31: both stores count an event the same way

test('G-31: the Postgres store refuses what the in-memory store refuses: the same sizes, the same limits, the same reasons', async (t) => {
  const size = estimateBytes(pay(0, 'a', 1, 'inv'));
  const limits = { maxEventBytes: size + 8000, maxWindowBytes: 12 * size };
  const { engine, prefix, hooks } = await fresh({ ...options, ...limits, onHistoryGap: 'report' });
  const held = new MemoryStore();
  const memory = new Engine({ ...options, ...limits, onHistoryGap: 'report', store: held });
  let now = 0;
  hooks.now = () => now;
  const pick = rng(31).int;
  // Invoices of a length that puts the event just under, at, or just over `maxEventBytes`; in characters that
  // take one byte of stored text each, or six. The size is the same either way: it is not the stored text's.
  const fills = ['x', 'é', '\u0000', '\u{1F600}'];
  const seen = { recorded: 0, tooBig: 0, full: 0 };
  let widest = 0;
  for (let i = 0; i < 400; i++) {
    now += pick(400);
    const who = `p${pick(4)}`;
    const fill = fills[pick(fills.length)]!;
    const chars = pick(10) < 3 ? 1980 + pick(40) : pick(1200);
    const invoice = fill.repeat(Math.ceil(chars / fill.length)).slice(0, chars);
    const ev = pick(5) === 0 ? approved(now, who, invoice) : pay(now, who, 1, invoice);
    const want = memory.process(ev);
    const have = await engine.process(ev);
    assert.deepEqual({ recorded: have.recorded, reason: have.reason, decision: have.decision }, { recorded: want.recorded, reason: want.reason, decision: want.decision }, `event ${i}: ${ev.kind} by ${who}, ${chars} × ${JSON.stringify(fill)}`);
    if (have.recorded) seen.recorded++;
    else if (/larger than maxEventBytes/.test(have.reason!)) seen.tooBig++;
    else if (/history is full: the key's events would take more than maxWindowBytes/.test(have.reason!)) seen.full++;
    else assert.fail(have.reason);
    if (have.recorded) widest = Math.max(widest, encodeEvent(ev).length / estimateBytes(ev));
  }
  // Each limit was met from both sides, or this compared nothing.
  assert.ok(seen.recorded > 50 && seen.tooBig > 20 && seen.full > 20, JSON.stringify(seen));
  // What the database holds for each key is what the in-memory store holds, event for event and byte for byte.
  for (let i = 0; i < 4; i++) {
    const key = keyOf(`p${i}`);
    const inMemory = held.events(key);
    const stored = await rows(`SELECT e.size::text AS size, e.event FROM public."${prefix}events" e JOIN public."${prefix}keys" k USING (key_id) WHERE k.key = $1 ORDER BY e.seq`, [key]);
    assert.deepEqual(stored.map((r) => Number(r['size'])), inMemory.map((ev) => estimateBytes(ev)), key);
    assert.deepEqual(stored.map((r) => r['event']), inMemory.map((ev) => encodeEvent(ev)), key);
    assert.deepEqual(await rows(`SELECT live::text AS live, bytes::text AS bytes FROM public."${prefix}keys" WHERE key = $1`, [key]), [{ live: String(inMemory.length), bytes: String(inMemory.reduce((n, ev) => n + estimateBytes(ev), 0)) }]);
  }
  // The stored text is a different quantity; for these events it is never more than three times the size.
  assert.ok(widest > 1 && widest <= 3, `stored text / size was at most ${widest}`);
  t.diagnostic(`400 generated events through both stores: ${seen.recorded} recorded, ${seen.tooBig} over maxEventBytes, ${seen.full} on a full key, each alike in both; stored text is at most ${widest.toFixed(2)} times the size`);
});

test('G-31: a store made before events carried their size fails closed on first use, and cannot be migrated', async () => {
  const { engine, prefix } = await fresh(options);
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  // An earlier development build: the same schema version, no `size`, and the fingerprint of a definition without `layout`.
  const old = JSON.parse(engine.store.definition) as Record<string, unknown>;
  assert.equal(old['layout'], 2);
  delete old['layout'];
  await admin.query(`ALTER TABLE public."${prefix}events" DROP COLUMN size`);
  await admin.query(`UPDATE public."${prefix}meta" SET fingerprint = $1, definition = $2`, [createHash('sha256').update(JSON.stringify(old), 'utf8').digest('hex'), JSON.stringify(old)]);
  assert.deepEqual(await rows(`SELECT schema_version::text AS v FROM public."${prefix}meta"`), [{ v: '1' }]);
  // First use, by an engine that never heard of the change: every event is refused, every request denied, nothing is written.
  const again = attach(options, prefix);
  const refusal = /was written under a different event schema or partition definition, or by an earlier build of dogwood-ts; refusing to use it/;
  const denied = await again.process(pay(0, 'a', 1));
  assert.deepEqual([denied.recorded, denied.decision!.allowed], [false, false]);
  assert.match(denied.reason!, refusal);
  const lost = await again.process(approved(0, 'a'));
  assert.equal(lost.recorded, false);
  assert.match(lost.gapError!.error, refusal);
  await assert.rejects(again.gaps(), refusal);
  await assert.rejects(again.prune(), refusal);
  assert.equal(await count(`${prefix}events`), 1);
  // And there is no way to adopt it, whatever the caller allows.
  const cannot = /was made by an earlier development build of dogwood-ts \(its events have no size\); it cannot be upgraded: use another schema or prefix, or drop its tables/;
  await assert.rejects(again.migrate(), cannot);
  await assert.rejects(again.migrate({ allowDefinitionChange: true }), cannot);
  // Even with the fingerprint of today's definition on it, nothing is recorded: the database refuses the row.
  await admin.query(`UPDATE public."${prefix}meta" SET fingerprint = $1`, [engine.store.fingerprint]);
  const forced = await attach(options, prefix).process(pay(0, 'a', 1));
  assert.deepEqual([forced.recorded, forced.decision!.allowed], [false, false]);
  assert.match(forced.reason!, /column "size" does not exist/);
  assert.equal(await count(`${prefix}events`), 1);
  await again.close();
});

// ---------------------------------------------------------------- G-32: gaps in the Postgres store

test('G-32: with no partition pins every refused history event opens the gap on the one key, in Postgres as in memory; a reason is cut to the same length', async () => {
  const unpinnedOptions = { ...base, eventSchema: unpinned(), policies: threshold(100) };
  class Shaped { ts = 5; kind = 'response'; }
  const shapes: [string, () => unknown][] = [
    ['a logged field of the wrong type', () => malformed('a')],
    ['an action the schema does not declare', () => ({ ...approved(0, 'a'), action: 'Nope' })],
    ['a kind the event schema does not declare', () => ({ ...approved(0, 'a'), kind: 'mystery' })],
    ['a class instance', () => new Shaped()],
    ['not an object at all', () => 'event'],
  ];
  for (const [name, make] of shapes) {
    const { engine, prefix } = await fresh(unpinnedOptions);
    const memory = new Engine(unpinnedOptions);
    const other = attach(unpinnedOptions, prefix);
    assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW, name);
    const want = memory.process(make() as Event);
    const have = await engine.process(make() as Event);
    assert.deepEqual([have.recorded, have.reason, have.gap!.key, have.gap!.cause, have.gap!.count, have.gapError], [false, want.reason, '[]', want.gap!.cause, 1, undefined], name);
    assert.equal(want.gap!.key, '[]', name);
    // Everyone's history is that key, on every engine.
    for (const who of ['a', 'z']) assert.equal((await other.process(pay(0, who, 1))).decision!.code, 'history-gap', `${name}: ${who}`);
    assert.equal((await other.acknowledgeGap('[]'))!.count, 1, name);
    assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW, name);
  }
  // A refused decision event opens none, here as in memory.
  const { engine } = await fresh(unpinnedOptions);
  const bad = pay(0, 'a', 1);
  bad.logged.set('requestId', long(7n));
  const o = await engine.process(bad);
  assert.deepEqual([o.recorded, o.decision!.allowed, o.gap, o.gapError], [false, false, undefined, undefined]);
  assert.deepEqual(await engine.gaps(), []);
  // The reason a gap keeps is bounded, and bounded alike in both stores.
  const long1 = 'y'.repeat(1000);
  const stored = await engine.store.openGap('[]', long1, {});
  assert.equal(stored.cause, `${'y'.repeat(200)}...`);
  assert.equal(new MemoryStore().openGap('[]', long1, 5, { historyLimit: 10, monotonicTime: true }).cause, stored.cause);
});
