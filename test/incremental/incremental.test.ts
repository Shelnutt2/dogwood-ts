/**
 * Incremental evaluation, under `npm test`: the plan report, the indexes,
 * the policy index, and that the engine decides the same from an index as by
 * rescanning in the situations the big equivalence runs (equivalence.ts) do
 * not set up: decisions that wait for providers, stores shared by engines,
 * stores that keep no index, and an index that is not the history's.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Engine, MemoryStore, parseTraceLine, type Event, type HistoryStore, type Options, type Outcome, type RecordRequest, type RecordResult, type Value } from '../../src/index.ts';
import { Indexer, KeyIndex, bucketKey, keyable, type IndexSpec } from '../../src/history-index.ts';
import { assertsIncremental, unsafeAssertIncremental } from '../../src/internal/assert-incremental.ts';
import { unvalidated } from '../../src/internal/unvalidated.ts';
import { PolicyIndex } from '../../src/policy-index.ts';
import { equals } from '../../src/values.ts';
import { approved, base, declarations, gate, guarded, pay, paid, pinned, policies, policiesWithProvider, randomTrace, rng, schema, threshold } from '../store-fixtures.ts';
import { generated } from './generate.ts';

test('the plan report: the common shapes are indexed, and how', () => {
  const plan = new Engine(base).plan();
  assert.equal(plan.incremental, true);
  assert.deepEqual(plan.summary, { conditions: 5, indexed: 5, enumerating: 0, partial: 0, rescan: 0 });
  const access = plan.conditions.map((c) => c.operators.map((o) => `${o.op}:${o.access}`).join(' '));
  assert.deepEqual(access, [
    'formerly:seek',          // "approved within the hour": the bucket of approvals of this invoice
    'sum:prefix-sum',         // spend cap: a difference of two running totals
    '',                       // `previous` looks at one event
    'count:range-count',      // rate cap: the size of a range of a bucket
    'since:seek since-left:seek', // "no payment since the approval": newest approval, then the first payment after it
  ]);
  for (const c of plan.conditions) assert.equal(c.mode, 'indexed', c.reason);
  // Four indexes serve the five conditions; each is keyed by the pinned caller and by what the condition equates.
  assert.deepEqual(plan.indexes.map((s) => `${s.action}::${s.kind} by ${s.keys.map((k) => k.join('.')).join(', ')}${s.sum ? `, summing ${s.sum.join('.')}` : ''}`), [
    'Approve::response by callerPrincipal, input.invoice',
    'Pay::request by callerPrincipal, summing input.amount',
    'Approve::request by callerPrincipal',
    'Pay::request by callerPrincipal',
  ]);
  assert.deepEqual(plan.policies, { total: 5, byAction: 5, anyAction: 0 });

  const off = new Engine({ ...base, incremental: false }).plan();
  assert.deepEqual([off.incremental, off.summary, off.indexes], [false, { conditions: 5, indexed: 0, enumerating: 0, partial: 0, rescan: 5 }, []]);
  assert.ok(off.conditions.every((c) => c.mode === 'rescan' && /incremental/.test(c.reason)));

  // A loop with nothing to look up walks its window, and the report says which and why.
  const walking = new Engine({ ...base, policies: `permit (principal, action, resource) when temporal { formerly within 1h (exists (n: Long). ((count for (t: Timepoint). where (formerly within 1h (Ops::Action::"Pay"::request{ input.invoice: * } && tp(t)))) == n && n == 0)) };` }).plan();
  assert.equal(walking.conditions[0]!.mode, 'partial');
  assert.match(walking.conditions[0]!.reason, /walk their whole window/);
});

test('generated policy sets and traces: the incremental and the rescanning evaluator agree (a small run; equivalence.ts runs the large ones)', () => {
  const log = console.log;
  console.log = () => undefined;
  try { assert.equal(generated(5, 4000), 0); } finally { console.log = log; }
});

test('the same verdicts from the index as from a rescan on the store fixtures, with eviction', () => {
  for (const seed of [1, 2, 3]) {
    const indexed = new Engine(base), rescan = new Engine({ ...base, incremental: false });
    const trace = randomTrace(rng(seed), 1500).sort((a, b) => a.ts - b.ts);
    for (const ev of trace) assert.deepEqual(indexed.process(ev), rescan.process(ev));
  }
});

// --- fields of any type ------------------------------------------------------------------------------

test('a keyed field may hold any value an event schema admits: Booleans, unqualified entity types, and a type nothing is known of', () => {
  const cedar = `namespace T { entity User; entity Doc; action "Mark", "Use" appliesTo { principal: [User], resource: [Doc], context: { input: { flag: Bool, who: String } } }; }`;
  // `seen` is a Boolean, `owner` an entity type written without its namespace, and `blob` a type
  // the schema does not declare: every value is an instance of it, sets and records included.
  const eventSchema = `max_horizon = 1000s
decision event <A>::request {
    ...inputs(A),
    callerPrincipal: principalType(A),
    seen: Boolean,
    owner: User,
    blob: Whatever,
}`;
  const A = (name: string) => `T::Action::"${name}"`;
  const validated = `permit (principal, action, resource);
forbid (principal, action == ${A('Use')}, resource) when temporal { formerly within 100s ${A('Mark')}::request{ seen: context.input.flag, owner: principal } };`;
  // The validator lets only a wildcard stand at a field of unknown type, so this one is loaded without it.
  const loose = `${validated}
forbid (principal, action == ${A('Use')}, resource) when temporal { formerly within 100s ${A('Mark')}::request{ blob: context.input.who } };`;
  const long = 'x'.repeat(300);
  const user = (id: string): Value => ({ k: 'entity', type: 'T::User', id });
  const blobs: Value[] = [
    'a', 'b', long, true, false, { k: 'long', v: 1n }, user('a'), { k: 'decimal', v: 10000n },
    { k: 'set', items: ['a'] }, { k: 'set', items: [] }, { k: 'record', fields: new Map<string, Value>([['a', 'a']]) },
  ];
  for (const [policies, load] of [[validated, (o: Options) => new Engine(o)], [loose, (o: Options) => unvalidated(() => new Engine(o))]] as const) {
    const options: Options = { schema: cedar, eventSchema, policies };
    const indexed = load(options), rescan = load({ ...options, incremental: false });
    const plan = indexed.plan();
    assert.deepEqual(plan.summary, { conditions: policies === loose ? 2 : 1, indexed: policies === loose ? 2 : 1, enumerating: 0, partial: 0, rescan: 0 });
    assert.deepEqual(plan.indexes.map((x) => x.keys.map((k) => k.join('.')).join(', ')), policies === loose ? ['owner, seen', 'blob'] : ['owner, seen']);
    const r = rng(11);
    let ts = 0, allowed = 0, denied = 0;
    const kinds = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      ts += r.pick([0, 0, 1, 1, 5, 30, 99, 100, 101, 400]);
      const who = r.pick(['a', 'b', long]), flag = r.int(2) === 0, principal = r.pick(['a', 'b']);
      const input = (): Value => ({ k: 'record', fields: new Map<string, Value>([['flag', flag], ['who', who]]) });
      const blob = r.pick(blobs);
      const ev: Event = {
        ts, ns: 'T::Action', action: r.int(3) === 0 ? 'Use' : 'Mark', kind: 'request',
        logged: new Map<string, Value>([['input', input()], ['callerPrincipal', user(principal)], ['seen', r.int(2) === 0], ['owner', user(r.pick(['a', 'b']))], ['blob', blob]]),
        context: new Map<string, Value>([['input', input()]]), entities: new Map(),
        principal: { type: 'T::User', id: principal }, resource: { type: 'T::Doc', id: 'd' },
      };
      const a = indexed.process(ev), b = rescan.process(ev);
      assert.deepEqual(a, b, `event ${i}`);
      assert.equal(a.recorded, true, a.reason);
      kinds.add(typeof blob === 'object' ? blob.k : typeof blob);
      if (ev.action === 'Use') { if (a.decision!.allowed) allowed++; else denied++; }
    }
    assert.deepEqual([...kinds].sort(), ['boolean', 'decimal', 'entity', 'long', 'record', 'set', 'string']);
    assert.ok(allowed > 50 && denied > 50, `both verdicts occur: ${allowed} allowed, ${denied} denied`);
  }
});

// --- bucket keys ---------------------------------------------------------------------------------

test('bucket keys: two keyable values share a key exactly when they are equal; sets, records and long strings are not keyed', () => {
  const values: Value[] = [
    true, false, '', 'a', 'b', 't', 'f', 'l1', 's', 'true', '1', 'x'.repeat(256),
    { k: 'long', v: 1n }, { k: 'long', v: -1n }, { k: 'long', v: 10n },
    { k: 'decimal', v: 1n }, { k: 'duration', v: 1n }, { k: 'datetime', v: 1n }, { k: 'decimal', v: 10n },
    { k: 'entity', type: 'A', id: 'b' }, { k: 'entity', type: 'A::B', id: '' }, { k: 'entity', type: 'A', id: '::B' }, { k: 'entity', type: 'Ab', id: '' },
    { k: 'ip', v: 1n, prefix: 32, bits: 32 }, { k: 'ip', v: 1n, prefix: 24, bits: 32 }, { k: 'ip', v: 1n, prefix: 32, bits: 128 },
  ];
  for (const a of values) {
    assert.ok(keyable(a));
    for (const b of values) {
      assert.equal(bucketKey([a]) === bucketKey([b]), equals(a, b), `${bucketKey([a])} ${bucketKey([b])}`);
      // Tuples: never confused by where one value ends.
      for (const c of values.slice(0, 12)) {
        assert.equal(bucketKey([a, c]) === bucketKey([b, a]), equals(a, b) && equals(c, a));
        assert.equal(bucketKey([a, c, a]) === bucketKey([a, b, c]), equals(c, b) && equals(a, c));
      }
    }
  }
  for (const v of [{ k: 'set', items: [] }, { k: 'record', fields: new Map() }, 'x'.repeat(257), { k: 'entity', type: 'A', id: 'x'.repeat(257) }] as Value[]) assert.equal(keyable(v), false);
});

const paySpec: IndexSpec = { ns: 'Ops::Action', action: 'Pay', kind: 'request', keys: [['input', 'invoice']], present: [], sum: ['input', 'amount'] };

test('a key index follows appends and evictions, knows whether its timestamps are in order, and notices a history that is not its own', () => {
  const indexer = new Indexer([paySpec, paySpec]);
  assert.equal(indexer.specs.length, 1, 'equal specs are kept once');
  const index = indexer.create();
  const events = [pay(1, 'a', 5, 'x'), pay(2, 'a', 7, 'y'), pay(3, 'a', 11, 'x'), approved(4, 'a', 'x'), pay(2, 'a', 13, 'x'), pay(6, 'a', 17, 'x')];
  for (const ev of events) index.append(ev);
  assert.deepEqual([index.first, index.next, index.size], [0, 6, 6]);
  assert.deepEqual(index.stats(), { buckets: 2, postings: 5 });
  const x = index.bucket(0, bucketKey(['x'])) as { pos: number[]; head: number; cum: (number | bigint)[]; base: number | bigint };
  assert.deepEqual([x.pos, x.cum, x.head, x.base], [[0, 2, 4, 5], [5, 16, 29, 46], 0, 0]);
  assert.equal(index.bucket(0, bucketKey(['nope'])), undefined);
  // Position 4 is earlier than position 3.
  assert.deepEqual([index.sortedBetween(0, 5), index.sortedBetween(0, 3), index.sortedBetween(4, 5), index.sortedBetween(3, 4)], [false, true, true, false]);
  index.evict(events[0]!);
  assert.deepEqual([x.head, x.base, index.first], [1, 5, 1]);
  index.evict(events[1]!); index.evict(events[2]!);
  assert.equal(index.sortedBetween(3, 5), false, 'the step down is still there while the event before it is');
  index.evict(events[3]!);
  assert.equal(index.sortedBetween(4, 5), true);
  index.evict(events[4]!);
  assert.deepEqual([index.size, index.stats(), index.broken], [1, { buckets: 1, postings: 1 }, undefined]);

  // Evicting an event that is not the oldest one the index holds: the index is not of this history, and says so for good.
  const other = indexer.build(events);
  other.evict(events[1]!); // the oldest event is in another bucket
  assert.match(other.broken!, /does not hold the event being dropped/);
  const empty = indexer.create();
  empty.evict(events[0]!);
  assert.match(empty.broken!, /more events were dropped than were appended/);
  assert.ok(indexer.build(events, 2) instanceof KeyIndex);
  assert.equal(indexer.build(events, 2).size, 4);
});

// --- stores ---------------------------------------------------------------------------------------

/** A store that hands the decision whatever `tamper` makes of the window. */
function wrapping(tamper: (request: RecordRequest) => RecordRequest): HistoryStore {
  const inner = new MemoryStore();
  return { record: (request): RecordResult => inner.record(tamper(request)) };
}

