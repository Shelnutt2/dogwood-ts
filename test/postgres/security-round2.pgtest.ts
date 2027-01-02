/**
 * The second pass of the security review, through the Postgres store
 * (docs/security-review.md): G-30 (no read of the engine or the store is
 * answered by a prototype) and the parts of G-39 that are about replays.
 * Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh start).
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DogwoodError, Engine, long, type Outcome, type ProviderOptions } from '../../src/index.ts';
import { PostgresEngine, type PostgresEngineOptions, type PostgresOutcome } from '../../src/postgres.ts';
import { probing } from '../prototype-probe.ts';
import { approved, base, declarations, guarded, pay, pinned, randomTrace, rng, schema, threshold } from '../store-fixtures.ts';
import { attach, cleanup, fresh, newPool, newPrefix } from './helpers.ts';

after(cleanup);

const ALLOW = { allowed: true, rules: [0], errors: [] };
const plain = ({ ts: _ts, seq: _seq, ...rest }: PostgresOutcome): Outcome => rest;

// ---------------------------------------------------------------- G-39: replays

test('G-39: maxReplayAgeSeconds is a positive, finite number of seconds, or the engine is not built', () => {
  const pool = newPool(1);
  for (const bad of [Infinity, -Infinity, NaN, 0, -1, '300', null, 1n, {}]) {
    assert.throws(() => new PostgresEngine({ ...base, policies: threshold(1) }, { pool, prefix: newPrefix(), maxReplayAgeSeconds: bad as number }),
      (e: unknown) => e instanceof DogwoodError && /maxReplayAgeSeconds/.test(e.message), String(bad));
  }
  for (const good of [1, 0.5, 300, 1e12, undefined]) {
    assert.ok(new PostgresEngine({ ...base, policies: threshold(1) }, { pool, prefix: newPrefix(), ...(good === undefined ? {} : { maxReplayAgeSeconds: good }) }));
  }
});

test('G-39: a stored allow is replayed only under the same providers: the ones implemented, how they are evaluated, and the version the caller gives them', async () => {
  const yes = () => ({ ok: true }), no = () => ({ ok: false });
  const options = (more: Partial<ProviderOptions> = {}, implementations: ProviderOptions['implementations'] = { 'Risk::Check': yes }): PostgresEngineOptions =>
    ({ policies: guarded(5), schema, eventSchema: pinned(), providers: { declarations, implementations, ...more } });
  const { engine, prefix } = await fresh(options({ version: 'risk-model-1' }));
  const first = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'req-1' });
  assert.deepEqual(first.decision, ALLOW);
  const replay = (e: PostgresEngine) => e.process(pay(0, 'a', 1), { idempotencyKey: 'req-1' });
  // The same engine, and another built from the same options with the same version: the stored allow.
  assert.deepEqual(await replay(engine), { ...first, replayed: true });
  assert.deepEqual(await replay(attach(options({ version: 'risk-model-1' }), prefix)), { ...first, replayed: true });
  const stale = (o: PostgresOutcome, what: string) => {
    assert.deepEqual([o.recorded, o.replayed, o.decision!.allowed, o.decision!.rules, o.decision!.code], [true, true, false, [], 'stale-replay'], what);
    assert.match(o.decision!.errors[0]!, /decided under different policies, schemas or engine options/, what);
  };
  // Another version of the providers (the caller's word for "their code or their data changed"), none at all,
  // another evaluation mode: not this engine's allow to repeat. The provider here would now say no.
  stale(await replay(attach(options({ version: 'risk-model-2' }, { 'Risk::Check': no }), prefix)), 'another version');
  stale(await replay(attach(options({}, { 'Risk::Check': no }), prefix)), 'no version');
  stale(await replay(attach(options({ version: 'risk-model-1', evaluation: 'reached' }), prefix)), 'another evaluation mode');
  // What the hash cannot see is the code behind a name: the same name and version with another function replays.
  // That is the caller's to version (docs/providers.md), and `maxReplayAgeSeconds` bounds it.
  assert.deepEqual(await replay(attach(options({ version: 'risk-model-1' }, { 'Risk::Check': no }), prefix)), { ...first, replayed: true });
  // A fresh request under the changed provider is decided by it.
  assert.equal((await attach(options({ version: 'risk-model-2' }, { 'Risk::Check': no }), prefix).process(pay(0, 'a', 1))).decision!.allowed, false);
  assert.throws(() => new Engine({ ...options({ version: 7 as unknown as string }) }), /providers\.version must be a string/);
});

// ---------------------------------------------------------------- G-30

test('G-30: through Postgres, no read the engine or the store makes is answered by a prototype', async () => {
  // Built before the probe and under it; a key with history, an idempotent retry and its replay, a refused
  // history event and the gap it leaves, the gap acknowledged, a prune, and a second engine on the same store.
  const trace = randomTrace(rng(11), 60);
  const want: Outcome[] = [];
  const memory = new Engine(base);
  for (const ev of trace) want.push(memory.process(ev));
  const before = await fresh(base);
  const got: Outcome[] = [];
  const bad = approved(0, 'a');
  bad.logged.set('requestId', long(7n));
  // The driver builds property descriptors from object literals, which cannot be done with `get` or `value`
  // answered by Object.prototype: those names are probed in memory only (test/pollution.test.ts).
  const DESCRIPTOR = ['get', 'set', 'value', 'writable', 'enumerable', 'configurable'];
  const { names, asked } = await probing(async () => {
    // The store stamps events itself: its test clock is given each event's own time, so that both engines see one history.
    for (const ev of trace) { before.hooks.now = () => ev.ts; got.push(plain(await before.engine.process(ev))); }
    const under = await fresh({ ...base, policies: threshold(3) });
    const first = await under.engine.process(pay(0, 'a', 1), { idempotencyKey: 'k1' });
    assert.deepEqual(first.decision, ALLOW);
    assert.equal((await under.engine.process(pay(0, 'a', 1), { idempotencyKey: 'k1' })).replayed, true);
    assert.equal((await under.engine.process(bad)).recorded, false);
    assert.equal((await under.engine.process(pay(0, 'a', 1))).decision!.code, 'history-gap');
    assert.equal((await under.engine.gaps()).length, 1);
    await under.engine.acknowledgeGap('[{"entity":["Ops::Agent","a"]}]');
    // The request denied for the gap is in history, as every attempt is: this is the third, and the next is one too many.
    const second = attach({ ...base, policies: threshold(3) }, under.prefix);
    assert.deepEqual((await second.process(pay(0, 'a', 1))).decision, ALLOW);
    assert.equal((await under.engine.process(pay(0, 'a', 1))).decision!.allowed, false, 'the fourth payment on the key, seen through the first engine\'s cache or without one');
    assert.equal((await under.engine.history('[{"entity":["Ops::Agent","a"]}]')).length, 4);
    await under.engine.prune();
  }, DESCRIPTOR);
  assert.deepEqual([...asked].map(([at, n]) => `${at} (${n} times)`).sort(), []);
  assert.ok(names > 500, `${names} names`);
  // And the probe changed nothing: the decisions are the in-memory engine's.
  assert.deepEqual(got, want);
});

test('G-30: the reviewer\'s two names, with values: three payments where one is allowed, whatever Object.prototype holds', async () => {
  const options = { ...base, policies: threshold(1) };
  const proto = Object.prototype as Record<string, unknown>;
  for (const [name, value] of [['indexAt', 'x'], ['indexAt', {}], ['indexAt', NaN], ['indexAt', 7], ['sum', true], ['sum', 1], ['sum', 'x'], ['target', { type: 'Ops::Agent', id: 'a' }], ['fast', true], ['drive', 0]] as [string, unknown][]) {
    const on = await fresh(options), off = await fresh(options, { cache: false });
    const memory = new Engine(options), rescan = new Engine({ ...options, incremental: false });
    const verdicts: boolean[][] = [];
    proto[name] = value;
    try {
      verdicts.push([10, 12, 13].map((ts) => memory.process(pay(ts, 'a', 1)).decision!.allowed), [10, 12, 13].map((ts) => rescan.process(pay(ts, 'a', 1)).decision!.allowed));
      for (const e of [on.engine, off.engine]) verdicts.push([(await e.process(pay(0, 'a', 1))).decision!.allowed, (await e.process(pay(0, 'a', 1))).decision!.allowed, (await e.process(pay(0, 'a', 1))).decision!.allowed]);
    } finally { delete proto[name]; }
    assert.deepEqual(verdicts, [[true, false, false], [true, false, false], [true, false, false], [true, false, false]], `Object.prototype.${name} = ${String(value)}`);
  }
});
