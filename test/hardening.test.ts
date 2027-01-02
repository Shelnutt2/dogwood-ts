/**
 * Regression tests for the engine findings of the security review
 * (docs/security-review.md). Each test is named for the finding it holds
 * shut; the Postgres ones are in test/postgres/hardening.pgtest.ts.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isIn, MAX_HIERARCHY_STEPS } from '../src/cedar.ts';
import { authorize } from '../src/engine.ts';
import { CedarEvaluationError, DogwoodError, Engine, EngineLimitError, MemoryStore, estimateBytes, long, parseTraceLine, type Event, type HistoryGap, type Options, type Outcome, type Value } from '../src/index.ts';
import { decodeEvent, encodeEvent } from '../src/codec.ts';
import { KeyedQueue } from '../src/keyed-queue.ts';
import { MAX_EXPANSION_NODES } from '../src/macros.ts';
import { parse } from '../src/parser.ts';
import { MAX_EVENT_VALUES, UnreadableValue, readEvent, snapshot } from '../src/snapshot.ts';
import { partitionKey } from '../src/store.ts';
import { approve, approved, base, pay, pinned, randomTrace, rng, schema, threshold } from './store-fixtures.ts';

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
  assert.equal(Object.getPrototypeOf(stored), null);
  const anonymous = parseTraceLine('@3 request_context(input: { invoice: "i", amount: 1 }) Ops::Action::"Pay"::request(input: { invoice: "i", amount: 1 }, callerResource: Ops::Gateway::"g", requestId: "r")');
  const proto = Object.prototype as { principal?: unknown };
  proto.principal = { type: 'Ops::Agent', id: 'a' };
  try { assert.equal(snapshot(readEvent(anonymous)).event.principal, undefined); } finally { delete proto.principal; }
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
  assert.deepStrictEqual({ ...back }, ev);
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
    assert.match(d.errors[0]!, /policy 1: temporal evaluation budget exceeded/);
    // With room to evaluate, the same forbid fires.
    const roomy = new Engine({ ...guarded, onPolicyError });
    roomy.process(approved(1, 'a'));
    assert.deepEqual(roomy.process(pay(50, 'a', 1)).decision, { allowed: false, rules: [1], errors: [] });
  }

  // The decision rule itself: only a CedarEvaluationError is skippable.
  const [permit, forbid] = parse('permit (principal, action, resource);\nforbid (principal, action, resource) when { context.x };').policies;
  const event = pay(1, 'a', 1);
  const cx = (thrown: unknown) => ({ event, entities: event.entities, parents: () => [], temporal: () => { throw thrown; } });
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
  assert.deepEqual(second.gap, { key: keyOf('a'), cause: 'timestamp went backwards', at: 200, clearsAt: 7401, count: 2 });
  assert.match(e.process(pay(201, 'a', 1)).decision!.errors[0]!, /2 history events were refused, the latest at 200 \(timestamp went backwards\)/);

  // The edge: at `at + max_horizon` the lost event could still be in a window; one second later it could not.
  assert.equal(e.process(pay(7400, 'a', 1)).decision!.code, 'history-gap');
  const after = e.process(pay(7401, 'a', 1));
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
  assert.deepEqual(e.prune(15300 + 7201, { dropEmptyKeys: true }), { events: 0, keys: 1 });
  assert.deepEqual(e.gaps(), []);

  // An event that had no usable timestamp on a key with no history: the gap is dated by the next event recorded.
  const f = new Engine({ ...base, policies: threshold(3) });
  assert.deepEqual(f.process({ ...malformed(0, 'n'), ts: NaN }).gap, { key: keyOf('n'), cause: 'timestamp is not an integer', count: 1 });
  assert.equal(f.process(pay(500, 'n', 1)).decision!.code, 'history-gap');
  assert.deepEqual(f.gap(keyOf('n')), { key: keyOf('n'), cause: 'timestamp is not an integer', at: 500, clearsAt: 7701, count: 1 });
});

test('G-04: a full key, an oversized event and a failing store open gaps too; a decision event never does', () => {
  const e = new Engine({ ...base, policies: threshold(100), historyLimit: 2, maxEventBytes: 2000 });
  e.process(approved(1, 'a'));
  e.process(approved(2, 'a'));
  assert.deepEqual(e.process(approved(3, 'a')).gap, { key: keyOf('a'), cause: 'history is full', at: 3, clearsAt: 7204, count: 1 });
  const big = approved(4, 'b', 'x'.repeat(3000));
  const refused = e.process(big);
  assert.match(refused.reason!, /the event is larger than maxEventBytes \(about \d+ bytes; the limit is 2000\)/);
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
  assert.deepEqual(g.process(approved(9, 'a')), { recorded: false, reason: 'disk on fire', gap: { key: keyOf('a'), cause: 'disk on fire', at: 9, clearsAt: 7210, count: 1 } });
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
    { ...approved(1, 'alice'), kind: 'mystery' },
    { ...approved(1, 'alice'), action: 'Nope' },
    { ...approved(1, 'alice'), ns: 'Other::Action' },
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
  assert.deepEqual(e.prune(2 ** 41), { events: 0, keys: 0 });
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
  assert.throws(() => new Engine({ ...options, store: { record: () => ({ recorded: false, reason: 'no' }) } }).acknowledgeGap('k'), /does not track gaps/);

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
  const e = new Engine({ ...base, policies: threshold(1000), maxEventBytes: 4000, maxWindowBytes: 10_000, store, onHistoryGap: 'report' });
  // The estimate the engine makes as it copies an event is the one the store would make itself.
  for (const ev of randomTrace(rng(3), 50)) assert.equal(snapshot(readEvent(ev)).bytes, estimateBytes(ev));
  const small = estimateBytes(pay(0, 'a', 1));
  assert.ok(small > 300 && small < 1000, `${small}`);
  assert.match(e.process(pay(1, 'a', 1, 'x'.repeat(4000))).reason!, /larger than maxEventBytes/);
  let recorded = 0;
  for (let t = 2; t < 40; t++) if (e.process(pay(t, 'a', 1)).recorded) recorded++;
  assert.equal(recorded, Math.floor(10_000 / small));
  const full = e.process(pay(50, 'a', 1));
  assert.deepEqual([full.recorded, full.decision!.allowed], [false, false]);
  assert.match(full.reason!, /history is full: the key's events would take more than maxWindowBytes \(10000 bytes\)/);
  assert.ok(store.byteSize <= 10_000);
  // Another key has its own room, and expiry makes room.
  assert.equal(e.process(pay(50, 'b', 1)).recorded, true);
  assert.equal(e.process(pay(50 + 7201, 'a', 1)).recorded, true);
  assert.equal(store.events(keyOf('a')).length, 1);
  // The reference's bounds on one event hold whatever the options say.
  const unbounded = new Engine({ ...base, maxEventBytes: Infinity, maxWindowBytes: Infinity });
  const many = pay(1, 'a', 1);
  many.context.set('extra', { k: 'set', items: Array.from({ length: MAX_EVENT_VALUES }, () => true) });
  assert.match(unbounded.process(many).reason!, /event has more than the limit of 100000 values/);
  const long16 = pay(1, 'a', 1, 'x'.repeat(16 * 1024 * 1024));
  assert.match(unbounded.process(long16).reason!, /event strings total more than the limit of 16777216 characters/);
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
    assert.deepEqual(e.prune(8), { events: 0, keys: 0 });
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
