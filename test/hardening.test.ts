/**
 * Regression tests for the engine findings of the security review
 * (docs/security-review.md). Each test is named for the finding it holds
 * shut; the Postgres ones are in test/postgres/hardening.pgtest.ts.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { isIn, MAX_HIERARCHY_STEPS } from '../src/cedar.ts';
import { authorize } from '../src/engine.ts';
import { CedarEvaluationError, DogwoodError, Engine, EngineLimitError, MemoryStore, estimateBytes, long, parseTraceLine, type Event, type HistoryGap, type HistoryStore, type Options, type Outcome, type Value } from '../src/index.ts';
import { MAX_HELD_GAPS } from '../src/held-gaps.ts';
import { decodeEvent, encodeEvent } from '../src/codec.ts';
import { KeyedQueue } from '../src/keyed-queue.ts';
import { MAX_EXPANSION_NODES } from '../src/macros.ts';
import { parse } from '../src/parser.ts';
import { MAX_EVENT_VALUES, UnreadableValue, readEvent, snapshot } from '../src/snapshot.ts';
import { MAX_GAP_CAUSE_LENGTH, MAX_KEY_LENGTH, STORE_WIDE, cloneEvent, partitionKey } from '../src/store.ts';
import { ATTRIBUTED, UNATTRIBUTED, ran } from './lost-events.ts';
import { approve, approved, base, pay, pinned, plainEvent, randomTrace, rng, schema, threshold, unpinned } from './store-fixtures.ts';

const keyOf = (who: string) => partitionKey([{ k: 'entity', type: 'Ops::Agent', id: who }]);
/** A policy set where rule 1, a `forbid`, is what stands between a payment and an allow. */
const GUARDED = `permit (principal, action, resource);
forbid (principal, action == Ops::Action::"Pay", resource)
when temporal { formerly within 1h Ops::Action::"Approve"::response{ input.invoice: context.input.invoice } };`;
const guarded: Options = { policies: GUARDED, schema, eventSchema: pinned() };
/** A response that does not conform (its requestId is a Long), but names its agent correctly. */
const malformed = (ts: number, who: string): Event => {
  const ev = approved(ts, who);
  ev.logged.set('requestId', long(7n));
  return ev;
};

// ---------------------------------------------------------------- G-02, G-11: one snapshot

test('G-11: every field of the caller\'s event is read once, and an accessor is refused', () => {
  const store = new MemoryStore();
  const e = new Engine({ ...guarded, store });
  assert.equal(e.process(approved(10, 'a')).recorded, true);
  // The reviewer's event: `ts` answers 20 to the check and NaN to the store, which evicted everything.
  let reads = 0;
  const tricky = pay(20, 'a', 1);
  Object.defineProperty(tricky, 'ts', { get: () => (reads++ === 0 ? 20 : NaN), enumerable: true });
  const o = e.process(tricky);
  assert.equal(o.recorded, false);
  assert.match(o.reason!, /`ts` is an accessor property/);
  assert.equal(reads, 0, 'the getter never ran');
  assert.equal(store.size, 1, 'history is intact');
  assert.deepEqual(e.process(pay(20, 'a', 1)).decision, { allowed: false, rules: [1], errors: [] }, 'and the forbid still fires');

  // An object that answers differently every time it is asked is asked once per field.
  const asked = new Map<string, number>();
  const shifty = new Proxy(pay(30, 'a', 1), {
    getOwnPropertyDescriptor(target, key) {
      asked.set(String(key), (asked.get(String(key)) ?? 0) + 1);
      const d = Reflect.getOwnPropertyDescriptor(target, key);
      return d && key === 'ts' && asked.get('ts')! > 1 ? { ...d, value: NaN } : d;
    },
  });
  assert.equal(e.process(shifty).recorded, true);
  assert.deepEqual([...asked.values()].filter((n) => n !== 1), [], `each field once: ${JSON.stringify([...asked])}`);
  assert.equal(store.events(keyOf('a')).at(-1)!.ts, 30);

  // The store's own eviction cannot be talked into dropping history, whatever number it is handed.
  const direct = new MemoryStore();
  const retention = { maxHorizon: 100, historyLimit: 10, monotonicTime: true };
  assert.equal(direct.record({ key: 'k', event: approved(5, 'a'), decide: null, retention }).recorded, true);
  for (const ts of [NaN, Infinity, -Infinity, 1.5, 2 ** 53, '7' as unknown as number]) {
    assert.deepEqual(direct.record({ key: 'k', event: { ...approved(6, 'a'), ts }, decide: null, retention }), { recorded: false, reason: 'timestamp is not an integer', nonconforming: true });
  }
  assert.equal(direct.size, 1);
});

test('G-02/G-11: what is checked is what is stored and decided, whatever the caller does with its object afterwards', async () => {
  const store = new MemoryStore();
  const e = new Engine({ ...guarded, store });
  const ev = approved(1, 'a');
  assert.equal(e.process(ev).recorded, true);
  // The stored event shares nothing with the caller's.
  ev.ts = 999;
  ev.kind = 'request';
  (ev.logged.get('input') as Extract<Value, { k: 'record' }>).fields.set('invoice', 'other');
  ev.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'b' });
  const stored = store.events(keyOf('a'))[0]!;
  assert.equal(stored.ts, 1);
  assert.equal(stored.kind, 'response');
  assert.equal((stored.logged.get('input') as Extract<Value, { k: 'record' }>).fields.get('invoice'), 'inv1');
  assert.equal(e.process(pay(2, 'a', 1)).decision!.allowed, false, 'the approval of inv1 is still what history holds');
  // The copy has no prototype to inherit from: a polluted Object.prototype cannot give an event a principal.
  // What it does inherit from is empty, frozen and inherits nothing itself; and the event has a fixed layout (read fast), not a hash table.
  const inherits = Object.getPrototypeOf(stored) as object;
  assert.equal(Object.getPrototypeOf(inherits), null);
  assert.deepEqual(Reflect.ownKeys(inherits), []);
  assert.ok(Object.isFrozen(inherits));
  assert.throws(() => { (inherits as { principal?: unknown }).principal = 1; }, TypeError);
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'tags']) assert.equal((stored as unknown as Record<string, unknown>)[name], undefined, name);
  const anonymous = parseTraceLine('@3 request_context(input: { invoice: "i", amount: 1 }) Ops::Action::"Pay"::request(input: { invoice: "i", amount: 1 }, callerResource: Ops::Gateway::"g", requestId: "r")');
  const proto = Object.prototype as { principal?: unknown };
  proto.principal = { type: 'Ops::Agent', id: 'a' };
  (Object.prototype as { tags?: unknown }).tags = new Map([['admin', true]]);
  try {
    const copy = snapshot(readEvent(anonymous)).event;
    assert.equal(copy.principal, undefined);
    assert.equal('principal' in copy, false);
    // The same for what the Postgres store reads back, for a copy of either, and for an entity's data.
    const entities = new Map([['Ops::Agent::"a"', { attrs: new Map(), parents: [] }]]);
    const withEntity = snapshot(readEvent({ ...anonymous, entities })).event;
    for (const ev of [copy, withEntity, decodeEvent(encodeEvent(withEntity), 3), cloneEvent(withEntity), cloneEvent(decodeEvent(encodeEvent(copy), 3))]) {
      assert.equal(ev.principal, undefined);
      assert.equal('principal' in ev, false);
      assert.equal(Object.getPrototypeOf(ev), inherits);
      for (const data of ev.entities.values()) {
        assert.equal(data.tags, undefined);
        assert.equal(Object.getPrototypeOf(Object.getPrototypeOf(data)), null);
        assert.ok(Object.isFrozen(Object.getPrototypeOf(data)));
      }
    }
    // A stored event handed back to the engine is an event like any other.
    assert.equal(snapshot(readEvent(withEntity)).event.entities.size, 1);
  } finally { delete proto.principal; delete (Object.prototype as { tags?: unknown }).tags; }
  // Nothing that is not an event gets as far as a store: each is a refusal with a reason, and neither call throws.
  for (const bad of [null, undefined, 7, 'event', [], new Map(), () => 1, Object.create({ kind: 'request' }), { ...pay(5, 'a', 1), logged: {} }, { ...pay(5, 'a', 1), entities: undefined }, { ...pay(5, 'a', 1), kind: 7 }]) {
    for (const o of [e.process(bad as Event), await e.processAsync(bad as Event)]) {
      assert.equal(o.recorded, false);
      assert.equal(typeof o.reason, 'string');
      if (o.decision) assert.equal(o.decision.allowed, false);
    }
  }
  assert.equal(store.size, 2);
});

// ---------------------------------------------------------------- G-10: payloads, not tags

test('G-10: a value whose payload is not of its type is refused at the boundary, with a reason', () => {
  const e = new Engine({ policies: `permit (principal, action == Ops::Action::"Pay", resource) when { context.input.amount == 5 };
forbid (principal == Ops::Agent::"5", action, resource);`, schema, eventSchema: pinned() });
  const withAmount = (amount: unknown): Event => {
    const ev = pay(1, 'a', 5);
    for (const m of [ev.logged, ev.context]) (m.get('input') as Extract<Value, { k: 'record' }>).fields.set('amount', amount as Value);
    return ev;
  };
  assert.equal(e.process(withAmount(long(5n))).decision!.allowed, true);
  for (const [amount, why] of [
    [{ k: 'long', v: 5 }, /a long holds a number, not a bigint/],
    [{ k: 'long', v: '5' }, /a long holds a string, not a bigint/],
    [{ k: 'long', v: 2n ** 63n }, /a long outside the 64-bit range/],
    [{ k: 'long' }, /a long holds a undefined, not a bigint/],
    [{ k: 'set', items: 'ab' }, /a set whose items are not an array/],
    [{ k: 'record', fields: { amount: 5 } }, /a record's fields is not a Map/],
    [{ k: 'entity', type: 'Ops::Agent', id: 5 }, /an entity whose type and id are not both strings/],
    [{ k: 'ip', v: 1n, prefix: 40, bits: 32 }, /an ip whose prefix is out of range/],
    [{ k: 'money', v: 5n }, /an object of an unknown kind/],
    [5, /not a value: a number/],
    [5n, /not a value: a bigint/],
    [null, /not a value: a null/],
    [new Date(0), /is not a plain object/],
    [new UnreadableValue('decimal', '1.50000'), /the text `1\.50000` is not a `decimal` Cedar accepts/],
  ] as const) {
    const o = e.process(withAmount(amount));
    assert.deepEqual([o.recorded, o.decision?.allowed], [false, false], JSON.stringify(String(why)));
    assert.match(o.reason!, why);
  }
  // A numeric entity id never compared equal to "5", so the forbid on agent "5" did not fire: now the event is refused.
  const five = pay(2, '5', 5);
  assert.deepEqual(e.process(five).decision, { allowed: false, rules: [1], errors: [] });
  const numeric = { ...pay(3, '5', 5), principal: { type: 'Ops::Agent', id: 5 as unknown as string } };
  assert.match(e.process(numeric).reason!, /the event's principal is not an entity uid/);
  // A value that contains itself ends at the depth limit, not in a stack overflow.
  const loop: Extract<Value, { k: 'set' }> = { k: 'set', items: [] };
  loop.items.push(loop);
  assert.match(e.process(withAmount(loop)).reason!, /nested deeper than the limit of 128/);
  // The constructor says so too.
  assert.throws(() => long(5 as unknown as bigint), /a Long is built from a bigint/);
  assert.throws(() => long(2n ** 63n), /64-bit/);
  assert.deepEqual(long(-(2n ** 63n)), { k: 'long', v: -(2n ** 63n) });
});

// ---------------------------------------------------------------- G-09: text that is not a value

test('G-09: unreadable text in a logged field refuses the event; in the context or in entity data it denies the request, which is recorded', () => {
  const s = `namespace App { entity User = { score?: decimal }; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { d?: decimal, open?: Set<decimal> } } };
 action "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { d?: decimal } } }; }`;
  const p = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`;
  const line = (ts: number, action: string, context: string, logged = '{ }', entities = '') =>
    parseTraceLine(`@${ts} scope(principal: App::User::"alice", resource: App::Doc::"d1") ${entities}request_context(input: ${context}) App::Action::"${action}"::request(input: ${logged}, callerPrincipal: App::User::"alice", callerResource: App::Doc::"d1", requestId: "r", sessionId: "s")`);
  const run = (first: Event) => {
    const store = new MemoryStore();
    const e = new Engine({ policies: p, schema: s, store });
    return { first: e.process(first), write: e.process(line(10, 'Write', '{ }')).decision!, stored: store.size };
  };
  // The trace reader keeps the text, as the reference does.
  const kept = line(0, 'Read', '{ d: 1.50000 }').context.get('input') as Extract<Value, { k: 'record' }>;
  assert.ok(kept.fields.get('d') instanceof UnreadableValue);
  // In the context: the request is denied for what it holds, it is history, and the forbid on the Write fires (rule 1).
  const inContext = run(line(0, 'Read', '{ d: 1.50000 }'));
  assert.deepEqual(inContext.first, { recorded: true, decision: { allowed: false, rules: [], errors: ['nonconforming request: the context of `App::Action::"Read"`: `input.d` is the text `1.50000`, which is not a `decimal` Cedar accepts'] } });
  assert.deepEqual([inContext.write, inContext.stored], [{ allowed: false, rules: [1], errors: [] }, 2]);
  // In entity data, of any entity: the same.
  for (const who of ['App::User::"alice"', 'App::User::"bob"', 'App::Nope::"x"']) {
    const inEntity = run(line(0, 'Read', '{ }', '{ }', `entities(${who}: { score: ip("999.0.0.1") }) `));
    assert.deepEqual(inEntity.first.decision!.errors, [`entity attribute: in attribute \`score\` of \`${who}\`: error while evaluating \`ipaddr\` extension function: \`ip("999.0.0.1")\` is not a \`ipaddr\` Cedar accepts`]);
    assert.deepEqual([inEntity.first.recorded, inEntity.write.rules], [true, [1]]);
  }
  // In a logged field: the event does not conform to the event schema and is not history; the Write is allowed, as in the reference.
  const inLogged = run(line(0, 'Read', '{ }', '{ d: 1.50000 }'));
  assert.deepEqual(inLogged.first, { recorded: false, reason: 'the text `1.50000` is not a `decimal` Cedar accepts', decision: { allowed: false, rules: [], errors: ['nonconforming decision event: the text `1.50000` is not a `decimal` Cedar accepts'] } });
  assert.deepEqual([inLogged.write, inLogged.stored], [{ allowed: true, rules: [0], errors: [] }, 1]);
  // No policy is ever evaluated over unreadable text, wherever a type would not have been looked at.
  const permissive = new Engine({ policies: 'permit (principal, action, resource) when { context.input has open };', schema: s });
  const hidden = line(0, 'Read', '{ open: [1.50000] }');
  assert.match(permissive.process(hidden).decision!.errors[0]!, /`input\.open\.\[0\]` is the text `1\.50000`, which is not a `decimal` Cedar accepts/);
  // A caller cannot pass off its own object as one, and the copy kept is the engine's own.
  const forged = line(0, 'Read', '{ }');
  (forged.context.get('input') as Extract<Value, { k: 'record' }>).fields.set('d', Object.create(UnreadableValue.prototype, { type: { get: () => 'decimal' }, text: { value: 'x' } }) as Value);
  assert.match(permissive.process(forged).reason!, /`type` is an accessor property/);
  // The stored form keeps it: an event round-trips exactly, and the size estimate counts it.
  const ev = line(0, 'Read', '{ d: 1.50000 }', '{ }', 'entities(App::User::"alice": { score: datetime("yesterday") }) ');
  const back = decodeEvent(encodeEvent(ev), 0);
  assert.deepStrictEqual(plainEvent(back), ev);
  assert.equal(encodeEvent(back), encodeEvent(ev));
  assert.equal(snapshot(readEvent(ev)).bytes, estimateBytes(ev));
  assert.throws(() => decodeEvent(encodeEvent(ev).replace('"x","decimal"', '"x","float"'), 0), /unreadable text of no known type/);
});

