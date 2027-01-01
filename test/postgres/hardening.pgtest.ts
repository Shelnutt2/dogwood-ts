/**
 * Regression tests for the store findings of the security review
 * (docs/security-review.md), and for history gaps in the Postgres store.
 * Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh start).
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { long, type Event, type HistoryGap, type Outcome, type Value } from '../../src/index.ts';
import { encodeEvent, type ClockSkew, type PostgresOutcome } from '../../src/postgres.ts';
import { approved, base, pay, pinned, schema, threshold } from '../store-fixtures.ts';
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
  // Nothing that is not an event gets as far as the database, and the promise does not reject.
  const spied = wrapPool(newPool(1));
  const watched = attach(options, prefix, {}, { pool: spied.pool });
  for (const bad of [null, undefined, 7, [], { ...pay(0, 'a', 1), logged: {} }, Object.defineProperty(pay(0, 'a', 1), 'kind', { get: () => 'request' })]) {
    const refused = await watched.process(bad as Event);
    assert.deepEqual([refused.recorded, refused.decision?.allowed ?? false, typeof refused.reason], [false, false, 'string']);
  }
  assert.equal(spied.log.length, 0);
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
  const size = encodeEvent(pay(0, 'a', 1)).length;
  const { engine, prefix, hooks } = await fresh({ ...options, maxEventBytes: 2000, maxWindowBytes: 10 * size + 5, onHistoryGap: 'report' });
  let now = 1000;
  hooks.now = () => now;
  const big = await engine.process(pay(0, 'a', 1, 'x'.repeat(2000)));
  assert.deepEqual([big.recorded, big.decision!.allowed], [false, false]);
  assert.match(big.reason!, /the event is larger than maxEventBytes \(\d+ bytes encoded; the limit is 2000\)/);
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
  assert.deepEqual(await engine.prune(), { events: 1, keys: 0 }, 'the one event of b, which nobody wrote to since');
  now += 7201;
  assert.deepEqual(await engine.prune(), { events: 1, keys: 0 });
  assert.deepEqual(await rows(`SELECT live::text, bytes::text FROM public."${prefix}keys" ORDER BY key`), [{ live: '0', bytes: '0' }, { live: '0', bytes: '0' }]);

  // The counter is a shortcut, not the authority. With it wrong, the window query itself stops at the bound:
  // the rows past it never leave the database.
  for (let i = 0; i < 10; i++) await engine.process(pay(0, 'c', 1));
  await admin.query(`UPDATE public."${prefix}keys" SET bytes = 0, live = 0 WHERE key = $1`, [keyOf('c')]);
  const returned: number[] = [];
  const spied = wrapPool(newPool(1), (text, _values, run) => (/OVER \(ORDER BY seq\)/.test(text) ? run().then((r) => { returned.push(r.rows.length, r.rows.filter((x) => x['event'] === null).length); return r; }) : undefined));
  const small = attach({ ...options, maxEventBytes: 2000, maxWindowBytes: 4 * size + 5, onHistoryGap: 'report' }, prefix, { now: () => now }, { pool: spied.pool });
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
  assert.deepEqual(pruned, { events: 0, keys: 0 });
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
  for (const ev of [forged, { ...approved(0, 'c'), kind: 'mystery' }, { ...approved(0, 'c'), action: 'Nope' }]) {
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
  assert.deepEqual(await engine.prune(), { events: 0, keys: 0 });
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

test('G-04: when the gap itself cannot be recorded, the outcome and onRefused say so', async () => {
  const inner = newPool(2);
  let down = false;
  const pool = { connect: () => (down ? Promise.reject(Object.assign(Object.create(null), { code: 'ECONNREFUSED' })) : inner.connect()) };
  const told: string[] = [];
  const { engine } = await fresh({ ...options, onRefused: (_, reason) => { told.push(reason); } }, { pool });
  down = true;
  // The database is unreachable: the event is lost and so is the record of losing it. A thrown value that cannot even be
  // printed is still a refusal with a reason (G-24: the promise does not reject).
  const lost = await engine.process(approved(0, 'a'));
  assert.equal(lost.recorded, false);
  assert.deepEqual(lost.gap, undefined);
  assert.deepEqual(lost.gapError, { key: keyOf('a'), cause: lost.reason, error: lost.reason });
  assert.equal(typeof lost.reason, 'string');
  assert.match(told[0]!, /the gap this leaves on partition key \[\{"entity":\["Ops::Agent","a"\]\}\] could NOT be recorded .* decisions on that key are not being denied/);
  const request = await engine.process(pay(0, 'a', 1));
  assert.deepEqual([request.recorded, request.decision!.allowed, request.gap, request.gapError], [false, false, undefined, undefined]);
  down = false;
  // This is the residual, report-only case: nothing is denying the key on account of the lost event.
  assert.deepEqual((await engine.process(pay(0, 'a', 1))).decision, ALLOW);
  assert.deepEqual(await engine.gaps(), []);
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
