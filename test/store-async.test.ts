/** `processAsync` over the in-memory store: history in call order, decisions one at a time per partition key. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Engine, MemoryStore, type HistoryStore, type Options, type Outcome, type ProviderFunction, type ProviderOptions, type RecordRequest, type RecordResult } from '../src/index.ts';
import { partitionKey } from '../src/store.ts';
import { entity } from '../src/values.ts';
import { approved, declarations, gate, guarded, pay, pinned, policiesWithProvider, randomTrace, rng, schema } from './store-fixtures.ts';

const keyOf = (who: string) => partitionKey([entity('Ops::Agent', who)]);
const ids = (store: MemoryStore, who: string) => store.events(keyOf(who)).map((e) => e.logged.get('requestId'));
const engine = (policies: string, implementation: NonNullable<ProviderOptions['implementations']>[string], more: Partial<Options> = {}) => {
  const store = new MemoryStore();
  return { store, engine: new Engine({ policies, schema, eventSchema: pinned(), store, providers: { declarations, implementations: { 'Risk::Check': implementation } }, ...more }) };
};
/** Let every promise that can settle without a timer do so. */
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const ALLOW = { allowed: true, rules: [0], errors: [] };

test('different partition keys do not wait for each other', async () => {
  const g = gate(['slow', 'quick']);
  const { engine: e } = engine(guarded(5), g.implementation);
  let aliceDone = false;
  const alice = e.processAsync(pay(0, 'alice', 1, 'slow')).then((o) => { aliceDone = true; return o; });
  // Carol's provider has to be waited for too; bob's answers at once. Neither waits for alice.
  const carol = e.processAsync(pay(1, 'carol', 1, 'quick'));
  const bob = e.processAsync(pay(2, 'bob', 1, 'fast'));
  // An idle key is decided on the call itself, whatever other keys are waiting for.
  assert.deepEqual(g.calls, ['slow', 'quick', 'fast']);
  assert.deepEqual((await bob).decision, ALLOW);
  g.release('quick');
  assert.deepEqual((await carol).decision, ALLOW);
  assert.equal(aliceDone, false, 'alice is still waiting for her provider');
  g.release('slow');
  assert.deepEqual((await alice).decision, ALLOW);
});

test('decisions on one partition key are reached one at a time, in call order', async () => {
  const g = gate(['i1', 'i2', 'i3', 'b1']);
  const { engine: e, store } = engine(guarded(5), g.implementation);
  const order: string[] = [];
  const call = (name: string, ts: number, who: string) => e.processAsync(pay(ts, who, 1, name)).then((o) => { order.push(name); return o; });
  const first = call('i1', 0, 'alice'), second = call('i2', 1, 'alice'), third = call('i3', 2, 'alice'), other = call('b1', 3, 'bob');
  // Every event is in history before any verdict is: history has the order of the calls.
  assert.equal(store.size, 4);
  assert.deepEqual(ids(store, 'alice'), ['r0', 'r1', 'r2']);
  await settle();
  assert.deepEqual(g.calls, ['i1', 'b1'], 'the providers of the queued decisions have not been asked');
  // Answering out of order is not possible for one key: nothing for i2 is waiting yet.
  assert.equal(g.waiting('i2'), 0);
  g.release('b1');
  await other;
  g.release('i1');
  await first;
  await settle();
  assert.deepEqual(g.calls, ['i1', 'b1', 'i2'], 'the second decision starts when the first has its verdict, the third not yet');
  g.release('i2');
  await second;
  await settle();
  g.release('i3');
  for (const o of await Promise.all([first, second, third, other])) assert.deepEqual(o, { recorded: true, decision: ALLOW });
  assert.deepEqual(order, ['b1', 'i1', 'i2', 'i3']);
  assert.deepEqual(g.calls, ['i1', 'b1', 'i2', 'i3'], 'and nothing was asked twice');
});

test('history has the order of the calls, process and processAsync mixed, and each decision sees history as of its own event', async () => {
  const g = gate(['slow']);
  const { engine: e, store } = engine(guarded(2), g.implementation);
  const first = e.processAsync(pay(0, 'alice', 1, 'slow'));
  // Its provider would answer at once, but alice's key is busy: the verdict waits its turn. The event does not.
  const second = e.processAsync(pay(1, 'alice', 1, 'fast'));
  assert.deepEqual(ids(store, 'alice'), ['r0', 'r1']);
  await settle();
  assert.deepEqual(g.calls, ['slow']);
  // `process` never waits: appended third, decided now. It is the third payment request in the hour, one too many.
  const third = e.process(pay(2, 'alice', 1, 'fast'));
  assert.deepEqual(third, { recorded: true, decision: { allowed: false, rules: [], errors: [] } });
  assert.deepEqual(ids(store, 'alice'), ['r0', 'r1', 'r2']);
  g.release('slow');
  assert.deepEqual((await first).decision, ALLOW, 'the first saw one payment request: itself');
  assert.deepEqual((await second).decision, ALLOW, 'the second saw two, not the third that was appended after it');
  // The key is idle again: the next call is decided against everything.
  assert.equal((await e.processAsync(pay(3, 'alice', 1, 'fast'))).decision?.allowed, false);
  assert.equal((await e.processAsync(pay(4, 'bob', 1, 'fast'))).decision?.allowed, true);
});