// ---------------------------------------------------------------- G-03: what `skip` may skip

test('G-03: onPolicyError \'skip\' skips a Cedar evaluation error and nothing else', async () => {
  // A genuine Cedar error (an overflow) in a forbid: skipped under `skip`, as Cedar skips it; a deny under `deny`.
  const overflow = `permit (principal, action, resource);
forbid (principal, action == Ops::Action::"Pay", resource) when { context.input.amount + 9223372036854775807 > 0 };`;
  const skipping = new Engine({ policies: overflow, schema, eventSchema: pinned(), onPolicyError: 'skip' });
  const o = skipping.process(pay(1, 'a', 1));
  assert.equal(o.decision!.allowed, true);
  assert.equal(o.decision!.errors.length, 1);
  assert.equal(o.decision!.code, undefined);
  assert.equal(new Engine({ policies: overflow, schema, eventSchema: pinned() }).process(pay(1, 'a', 1)).decision!.allowed, false);

  // The step budget is the engine's limit, not an error in the policy: the forbid it cuts short is not dropped.
  for (const onPolicyError of ['deny', 'skip'] as const) {
    const e = new Engine({ ...guarded, onPolicyError, stepBudget: 3 });
    e.process(approved(1, 'a'));
    for (let t = 2; t < 40; t++) e.process(approve(t, 'a', `x${t}`));
    const d = e.process(pay(50, 'a', 1)).decision!;
    assert.deepEqual([d.allowed, d.rules, d.code], [false, [], 'step-budget'], onPolicyError);
    assert.match(d.errors[0]!, /policy 1: evaluation step budget exceeded/);
    // With room to evaluate, the same forbid fires.
    const roomy = new Engine({ ...guarded, onPolicyError });
    roomy.process(approved(1, 'a'));
    assert.deepEqual(roomy.process(pay(50, 'a', 1)).decision, { allowed: false, rules: [1], errors: [] });
  }

  // The decision rule itself: only a CedarEvaluationError is skippable.
  const [permit, forbid] = parse('permit (principal, action, resource);\nforbid (principal, action, resource) when { context.x };').policies;
  const event = pay(1, 'a', 1);
  const cx = (thrown: unknown) => ({ event, entities: event.entities, parents: () => [], hierarchy: undefined, provider: undefined, budget: undefined, temporal: () => { throw thrown; } });
  const broken = { ...forbid!, conditions: [{ unless: false, expr: { t: 'temporal', cond: { c: 'tp', v: { name: 't' } } } }] } as typeof forbid;
  const decide = (thrown: unknown) => authorize([permit!, broken!], cx(thrown), true);
  assert.equal(decide(new CedarEvaluationError('attribute not found')).allowed, true);
  for (const thrown of [new EngineLimitError('step-budget', 'budget'), new DogwoodError('anything else'), new RangeError('Maximum call stack size exceeded'), new TypeError('x is not a function'), 'a string', null, Object.create(null)]) {
    assert.equal(decide(thrown).allowed, false, thrown instanceof Error ? thrown.name : typeof thrown);
  }
  assert.equal(decide(new EngineLimitError('hierarchy-budget', 'too far')).code, 'hierarchy-budget');

  // A provider that fails in a way that used to escape as an ordinary error: a deny under `skip` with lazy evaluation too.
  const declarations = { availableProviders: { 'Risk::Flag': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'bool' } } } };
  const flagged = `permit (principal, action, resource);\nforbid (principal, action == Ops::Action::"Pay", resource) when { Risk::Flag(context.input.invoice) };`;
  for (const [name, implementation] of [
    ['throws an object with no prototype', () => { throw Object.create(null); }],
    ['a thenable whose `then` getter throws', () => ({ get then(): never { throw new Error('getter'); } })],
    ['a Proxy whose traps throw', () => new Proxy({}, { get() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } })],
  ] as const) {
    for (const evaluation of ['all', 'reached'] as const) for (const onPolicyError of ['deny', 'skip'] as const) {
      const e = new Engine({ policies: flagged, schema, eventSchema: pinned(), onPolicyError, providers: { declarations, implementations: { 'Risk::Flag': implementation as () => boolean }, evaluation } });
      assert.equal(e.process(pay(1, 'a', 1)).decision!.allowed, false, `${name}, ${evaluation}/${onPolicyError}, process`);
      assert.equal((await e.processAsync(pay(2, 'a', 1))).decision!.allowed, false, `${name}, ${evaluation}/${onPolicyError}, processAsync`);
    }
  }
});

test('G-03: the hierarchy walk is iterative, ends on a cycle, and has a budget', () => {
  // 300,000 parents of one entity: spreading them onto a stack was a RangeError, which `skip` then skipped.
  const wide = Array.from({ length: 300_000 }, (_, i) => `G::"g${i}"`);
  const parents = (id: string) => (id === 'U::"u"' ? wide : []);
  assert.equal(isIn('U::"u"', 'G::"g299999"', parents), true);
  assert.equal(isIn('U::"u"', 'G::"nope"', parents), false);
  // A chain 200,000 deep, and a cycle.
  const chain = (id: string) => { const n = Number(id); return n < 200_000 ? [String(n + 1)] : []; };
  assert.equal(isIn('0', '200000', chain), true);
  const cycle = (id: string) => [String((Number(id) + 1) % 5)];
  assert.equal(isIn('0', '7', cycle), false);
  assert.equal(isIn('3', '2', cycle), true);
  // More edges than any event the engine admits can hold: the walk stops, with a code.
  const dense = (id: string) => (Number(id) < 2000 ? Array.from({ length: 1000 }, (_, i) => String(2000 + (Number(id) * 7 + i) % 1999)).concat(String(Number(id) + 1)) : []);
  assert.throws(() => isIn('0', 'nowhere', dense), (e) => e instanceof EngineLimitError && e.code === 'hierarchy-budget');
  assert.ok(MAX_HIERARCHY_STEPS >= 10 * MAX_EVENT_VALUES);

  // Through the engine, in both modes: an event with that many parents is over the reference's bound on one event.
  const s = 'entity Group; entity User in [Group]; entity Doc; action read appliesTo { principal: [User], resource: [Doc] };';
  const p = 'permit (principal, action, resource);\nforbid (principal in Group::"banned", action, resource);';
  const request = (groups: number): Event => ({
    ts: 1, ns: 'Action', action: 'read', kind: 'request', principal: { type: 'User', id: 'm' }, resource: { type: 'Doc', id: 'd' },
    logged: new Map<string, Value>([['callerPrincipal', { k: 'entity', type: 'User', id: 'm' }], ['callerResource', { k: 'entity', type: 'Doc', id: 'd' }], ['requestId', 'r'], ['sessionId', 's']]),
    context: new Map(),
    entities: new Map([['User::"m"', { attrs: new Map(), parents: [...Array.from({ length: groups }, (_, i) => ({ type: 'Group', id: `g${i}` })), { type: 'Group', id: 'banned' }] }]]),
  });
  for (const onPolicyError of ['deny', 'skip'] as const) {
    const e = new Engine({ policies: p, schema: s, onPolicyError });
    assert.deepEqual(e.process(request(10_000)).decision, { allowed: false, rules: [1], errors: [] }, onPolicyError);
    const huge = e.process(request(200_000));
    assert.deepEqual([huge.recorded, huge.decision!.allowed], [false, false]);
    assert.match(huge.reason!, /event has more than the limit of 100000 values/);
  }
});

// ---------------------------------------------------------------- G-04: time per key, refusals that cannot be missed, gaps

test('G-04: one key\'s clock does not refuse another key\'s events, and every refusal is announced', () => {
  const refusals: [Event, string, Outcome][] = [];
  const e = new Engine({ ...guarded, onRefused: (ev, reason, outcome) => { refusals.push([ev, reason, outcome]); throw new Error('a callback cannot change anything'); } });
  // mallory stamps an event a year ahead; alice's approval, at the real time, is still recorded, and her payment is denied for it.
  assert.equal(e.process(pay(365 * 86400, 'mallory', 1)).recorded, true);
  assert.deepEqual(e.process(approved(11, 'alice')), { recorded: true });
  assert.deepEqual(e.process(pay(13, 'alice', 1)).decision, { allowed: false, rules: [1], errors: [] });
  assert.equal(refusals.length, 0);
  // A refused event of any kind reaches `onRefused`, with the caller's own object and the outcome `process` returns.
  const late = approved(5, 'alice'), unknown = { ...approved(20, 'alice'), kind: 'mystery' }, lateRequest = pay(5, 'alice', 1);
  const outcomes = [e.process(late), e.process(unknown), e.process(lateRequest)];
  assert.deepEqual(refusals.map(([ev]) => ev), [late, unknown, lateRequest]);
  assert.deepEqual(refusals.map(([, reason]) => reason), ['timestamp went backwards', 'unknown event kind \'mystery\'', 'timestamp went backwards']);
  refusals.forEach(([, , outcome], i) => assert.equal(outcome, outcomes[i]));
  assert.ok(outcomes.every((o) => o.recorded === false));
});

test('G-04: a refused history event opens a gap on its key, and decisions on that key are denied until it clears', () => {
  const store = new MemoryStore();
  const e = new Engine({ ...base, policies: threshold(3), store });
  assert.equal(e.process(pay(100, 'a', 1)).decision!.allowed, true);
  assert.deepEqual(e.gaps(), []);

  // Each cause: an event that does not conform, a timestamp behind the key's clock, a full key, an event over the size bound.
  const lost = e.process(malformed(150, 'a'));
  const gap: HistoryGap = { key: keyOf('a'), cause: 'field requestId has the wrong type', at: 150, clearsAt: 150 + 7200 + 1, count: 1 };
  assert.deepEqual(lost, { recorded: false, reason: 'field requestId has the wrong type', gap });
  assert.deepEqual(e.gaps(), [gap]);
  assert.deepEqual(e.gap(keyOf('a')), gap);
  assert.equal(e.gap(keyOf('b')), null);
  assert.equal(e.keyOf(pay(0, 'a', 1)), keyOf('a'));

  // Denied, with a code and a reason that names the gap; no policy is evaluated; the attempt is still history.
  const denied = e.process(pay(200, 'a', 1));
  assert.equal(denied.recorded, true);
  assert.deepEqual(denied.decision, {
    allowed: false, rules: [], code: 'history-gap',
    errors: ['the history of this partition key has a gap: a history event was refused at 150 (field requestId has the wrong type); decisions on the key are denied until the key\'s clock reaches 7351 or the gap is acknowledged (acknowledgeGap)'],
  });
  assert.equal(store.events(keyOf('a')).length, 2);
  // Other keys are not affected.
  assert.equal(e.process(pay(200, 'b', 1)).decision!.allowed, true);

  // A second refusal on the key: the latest time and cause, and a count.
  const second = e.process(approved(120, 'a'));
  // Its own timestamp is behind the key's clock, so it says nothing about when the event was lost, and neither does the clock of a key
  // that may have been idle: the gap has no date until the next event recorded on the key gives it one (G-32).
  assert.deepEqual(second.gap, { key: keyOf('a'), cause: 'timestamp went backwards', count: 2 });
  assert.match(e.process(pay(201, 'a', 1)).decision!.errors[0]!, /2 history events were refused, the latest at 201 \(timestamp went backwards\)/);
  assert.deepEqual(e.gap(keyOf('a')), { key: keyOf('a'), cause: 'timestamp went backwards', at: 201, clearsAt: 7402, count: 2 });

  // The edge: at `at + max_horizon` the lost event could still be in a window; one second later it could not.
  assert.equal(e.process(pay(7401, 'a', 1)).decision!.code, 'history-gap');
  const after = e.process(pay(7402, 'a', 1));
  assert.deepEqual(after.decision, { allowed: true, rules: [0], errors: [] });
  assert.deepEqual(e.gaps(), []);
  // A history event moves the key's clock just as well, and so does `prune`.
  e.process(malformed(8000, 'a'));
  assert.equal(e.gap(keyOf('a'))!.clearsAt, 15201);
  e.process(approved(15200, 'a'));
  assert.equal(e.gap(keyOf('a'))!.count, 1);
  e.process(approved(15201, 'a'));
  assert.equal(e.gap(keyOf('a')), null);
  e.process(malformed(15300, 'a'));
  e.prune(15300 + 7200);
  assert.notEqual(e.gap(keyOf('a')), null);
  // One second later it is gone, and only then may the key be forgotten: a key with an open gap is never dropped.
  assert.equal(e.prune(15300 + 7200, { dropEmptyKeys: true }).keys, 1, 'b, which has no gap');
  assert.deepEqual(e.prune(15300 + 7201, { dropEmptyKeys: true }), { events: 0, keys: 1, gaps: 0, gapOnlyKeys: 0 });
  assert.deepEqual(e.gaps(), []);

  // An event that had no usable timestamp on a key with no history: the gap is dated by the next event recorded.
  const f = new Engine({ ...base, policies: threshold(3) });
  assert.deepEqual(f.process({ ...malformed(0, 'n'), ts: NaN }).gap, { key: keyOf('n'), cause: 'timestamp is not an integer', count: 1 });
  assert.equal(f.process(pay(500, 'n', 1)).decision!.code, 'history-gap');
  assert.deepEqual(f.gap(keyOf('n')), { key: keyOf('n'), cause: 'timestamp is not an integer', at: 500, clearsAt: 7701, count: 1 });
});