test('a store that keeps no index is rescanned; an index that is not the window\'s is refused', () => {
  const trace = randomTrace(rng(4), 300).sort((a, b) => a.ts - b.ts);
  const rescan = new Engine({ ...base, incremental: false });
  // No indexer passed on: the window comes without an index.
  const plain = new Engine({ ...base, store: wrapping(({ indexer: _indexer, ...rest }) => rest) });
  for (const ev of trace) assert.deepEqual(plain.process(ev), rescan.process(ev));

  // An index one event short of the window, and an index of another key's events.
  const short = new Engine({ ...base, store: wrapping((request) => ({
    ...request,
    decide: request.decide && ((window, ev) => {
      const index = window.index && (window.index as KeyIndex).indexer.build(window.events, window.start + 1);
      return request.decide!(index ? { ...window, index } : window, ev);
    }),
  })) });
  short.process(approved(0, 'a'));
  const out = short.process(pay(1, 'a', 1));
  assert.equal(out.decision!.allowed, false);
  assert.match(out.decision!.errors[0]!, /history index disagrees with history/);

  const foreign = new Engine({ ...base, store: wrapping((request) => ({
    ...request,
    decide: request.decide && ((window, ev) => {
      // The index of the same events in another order: its buckets name the wrong positions.
      const index = window.index && (window.index as KeyIndex).indexer.build(window.events.slice(window.start).reverse());
      return request.decide!(index ? { ...window, index } : window, ev);
    }),
  })) });
  foreign.process(paid(0, 'a', 1));
  foreign.process(pay(1, 'a', 1));
  const wrong = foreign.process(pay(2, 'a', 1));
  assert.equal(wrong.decision!.allowed, false);
  assert.match(wrong.decision!.errors.join(), /history index disagrees with history \(a bucket names an event of another kind\)/);
});