test('an event waiting on its key is not refused because other keys moved on in time', async () => {
  const g = gate(['slow']);
  const { engine: e, store } = engine(guarded(5), g.implementation);
  const first = e.processAsync(pay(10, 'alice', 1, 'slow'));
  const second = e.processAsync(pay(11, 'alice', 1, 'fast'));
  // Time moves on under another key while alice's second verdict is still queued.
  assert.equal(e.process(pay(500, 'bob', 1, 'fast')).decision?.allowed, true);
  assert.equal(store.lastTimestamp, 500);
  g.release('slow');
  assert.deepEqual(await second, { recorded: true, decision: ALLOW }, 'it was recorded, in call order, at its own time');
  assert.deepEqual(await first, { recorded: true, decision: ALLOW });
  // A key's clock is its own: bob's 500 does not make alice's 12 late, but her own 11 makes her 10 late.
  assert.equal((await e.processAsync(pay(12, 'alice', 1, 'fast'))).recorded, true);
  assert.deepEqual(await e.processAsync(pay(10, 'alice', 1, 'fast')), { recorded: false, reason: 'timestamp went backwards', decision: { allowed: false, rules: [], errors: ['nonconforming decision event: timestamp went backwards'] } });
});

test('a waiting decision keeps the history it arrived to, through eviction and compaction', async () => {
  const g = gate(['slow', 'later']);
  const policies = `
    permit (principal, action == Ops::Action::"Pay", resource)
    when { Risk::Check(context.input.invoice).ok }
    when temporal { formerly within 1h Ops::Action::"Approve"::response{ input.invoice: context.input.invoice } };`;
  const { engine: e, store } = engine(policies, g.implementation);
  for (let i = 0; i < 200; i++) assert.equal(e.process(approved(i, 'alice', i === 199 ? 'slow' : `x${i}`)).recorded, true);
  assert.equal(e.process(approved(200, 'alice', 'later')).recorded, true);
  const waitingOnProvider = e.processAsync(pay(300, 'alice', 1, 'slow'));
  const waitingOnKey = e.processAsync(pay(301, 'alice', 1, 'later'));
  assert.equal(store.size, 203);
  // Far beyond max_horizon: everything alice has is evicted, and her log is gone.
  assert.deepEqual(e.prune(1_000_000), { events: 203, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  assert.equal(store.size, 0);
  assert.deepEqual(store.events(keyOf('alice')), []);
  g.release('slow');
  assert.deepEqual((await waitingOnProvider).decision, ALLOW, 'the approval it arrived to is still what it is decided against');
  await settle();
  g.release('later');
  assert.deepEqual((await waitingOnKey).decision, ALLOW, 'and so for the decision that waited for its key');
});

test('a waiting decision is made on the stored event, not on the caller\'s object', async () => {
  const g = gate(['slow', 'changed']);
  const { engine: e } = engine(guarded(5), g.implementation);
  const ev = pay(0, 'alice', 1, 'slow');
  const pending = e.processAsync(ev);
  // The caller reuses its object while the verdict is outstanding.
  const changed = pay(0, 'alice', 1, 'changed');
  ev.context = changed.context;
  ev.logged = changed.logged;
  g.release('slow');
  assert.deepEqual((await pending).decision, ALLOW);
  assert.deepEqual(g.calls, ['slow'], 'the provider was asked about the event that was recorded, once');
});

test('a provider that fails or runs out of time denies, and the denied request is recorded', async () => {
  const failing = engine(guarded(5), async () => { throw new Error('backend down'); });
  assert.deepEqual(await failing.engine.processAsync(pay(0, 'alice', 1)), { recorded: true, decision: { allowed: false, rules: [], errors: ['provider `Risk::Check` failed: backend down'] } });
  assert.equal(failing.store.size, 1);
  const slow = new MemoryStore();
  // Far slower than its budget, and it stops when told to (so the test does not wait for it either).
  const never: ProviderFunction = (_args, info) => sleep(5000, { ok: true }, { signal: info.signal });
  const e = new Engine({ policies: guarded(5), schema, eventSchema: pinned(), store: slow, providers: { declarations, implementations: { 'Risk::Check': never }, timeoutMs: 20 } });
  const started = performance.now();
  const o = await e.processAsync(pay(0, 'alice', 1));
  assert.ok(performance.now() - started < 2500, 'the wait is bounded by the provider\'s time budget');
  assert.equal(o.recorded, true);
  assert.equal(o.decision?.allowed, false);
  assert.match(o.decision!.errors[0]!, /^provider `Risk::Check` timed out \(the limit is 20 ms\)$/);
  assert.equal(slow.size, 1);
  // The key is released: the next decision on it is not held up by the abandoned call.
  const next = new Engine({ policies: guarded(5), schema, eventSchema: pinned(), store: slow, providers: { declarations, implementations: { 'Risk::Check': () => ({ ok: true }) } } });
  assert.equal((await next.processAsync(pay(1, 'alice', 1))).decision?.allowed, true);
});

test('any interleaving of asynchronous providers gives the verdicts of the synchronous engine on the same calls', async () => {
  const answer = (invoice: unknown) => ({ ok: invoice !== 'inv2' });
  let refusals = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const r = rng(seed);
    const events = randomTrace(r, 120);
    const options = { policies: policiesWithProvider, schema, eventSchema: pinned() };
    const sync = new Engine({ ...options, providers: { declarations, implementations: { 'Risk::Check': ([invoice]) => answer(invoice) } } });
    const want = events.map((ev) => sync.process(ev));
    // Each call answers after its own random delay, some at once; nothing is awaited between calls.
    const delays = rng(seed * 977);
    const asynchronous = new Engine({ ...options, providers: { declarations, implementations: {
      'Risk::Check': ([invoice]) => (delays.int(4) === 0 ? answer(invoice) : sleep(delays.int(4)).then(() => answer(invoice))),
    } } });
    const pending: Promise<Outcome>[] = [];
    for (const [i, ev] of events.entries()) {
      // Now and then the caller does wait, or uses `process` for a history-only event.
      if (ev.kind !== 'request' && delays.int(2) === 0) pending.push(Promise.resolve(asynchronous.process(ev)));
      else pending.push(asynchronous.processAsync(ev));
      if (i % 17 === 16) await pending[i];
    }
    const got = await Promise.all(pending);
    assert.deepEqual(got, want, `seed ${seed}`);
    assert.ok(want.filter((o) => o.decision?.allowed).length > 5 && want.filter((o) => o.decision && !o.decision.allowed).length > 5, `seed ${seed}: the trace both allows and denies`);
    refusals += want.filter((o) => o.reason === 'timestamp went backwards').length;
  }
  assert.ok(refusals > 0, 'and some events are refused');
});

test('a synchronous store is handed a deny while the verdict is outstanding, never an allow', async () => {
  const g = gate(['slow']);
  const handed: (RecordResult & { recorded: true })[] = [];
  const inner = new MemoryStore();
  const spying: HistoryStore = {
    record(request: RecordRequest): RecordResult {
      const r = inner.record(request);
      if (r.recorded) handed.push(r);
      return r;
    },
  };
  const e = new Engine({ policies: guarded(5), schema, eventSchema: pinned(), store: spying, providers: { declarations, implementations: { 'Risk::Check': g.implementation } } });
  const pending = e.processAsync(pay(0, 'alice', 1, 'slow'));
  // Whether the verdict waits for a provider or for its key, what the store is handed meanwhile is a deny.
  const queued = e.processAsync(pay(1, 'alice', 1, 'fast'));
  const provisional = { allowed: false, rules: [], errors: ['the decision is still waiting for its providers'] };
  assert.deepEqual(handed.map((h) => h.decision), [provisional, provisional]);
  g.release('slow');
  assert.deepEqual(await pending, { recorded: true, decision: ALLOW });
  assert.deepEqual(await queued, { recorded: true, decision: ALLOW });
  // A store that fails: a deny with the reason, and nothing is waited for.
  const broken = new Engine({ policies: guarded(5), schema, eventSchema: pinned(), store: { record: () => { throw new Error('disk on fire'); } }, providers: { declarations, implementations: { 'Risk::Check': g.implementation } } });
  assert.deepEqual(await broken.processAsync(pay(0, 'alice', 1, 'slow')), { recorded: false, reason: 'disk on fire', decision: { allowed: false, rules: [], errors: ['disk on fire'] } });
  const refusing = new Engine({ policies: guarded(5), schema, eventSchema: pinned(), store: { record: () => ({ recorded: false, reason: 'no' }) }, providers: { declarations, implementations: { 'Risk::Check': g.implementation } } });
  assert.equal((await refusing.processAsync(pay(0, 'alice', 1, 'slow'))).reason, 'no');
});