test('G-04: a full key, an oversized event and a failing store open gaps too; a decision event never does', () => {
  const e = new Engine({ ...base, policies: threshold(100), historyLimit: 2, maxEventBytes: 4000 });
  e.process(approved(1, 'a'));
  e.process(approved(2, 'a'));
  assert.deepEqual(e.process(approved(3, 'a')).gap, { key: keyOf('a'), cause: 'history is full', at: 3, clearsAt: 7204, count: 1 });
  const big = approved(4, 'b', 'x'.repeat(3000));
  const refused = e.process(big);
  assert.match(refused.reason!, /the event is larger than maxEventBytes \(about \d+ bytes; the limit is 4000\)/);
  assert.equal(refused.gap!.key, keyOf('b'));
  // A refused decision event is a deny already, and leaves no gap.
  const c = new Engine({ ...base, policies: threshold(100), historyLimit: 1 });
  assert.equal(c.process(pay(1, 'c', 1)).decision!.allowed, true);
  const full = c.process(pay(2, 'c', 1));
  assert.deepEqual([full.recorded, full.decision!.allowed, full.gap], [false, false, undefined]);
  assert.deepEqual(c.process({ ...pay(0, 'c', 1), ts: 1.5 }).gap, undefined);
  assert.deepEqual(c.gaps(), []);
  // A store that throws: the gap is still opened, on the store, when it can be.
  let broken = false;
  const flaky = new (class extends MemoryStore { override record(r: Parameters<MemoryStore['record']>[0]) { if (broken) throw new Error('disk on fire'); return super.record(r); } })();
  const g = new Engine({ ...base, policies: threshold(100), store: flaky });
  broken = true;
  assert.deepEqual(g.process(approved(9, 'a')), { recorded: false, reason: 'disk on fire', gap: { key: keyOf('a'), cause: 'disk on fire', count: 1 } }, 'a key with no clock: the gap has no date yet');
  broken = false;
  assert.equal(g.process(pay(10, 'a', 1)).decision!.code, 'history-gap');
});

test('G-04: an event that cannot be attributed to a key opens no gap on any key', () => {
  const refusals: string[] = [];
  const e = new Engine({ ...base, policies: threshold(3), onRefused: (_, reason) => refusals.push(reason) });
  const forged = approved(1, 'mallory');
  forged.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'alice' });
  const missing = approved(1, 'alice');
  missing.logged.delete('callerPrincipal');
  const wrongType = approved(1, 'alice');
  wrongType.logged.set('callerPrincipal', 'Ops::Agent::"alice"');
  const noScope = { ...approved(1, 'alice') };
  delete noScope.principal;
  const cases: Event[] = [
    forged, missing, wrongType, noScope,
    { ...approved(1, 'alice'), logged: new Map() },
    { ...approved(1, 'alice'), logged: 'garbage' as unknown as Event['logged'] },
  ];
  for (const ev of cases) {
    const o = e.process(ev);
    assert.equal(o.recorded, false);
    assert.equal(o.gap, undefined, o.reason);
    assert.equal(o.gapError, undefined);
  }
  assert.equal(refusals.length, cases.length, 'each was still reported');
  assert.deepEqual(e.gaps(), []);
  for (const who of ['alice', 'mallory']) assert.equal(e.process(pay(2, who, 1)).decision!.allowed, true, `${who} is not locked out`);
  // The same events, malformed in a part that does not key them, are attributed: the pin is read from the event as given.
  const oversized = approved(3, 'alice');
  oversized.logged.set('extra', { k: 'set', items: Array.from({ length: MAX_EVENT_VALUES }, () => true) });
  const o = e.process(oversized);
  assert.match(o.reason!, /event has more than the limit of 100000 values/);
  assert.equal(o.gap!.key, keyOf('alice'));
});