test('assert mode (test/assert-incremental.ts loaded first) decides both ways and denies, loudly, when they differ; the environment switches nothing', () => {
  const run = (assertMode: boolean): { recorded: boolean; decision: { allowed: boolean; rules: number[]; errors: string[] } } => {
    // The variable the engine used to read: it must change nothing now, so it is set in both runs.
    const env: Record<string, string | undefined> = { ...process.env, DOGWOOD_ASSERT_INCREMENTAL: '1' };
    delete env['NODE_OPTIONS'];
    const preload = assertMode ? ['--import', new URL('../assert-incremental.ts', import.meta.url).href] : [];
    const out = spawnSync(process.execPath, [...preload, fileURLToPath(new URL('./assert-mode.ts', import.meta.url))], { env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  // Without the switch the wrong index is believed: the approval is not found, so the payment is not permitted.
  assert.deepEqual(run(false).decision, { allowed: false, rules: [], errors: [] });
  // With it the rescan finds the approval, and the difference is the verdict.
  const loud = run(true).decision;
  assert.equal(loud.allowed, false);
  assert.deepEqual(loud.rules, []);
  assert.equal(loud.errors.length, 1);
  assert.match(loud.errors[0]!, /^INCREMENTAL EVALUATION MISMATCH \(assert mode\): incremental \{"allowed":false,"rules":\[\],"errors":\[\]\}, rescanning \{"allowed":true,"rules":\[0\],"errors":\[\]\}$/);
});

test('G-34: whatever a caller does to the events a store hands out, the index and the rescan decide alike', () => {
  // The index is built as events are appended; the rescan reads the stored events at each decision. They are
  // one history as long as a stored event cannot change, which is the store's to see to: by handing out copies,
  // or events nothing can be done to. This does to what `events(key)` returns everything a caller could.
  const key = '[{"entity":["Ops::Agent","a"]}]';
  const build = (incremental: boolean) => { const store = new MemoryStore(); return { store, engine: new Engine({ ...base, store, incremental }) }; };
  const meddle = (store: MemoryStore): void => {
    for (const ev of store.events(key)) {
      const attempts: (() => void)[] = [
        () => { (ev.logged.get('input') as Extract<Value, { k: 'record' }>).fields.set('amount', { k: 'long', v: 5000n }); },
        () => { ev.logged.set('requestId', 'changed'); },
        () => { ev.context.clear(); },
        () => { ev.ts += 7; },
        () => { ev.kind = 'error'; },
        () => { ev.entities.clear(); },
      ];
      // An event nothing can be done to says so by throwing, or by ignoring the attempt: either is fine.
      for (const attempt of attempts) { try { attempt(); } catch { /* refused */ } }
    }
  };
  const before = [approved(0, 'a', 'i1'), approved(1, 'a', 'i2'), pay(10, 'a', 100, 'i1')];
  // Another invoice, approved, ten minutes on: allowed while the key's payments sum to 200, forbidden if a stored amount became 5000.
  const after = [pay(700, 'a', 100, 'i2'), pay(1400, 'a', 100, 'i1'), approved(1500, 'a', 'i3'), pay(2200, 'a', 100, 'i3')];
  const stores = { indexed: build(true), rescanned: build(false), untouched: build(true), asserted: build(true) };
  for (const { engine } of Object.values(stores)) for (const ev of before) assert.equal(engine.process(ev).recorded, true);
  for (const name of ['indexed', 'rescanned', 'asserted'] as const) meddle(stores[name].store);
  const text = (store: MemoryStore) => JSON.stringify(store.events(key), (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v instanceof Map ? [...v] : v));
  const handsOutWhatItHolds = text(stores.indexed.store) !== text(stores.untouched.store);
  if (!handsOutWhatItHolds) {
    // Copies, or events that cannot be changed: nothing reached the history, and all engines decide alike.
    const outcomes = (name: keyof typeof stores): Outcome[] => after.map((ev) => stores[name].engine.process(ev));
    const want = outcomes('untouched');
    assert.deepEqual(want.map((o) => o.decision?.allowed), [true, true, undefined, true]);
    for (const name of ['indexed', 'rescanned', 'asserted'] as const) assert.deepEqual(outcomes(name), want, name);
    return;
  }
  // The store hands out the events it holds (security review G-34, fixed in the store, not here): the change
  // reached the history and the index knows nothing of it. What this engine owes then is that assert mode sees
  // it: a decision the two evaluators reach differently is a deny that says so, never the index's answer.
  const was = assertsIncremental();
  unsafeAssertIncremental(false);
  let indexed: Outcome, rescanned: Outcome, asserted: Outcome;
  try {
    indexed = stores.indexed.engine.process(after[0]!);
    rescanned = stores.rescanned.engine.process(after[0]!);
    unsafeAssertIncremental(true);
    asserted = stores.asserted.engine.process(after[0]!);
  } finally { unsafeAssertIncremental(was); }
  assert.notDeepEqual(indexed.decision, rescanned.decision, 'the changed amount is what the rescan sums');
  assert.equal(asserted.decision!.allowed, false);
  assert.match(asserted.decision!.errors[0]!, /^INCREMENTAL EVALUATION MISMATCH \(assert mode\)/);
});

test('engines with different policies sharing a store each decide from their own index', () => {
  const store = new MemoryStore();
  const shared = { schema, eventSchema: pinned() };
  const engines = [new Engine({ ...shared, policies, store }), new Engine({ ...shared, policies: threshold(3), store }), new Engine({ ...shared, policies: threshold(5), store, incremental: false })];
  const alone = new MemoryStore();
  const oracles = [policies, threshold(3), threshold(5)].map((p) => new Engine({ ...shared, policies: p, store: alone, incremental: false }));
  const r = rng(9);
  for (const ev of randomTrace(r, 600).sort((a, b) => a.ts - b.ts)) {
    const which = r.int(3);
    assert.deepEqual(engines[which]!.process(ev), oracles[which]!.process(ev));
  }
});

// --- decisions that wait ---------------------------------------------------------------------------

test('a decision that waits for a provider is evaluated against its own window: from the index while it still covers it, by rescan after', async () => {
  for (const seed of [1, 2, 3, 4]) {
    const r = rng(seed);
    const run = async (incremental: boolean): Promise<Outcome[]> => {
      const q = rng(seed * 1000);
      const g = gate(['slow'], (invoice) => invoice !== 'no');
      const e = new Engine({ policies: policiesWithProvider, schema, eventSchema: pinned(), incremental, providers: { declarations, implementations: { 'Risk::Check': g.implementation } } });
      const outcomes: Promise<Outcome>[] = [];
      let ts = 0, waiting = 0;
      for (let i = 0; i < 250; i++) {
        // Now and then a jump past max_horizon (2h), so that events a waiting decision needs are evicted under it.
        ts += q.pick([0, 1, 1, 5, 60, 600, 1800, 3000, 9000]);
        const who = q.pick(['a', 'b']), invoice = q.pick(['inv1', 'inv2', 'slow', 'slow', 'no']);
        const ev: Event = q.int(4) === 0 ? approved(ts, who, q.pick(['inv1', 'slow'])) : q.int(5) === 0 ? paid(ts, who, 1, invoice) : pay(ts, who, q.pick([1, 400, 900]), invoice);
        const isPay = ev.action === 'Pay' && ev.kind === 'request';
        if (q.int(3) === 0 && !(isPay && invoice === 'slow')) outcomes.push(Promise.resolve(e.process(ev)));
        else { outcomes.push(e.processAsync(ev)); if (isPay && invoice === 'slow') waiting++; }
        for (let k = 0; k < 20; k++) await Promise.resolve();
        // Release the oldest waiting call some of the time: decisions then finish long after their event.
        while (waiting > 0 && q.int(3) === 0) { try { g.release('slow'); } catch { break; } waiting--; for (let k = 0; k < 20; k++) await Promise.resolve(); }
      }
      for (;;) { try { g.release('slow'); } catch { break; } for (let k = 0; k < 20; k++) await Promise.resolve(); }
      return Promise.all(outcomes);
    };
    const [indexed, rescan] = [await run(true), await run(false)];
    assert.deepEqual(indexed, rescan, `seed ${seed}`);
    assert.ok(indexed.some((o) => o.decision?.allowed) && indexed.some((o) => o.decision && !o.decision.allowed), 'both verdicts occur');
    void r;
  }
});

// --- the policy index -------------------------------------------------------------------------------

test('the policy index names every policy whose scope can match, in order, and the verdict does not depend on it', () => {
  const cedar = `namespace A { entity Team; entity User in [Team]; entity Doc; entity Box;
 action "all"; action "rw" in ["all"]; action "Read", "Write" in ["rw"] appliesTo { principal: [User], resource: [Doc, Box], context: { input: { document: String } } };
 action "Other" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } }; }`;
  const r = rng(3);
  const scopes = {
    principal: ['principal', 'principal == A::User::"u1"', 'principal is A::User', 'principal in A::Team::"t1"', 'principal is A::User in A::Team::"t2"', 'principal == A::User::"u2"'],
    action: ['action', 'action == A::Action::"Read"', 'action == A::Action::"Write"', 'action in A::Action::"rw"', 'action in A::Action::"all"', 'action in [A::Action::"Read", A::Action::"Other"]', 'action in [A::Action::"Read", A::Action::"rw"]', 'action == A::Action::"Other"'],
    resource: ['resource', 'resource == A::Doc::"d1"', 'resource is A::Doc', 'resource is A::Box', 'resource == A::Box::"d1"'],
  };
  const text = Array.from({ length: 300 }, () => {
    // Forbids and policies that fail are few and narrow, so that all of allow, deny and error come up.
    const effect = r.int(12) === 0 ? 'forbid' : 'permit', fails = r.int(30) === 0;
    const narrow = effect === 'forbid' || fails;
    const scope = `${r.pick(narrow ? scopes.principal.slice(1) : scopes.principal)}, ${r.pick(narrow ? scopes.action.slice(1, 3) : scopes.action)}, ${r.pick(narrow ? scopes.resource.slice(1) : scopes.resource)}`;
    return `${effect} (${scope})${fails ? ' when { context.input.document.nope }' : r.int(3) === 0 ? ' when { context.input.document == "x" }' : ''};`;
  }).join('\n');
  const options: Options = { schema: cedar, policies: text };
  // Loaded as the conformance tests load such sets: some of these scopes can never match, which validation refuses.
  const load = (o: Options) => unvalidated(() => new Engine(o));
  const indexed = load(options), full = load({ ...options, incremental: false });
  assert.deepEqual(indexed.plan().policies.total, 300);
  let allowed = 0, denied = 0, errors = 0;
  for (let i = 0; i < 400; i++) {
    const who = r.pick(['u1', 'u2', 'u3']), action = r.pick(['Read', 'Write', 'Other']), rt = action === 'Other' ? 'Doc' : r.pick(['Doc', 'Box']), rid = r.pick(['d1', 'd2']), doc = r.pick(['x', 'y']);
    const team = r.pick(['', ' in [A::Team::"t1"]', ' in [A::Team::"t2"]', ' in [A::Team::"t1", A::Team::"t2"]']);
    const ev = parseTraceLine(`@${i} scope(principal: A::User::"${who}", resource: A::${rt}::"${rid}") entities(A::User::"${who}": {}${team}) request_context(input: { document: "${doc}" }) A::Action::"${action}"::request(input: { document: "${doc}" }, callerPrincipal: A::User::"${who}", callerResource: A::${rt}::"${rid}", requestId: "r${i}")`);
    for (const skip of [false, true]) {
      const a = load({ ...options, onPolicyError: skip ? 'skip' : 'deny' }).process(ev), b = load({ ...options, onPolicyError: skip ? 'skip' : 'deny', incremental: false }).process(ev);
      assert.deepEqual(a, b, `request ${i}`);
    }
    const a = indexed.process(ev), b = full.process(ev);
    assert.deepEqual(a, b, `request ${i}`);
    if (a.decision?.allowed) allowed++;
    else if (a.decision?.errors.length) errors++;
    else denied++;
  }
  assert.ok(allowed > 20 && denied > 20 && errors > 20, `${allowed} allowed, ${denied} denied, ${errors} with errors`);

  // The index itself: a request for an action the schema does not declare is left to the full check.
  const index = new PolicyIndex([], { actions: new Map(), types: new Map(), entities: new Set(), enums: new Map(), shapes: new Map() } as never);
  assert.equal(index.candidates(pay(0, 'a', 1)), null);
});