test('G-04: acknowledgeGap clears a gap, which never clears by itself without max_horizon; \'report\' is the old behaviour', async () => {
  let asked = 0;
  const declarations = { availableProviders: { 'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } };
  const policies = `permit (principal, action == Ops::Action::"Pay", resource) when { Risk::Check(context.input.invoice).ok };\npermit (principal, action == Ops::Action::"Approve", resource);`;
  const options: Options = { policies, schema, eventSchema: pinned(''), providers: { declarations, implementations: { 'Risk::Check': () => { asked++; return { ok: true }; } } } };
  const e = new Engine(options);
  const lost = e.process(malformed(10, 'a'));
  assert.deepEqual(lost.gap, { key: keyOf('a'), cause: 'field requestId has the wrong type', at: 10, count: 1 });
  // No max_horizon: however far the key's clock runs, the gap stays, and no provider is asked for a gap-denied decision.
  for (const ts of [11, 1_000_000, 2 ** 40]) {
    const d = e.process(pay(ts, 'a', 1)).decision!;
    assert.equal(d.code, 'history-gap');
    assert.match(d.errors[0]!, /denied until the gap is acknowledged \(acknowledgeGap\)$/);
  }
  assert.equal((await e.processAsync(pay(2 ** 40, 'a', 1))).decision!.code, 'history-gap');
  assert.equal(asked, 0);
  assert.deepEqual(e.prune(2 ** 41), { events: 0, keys: 0, gaps: 1, gapOnlyKeys: 0 });
  assert.equal(e.gaps().length, 1);
  // A gap denial is the engine failing closed: `onPolicyError: 'skip'` does not skip it.
  const skipping = new Engine({ ...options, onPolicyError: 'skip' });
  skipping.process(malformed(10, 'a'));
  assert.equal(skipping.process(pay(11, 'a', 1)).decision!.code, 'history-gap');
  // The operator's way out.
  assert.deepEqual(e.acknowledgeGap(keyOf('a')), { key: keyOf('a'), cause: 'field requestId has the wrong type', at: 10, count: 1 });
  assert.equal(e.acknowledgeGap(keyOf('a')), null);
  assert.equal(e.acknowledgeGap(keyOf('never seen')), null);
  assert.equal(e.process(pay(2 ** 40, 'a', 1)).decision!.allowed, true);
  assert.equal(asked, 1);
  // Over a store that tracks no gaps the engine keeps them itself, so there is always something to ask.
  assert.equal(new Engine({ ...options, store: { record: () => ({ recorded: false, reason: 'no' }) } }).acknowledgeGap('k'), null);

  // 'report': exactly what the engine did before there were gaps, and what the reference does.
  const reporting = new Engine({ ...options, onHistoryGap: 'report' });
  assert.deepEqual(reporting.process(malformed(10, 'a')), { recorded: false, reason: 'field requestId has the wrong type' });
  assert.deepEqual(reporting.process(pay(11, 'a', 1)).decision, { allowed: true, rules: [0], errors: [] });
  assert.deepEqual(reporting.gaps(), []);
  assert.throws(() => new Engine({ ...options, onHistoryGap: 'ignore' as 'report' }), /onHistoryGap must be one of 'deny', 'report'/);
  // On random traces the two modes differ in gap denials and in nothing else.
  for (let seed = 1; seed <= 4; seed++) {
    const strict = new Engine(base), lenient = new Engine({ ...base, onHistoryGap: 'report' });
    for (const ev of randomTrace(rng(seed), 300)) {
      const s = strict.process(ev), l = lenient.process(ev);
      assert.equal(s.recorded, l.recorded);
      assert.equal(s.reason, l.reason);
      if (s.decision?.code !== 'history-gap') assert.deepEqual(s.decision, l.decision);
    }
  }
});

// ---------------------------------------------------------------- G-07, G-08: limits per key, in events and bytes

test('G-07: with the default event schema one principal cannot fill the store for everyone', () => {
  const s = 'namespace App { entity User; entity Doc; action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } }; }';
  const read = (ts: number, who: string) => parseTraceLine(`@${ts} scope(principal: App::User::"${who}", resource: App::Doc::"d") request_context(input: { document: "x" }) App::Action::"Read"::request(input: { document: "x" }, callerPrincipal: App::User::"${who}", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")`);
  const store = new MemoryStore();
  const e = new Engine({ policies: 'permit (principal == App::User::"alice", action, resource);', schema: s, historyLimit: 500, store });
  for (let t = 0; t < 600; t++) e.process(read(t, 'mallory'));
  assert.equal(store.size, 500, 'mallory filled her own key and no more');
  assert.equal(e.process(read(600, 'mallory')).reason, 'history is full');
  assert.deepEqual(e.process(read(86_400, 'alice')), { recorded: true, decision: { allowed: true, rules: [0], errors: [] } });
});

test('G-08: one event and one key\'s history are bounded in bytes', () => {
  const store = new MemoryStore();
  const e = new Engine({ ...base, policies: threshold(1000), maxEventBytes: 8000, maxWindowBytes: 10_000, store, onHistoryGap: 'report' });
  // The estimate the engine makes as it copies an event is the one the store would make itself.
  for (const ev of randomTrace(rng(3), 50)) assert.equal(snapshot(readEvent(ev)).bytes, estimateBytes(ev));
  // The size of an event is the heap its copy holds (test/heap-accounting.test.ts): kilobytes for the smallest.
  const small = estimateBytes(pay(0, 'a', 1));
  assert.ok(small > 1500 && small < 4000, `${small}`);
  assert.match(e.process(pay(1, 'a', 1, 'x'.repeat(4000))).reason!, /larger than maxEventBytes/);
  let recorded = 0;
  for (let t = 2; t < 40; t++) if (e.process(pay(t, 'a', 1)).recorded) recorded++;
  assert.equal(recorded, Math.floor(10_000 / small));
  const full = e.process(pay(50, 'a', 1));
  assert.deepEqual([full.recorded, full.decision!.allowed], [false, false]);
  assert.match(full.reason!, /history is full: the key's events would take more than maxWindowBytes \(10000 bytes\)/);
  assert.ok(store.events(keyOf('a')).reduce((n, ev) => n + estimateBytes(ev), 0) <= 10_000);
  // Another key has its own room, and expiry makes room.
  assert.equal(e.process(pay(50, 'b', 1)).recorded, true);
  assert.equal(e.process(pay(50 + 7201, 'a', 1)).recorded, true);
  assert.equal(store.events(keyOf('a')).length, 1);
  // The reference's bounds on one event hold whatever the options say.
  const unbounded = new Engine({ ...base, maxEventBytes: Infinity, maxWindowBytes: Infinity });
  const many = pay(1, 'a', 1);
  many.context.set('extra', { k: 'set', items: Array.from({ length: MAX_EVENT_VALUES }, () => true) });
  assert.match(unbounded.process(many).reason!, /event has more than the limit of 100000 values/);
  // (Built in place: the trace reader takes no line that long.)
  const long16 = pay(1, 'a', 1);
  long16.context.set('extra', 'x'.repeat(16 * 1024 * 1024));
  assert.match(unbounded.process(long16).reason!, /event strings total more than the limit of 16777216 characters/);
  assert.throws(() => pay(1, 'a', 1, 'x'.repeat(16 * 1024 * 1024)), /a trace line longer than the limit of 16777216 characters/);
  let deep: Value = 'leaf';
  for (let i = 0; i < 130; i++) deep = { k: 'set', items: [deep] };
  const nested = pay(1, 'a', 1);
  nested.context.set('extra', deep);
  assert.match(unbounded.process(nested).reason!, /event value nested deeper than the limit of 128/);
  for (const bad of [-1, NaN, 1.5]) assert.throws(() => new Engine({ ...base, maxEventBytes: bad }), /maxEventBytes must be/);
});

// ---------------------------------------------------------------- G-12: the waiting room is bounded

test('G-12: waiting processAsync decisions are bounded per key and in all, and share one copy of their key\'s history', async () => {
  const declarations = { availableProviders: { 'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } };
  const policies = `permit (principal, action == Ops::Action::"Pay", resource) when { Risk::Check(context.input.invoice).ok };`;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const store = new MemoryStore();
  const e = new Engine({ policies, schema, eventSchema: pinned(), store, maxPendingPerKey: 3, maxPending: 5, providers: { declarations, implementations: { 'Risk::Check': () => gate.then(() => ({ ok: true })) } } });
  const a = Array.from({ length: 5 }, (_, i) => e.processAsync(pay(i, 'a', 1)));
  const b = Array.from({ length: 3 }, (_, i) => e.processAsync(pay(i, 'b', 1)));
  // Over the limit: recorded (it is an attempt), and denied at once with a code, not queued.
  const full = { allowed: false, rules: [], errors: ['too many calls are waiting on this key (the limit is 3)'], code: 'queue-full' };
  assert.deepEqual(await Promise.race([a[3]!, a[4]!]), { recorded: true, decision: full });
  assert.deepEqual(await a[4]!, { recorded: true, decision: full });
  assert.deepEqual(await b[2]!, { recorded: true, decision: { ...full, errors: ['too many calls are waiting (the limit is 5 over all keys)'] } });
  assert.equal(store.size, 8);
  // `process` does not wait, so it is not limited.
  assert.equal(e.process(approved(9, 'a')).recorded, true);
  release();
  for (const o of await Promise.all([...a.slice(0, 3), ...b.slice(0, 2)])) assert.deepEqual(o, { recorded: true, decision: { allowed: true, rules: [0], errors: [] } });
  // The room is free again.
  assert.equal((await e.processAsync(pay(20, 'a', 1))).decision!.allowed, true);

  // The queue itself.
  const q = new KeyedQueue({ maxPerKey: 2, maxTotal: 3 });
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  const first = q.run('k', () => held), second = q.run('k', async () => 2);
  await assert.rejects(q.run('k', async () => 3), (err) => err instanceof EngineLimitError && err.code === 'queue-full');
  const other = q.run('j', async () => 4);
  assert.equal(q.pending, 3);
  await assert.rejects(q.run('i', async () => 5), /the limit is 3 over all keys/);
  open();
  await Promise.all([first, second, other]);
  assert.equal(q.pending, 0);
  assert.equal(q.full('k'), null);
  // An abandoned task gives its place back.
  const slow = q.run('k', () => new Promise<void>((r) => setTimeout(r, 30)));
  await assert.rejects(q.run('k', async () => 1, 5), /gave up after waiting 5 ms/);
  assert.equal(q.pending, 1);
  await slow;

  // Sharing: 200 decisions waiting on a key with 2,000 events hold one copy of them, not 200.
  const sharing = new Engine({ policies, schema, eventSchema: pinned(''), maxPendingPerKey: 1000, providers: { declarations, implementations: { 'Risk::Check': ([invoice]) => (invoice === 'slow' ? new Promise((r) => setTimeout(() => r({ ok: true }), 20)) : { ok: true }) } } });
  for (let t = 0; t < 2000; t++) sharing.process(approved(t, 'a'));
  const internals = sharing as unknown as { shared: Map<string, { events: Event[]; waiters: number }> };
  const waiting = [sharing.processAsync(pay(2000, 'a', 1, 'slow')), ...Array.from({ length: 199 }, (_, i) => sharing.processAsync(pay(2001 + i, 'a', 1)))];
  assert.deepEqual([...internals.shared.values()].map((s) => [s.events.length, s.waiters]), [[2200, 200]]);
  assert.ok((await Promise.all(waiting)).every((o) => o.decision!.allowed));
  assert.equal(internals.shared.size, 0, 'and it is let go when the last of them is decided');
});

// ---------------------------------------------------------------- G-13: macro expansion is bounded before the work

test('G-13: macro expansion is charged for what it would build, as the reference charges it', () => {
  const s = 'entity U; action a appliesTo { principal: [U], resource: [U], context: { b: Bool } };';
  const nest = (k: number): string => (k === 0 ? 'context.b' : `dbl(${nest(k - 1)})`);
  const policies = (k: number) => `def cedar dbl(?x) { ?x && ?x };\npermit (principal, action, resource) when { ${nest(k)} };`;
  assert.equal(MAX_EXPANSION_NODES, 1_000_000);
  // The reference loads 17 levels (786,443 nodes charged) and refuses 18 (1,572,876); recorded from its CLI.
  assert.doesNotThrow(() => new Engine({ policies: policies(17), schema: s }));
  const started = performance.now();
  for (const k of [18, 19, 30]) assert.throws(() => new Engine({ policies: policies(k), schema: s }), /macro expansion exceeds the node budget of 1000000/, `${k} levels`);
  // Deeper than that the text itself is refused, as the reference refuses it (recorded from its CLI): 31 calls by the tree they parse to, 32 by their brackets.
  assert.throws(() => new Engine({ policies: policies(31), schema: s }), /expression nested deeper than the limit of 32/, '31 levels');
  for (const k of [32, 60]) assert.throws(() => new Engine({ policies: policies(k), schema: s }), /nesting exceeds the maximum depth of 32/, `${k} levels`);
  assert.ok(performance.now() - started < 2000, 'refused before the tree is built');
  // The budget is one for the policy set, not one per condition, and temporal macros are charged the same way.
  const eight = Array.from({ length: 8 }, () => `permit (principal, action, resource) when { ${nest(15)} };`).join('\n');
  assert.throws(() => new Engine({ policies: `def cedar dbl(?x) { ?x && ?x };\n${eight}`, schema: s }), /node budget/);
  assert.doesNotThrow(() => new Engine({ policies: policies(10), schema: s }));
});

// ---------------------------------------------------------------- G-14: options are own properties

test('G-14: no option is read through the prototype chain', () => {
  const proto = Object.prototype as Record<string, unknown>;
  const polluted: Record<string, unknown> = {
    onPolicyError: 'skip', onHistoryGap: 'report', historyLimit: 0, maxEventBytes: 1, maxWindowBytes: 1, stepBudget: 1, monotonicTime: false,
    maxPendingPerKey: 0, maxPending: 0, store: { record: () => ({ recorded: true, decision: { allowed: true, rules: [], errors: [] } }) },
    maxEvents: 0, maxBytes: 0, dropEmptyKeys: true, evaluation: 'reached', timeoutMs: 1,
  };
  const overflow = `permit (principal, action, resource);
forbid (principal, action == Ops::Action::"Pay", resource) when { context.input.amount + 9223372036854775807 > 0 };
forbid (principal, action == Ops::Action::"Pay", resource) when temporal { formerly within 1h Ops::Action::"Approve"::response{ input.invoice: context.input.invoice } };`;
  for (const [k, v] of Object.entries(polluted)) proto[k] = v;
  try {
    const e = new Engine({ policies: overflow, schema, eventSchema: pinned() });
    // Not skipped, not refused for a limit of 0 or 1, in time order, in the engine's own store.
    assert.deepEqual(e.process(approved(5, 'a')), { recorded: true });
    const d = e.process(pay(6, 'a', 1)).decision!;
    assert.equal(d.allowed, false);
    assert.match(d.errors.join(), /policy 1: /);
    assert.equal(d.code, undefined);
    assert.equal(e.process(approved(1, 'a')).reason, 'timestamp went backwards');
    assert.equal(e.process(pay(7, 'a', 1)).decision!.code, 'history-gap', 'the gap mode is the default, not the inherited one');
    assert.deepEqual(e.prune(8), { events: 0, keys: 0, gaps: 1, gapOnlyKeys: 0 });
    assert.equal(e.gaps().length, 1, 'dropEmptyKeys was not inherited either');
  } finally {
    for (const k of Object.keys(polluted)) delete proto[k];
  }
  // An options object with a prototype of its own: inherited options are not options.
  const inherited = Object.create({ onPolicyError: 'skip' }) as Options;
  Object.assign(inherited, { policies: overflow, schema, eventSchema: pinned() });
  assert.equal(new Engine(inherited).process(pay(1, 'a', 1)).decision!.allowed, false);
  // Options are read once: changing the object afterwards changes nothing.
  const mutable: Options = { policies: overflow, schema, eventSchema: pinned() };
  const fixed = new Engine(mutable);
  mutable.onPolicyError = 'skip';
  assert.equal(fixed.process(pay(1, 'a', 1)).decision!.allowed, false);
  // Names like `__proto__` and `constructor` in a trace are data.
  const ev = parseTraceLine('@1 scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") request_context(input: { __proto__: { admin: true }, constructor: "c", invoice: "i", amount: 1 }) Ops::Action::"Pay"::request(input: { invoice: "i", amount: 1 }, __proto__: "p", callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "r")');
  assert.equal(ev.logged.get('__proto__'), 'p');
  const input = ev.context.get('input') as Extract<Value, { k: 'record' }>;
  assert.deepEqual([...input.fields.keys()], ['__proto__', 'constructor', 'invoice', 'amount']);
  assert.equal(({} as { admin?: boolean }).admin, undefined);
});

// ================================================================ the second review (G-26 to G-34)
// G-26 is in test/trace-linearity.test.ts and G-28 in test/heap-accounting.test.ts.

// ---------------------------------------------------------------- G-32: gaps are inside the limits, dated safely, and attributed when there is one key

test('G-32: gaps count against the store\'s limit; with no room for a new key the store opens its store-wide gap, and drops none', () => {
  const store = new MemoryStore({ maxBytes: 40_000 });
  const e = new Engine({ ...base, policies: threshold(100), store });
  assert.equal(e.process(pay(10, 'a', 1)).decision!.allowed, true);
  // Refused history events, a principal each: each leaves a key that holds a gap and nothing else, and each is counted.
  let perKey = 0;
  const opened: HistoryGap[] = [];
  for (let i = 0; opened.at(-1)?.storeWide !== true; i++) {
    const before = store.byteSize;
    opened.push(e.process(malformed(20, `p${i}`)).gap!);
    if (i === 0) perKey = store.byteSize - before;
    assert.ok(i < 200, 'the store filled');
  }
  const own = opened.length - 1;
  assert.ok(perKey > 600 && perKey < 1200, `a key that holds only a gap is counted at ${perKey} bytes`);
  assert.ok(own >= 35 && own <= 70, `${own} keys fitted`);
  assert.ok(store.byteSize <= 40_000, `${store.byteSize}`);
  assert.equal(store.keysHeld, own + 1);
  // The one it had no room for is not forgotten: it is the store-wide gap, which says so.
  const wide: HistoryGap = { key: STORE_WIDE, cause: 'a history event was refused (the store had no room to keep the reason)', count: 1, storeWide: true };
  assert.deepEqual(opened.at(-1), wide, 'it takes no date from an event: the store has no one clock to hold a timestamp against');
  assert.deepEqual(e.process(malformed(25, 'another')).gap, { ...wide, count: 2 });
  assert.equal(store.keysHeld, own + 1, 'and it costs nothing more');
  assert.equal(e.gaps().length, own + 1);
  assert.deepEqual(e.gap(STORE_WIDE), { ...wide, count: 2 });
  // A full store refuses every event, so every decision is denied already. When there is room again
  // (here: thirty gaps acknowledged; a key that never recorded an event goes with its gap), the store-wide gap still stands:
  for (let i = 0; i < 30; i++) assert.equal(e.acknowledgeGap(keyOf(`p${i}`))!.count, 1);
  assert.equal(store.keysHeld, own + 1 - 30);
  // `prune(now)` says what is left, and dates what had no date: the store-wide gap, and the gaps of keys that have no clock.
  assert.deepEqual(e.prune(30, { dropEmptyKeys: true }), { events: 0, keys: 0, gaps: own - 30 + 1, gapOnlyKeys: own - 30 });
  // a key the store held when it opened is not under it (the lost event was not that key's: it would have got the gap);
  assert.deepEqual(e.process(pay(31, 'a', 1)).decision, { allowed: true, rules: [0], errors: [] });
  // a key with a gap of its own shows its own;
  assert.equal(e.gap(keyOf('p32'))!.storeWide, undefined);
  // and every other key is under it: one the store never saw, and one it dropped and so can no longer vouch for.
  for (const who of ['never-seen', 'p0']) {
    assert.deepEqual(e.gap(keyOf(who)), { ...wide, count: 2, at: 30, clearsAt: 7231 });
    const d = e.process(pay(32, who, 1)).decision!;
    assert.equal(d.code, 'history-gap');
    assert.match(d.errors[0]!, /^the history store has a store-wide gap, which covers this partition key: 2 history events were refused, the latest at 30 and the store had no room to record on which key/);
  }
  // It ends as any gap does: acknowledged, or aged out under `prune(now)`.
  assert.deepEqual(e.acknowledgeGap(STORE_WIDE), { ...wide, count: 2, at: 30, clearsAt: 7231 });
  assert.equal(e.acknowledgeGap(STORE_WIDE), null);
  assert.equal(e.process(pay(33, 'never-seen', 1)).decision!.allowed, true);

  // `prune` removes what has aged out: the gaps, the store-wide one, and the keys that held nothing else.
  const aged = new MemoryStore({ maxBytes: 12_000 });
  const f = new Engine({ ...base, policies: threshold(100), store: aged });
  let n = 0;
  while (f.process(malformed(50, `q${n}`)).gap!.storeWide !== true) n++;
  assert.equal(aged.keysHeld, n);
  assert.deepEqual(f.prune(50), { events: 0, keys: 0, gaps: n + 1, gapOnlyKeys: n }, 'dated now');
  assert.deepEqual(f.prune(50 + 7200), { events: 0, keys: 0, gaps: n + 1, gapOnlyKeys: n }, 'not yet: the lost events could still be in a window');
  assert.equal(f.gaps().length, n + 1);
  assert.deepEqual(f.prune(50 + 7201, { dropEmptyKeys: true }), { events: 0, keys: n, gaps: 0, gapOnlyKeys: 0 });
  assert.deepEqual([f.gaps(), aged.keysHeld, aged.byteSize, aged.size], [[], 0, 0, 0]);

  // A reason is cut to a bounded length, and a store with room for the gap but not for the reason keeps the gap.
  const long200 = new Engine({ ...base, policies: threshold(100), maxEventBytes: 3000 });
  const cut = long200.process({ ...approved(1, 'a'), action: 'x'.repeat(5000) });
  assert.equal(cut.gap!.cause, `unknown action Ops::Action::"${'x'.repeat(64)}... (5000 characters)"`, 'a caller\'s text is quoted by its beginning');
  const store2 = new MemoryStore({ maxBytes: 4200 });
  const tight = new Engine({ ...base, policies: threshold(100), store: store2 });
  assert.equal(tight.process(approved(1, 'a')).recorded, true);
  const kept = tight.process(malformed(2, 'a')).gap!;
  assert.ok(kept.cause === 'field requestId has the wrong type' || kept.cause === 'a history event was refused (the store had no room to keep the reason)', kept.cause);
  assert.equal(tight.gap(keyOf('a'))!.count, 1);
  const direct = new MemoryStore();
  assert.equal(direct.openGap('k', 'y'.repeat(1000), 5, { historyLimit: 10, monotonicTime: true }).cause, `${'y'.repeat(MAX_GAP_CAUSE_LENGTH)}...`);
});

test('G-32: a gap is dated by the lost event when its timestamp can be trusted, and otherwise by the next event on the key, never by an idle clock', () => {
  const horizon: Options = { ...base, eventSchema: pinned('1h'), policies: GUARDED };
  // The reviewer's case: the key was last written at 100; the response arrives at 4100 stamped 0.
  const e = new Engine(horizon);
  assert.equal(e.process(approve(100, 'a')).recorded, true);
  const lost = e.process(approved(0, 'a', 'inv9'));
  // Not dated at the key's clock (100), which would have the gap over at 3701 while the fact it lost is 4000 seconds younger.
  assert.deepEqual(lost, { recorded: false, reason: 'timestamp went backwards', gap: { key: keyOf('a'), cause: 'timestamp went backwards', count: 1 } });
  const d = e.process(pay(4101, 'a', 1, 'inv9'));
  assert.equal(d.decision!.code, 'history-gap');
  assert.deepEqual(e.gap(keyOf('a')), { key: keyOf('a'), cause: 'timestamp went backwards', count: 1, at: 4101, clearsAt: 4101 + 3600 + 1 });
  // The control: had the response been recorded at 4100, the Pay is denied by the policy. The gap denies no less.
  const control = new Engine(horizon);
  control.process(approve(100, 'a'));
  control.process(approved(4100, 'a', 'inv9'));
  assert.deepEqual(control.process(pay(4101, 'a', 1, 'inv9')).decision, { allowed: false, rules: [1], errors: [] });
  assert.equal(e.process(pay(4101 + 3600, 'a', 1, 'inv9')).decision!.code, 'history-gap');
  assert.equal(e.process(pay(4101 + 3601, 'a', 1, 'inv9')).decision!.allowed, true);

  // A timestamp at or after the key's clock is the event's own time: the gap is dated there, and clears a horizon later.
  const usable = new Engine(horizon);
  usable.process(approve(100, 'a'));
  assert.deepEqual(usable.process(malformed(150, 'a')).gap, { key: keyOf('a'), cause: 'field requestId has the wrong type', count: 1, at: 150, clearsAt: 3751 });
  assert.equal(usable.process(pay(3750, 'a', 1)).decision!.code, 'history-gap');
  assert.equal(usable.process(pay(3751, 'a', 1)).decision!.allowed, true);
  // A later loss moves the date later; one without a usable time takes the date away until the next event. It never moves earlier.
  const moving = new Engine(horizon);
  moving.process(approve(100, 'a'));
  assert.equal(moving.process(malformed(150, 'a')).gap!.at, 150);
  assert.equal(moving.process(malformed(120, 'a')).gap!.at, 150, 'an earlier loss does not move it back');
  assert.equal(moving.process(malformed(300, 'a')).gap!.at, 300);
  assert.deepEqual(moving.process(approved(50, 'a')).gap, { key: keyOf('a'), cause: 'timestamp went backwards', count: 4 });
  assert.deepEqual(moving.process({ ...malformed(0, 'a'), ts: NaN }).gap, { key: keyOf('a'), cause: 'timestamp is not an integer', count: 5 });
  assert.equal(moving.process(malformed(400, 'a')).gap!.at, undefined, 'still undated: one of its events had no time');
  moving.process(approve(500, 'a'));
  assert.deepEqual(moving.gap(keyOf('a')), { key: keyOf('a'), cause: 'field requestId has the wrong type', count: 6, at: 500, clearsAt: 4101 });
  // `prune(now)` is the other thing that says what time it is.
  const pruned = new Engine(horizon);
  pruned.process(approve(100, 'a'));
  pruned.process(approved(0, 'a'));
  pruned.prune(9000);
  assert.deepEqual(pruned.gap(keyOf('a')), { key: keyOf('a'), cause: 'timestamp went backwards', count: 1, at: 9000, clearsAt: 12_601 });
});

test('a store that tracks no gaps: the engine keeps the gap of a lost history event itself and denies, by process and by processAsync', async () => {
  /** A store with `record` and nothing else: what a caller's own store is before it takes part in gap tracking. */
  const bare = (): HistoryStore => { const inner = new MemoryStore(); return { record: (r) => inner.record(r) }; };
  const a = keyOf('a');
  const refusals: string[] = [];
  const e = new Engine({ ...guarded, store: bare(), onRefused: (_, why) => refusals.push(why) });
  assert.equal(e.process(pay(10, 'a', 1)).decision!.allowed, true);
  // The approval arrives stamped behind the key's clock, and the store refuses it: the fact the forbid needs is lost.
  const lost = e.process(approved(9, 'a'));
  assert.deepEqual(lost, { recorded: false, reason: 'timestamp went backwards', gapError: { key: a, cause: 'timestamp went backwards', error: 'the history store does not track gaps', held: true } });
  assert.match(refusals[0]!, /^timestamp went backwards; the history store could not record the gap this leaves on partition key .* \(the history store does not track gaps\): this engine is keeping it in memory and denies decisions on its account; no other engine on the store does, and it is gone when the process ends$/);
  // Held, with no date: the engine does not know the key's clock in someone else's store.
  assert.deepEqual(e.gaps(), [{ key: a, cause: 'timestamp went backwards', count: 1 }]);
  assert.deepEqual(e.gap(a), { key: a, cause: 'timestamp went backwards', count: 1 });
  assert.equal(e.gap(keyOf('b')), null);

  // The payment the approval should have stopped: denied for the gap, and recorded.
  const sync = e.process(pay(11, 'a', 1));
  assert.deepEqual([sync.recorded, sync.decision!.allowed, sync.decision!.rules, sync.decision!.code], [true, false, [], 'history-gap']);
  assert.match(sync.decision!.errors[0]!, /^the history of this partition key has a gap: a history event was refused at 11 \(timestamp went backwards\); decisions on the key are denied until the key's clock reaches 7212 or the gap is acknowledged/);
  const later = await e.processAsync(pay(12, 'a', 1));
  assert.deepEqual([later.recorded, later.decision!.allowed, later.decision!.code], [true, false, 'history-gap']);
  // The first event recorded on the key after the loss dated the gap: it clears max_horizon (2h) and a second after that.
  assert.deepEqual(e.gap(a), { key: a, cause: 'timestamp went backwards', at: 11, clearsAt: 11 + 7200 + 1, count: 1 });
  // Another key is not under it.
  assert.equal(e.process(pay(12, 'b', 1)).decision!.allowed, true);
  assert.equal((await e.processAsync(pay(12, 'b', 1))).decision!.allowed, true);
  // The edge is a store's: still a gap one second before, none at `clearsAt`.
  assert.equal(e.process(pay(7211, 'a', 1)).decision!.code, 'history-gap');
  assert.equal(e.process(pay(7212, 'a', 1)).decision!.allowed, true);
  assert.deepEqual(e.gaps(), []);

  // A second loss takes the date away again, and a recorded history-only event dates it as a request does.
  const again = new Engine({ ...guarded, store: bare() });
  again.process(malformed(5, 'a'));
  again.process(pay(20, 'a', 1));
  assert.equal(again.gap(a)!.at, 20);
  again.process(malformed(21, 'a'));
  assert.deepEqual(again.gap(a), { key: a, cause: 'field requestId has the wrong type', count: 2 });
  assert.equal(again.process(approved(30, 'a', 'other')).recorded, true);
  assert.deepEqual(again.gap(a), { key: a, cause: 'field requestId has the wrong type', at: 30, clearsAt: 30 + 7200 + 1, count: 2 });
  assert.equal((await again.processAsync(pay(7230, 'a', 1))).decision!.code, 'history-gap');
  // The operator's way out, and `prune` for a key nothing is written to.
  assert.equal(again.acknowledgeGap(a)!.count, 2);
  assert.equal(again.acknowledgeGap(a), null);
  assert.equal(again.process(pay(7231, 'a', 1)).decision!.allowed, true);
  again.process(malformed(7232, 'c'));
  again.prune(8000);
  assert.deepEqual(again.gap(keyOf('c')), { key: keyOf('c'), cause: 'field requestId has the wrong type', at: 8000, clearsAt: 8000 + 7200 + 1, count: 1 });
  again.prune(8000 + 7200);
  assert.equal(again.gaps().length, 1);
  again.prune(8000 + 7201);
  assert.deepEqual(again.gaps(), []);
  // With no max_horizon nothing clears by itself.
  const forever = new Engine({ ...guarded, eventSchema: pinned(''), store: bare() });
  forever.process(malformed(5, 'a'));
  assert.equal(forever.process(pay(2 ** 40, 'a', 1)).decision!.code, 'history-gap');
  assert.deepEqual(forever.gap(a), { key: a, cause: 'field requestId has the wrong type', at: 2 ** 40, count: 1 });

  // A store that asks for the decision and then refuses the event has recorded nothing: the gap is as it was.
  // (One that did move would be cleared by an event stamped far ahead that never entered history.)
  let commits = true;
  const kept = new MemoryStore();
  const flaky: HistoryStore = {
    record: (r) => {
      if (commits) return kept.record(r);
      r.decide?.({ events: [r.event], start: 0 }, r.event);
      return { recorded: false, reason: 'the commit failed' };
    },
  };
  const k = new Engine({ ...guarded, store: flaky });
  k.process(malformed(5, 'a'));
  commits = false;
  const unrecorded = { recorded: false, reason: 'the commit failed', decision: { allowed: false, rules: [], errors: ['the commit failed'] } };
  assert.deepEqual(k.process(pay(2 ** 40, 'a', 1)), unrecorded);
  assert.deepEqual(await k.processAsync(pay(2 ** 40, 'a', 1)), unrecorded);
  assert.deepEqual(k.gap(a), { key: a, cause: 'field requestId has the wrong type', count: 1 }, 'not dated by an event that was not recorded');
  commits = true;
  assert.equal(k.process(pay(11, 'a', 1)).decision!.code, 'history-gap');
  commits = false;
  assert.equal(k.process(pay(2 ** 40, 'a', 1)).recorded, false);
  commits = true;
  assert.deepEqual(k.gap(a), { key: a, cause: 'field requestId has the wrong type', at: 11, clearsAt: 11 + 7200 + 1, count: 1 }, 'not cleared by one either');
  assert.equal(k.process(pay(12, 'a', 1)).decision!.code, 'history-gap');

  // A store whose own `openGap` fails is the same case: the engine keeps what the store could not.
  const inner = new MemoryStore();
  const failing: HistoryStore = { record: (r) => inner.record(r), openGap: () => { throw new Error('the gap table is down'); }, gaps: () => inner.gaps(), gap: (k) => inner.gap(k), acknowledgeGap: (k) => inner.acknowledgeGap(k) };
  const f = new Engine({ ...guarded, store: failing });
  assert.deepEqual(f.process(malformed(5, 'a')).gapError, { key: a, cause: 'field requestId has the wrong type', error: 'the gap table is down', held: true });
  assert.equal(f.process(pay(6, 'a', 1)).decision!.code, 'history-gap');
  assert.deepEqual(f.gaps().map((g) => g.key), [a]);
  assert.equal(f.acknowledgeGap(a)!.count, 1);
  assert.equal(f.process(pay(7, 'a', 1)).decision!.allowed, true);

  // No room to remember another key: the loss is every key's, not dropped.
  const many = new Engine({ ...guarded, store: bare() });
  for (let i = 0; i < MAX_HELD_GAPS; i++) assert.equal(many.process(malformed(5, `p${i}`)).gapError!.key, keyOf(`p${i}`));
  const over = many.process(malformed(5, 'one-more'));
  assert.deepEqual(over.gapError, { key: STORE_WIDE, cause: 'field requestId has the wrong type', error: 'the history store does not track gaps', held: true });
  assert.equal(many.gaps().length, MAX_HELD_GAPS + 1);
  assert.deepEqual(many.gap('never seen'), { key: STORE_WIDE, cause: 'field requestId has the wrong type', count: 1, storeWide: true });
  const covered = many.process(pay(6, 'someone-else', 1));
  assert.equal(covered.decision!.code, 'history-gap');
  assert.match(covered.decision!.errors[0]!, /^the history store has a store-wide gap, which covers this partition key/);
  assert.equal((await many.processAsync(pay(6, 'one-more', 1))).decision!.code, 'history-gap');
  assert.equal(many.process(pay(6, 'p0', 1)).decision!.code, 'history-gap');
  assert.equal(many.acknowledgeGap(STORE_WIDE)!.storeWide, true);
  assert.equal(many.process(pay(7, 'someone-else', 1)).decision!.allowed, true);
  assert.equal(many.process(pay(7, 'p0', 1)).decision!.code, 'history-gap', 'its own gap is still there');

  // 'report' is what it was: the refusal is reported, nothing is kept, and later decisions go ahead.
  const r = new Engine({ ...guarded, store: bare(), onHistoryGap: 'report' });
  r.process(pay(10, 'a', 1));
  assert.deepEqual(r.process(approved(9, 'a')), { recorded: false, reason: 'timestamp went backwards' });
  assert.deepEqual([r.gaps(), r.gap(a), r.acknowledgeGap(a)], [[], null, null]);
  assert.equal(r.process(pay(11, 'a', 1)).decision!.allowed, true);
  assert.equal((await r.processAsync(pay(12, 'a', 1))).decision!.allowed, true);
});

test('G-32: with no partition pins every refused event that is not known to be a decision event opens the gap on the one key', () => {
  class Shaped { ts = 5; kind = 'response'; }
  const one = '[]';
  const cases: [string, () => unknown, string][] = [
    ['a logged field of the wrong type', () => malformed(5, 'a'), 'field requestId has the wrong type'],
    ['a caller that is not the principal', () => { const ev = approved(5, 'a'); ev.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'b' }); return ev; }, 'field callerPrincipal does not match the request'],
    ['an action the schema does not declare', () => ({ ...approved(5, 'a'), action: 'Nope' }), 'unknown action Ops::Action::"Nope"'],
    ['a kind the event schema does not declare', () => ({ ...approved(5, 'a'), kind: 'mystery' }), 'unknown event kind \'mystery\''],
    ['`logged` that is not a map', () => ({ ...approved(5, 'a'), logged: 'garbage' }), 'logged is not a Map'],
    ['an `action` that is not a string', () => ({ ...approved(5, 'a'), action: 7 }), 'the event\'s `action` is not a string'],
    ['a class instance', () => new Shaped(), 'the event is not a plain object'],
    ['an accessor `ts`', () => Object.defineProperty({ ...approved(5, 'a') }, 'ts', { get: () => 5, enumerable: true }), 'the event: `ts` is an accessor property; an event must be plain data'],
    ['not an object at all', () => 'event', 'the event is not an object'],
    ['null', () => null, 'the event is not an object'],
    ['a timestamp that is not an integer', () => ({ ...approved(5, 'a'), ts: 1.5 }), 'timestamp is not an integer'],
    ['a timestamp behind the clock', () => approved(1, 'a'), 'timestamp went backwards'],
  ];
  for (const [name, make, reason] of cases) {
    const refusals: string[] = [];
    const e = new Engine({ ...base, eventSchema: unpinned(), policies: threshold(100), onRefused: (_, why) => refusals.push(why) });
    assert.equal(e.process(pay(3, 'a', 1)).decision!.allowed, true, name);
    const o = e.process(make() as Event);
    assert.deepEqual([o.recorded, o.reason, o.gapError], [false, reason, undefined], name);
    assert.deepEqual([o.gap!.key, o.gap!.cause, o.gap!.count], [one, reason, 1], name);
    assert.deepEqual(refusals, [reason], name);
    // Everyone's history is that key: the fact is missing from all of it.
    for (const who of ['a', 'z']) assert.equal(e.process(pay(6, who, 1)).decision!.code, 'history-gap', `${name}: ${who}`);
    assert.equal(e.acknowledgeGap(one)!.count, 1);
    assert.equal(e.process(pay(7, 'a', 1)).decision!.allowed, true, name);
    // Under 'report' the same event changes nothing but the report.
    const r = new Engine({ ...base, eventSchema: unpinned(), policies: threshold(100), onHistoryGap: 'report' });
    r.process(pay(3, 'a', 1));
    const reported = r.process(make() as Event);
    assert.deepEqual([reported.recorded, reported.gap, reported.gapError, r.gaps().length], [false, undefined, undefined, 0], name);
    assert.equal(r.process(pay(6, 'a', 1)).decision!.allowed, true, name);
  }
  // A refused event that is known to be a decision event is its own deny, and leaves no gap: here as with pins.
  const e = new Engine({ ...base, eventSchema: unpinned(), policies: threshold(100) });
  const badRequest = pay(5, 'a', 1);
  badRequest.logged.set('requestId', long(7n));
  for (const ev of [badRequest, { ...pay(5, 'a', 1), ts: 1.5 }, { ...pay(5, 'a', 1), action: 'Nope' }]) {
    const o = e.process(ev);
    assert.deepEqual([o.recorded, o.decision!.allowed, o.gap], [false, false, undefined]);
  }
  assert.deepEqual(e.gaps(), []);
  // With pins, the shapes that name no key open no gap, and the ones that name theirs do (the G-46 tests below).
  const p = new Engine({ ...base, policies: threshold(100) });
  assert.equal(p.process({ ...approved(5, 'b'), kind: 'mystery' }).gap!.key, keyOf('b'));
  assert.equal(p.process(null as unknown as Event).gap, undefined);
  assert.equal(p.process(malformed(5, 'a')).gap!.key, keyOf('a'));
});

// ---------------------------------------------------------------- G-34: what the store and the engine hand out is not what they hold

test('G-34: changing what `events()`, `gaps()` or `plan()` returned changes nothing the engine decides from', () => {
  const S = `namespace App { entity User; entity Doc;
   action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String, n: Long } } };
   action "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String, n: Long } } };
  }`;
  const P = `permit (principal, action, resource);
  forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.doc: context.input.doc } };`;
  const l = (ts: number, action: string, doc: string) => parseTraceLine(`@${ts} scope(principal: App::User::"bob", resource: App::Doc::"d1") request_context(input: { doc: "${doc}", n: 1 }) App::Action::"${action}"::request(input: { doc: "${doc}", n: 1 }, callerPrincipal: App::User::"bob", callerResource: App::Doc::"d1", requestId: "r", sessionId: "s")`);
  const verdicts: string[] = [];
  for (const incremental of [true, false]) {
    const store = new MemoryStore();
    const e = new Engine({ policies: P, schema: S, store, incremental });
    const read = l(0, 'Read', 'public');
    e.process(read);
    const key = e.keyOf(read);
    // The reviewer's change: history is made to say the Read was of "secret". It is made to a copy.
    const stored = store.events(key)[0]!;
    (stored.logged.get('input') as Extract<Value, { k: 'record' }>).fields.set('doc', 'secret');
    stored.logged.delete('callerPrincipal');
    stored.ts = 999;
    const again = store.events(key)[0]!;
    assert.notEqual(again, stored);
    assert.equal((again.logged.get('input') as Extract<Value, { k: 'record' }>).fields.get('doc'), 'public');
    assert.deepEqual([again.ts, again.logged.has('callerPrincipal')], [0, true]);
    // So the two evaluators read the same history, and say the same: nothing read "secret".
    const d = e.process(l(1, 'Write', 'secret')).decision!;
    verdicts.push(`${d.allowed} ${JSON.stringify(d.rules)}`);
    assert.deepEqual(e.process(l(2, 'Write', 'public')).decision, { allowed: false, rules: [1], errors: [] });

    // The plan is a copy too: its index specs are not the ones the store's index is built from.
    const plan = e.plan();
    for (const spec of plan.indexes) { spec.keys.length = 0; spec.action = 'Nope'; }
    plan.conditions.length = 0;
    assert.deepEqual(e.plan().summary, { conditions: 1, indexed: incremental ? 1 : 0, enumerating: 0, partial: 0, rescan: incremental ? 0 : 1 });
    if (incremental) assert.deepEqual(e.plan().indexes.map((x) => [x.action, x.keys.length]), [['Read', 2]]);
    e.process(l(3, 'Read', 'later'));
    assert.deepEqual(e.process(l(4, 'Write', 'later')).decision, { allowed: false, rules: [1], errors: [] });

    // And a gap as returned is a description, not the gap.
    const lost = l(5, 'Read', 'x');
    lost.kind = 'response';
    lost.logged.set('requestId', long(1n));
    const gap = e.process(lost).gap!;
    gap.count = 0;
    delete gap.at;
    for (const g of e.gaps()) g.cause = 'nothing';
    assert.deepEqual(e.gap(key), { key, cause: 'field requestId has the wrong type', count: 1, at: 5 });
  }
  assert.deepEqual(verdicts, ['true [0]', 'true [0]']);
});

// ---------------------------------------------------------------- G-40: one refused event costs at most its own key

test('G-40: a partition key has a bounded length; an event past it is refused, and no request on such a key is ever allowed', () => {
  // `[{"entity":["Ops::Agent","` and `"]}]` around the id.
  const room = MAX_KEY_LENGTH - keyOf('').length;
  const told: string[] = [];
  const store = new MemoryStore();
  const e = new Engine({ ...base, policies: threshold(100), store, onRefused: (_, reason) => { told.push(reason); } });
  const reason = `the partition key is longer than ${MAX_KEY_LENGTH} characters`;
  const fits = 'x'.repeat(room), tooLong = 'x'.repeat(room + 1);
  assert.equal(keyOf(fits).length, MAX_KEY_LENGTH);
  assert.equal(e.process(pay(1, fits, 1)).decision!.allowed, true);
  // The history half: refused, said so, and no gap on any key.
  const lost = e.process(approved(2, tooLong));
  assert.deepEqual(lost, { recorded: false, reason });
  assert.deepEqual(told, [reason]);
  assert.deepEqual([e.gaps(), store.keysHeld], [[], 1]);
  // The request half, which is why that is not failing open: the same rule refuses every request on the key.
  const denied = e.process(pay(3, tooLong, 1));
  assert.deepEqual([denied.recorded, denied.reason, denied.decision!.allowed], [false, reason, false]);
  assert.match(denied.decision!.errors[0]!, /the partition key is longer than 4096 characters/);
  // A refused event whose key fits leaves its gap on that key, however it was refused.
  assert.equal(e.process(malformed(4, fits)).gap!.key, keyOf(fits));
  assert.equal(e.process(pay(5, 'bob', 1)).decision!.allowed, true, 'and on no other');

  // Six characters of key for each one outside printable ASCII (twelve for a pair of surrogates): 677 of them fit here.
  const wide = Math.floor(room / 6);
  assert.equal(wide, 677);
  assert.equal(e.process(pay(6, '\u4e2d'.repeat(wide), 1)).decision!.allowed, true);
  assert.equal(e.process(pay(6, '\u4e2d'.repeat(wide + 1), 1)).reason, reason);
  // The reviewer's event: 1,400,000 such characters, over `maxEventBytes` as well. Refused for its size first; attributed to no key.
  const giant = e.process(approved(7, '\u4e2d'.repeat(1_400_000)));
  assert.deepEqual([giant.recorded, giant.gap, giant.gapError, giant.storeWideGap], [false, undefined, undefined, undefined]);
  assert.equal(e.process(pay(8, 'bob', 1)).decision!.allowed, true);

  // Two pinned fields: each half fits alone and the two together do not.
  const two = `max_horizon = 2h
decision event <A>::request { ...inputs(A), pin callerPrincipal: principalType(A) = principal, pin callerResource: resourceType(A) = resource, requestId: String }
event <A>::response { ...inputs(A), ...outputs(A), pin callerPrincipal: principalType(A) = principal, pin callerResource: resourceType(A) = resource, requestId: String }`;
  const on = (ev: Event, gateway: string): Event => {
    ev.resource = { type: 'Ops::Gateway', id: gateway };
    ev.logged.set('callerResource', { k: 'entity', type: 'Ops::Gateway', id: gateway });
    return ev;
  };
  const half = 'y'.repeat(2500);
  const t = new Engine({ ...base, policies: threshold(100), eventSchema: two });
  assert.equal(t.process(on(pay(1, half, 1), 'g')).decision!.allowed, true);
  assert.equal(t.process(on(pay(1, 'a', 1), half)).decision!.allowed, true);
  assert.deepEqual(t.process(on(approved(2, half), half)), { recorded: false, reason });
  assert.deepEqual([t.process(on(pay(3, half, 1), half)).decision!.allowed, t.gaps()], [false, []]);
  assert.equal(t.process(on(pay(3, half, 1), 'g')).decision!.allowed, true);

  // With no pins the key is `[]` whatever the event holds.
  const one = new Engine({ ...base, policies: threshold(100), eventSchema: unpinned() });
  assert.equal(one.process(pay(1, tooLong, 1)).decision!.allowed, true);

  // Whoever drives a store directly gets the same bound: it keeps nothing under a longer key.
  const direct = new MemoryStore(), retention = { historyLimit: 10, monotonicTime: true };
  assert.throws(() => direct.openGap('k'.repeat(MAX_KEY_LENGTH + 1), 'why', 5, retention), /partition key is longer/);
  assert.deepEqual(direct.record({ key: 'k'.repeat(MAX_KEY_LENGTH + 1), event: pay(1, 'a', 1), decide: null, retention }), { recorded: false, reason });
  assert.deepEqual([direct.keysHeld, direct.gaps()], [0, []]);
});

test('G-40: the gaps an engine holds itself are bounded by the number of keys, not by their text: the longest keys all fit', () => {
  const inner = new MemoryStore({ maxBytes: Infinity });
  const e = new Engine({ ...base, policies: threshold(100), store: { record: (r) => inner.record(r) } });
  const long = 'x'.repeat(MAX_KEY_LENGTH - keyOf('').length - 5);
  // 3,000 of these keys are 12 Mi characters: past the bound on text there used to be.
  for (let i = 0; i < 3000; i++) assert.equal(e.process(malformed(1, `${String(i).padStart(5, '0')}${long}`)).storeWideGap, undefined);
  assert.equal(e.gaps().length, 3000);
  assert.equal(e.process(pay(2, 'bob', 1)).decision!.allowed, true);
});

// ---------------------------------------------------------------- G-42: what refused events can cost, seen and recovered

test('G-42: a store full of gaps, and its store-wide gap, are marked on every outcome they cause, and one call recovers from them', async () => {
  for (const horizon of ['', '2h']) {
    const store = new MemoryStore({ maxBytes: 40_000 });
    const e = new Engine({ ...base, policies: threshold(100), eventSchema: pinned(horizon), store });
    assert.equal(e.process(pay(10, 'victim', 1)).decision!.allowed, true);
    let keys = 0;
    let o = e.process(malformed(20, 'p0'));
    for (; o.storeWideGap === undefined; o = e.process(malformed(20, `p${keys}`))) { assert.equal(o.storeFull, undefined); keys++; }
    assert.deepEqual([o.gap!.key, o.gap!.storeWide, o.storeWideGap], [STORE_WIDE, true, true], 'the first loss to become store-wide says so');
    // Everything from everyone is refused, and marked.
    for (const ev of [pay(30, 'victim', 1), pay(30, 'new', 1)]) {
      for (const full of [e.process(ev), await e.processAsync(ev)]) assert.deepEqual([full.recorded, full.storeFull, full.decision!.allowed], [false, true, false]);
    }
    const lost = e.process(approved(30, 'new'));
    assert.deepEqual([lost.storeFull, lost.storeWideGap], [true, true]);
    // `prune` says how many keys hold a gap and nothing else, with a horizon or without.
    assert.deepEqual(e.prune(31), { events: 0, keys: 0, gaps: keys + 1, gapOnlyKeys: keys });
    // Clearing the store-wide gap alone does not help: the store is as full as it was.
    assert.equal(e.acknowledgeGap(STORE_WIDE)!.storeWide, true);
    assert.equal(e.process(pay(32, 'victim', 1)).storeFull, true);
    // One call does, whether or not `prune` has given those keys a clock. They go; the key that recorded an event stays.
    assert.equal(e.acknowledgeGaps(), keys);
    assert.deepEqual([store.keysHeld, e.gaps(), e.acknowledgeGaps()], [1, [], 0]);
    for (const who of ['victim', 'new', 'p0']) assert.deepEqual(e.process(pay(33, who, 1)), { recorded: true, decision: { allowed: true, rules: [0], errors: [] } });
  }
  // A decision the store-wide gap denies is marked; one a key's own gap denies is not; `report` marks nothing.
  const store = new MemoryStore({ maxBytes: 40_000 });
  const e = new Engine({ ...base, policies: threshold(100), store });
  for (let i = 0; e.process(malformed(20, `q${i}`)).storeWideGap === undefined; i++);
  for (let i = 10; i < 30; i++) e.acknowledgeGap(keyOf(`q${i}`));
  for (const o of [e.process(pay(30, 'new', 1)), await e.processAsync(pay(30, 'new', 1))]) assert.deepEqual([o.recorded, o.decision!.code, o.storeWideGap], [true, 'history-gap', true]);
  for (const o of [e.process(pay(30, 'q6', 1)), await e.processAsync(pay(30, 'q6', 1))]) assert.deepEqual([o.recorded, o.decision!.code, o.storeWideGap], [true, 'history-gap', undefined]);
  const reporting = new Engine({ ...base, policies: threshold(100), store, onHistoryGap: 'report' });
  assert.deepEqual(reporting.process(pay(31, 'new', 1)), { recorded: true, decision: { allowed: true, rules: [0], errors: [] } });
});

test('G-42: acknowledgeGaps takes a cause, refuses a filter that names nothing, and works over every kind of store', () => {
  /** A store that tracks gaps and has every method but the new one. */
  const older = (): HistoryStore => {
    const s = new MemoryStore();
    return { record: (r) => s.record(r), openGap: (...a) => s.openGap(...a), acknowledgeGap: (k) => s.acknowledgeGap(k), gaps: () => s.gaps(), gap: (k) => s.gap(k) };
  };
  const bare = (): HistoryStore => { const s = new MemoryStore(); return { record: (r) => s.record(r) }; };
  for (const make of [() => new MemoryStore(), older, bare]) {
    const e = new Engine({ ...base, policies: threshold(100), store: make() });
    e.process(pay(10, 'late', 1));
    e.process(approved(5, 'late'));
    for (const who of ['a', 'b']) e.process(malformed(10, who));
    // A mistake in the filter must not read as "every gap".
    for (const bad of [{}, { cause: undefined }, { casue: 'x' }, { cause: '' }, null, 'field', Object.create({ cause: 'field' })]) {
      assert.throws(() => e.acknowledgeGaps(bad as never), /a filter is an object with a string `cause`/);
    }
    assert.equal(e.gaps().length, 3);
    assert.equal(e.acknowledgeGaps({ cause: 'no such reason' }), 0);
    assert.equal(e.acknowledgeGaps({ cause: 'field requestId' }), 2);
    assert.deepEqual(e.gaps().map((g) => g.key), [keyOf('late')]);
    assert.equal(e.process(pay(11, 'a', 1)).decision!.allowed, true);
    assert.equal(e.process(pay(11, 'late', 1)).decision!.code, 'history-gap');
    assert.equal(e.acknowledgeGaps(), 1);
    assert.equal(e.process(pay(12, 'late', 1)).decision!.allowed, true);
    // An event lost afterwards opens its gap again.
    assert.notEqual(e.process(malformed(13, 'a')).recorded, true);
    assert.equal(e.process(pay(14, 'a', 1)).decision!.code, 'history-gap');
  }
  // Past the bound on the keys an engine holds, the loss is every key's: marked, and recovered from by one call.
  const e = new Engine({ ...base, policies: threshold(100), store: bare() });
  for (let i = 0; i < MAX_HELD_GAPS; i++) assert.equal(e.process(malformed(1, `m${i}`)).storeWideGap, undefined);
  const over = e.process(malformed(1, 'one more'));
  assert.deepEqual([over.gapError!.key, over.gapError!.held, over.storeWideGap], [STORE_WIDE, true, true]);
  const denied = e.process(pay(2, 'bob', 1));
  assert.deepEqual([denied.decision!.code, denied.storeWideGap], ['history-gap', true]);
  assert.equal(e.prune(3).gaps, MAX_HELD_GAPS + 1);
  assert.equal(e.acknowledgeGaps(), MAX_HELD_GAPS + 1);
  assert.equal(e.process(pay(4, 'bob', 1)).decision!.allowed, true);
});

test('G-42: the writer of a lost event cannot choose how long its gap lasts, and what it claims is not forgotten either', () => {
  const H = 3600;
  const fresh = (clock?: number): Engine => {
    const e = new Engine({ ...base, policies: GUARDED, eventSchema: pinned('1h') });
    if (clock !== undefined) assert.equal(e.process(approve(clock, 'a')).recorded, true);
    return e;
  };
  const gapOf = (e: Engine) => { const g = e.gap(keyOf('a')); return g && [g.at, g.clearsAt]; };
  // Case 4 of the review: stamped 2^52, which used to date the gap there, for ever.
  const far = fresh(100);
  assert.deepEqual(far.process(malformed(2 ** 52, 'a')).gap, { key: keyOf('a'), cause: 'field requestId has the wrong type', count: 1 });
  assert.equal(far.process(pay(101, 'a', 1)).decision!.code, 'history-gap');
  // Dated at the next event's time and no more than a horizon past it: over two horizons later at most.
  assert.deepEqual(gapOf(far), [101 + H, 101 + 2 * H + 1]);
  assert.equal(far.process(pay(101 + 2 * H, 'a', 1)).decision!.code, 'history-gap');
  assert.equal(far.process(pay(101 + 2 * H + 1, 'a', 1)).decision!.allowed, true);
  // What a *recorded* event with that stamp does: the key's clock goes there, and everything earlier is refused on the key.
  const recorded = fresh(100);
  assert.equal(recorded.process(approved(2 ** 52, 'a')).recorded, true);
  assert.equal(recorded.process(pay(101, 'a', 1)).reason, 'timestamp went backwards');

  // The bound itself: a horizon ahead of the key's clock is believed, one second more is not.
  assert.equal(fresh(100).process(malformed(100 + H, 'a')).gap!.at, 100 + H);
  assert.equal(fresh(100).process(malformed(101 + H, 'a')).gap!.at, undefined);
  // An honest loss on an idle key, with the events around it a little out of order: lost at 50,005, the next event says 50,000.
  const idle = fresh(100);
  assert.equal(idle.process(malformed(50_005, 'a')).gap!.at, undefined);
  idle.process(approve(50_000, 'a'));
  assert.deepEqual(gapOf(idle), [50_005, 50_005 + H + 1], 'dated when it happened, not five seconds before');
  // A date that is taken away (by a loss with no usable time) is not forgotten: it only ever moves later.
  const moved = fresh(100);
  assert.equal(moved.process(malformed(500, 'a')).gap!.at, 500);
  assert.equal(moved.process({ ...malformed(0, 'a'), ts: NaN }).gap!.at, undefined);
  moved.process(approve(200, 'a'));
  assert.deepEqual(gapOf(moved), [500, 500 + H + 1]);
  // A key with no clock has nothing to hold the stamp against: undated, then dated by `prune(now)` within the same bound.
  const none = fresh();
  assert.equal(none.process(malformed(2 ** 52, 'a')).gap!.at, undefined);
  none.prune(1000);
  assert.deepEqual(gapOf(none), [1000 + H, 1000 + 2 * H + 1]);
  // And when it has aged out, the key still has the clock `prune` gave it: nothing older is decided there as if nothing had been lost.
  none.prune(1000 + 2 * H + 1);
  assert.equal(gapOf(none), null);
  assert.equal(none.process(pay(2000, 'a', 1)).reason, 'timestamp went backwards');
});

test('G-42: with no pins a call that is not an event at all opens the gap, as any other unreadable event does; with pins it opens none', () => {
  const one = new Engine({ ...base, policies: threshold(100), eventSchema: unpinned() });
  const o = one.process(null as unknown as Event);
  assert.deepEqual([o.recorded, o.decision!.allowed, o.gap], [false, false, { key: '[]', cause: 'the event is not an object', count: 1 }]);
  assert.equal(one.process(pay(1, 'bob', 1)).decision!.code, 'history-gap');
  assert.equal(one.acknowledgeGaps(), 1);
  assert.equal(one.process(pay(2, 'bob', 1)).decision!.allowed, true);
  const many = new Engine({ ...base, policies: threshold(100) });
  assert.equal(many.process(null as unknown as Event).gap, undefined);
  assert.deepEqual(many.gaps(), []);
});

// ---------------------------------------------------------------- G-46: whose history lacks a refused event

test('G-46: whatever a history event is refused for, it leaves its gap when its principal can be read, by process and by processAsync', async () => {
  ran.count = 0;
  for (const { name, make, reason } of ATTRIBUTED) {
    for (const how of ['process', 'processAsync'] as const) {
      const e = new Engine({ ...base, policies: threshold(100) });
      assert.equal(e.process(pay(5, 'a', 1)).decision!.allowed, true);
      const o = await e[how](make(approved(5, 'a')) as Event);
      const what = `${name}, ${how}`;
      assert.match(o.reason!, reason, what);
      assert.deepEqual([o.recorded, o.decision?.allowed ?? false, o.gap?.key, o.gap?.count, o.gapError], [false, false, keyOf('a'), 1, undefined], what);
      assert.equal(e.process(pay(6, 'a', 1)).decision!.code, 'history-gap', what);
      assert.equal(e.process(pay(6, 'b', 1)).decision!.allowed, true, `${what}: another key`);
      // The same event under 'report': the report, and nothing else.
      const r = new Engine({ ...base, policies: threshold(100), onHistoryGap: 'report' });
      assert.deepEqual([(await r[how](make(approved(5, 'a')) as Event)).gap, r.gaps()], [undefined, []], what);
    }
    // The same fault in an event whose kind says it is a decision: its deny is all it leaves, with pins and without.
    if (/kind/.test(name)) continue;
    for (const eventSchema of [pinned(), unpinned()]) {
      const e = new Engine({ ...base, eventSchema, policies: threshold(100) });
      const o = e.process(make(pay(5, 'a', 1)) as Event);
      assert.deepEqual([o.recorded, o.decision!.allowed, o.gap, e.gaps()], [false, false, undefined, []], `a request: ${name}`);
    }
  }
  assert.equal(ran.count, 0, 'no accessor was run');
});

test('G-46: an event that does not say whose history lacks it is only reported, by process and by processAsync', async () => {
  ran.count = 0;
  for (const { name, make, reason } of UNATTRIBUTED) {
    for (const how of ['process', 'processAsync'] as const) {
      const told: string[] = [];
      const e = new Engine({ ...base, policies: threshold(100), onRefused: (_, why) => told.push(why) });
      const o = await e[how](make(approved(5, 'a')) as Event);
      assert.match(o.reason!, reason, `${name}, ${how}`);
      assert.deepEqual([o.recorded, o.decision?.allowed ?? false, o.gap, o.gapError, e.gaps(), told], [false, false, undefined, undefined, [], [o.reason]], `${name}, ${how}`);
      for (const who of ['a', 'other']) assert.equal(e.process(pay(6, who, 1)).decision!.allowed, true, name);
    }
    // With no pins there is one key, and every one of them is a loss on it.
    const one = new Engine({ ...base, eventSchema: unpinned(), policies: threshold(100) });
    const o = one.process(make(approved(5, 'a')) as Event);
    if (!o.recorded) assert.equal(o.gap!.key, '[]', name);
  }
  assert.equal(ran.count, 0, 'no accessor was run');
});

/** Two pins: the principal, and the invoice, which is in the context of the request. */
const TWO_PINS = `
decision event <A>::request { input: { ...inputs(A), pin invoice: String = context.input.invoice }, pin callerPrincipal: principalType(A) = principal }
event <A>::response { input: { ...inputs(A), pin invoice: String = context.input.invoice }, pin callerPrincipal: principalType(A) = principal }`;
test('G-46: with two pins an event is attributed only when both can be read, and a pin of the context is read like any other', () => {
  const e = new Engine({ ...base, eventSchema: TWO_PINS, policies: threshold(100) });
  const key = e.keyOf(pay(5, 'a', 1, 'inv1'));
  const lost = (f: (ev: Event) => void): Event => { const ev = approved(5, 'a', 'inv1'); ev.kind = 'mystery'; f(ev); return ev; };
  assert.equal(e.process(lost(() => undefined)).gap!.key, key);
  assert.equal(e.process(lost((ev) => { (ev as { resource: unknown }).resource = 7; })).gap!.key, key);
  const input = (ev: Event, side: 'logged' | 'context'): Map<string, Value> => (ev[side].get('input') as Extract<Value, { k: 'record' }>).fields;
  for (const f of [
    (ev: Event) => input(ev, 'logged').set('invoice', 'inv2'),
    (ev: Event) => input(ev, 'context').delete('invoice'),
    (ev: Event) => { (ev as { context: unknown }).context = 7; },
    (ev: Event) => { for (const side of ['logged', 'context'] as const) input(ev, side).set('invoice', 'x'.repeat(MAX_KEY_LENGTH + 1)); },
  ]) assert.equal(e.process(lost(f)).gap, undefined);
  assert.equal(e.gap(key)!.count, 2);
});

// ---------------------------------------------------------------- G-47: what a gap keeps of a refused event

test('G-47: a gap holds its cut reason and nothing of the text it was cut from; messages quote a caller\'s text by its beginning', async () => {
  // The reviewer's route: trace text that reads as a decimal and is none.
  const bad = (who: string, n: number): Event => {
    const ev = approved(5, who);
    ev.logged.set('requestId', new UnreadableValue('decimal', `1.${'5'.repeat(n)}`) as unknown as Value);
    return ev;
  };
  const e = new Engine({ ...base, policies: threshold(100) });
  const o = e.process(bad('a', 4_000_000));
  assert.match(o.reason!, /^the text `1\.5{62}\.\.\. \(4000002 characters\)` is not a `decimal` Cedar accepts$/);
  assert.equal(o.gap!.cause, o.reason);
  // Measured, in a process of its own: a reason that is cut, in the store and in the gaps an engine holds itself.
  for (const where of ['store', 'held']) {
    const script = `
      const { MemoryStore } = await import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)});
      const { HeldGaps } = await import(${JSON.stringify(new URL('../src/held-gaps.ts', import.meta.url).href)});
      const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
      const store = new MemoryStore(), held = new HeldGaps(), before = heap();
      for (let i = 0; i < 40; i++) {
        const why = 'because of ' + String.fromCharCode(97 + i % 26).repeat(1_000_000) + i;
        if (${JSON.stringify(where)} === 'store') store.openGap('["k' + i + '"]', why, 1, { historyLimit: 10, monotonicTime: true });
        else held.open('["k' + i + '"]', why, 1);
      }
      console.log(heap() - before, store.byteSize);`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', '--input-type=module', '-e', script]);
    const [grown, counted] = stdout.trim().split(' ').map(Number) as [number, number];
    // The last reason handed in may still be there, and no other.
    assert.ok(grown < 3_000_000, `${where}: 40 gaps hold ${grown} bytes of heap (the reasons were 40 million characters)`);
    if (where === 'store') assert.ok(counted >= 40 * 2 * 200, `${counted}`);
  }
});

// ---------------------------------------------------------------- G-48: the date of a gap the engine holds itself

/** A store that tracks no gaps, so that the engine holds them. */
const untracked = (): HistoryStore => { const inner = new MemoryStore(); return { record: (r) => inner.record(r), prune: (now, retention) => inner.prune(now, retention) }; };

test('G-48: a gap the engine holds itself is dated no earlier than the lost event says it was', () => {
  const lose = (ts: number): Event => { const ev = approved(ts, 'a'); ev.logged.set('requestId', long(7n)); return ev; };
  for (const store of [untracked(), new MemoryStore()]) {
    const e = new Engine({ ...guarded, store });
    e.process(pay(10, 'a', 1));
    assert.equal(e.process(lose(6000)).recorded, false);
    // The next event on the key is stamped before the lost one. Dated by it, the gap was over at 7,212, with the lost approval 1,212 seconds old.
    assert.equal(e.process(pay(11, 'a', 1)).decision!.code, 'history-gap');
    assert.deepEqual([e.gap(keyOf('a'))!.at, e.gap(keyOf('a'))!.clearsAt], [6000, 13_201]);
    assert.equal(e.process(pay(7212, 'a', 1)).decision!.code, 'history-gap');
    assert.equal(e.process(pay(13_200, 'a', 1)).decision!.code, 'history-gap');
    assert.equal(e.process(pay(13_201, 'a', 1)).decision!.allowed, true);
  }
  // A claim is believed up to one horizon past the clock that dates the gap, so nobody locks a key for good; `prune` dates it the same way.
  for (const date of [(e: Engine) => void e.process(pay(100, 'a', 1)), (e: Engine) => void e.prune(100)]) {
    const e = new Engine({ ...guarded, store: untracked() });
    e.process(pay(10, 'a', 1));
    e.process(lose(2 ** 52));
    assert.equal(e.gap(keyOf('a'))!.at, undefined);
    date(e);
    assert.deepEqual([e.gap(keyOf('a'))!.at, e.gap(keyOf('a'))!.clearsAt], [7300, 14_501]);
    // Another loss takes the date away, and the next one is no earlier.
    e.process(lose(50));
    assert.equal(e.gap(keyOf('a'))!.at, undefined);
    e.process(pay(200, 'a', 1));
    assert.equal(e.gap(keyOf('a'))!.at, 7300);
  }
});

test('G-48: where the in-memory store denies for a gap, an engine holding its own gaps denies too', () => {
  let gaps = 0, clears = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const { next } = rng(seed), holding = new Engine({ ...guarded, store: untracked() }), stored = new Engine({ ...guarded, store: new MemoryStore() });
    let clock = 10;
    for (let i = 0; i < 40; i++) {
      // Mostly forward, sometimes back, sometimes far ahead: losses are stamped anywhere.
      const ts = Math.max(0, Math.floor(clock + (next() - 0.3) * 9000)), lost = next() < 0.3;
      const make = (): Event => (lost ? malformed(ts, 'a') : pay(Math.max(clock, ts), 'a', 1));
      const a = holding.process(make()), b = stored.process(make());
      assert.equal(a.recorded, b.recorded);
      if (lost) continue;
      clock = Math.max(clock, ts);
      if (b.decision!.code === 'history-gap') { gaps++; assert.equal(a.decision!.code, 'history-gap', `seed ${seed}, event ${i}, at ${clock}`); } else if (a.decision!.allowed) clears++;
    }
  }
  assert.ok(gaps > 1000 && clears > 1000, `${gaps} decisions under a gap, ${clears} allowed`);
});

// ---------------------------------------------------------------- G-39: acknowledging what was seen

test('G-39: a gap that has grown since it was looked at is not acknowledged by whoever says what they saw', () => {
  const inner = new MemoryStore();
  const stores: [string, () => HistoryStore | undefined][] = [
    ['the in-memory store', () => undefined],
    ['a store without gap methods', () => { const m = new MemoryStore(); return { record: (r) => m.record(r) }; }],
    ['a store that clears one key at a time', () => ({ record: (r) => inner.record(r), openGap: (...a) => inner.openGap(...a), gaps: () => inner.gaps(), acknowledgeGap: (k) => inner.acknowledgeGap(k) })],
  ];
  for (const [name, make] of stores) {
    const store = make();
    const e = new Engine({ ...base, policies: threshold(100), ...(store ? { store } : {}) });
    for (const who of ['a', 'b', 'c']) { e.process(pay(5, who, 1)); e.process(malformed(5, who)); }
    const seen = e.gaps();
    assert.equal(seen.length, 3, name);
    e.process(malformed(6, 'a'));
    const a = seen.find((g) => g.key === keyOf('a'))!, b = seen.find((g) => g.key === keyOf('b'))!;
    assert.equal(e.acknowledgeGap(a.key, a), null, name);
    assert.deepEqual([e.gap(a.key)!.count, e.process(pay(7, 'a', 1)).decision!.code], [2, 'history-gap'], name);
    assert.equal(e.acknowledgeGap(b.key, b)!.count, 1, name);
    assert.equal(e.process(pay(7, 'b', 1)).decision!.allowed, true, name);
    // The same for a list: what has grown stays, and so does what is not on it.
    e.process(malformed(8, 'd'));
    assert.equal(e.acknowledgeGaps({ seen }), 1, `${name}: c`);
    assert.deepEqual(e.gaps().map((g) => g.key).sort(), [keyOf('a'), keyOf('d')], name);
    assert.equal(e.acknowledgeGaps({ seen: e.gaps(), cause: 'something else' }), 0, name);
    assert.equal(e.acknowledgeGaps({ seen: [] }), 0, name);
    // Listed again, as JSON: that is what was seen now.
    assert.equal(e.acknowledgeGaps({ seen: JSON.parse(JSON.stringify(e.gaps())) as HistoryGap[] }), 2, name);
    assert.deepEqual(e.gaps(), [], name);
    // A plain call clears what there is.
    e.process(malformed(9, 'a'));
    e.process(malformed(9, 'a'));
    assert.equal(e.acknowledgeGap(keyOf('a'))!.count, 2, name);
    assert.throws(() => e.acknowledgeGap(keyOf('b'), a), /is of another partition key/);
    for (const bad of [null, {}, 7, { key: a.key }]) assert.throws(() => e.acknowledgeGap(a.key, bad as never), /is not a gap/);
    for (const bad of [{ seen: a }, { seen: [{}] }, { sen: [] }]) assert.throws(() => e.acknowledgeGaps(bad as never), /acknowledgeGaps: a filter is|is not a gap/);
  }
  // A gap that was given its date since is the same gap.
  const e = new Engine({ ...base, policies: threshold(100), eventSchema: pinned('1h') });
  e.process(pay(100, 'a', 1));
  const undated = e.process(malformed(5, 'a')).gap!;
  assert.equal(undated.at, undefined);
  e.process(pay(101, 'a', 1));
  assert.equal(e.acknowledgeGap(undated.key, undated)!.at, 101);
});

test('G-42: a loss that goes into the store-wide gap names its key in the outcome, which is the only place that can', () => {
  const store = new MemoryStore({ maxBytes: 20_000 });
  const e = new Engine({ ...base, policies: threshold(100), store });
  let i = 0, o: Outcome;
  do { o = e.process(malformed(5, `m${i++}`)); assert.equal(o.lostKey, o.storeWideGap ? keyOf(`m${i - 1}`) : undefined); } while (!o.storeWideGap);
  const wide = e.gap('*')!;
  const next = e.process(malformed(5, 'later'));
  assert.equal(next.lostKey, keyOf('later'));
  assert.equal(e.acknowledgeGap('*', wide), null, 'another event was lost since');
  assert.equal(e.acknowledgeGap('*', e.gap('*')!)!.count, 2);
});

// ---------------------------------------------------------------- G-43, G-44

test('G-43: an array is as long as it says once, and only if that is a length: nothing of the caller\'s gets into the stored event', () => {
  const answering = (lengths: unknown[], items: unknown[] = []): { array: unknown[]; asked: () => number } => {
    let n = 0;
    const array = new Proxy(items, { get: (t, k, r) => (k === 'length' ? lengths[Math.min(n++, lengths.length - 1)] : Reflect.get(t, k, r)) });
    return { array, asked: () => n };
  };
  /** An object that is a number when it is added up, and itself when `new Array` is handed it. */
  const live = { valueOf: () => 0, mine: true };
  const withSet = (array: unknown[]): Event => { const ev = pay(1, 'a', 1); ev.context.set('tags', { k: 'set', items: array } as Value); return ev; };
  const withParents = (array: unknown[]): Event => { const ev = pay(1, 'a', 1); ev.entities.set('Ops::Agent::"a"', { attrs: new Map(), parents: array } as never); return ev; };
  for (const [make, what] of [[withSet, /a set whose items are an array whose length is not a length/], [withParents, /an entity's parents are an array whose length is not a length/]] as const) {
    for (const length of [live, null, 'x', '1', true, undefined, NaN, -1, 1.5, 2 ** 53, Infinity]) {
      const store = new MemoryStore();
      const o = new Engine({ ...base, store }).process(make(answering([length]).array));
      assert.match(o.reason!, what, String(length));
      assert.equal(store.size, 0);
    }
    // Too long to be one event's: refused before anything of that size is made.
    assert.match(new Engine(base).process(make(answering([2 ** 31]).array)).reason!, /more than the limit of 100000 values/);
    // Asked once: what it says the second time sizes nothing.
    const shifty = answering([0, 5, 5, 5], [{ type: 'Ops::Agent', id: 'x' }]);
    const raw = readEvent(make(shifty.array));
    const copy = snapshot(raw).event;
    assert.equal(shifty.asked(), 1);
    const tags = copy.context.get('tags') as { items: Value[] } | undefined;
    assert.deepEqual(tags ? tags.items : copy.entities.get('Ops::Agent::"a"')!.parents, []);
  }
});

test('G-44: what waiting decisions hold of history the store has let expire is bounded too', async () => {
  const declarations = { availableProviders: { 'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } };
  const policies = `permit (principal, action == Ops::Action::"Pay", resource) when { Risk::Check(context.input.invoice).ok };`;
  let release!: () => void;
  let gate = new Promise<void>((r) => { release = r; });
  const waits = () => gate.then(() => ({ ok: true }));
  const MiB = 2 ** 20;
  const setUp = (maxPendingBytes: number, store: HistoryStore = new MemoryStore({ maxBytes: 8 * MiB })) =>
    new Engine({ policies, schema, eventSchema: pinned('1m'), store, maxPendingBytes, providers: { declarations, implementations: { 'Risk::Check': waits } } });
  const held = (e: Engine) => (e as unknown as { sharedBytes: number }).sharedBytes;
  const fill = (e: Engine, ts: number, who = 'a') => { for (let i = 0; i < 10; i++) assert.equal(e.process(approved(ts, who, 'x'.repeat(50_000))).recorded, true); };

  // Each round records 2 MiB, leaves a decision waiting on it, and moves past the horizon: the store lets go, the decision does not.
  const store = new MemoryStore({ maxBytes: 8 * MiB });
  const e = setUp(5 * MiB, store);
  const all: Promise<Outcome>[] = [];
  for (let r = 0; r < 8; r++) {
    fill(e, r * 1000);
    all.push(e.processAsync(pay(r * 1000, 'a', 1)));
    assert.ok(held(e) <= 5 * MiB, `${held(e)}`);
    assert.ok(store.byteSize < 3 * MiB, `${store.byteSize}`);
  }
  // Two windows fitted. The others were recorded and denied at once, with the code of a full queue.
  const denied = await Promise.all(all.slice(2));
  for (const o of denied) assert.deepEqual(o, { recorded: true, decision: { allowed: false, rules: [], errors: [`waiting calls hold too much history (the limit is ${5 * MiB} bytes over all keys)`], code: 'queue-full' } });
  release();
  for (const o of await Promise.all(all.slice(0, 2))) assert.equal(o.decision!.allowed, true);
  assert.equal(held(e), 0, 'all of it is given back');

  // One window may always wait, however it compares with the limit; a second key's may not while it does.
  gate = new Promise<void>((r) => { release = r; });
  const small = setUp(1000);
  fill(small, 0);
  const only = small.processAsync(pay(1, 'a', 1));
  assert.equal((await small.processAsync(pay(1, 'b', 1))).decision!.code, 'queue-full');
  release();
  assert.equal((await only).decision!.allowed, true);
  assert.equal((await small.processAsync(pay(2, 'b', 1))).decision!.allowed, true);

  // A store that asks for the decision and then does not record the event, or throws: nothing stays held.
  for (const after of [() => ({ recorded: false as const, reason: 'changed my mind' }), () => { throw new Error('disk on fire'); }]) {
    const inner = new MemoryStore();
    const fickle = setUp(5 * MiB, { record: (r) => { inner.record(r); return after(); } });
    const o = await fickle.processAsync(pay(1, 'a', 1));
    assert.deepEqual([o.recorded, o.decision!.allowed, held(fickle)], [false, false, 0]);
    assert.equal((fickle as unknown as { shared: Map<string, unknown> }).shared.size, 0);
  }
});

// ---------------------------------------------------------------- a key whose timestamps go backwards

test('previous and since are refused on a key whose timestamps go backwards, and nothing else is', () => {
  const conditions: [condition: string, positional: boolean][] = [
    ['previous within 1h Ops::Action::"Approve"::response{ }', true],
    ['(!Ops::Action::"Pay"::request{ }) since within 1h Ops::Action::"Approve"::response{ }', true],
    ['formerly within 1h (previous within 1h Ops::Action::"Approve"::response{ })', true],
    ['count for (t: Timepoint). where (formerly within 1h (tp(t) && previous within 1h Ops::Action::"Approve"::response{ })) > 0', true],
    ['formerly within 1h Ops::Action::"Approve"::response{ }', false],
  ];
  let loaded = 0;
  for (const [condition, positional] of conditions) for (const incremental of [true, false]) for (const onPolicyError of ['deny', 'skip'] as const) {
    const policies = `permit (principal, action, resource);\nforbid (principal, action == Ops::Action::"Pay", resource) when temporal { ${condition} };`;
    let e: Engine, free: Engine;
    try {
      e = new Engine({ policies, schema, eventSchema: pinned(), monotonicTime: false, incremental, onPolicyError });
      free = new Engine({ policies, schema, monotonicTime: false, incremental, onPolicyError, eventSchema: unpinned() });
    } catch (x) { assert.fail(`${condition}: ${(x as Error).message}`); }
    loaded++;
    // In order on key `a`, whatever another key's clock does: decided.
    e.process(approved(5000, 'b')); e.process(approved(10, 'a'));
    assert.equal(e.process(pay(11, 'a', 1)).decision!.code, undefined, condition);
    // Key `a` goes backwards.
    const d = e.process(pay(9, 'a', 1)).decision!;
    if (positional) assert.deepEqual([d.allowed, d.rules, d.code], [false, [], 'unordered-history'], condition);
    else assert.equal(d.code, undefined, condition);
    assert.equal(e.process(pay(5001, 'b', 1)).decision!.code, undefined, `${condition}: another key`);
    // One history for every key is read as the reference's replay reads it.
    free.process(approved(10, 'a')); free.process(pay(11, 'a', 1));
    assert.equal(free.process(pay(9, 'a', 1)).decision!.code, undefined, `${condition}: no pin`);
  }
  assert.equal(loaded, conditions.length * 4);
});
