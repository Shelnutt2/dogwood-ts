/** The store seam, the in-memory store, the event codec, and the packaging rules that keep `pg` out of the core. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeEvent, encodeEvent } from '../src/codec.ts';
import { engineCore } from '../src/engine.ts';
import { DogwoodError, Engine, MemoryStore, type Event, type HistoryGap, type HistoryStore, type HistoryWindow, type Options, type Outcome, type RecordRequest, type RecordResult, type Retention, type Value } from '../src/index.ts';
import { KeyedQueue } from '../src/keyed-queue.ts';
import { storeDefinition } from '../src/postgres-store.ts';
import { canonical, cloneEvent, partitionKey } from '../src/store.ts';
import { equals } from '../src/values.ts';
import { approve, approved, base, pay, paid, pinned, plainEvent, policies, randomEvent, randomTrace, randomValue, rng, schema, threshold, unpinned } from './store-fixtures.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The store's rules written the slow and obvious way, kept as an oracle: one
 * array, filtered by key on every decision and on eviction. Time, limits,
 * eviction and gaps are all per partition key.
 */
class NaiveStore implements HistoryStore {
  history: { key: string; ev: Event }[] = [];
  clock = new Map<string, number>();
  open = new Map<string, { cause: string; at: number | undefined; count: number }>();
  private view(key: string, retention: Retention): HistoryGap | undefined {
    const g = this.open.get(key);
    if (!g) return undefined;
    const horizon = retention.maxHorizon && retention.monotonicTime ? retention.maxHorizon : undefined;
    return { key, cause: g.cause, count: g.count, ...(g.at === undefined ? {} : { at: g.at }), ...(g.at === undefined || horizon === undefined ? {} : { clearsAt: g.at + horizon + 1 }) };
  }
  record({ key, event: ev, decide, retention }: RecordRequest): RecordResult {
    const last = this.clock.get(key);
    if (retention.monotonicTime && last !== undefined && ev.ts < last) return { recorded: false, reason: 'timestamp went backwards', nonconforming: true };
    const horizon = retention.maxHorizon && retention.monotonicTime ? retention.maxHorizon : undefined;
    const expired = (h: { key: string; ev: Event }) => h.key === key && horizon !== undefined && h.ev.ts < ev.ts - horizon;
    if (this.history.filter((h) => h.key === key && !expired(h)).length >= retention.historyLimit) return { recorded: false, reason: 'history is full' };
    this.history = this.history.filter((h) => !expired(h));
    this.history.push({ key, ev: structuredClone(ev) });
    this.clock.set(key, ev.ts);
    const g = this.open.get(key);
    if (g) {
      g.at ??= ev.ts;
      if (horizon !== undefined && ev.ts > g.at + horizon) this.open.delete(key);
    }
    if (!decide) return { recorded: true };
    const window = { events: this.history.filter((h) => h.key === key).map((h) => h.ev), start: 0 };
    const gap = this.view(key, retention);
    return { recorded: true, decision: gap ? decide(window, ev, gap) : decide(window, ev) };
  }
  openGap(key: string, cause: string, at: number | undefined, retention: Retention): HistoryGap {
    const g = this.open.get(key), clock = this.clock.get(key);
    // The lost event's own timestamp dates the gap, unless it is behind the key's clock: then nothing does, until the next event recorded on the key.
    const usable = at !== undefined && (clock === undefined || at >= clock) ? at : undefined;
    const when = g ? (g.at === undefined || usable === undefined ? undefined : Math.max(g.at, usable)) : usable;
    this.open.set(key, { cause, at: when, count: (g?.count ?? 0) + 1 });
    return this.view(key, retention)!;
  }
}

/** Wraps a store and keeps every window a decision was given. */
class Spy implements HistoryStore {
  windows: { key: string; seen: Event[] }[] = [];
  private inner: HistoryStore;
  constructor(inner: HistoryStore) { this.inner = inner; }
  record(request: RecordRequest): RecordResult {
    const decide = request.decide;
    return this.inner.record({
      ...request,
      decide: decide && ((window: HistoryWindow, ev: Event, gap?: HistoryGap) => {
        this.windows.push({ key: request.key, seen: window.events.slice(window.start) });
        return decide(window, ev, gap);
      }),
    });
  }
  openGap(key: string, cause: string, at: number | undefined, retention: Retention): HistoryGap { return this.inner.openGap!(key, cause, at, retention); }
}

test('the in-memory store gives the verdicts of the naive single-array algorithm', () => {
  let decisions = 0, allowed = 0, refused = 0, offsets = 0, gapDenied = 0;
  for (let seed = 1; seed <= 12; seed++) {
    for (const [name, options] of [
      ['pinned', base],
      ['pinned, gaps reported', { ...base, onHistoryGap: 'report' }],
      ['unpinned', { ...base, eventSchema: unpinned() }],
      ['no horizon', { ...base, eventSchema: pinned('') }],
      ['no horizon, gaps reported', { ...base, eventSchema: pinned(''), onHistoryGap: 'report' }],
      ['small limit', { ...base, historyLimit: 25 }],
      ['small limit, gaps reported', { ...base, historyLimit: 25, onHistoryGap: 'report' }],
      ['unordered', { ...base, monotonicTime: false }],
    ] as const) {
      const spy = new Spy(new MemoryStore());
      const fast = new Engine({ ...options, store: spy });
      const slow = new Engine({ ...options, store: new NaiveStore() });
      randomTrace(rng(seed), 250).forEach((ev, i) => {
        const got = fast.process(ev), want = slow.process(ev);
        assert.deepEqual(got, want, `seed ${seed}, ${name}, event ${i}`);
        if (got.decision) { decisions++; if (got.decision.allowed) allowed++; if (got.decision.code === 'history-gap') gapDenied++; }
        if (!got.recorded) refused++;
      });
      offsets += spy.windows.length;
    }
  }
  // The comparison is only worth something if verdicts, refusals and gap denials all actually occur.
  assert.ok(decisions > 5000 && allowed > 500 && allowed < decisions - 500 && refused > 50 && gapDenied > 100, `${decisions} decisions, ${allowed} allowed, ${refused} refused, ${gapDenied} denied for a gap`);
  assert.ok(offsets > 0);
});

test('a decision sees its own key and nothing else', () => {
  const spy = new Spy(new MemoryStore());
  const e = new Engine({ ...base, store: spy });
  const key = (ev: Event) => partitionKey([ev.logged.get('callerPrincipal')]);
  for (const ev of randomTrace(rng(7), 400, ['a', 'b', 'c', 'd'])) e.process(ev);
  assert.ok(spy.windows.length > 100);
  const keys = new Set<string>();
  for (const w of spy.windows) {
    keys.add(w.key);
    for (const seen of w.seen) assert.equal(key(seen), w.key);
  }
  assert.equal(keys.size, 4);

  // The behaviour itself: b's approval does nothing for a.
  const f = new Engine(base);
  f.process(approved(0, 'b'));
  assert.equal(f.process(pay(1, 'a', 1)).decision!.allowed, false);
  f.process(approved(2, 'a'));
  assert.equal(f.process(pay(3, 'a', 1)).decision!.allowed, true);
  // Without pins there is one history, and it does.
  const g = new Engine({ ...base, eventSchema: unpinned() });
  g.process(approved(0, 'b'));
  assert.equal(g.process(pay(1, 'a', 1)).decision!.allowed, true);
});

test('eviction follows max_horizon per key, across compactions, and idle keys are pruned on request', () => {
  const store = new MemoryStore();
  const e = new Engine({ ...base, store });
  const keyOf = (who: string) => partitionKey([{ k: 'entity', type: 'Ops::Agent', id: who }]);
  // 2h horizon. One event a second for three hours, alternating two agents; a third writes once at the start.
  e.process(approved(0, 'idle'));
  for (let t = 1; t <= 3 * 3600; t++) {
    assert.equal(e.process(approved(t, t % 2 ? 'a' : 'b')).recorded, true);
    // Each key holds what is within the horizon of its own last event, and the idle key still holds its one.
    const a = t % 2 ? t : t - 1, b = t % 2 ? t - 1 : t;
    const held = (last: number, first: number) => (last < first ? 0 : Math.floor((last - Math.max(first, last - 7200 + ((last - 7200 - first) % 2 ? 1 : 0))) / 2) + 1);
    assert.equal(store.size, 1 + held(a, 1) + held(b, 2), `at ${t}`);
  }
  assert.equal(store.keyCount, 3, 'nobody else\'s clock expires the idle key\'s event');
  assert.equal(store.events(keyOf('idle')).length, 1);
  const a = store.events(keyOf('a'));
  assert.equal(a.length, 3601);
  assert.equal(a[0]!.ts, 3599);
  assert.equal(a.at(-1)!.ts, 10799);
  assert.ok(a.every((ev, i) => i === 0 || ev.ts === a[i - 1]!.ts + 2));
  // The host says what time it is: the idle key's event has expired, and the others lose what that time expires.
  assert.deepEqual(e.prune(10800), { events: 2, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  assert.equal(store.keyCount, 2);
  assert.deepEqual(store.events(keyOf('idle')), []);
  assert.equal(store.events(keyOf('a'))[0]!.ts, 3601);
  // Pruning moved every key's clock to that time: an event from before it is late, on any key.
  assert.deepEqual(e.process(approve(10799, 'idle')).reason, 'timestamp went backwards');
  assert.equal(e.process(approved(10800, 'idle')).recorded, true);
  // A jump beyond the horizon on one key empties that key and no other.
  e.process(approved(1_000_000, 'a'));
  assert.equal(store.events(keyOf('a')).length, 1);
  assert.equal(store.events(keyOf('b')).length, 3601);
  // Forgetting empty keys is a separate request, and forgets their clocks with them.
  assert.deepEqual(e.prune(2_000_000, { dropEmptyKeys: true }), { events: 3603, keys: 3, gaps: 0, gapOnlyKeys: 0 });
  assert.equal(store.size, 0);
  assert.equal(store.lastTimestampOf(keyOf('a')), undefined);
  // Pruning needs a time, and does nothing without a horizon.
  assert.throws(() => e.prune(NaN), /current time/);
  const forever = new Engine({ ...base, eventSchema: pinned('') });
  forever.process(approved(0, 'a'));
  assert.deepEqual(forever.prune(1_000_000_000), { events: 0, keys: 0, gaps: 0, gapOnlyKeys: 0 });
  // An event exactly on the horizon is kept; one second older is not.
  const s2 = new MemoryStore();
  const e2 = new Engine({ ...base, store: s2 });
  e2.process(approved(0, 'a'));
  e2.process(approved(1, 'a'));
  e2.process(approved(7200, 'a'));
  assert.equal(s2.size, 3);
  e2.process(approved(7201, 'a'));
  assert.equal(s2.size, 3);
  assert.deepEqual(s2.events(keyOf('a')).map((ev) => ev.ts), [1, 7200, 7201]);
});

test('eviction costs what it evicts, not what is held', () => {
  // The same 300,000 appends through a sliding window of 1,000 events and one of 200,000.
  // Splicing the array on every event would make the second run some hundred times slower.
  const run = (maxHorizon: number) => {
    const store = new MemoryStore();
    const ev = approved(0, 'a');
    const retention = { maxHorizon, historyLimit: 1_000_000, monotonicTime: true, maxWindowBytes: Infinity };
    const started = performance.now();
    for (let t = 0; t < 300_000; t++) {
      ev.ts = t;
      store.record({ key: 'k', event: ev, decide: null, retention });
    }
    assert.equal(store.size, maxHorizon + 1);
    return performance.now() - started;
  };
  run(1000); // warm up
  const small = Math.min(run(1000), run(1000)), large = Math.min(run(200_000), run(200_000));
  assert.ok(large < small * 8 + 250, `window of 1,000: ${small.toFixed(0)} ms; window of 200,000: ${large.toFixed(0)} ms`);
});

test('the store\'s copy of an event is deep and exact', () => {
  const r = rng(9);
  const reachable = (x: unknown, into = new Set<object>()): Set<object> => {
    if (typeof x !== 'object' || x === null || into.has(x)) return into;
    into.add(x);
    if (x instanceof Map) for (const [k, v] of x) { reachable(k, into); reachable(v, into); }
    else for (const v of Object.values(x)) reachable(v, into);
    return into;
  };
  for (let i = 0; i < 500; i++) {
    const ev = randomEvent(r);
    const copy = cloneEvent(ev);
    assert.deepStrictEqual(copy, structuredClone(ev));
    assert.equal(encodeEvent(copy), encodeEvent(ev));
    const mine = reachable(ev);
    for (const o of reachable(copy)) assert.ok(!mine.has(o), 'the copy shares an object with the original');
  }
  // Whatever is not shaped like an event is still copied, the slow way.
  const odd = { ...approved(0, 'a'), logged: { not: 'a map' } } as unknown as Event;
  assert.deepStrictEqual(cloneEvent(odd), structuredClone(odd));
});

test('time is monotonic per partition key, and a full key refuses instead of forgetting', () => {
  const e = new Engine({ ...base, onHistoryGap: 'report' });
  assert.equal(e.process(approved(10, 'a')).recorded, true);
  // One key's clock is not another's: an event stamped ahead on `a` does not make `b`'s events late.
  assert.deepEqual(e.process(approved(9, 'b')), { recorded: true });
  assert.deepEqual(e.process(approved(9, 'a')), { recorded: false, reason: 'timestamp went backwards' });
  // For a decision kind, the event is at fault and the deny says so, as for any event that does not conform.
  assert.deepEqual(e.process(pay(9, 'a', 1)), { recorded: false, reason: 'timestamp went backwards', decision: { allowed: false, rules: [], errors: ['nonconforming decision event: timestamp went backwards'] } });
  // A store that cannot take a good event is not the event's fault: the reason as it is.
  const tiny = new Engine({ ...base, historyLimit: 1 });
  tiny.process(pay(0, 'a', 1));
  assert.deepEqual(tiny.process(pay(1, 'a', 1)), { recorded: false, reason: 'history is full', decision: { allowed: false, rules: [], errors: ['history is full'] } });
  assert.equal(e.process(approved(10, 'a')).recorded, true, 'equal timestamps are fine');

  // The limit is per key: a full key refuses its own events and nobody else's.
  const store = new MemoryStore();
  const full = new Engine({ ...base, historyLimit: 3, store, onHistoryGap: 'report' });
  for (let t = 0; t < 3; t++) assert.equal(full.process(approved(t, 'a')).recorded, true);
  assert.deepEqual(full.process(approved(3, 'a')), { recorded: false, reason: 'history is full' });
  const denied = full.process(pay(3, 'a', 1));
  assert.equal(denied.recorded, false);
  assert.deepEqual(denied.decision, { allowed: false, rules: [], errors: ['history is full'] });
  assert.equal(store.size, 3, 'nothing was dropped to make room');
  for (const who of ['b', 'c', 'd']) assert.equal(full.process(approved(3, who)).recorded, true, `${who} is not affected`);
  assert.equal(full.process(pay(4, 'b', 1)).decision!.allowed, true);
  // A refused event changes nothing: not the key's clock, and not what it holds.
  assert.deepEqual(full.process(approved(7000, 'a')), { recorded: false, reason: 'history is full' });
  assert.equal(store.lastTimestampOf(partitionKey([{ k: 'entity', type: 'Ops::Agent', id: 'a' }])), 2);
  assert.equal(full.process(approved(3, 'a')).recorded, false);
  // Room appears only when max_horizon expires something.
  assert.equal(full.process(approved(7201, 'a')).recorded, true);
  assert.deepEqual(store.events(partitionKey([{ k: 'entity', type: 'Ops::Agent', id: 'a' }])).map((ev) => ev.ts), [1, 2, 7201]);

  // The store as a whole is capped too, as a guard on memory: then every key is refused, and says which cap.
  const capped = new MemoryStore({ maxEvents: 3 });
  const c = new Engine({ ...base, store: capped, onHistoryGap: 'report' });
  for (const who of ['a', 'b', 'c']) assert.equal(c.process(approved(0, who)).recorded, true);
  assert.deepEqual(c.process(approved(1, 'd')), { recorded: false, reason: 'the history store is full (maxEvents: 3 events over all keys)', storeFull: true });
  assert.equal(c.process(pay(1, 'a', 1)).decision!.allowed, false);
  assert.equal(capped.size, 3);
  // What expires on the writing key makes room.
  assert.equal(c.process(approved(7201, 'a')).recorded, true);
  const bytes = new MemoryStore({ maxBytes: 5000 });
  const byBytes = new Engine({ ...base, store: bytes, onHistoryGap: 'report' });
  assert.equal(byBytes.process(approved(0, 'a')).recorded, true);
  assert.ok(bytes.byteSize > 2500 && bytes.byteSize < 5000, `${bytes.byteSize}`);
  assert.deepEqual(byBytes.process(approved(1, 'b')), { recorded: false, reason: 'the history store is full (maxBytes: 5000 bytes over all keys)', storeFull: true });
  for (const bad of [-1, 1.5, NaN, '3']) assert.throws(() => new MemoryStore({ maxEvents: bad as number }), /maxEvents must be/);
  for (const bad of [-1, 1.5, NaN, '3']) assert.throws(() => new Engine({ ...base, historyLimit: bad as number }), /historyLimit must be/);

  // Without max_horizon nothing is ever dropped.
  const forever = new MemoryStore();
  const f = new Engine({ ...base, eventSchema: pinned(''), store: forever });
  f.process(approved(0, 'a'));
  f.process(approved(10_000_000, 'a'));
  assert.equal(forever.size, 2);
  // With unordered time nothing is evicted either, as before.
  const loose = new MemoryStore();
  const l = new Engine({ ...base, monotonicTime: false, store: loose });
  l.process(approved(10_000_000, 'a'));
  assert.equal(l.process(approved(0, 'a')).recorded, true);
  l.process(approved(20_000_000, 'a'));
  assert.equal(loose.size, 3);
});

test('a denied request is recorded, a non-conforming event is not, and the store keeps its own copy', () => {
  const store = new MemoryStore();
  const e = new Engine({ ...base, store });
  assert.equal(e.process(pay(0, 'a', 1)).decision!.allowed, false);
  assert.equal(store.size, 1, 'the denied attempt is history');
  const bad = approved(1, 'a');
  bad.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'b' });
  assert.equal(e.process(bad).recorded, false);
  assert.equal(e.process({ ...approved(1, 'z'), kind: 'mystery' }).decision!.allowed, false);
  assert.equal(store.size, 1);
  // Mutating an event after it was recorded does not rewrite history.
  const ev = approved(2, 'a');
  e.process(ev);
  (ev.logged.get('input') as { fields: Map<string, unknown> }).fields.set('invoice', 'changed');
  assert.equal(e.process(pay(3, 'a', 1)).decision!.allowed, true, 'inv1 is still approved');
});

test('a store that throws or refuses is a deny, never an allow', () => {
  const broken: HistoryStore = { record: () => { throw new Error('disk on fire'); } };
  const e = new Engine({ ...base, store: broken });
  assert.deepEqual(e.process(pay(0, 'a', 1)), { recorded: false, reason: 'disk on fire', decision: { allowed: false, rules: [], errors: ['disk on fire'] } });
  // A refused history event leaves a gap, and a store that cannot record one makes the outcome say so.
  const lost: Outcome = { recorded: false, reason: 'disk on fire', gapError: { key: '[{"entity":["Ops::Agent","a"]}]', cause: 'disk on fire', error: 'the history store does not track gaps', held: true } };
  assert.deepEqual(e.process(approved(0, 'a')), lost);
  assert.deepEqual(new Engine({ ...base, store: broken, onHistoryGap: 'report' }).process(approved(0, 'a')), { recorded: false, reason: 'disk on fire' });
  const refusing: HistoryStore = { record: () => ({ recorded: false, reason: 'no' }) };
  assert.equal(new Engine({ ...base, policies: threshold(3), store: refusing }).process(pay(0, 'a', 1)).decision!.allowed, false);
  // An asynchronous store passed by mistake, or one that answers with nonsense: a deny with a reason, never an allow.
  for (const answer of [Promise.resolve({ recorded: true, decision: { allowed: true, rules: [], errors: [] } }), undefined, null, {}, { recorded: 'yes' }, { recorded: false }]) {
    const odd = new Engine({ ...base, policies: threshold(3), store: { record: () => answer } as unknown as HistoryStore });
    const o = odd.process(pay(0, 'a', 1));
    assert.deepEqual([o.recorded, o.decision?.allowed], [false, false]);
    assert.match(o.reason!, /did not answer synchronously/);
  }
});

test('the decision step is a pure function of the window', async () => {
  const core = engineCore(new Engine(base));
  const window = { events: [approved(0, 'a'), pay(5, 'a', 1)], start: 0 };
  const first = await core.decide(window, window.events[1]!);
  assert.deepEqual(first, { allowed: true, rules: [0], errors: [] });
  for (let i = 0; i < 3; i++) assert.deepEqual(await core.decide(window, window.events[1]!), first);
  // A dead prefix is not read: not by `formerly`, and not by `previous`.
  const shifted = { events: [undefined as unknown as Event, ...window.events], start: 1 };
  assert.deepEqual(await core.decide(shifted, shifted.events[2]!), first);
  const twice = [pay(1, 'a', 1), pay(5, 'a', 1)];
  assert.deepEqual(await core.decide({ events: twice, start: 0 }, twice[1]!), { allowed: false, rules: [2], errors: [] }, 'the payment just before forbids this one');
  assert.deepEqual(await core.decide({ events: twice, start: 1 }, twice[1]!), { allowed: false, rules: [], errors: [] }, 'an evicted payment does not');
  const late = [approved(0, 'a'), approved(1, 'a'), pay(5, 'a', 1)];
  assert.deepEqual(await core.decide({ events: late, start: 2 }, late[2]!), { allowed: false, rules: [], errors: [] }, 'an evicted approval permits nothing');
  // An evaluation error is a deny, not an exception.
  const tiny = engineCore(new Engine({ ...base, stepBudget: 1 }));
  assert.match((await tiny.decide(window, window.events[1]!)).errors[0]!, /budget/);
});

test('partition keys are equal exactly when the values are equal', () => {
  const r = rng(11);
  const values = Array.from({ length: 400 }, () => randomValue(r, 2));
  const texts = values.map(canonical), keys = values.map((v) => partitionKey([v]));
  let same = 0;
  values.forEach((a, i) => values.forEach((b, j) => {
    const eq = equals(a, b);
    if (eq) same++;
    if ((texts[i] === texts[j]) !== eq || (keys[i] === keys[j]) !== eq) assert.fail(`${texts[i]} vs ${texts[j]}: equals is ${eq}`);
  }));
  assert.ok(same > values.length, 'the sample has equal pairs that are not the same object');
  // Sets ignore order and duplicates; records ignore field order; kinds never collide.
  const l = (n: bigint): Value => ({ k: 'long', v: n });
  assert.equal(canonical({ k: 'set', items: [l(1n), l(2n), l(1n)] }), canonical({ k: 'set', items: [l(2n), l(1n)] }));
  assert.equal(canonical({ k: 'record', fields: new Map<string, Value>([['a', l(1n)], ['b', true]]) }), canonical({ k: 'record', fields: new Map<string, Value>([['b', true], ['a', l(1n)]]) }));
  assert.notEqual(canonical('true'), canonical(true));
  assert.notEqual(canonical('1'), canonical(l(1n)));
  assert.notEqual(canonical({ k: 'decimal', v: 1n }), canonical(l(1n)));
  assert.notEqual(partitionKey(['a', 'b']), partitionKey(['a,b']));
  assert.notEqual(partitionKey(['a"', 'b']), partitionKey(['a', '"b']));
  assert.equal(partitionKey([]), '[]');
  assert.match(partitionKey(['nul\u0000, lone \ud800, ü and \u{1F600}']), /^[\u0020-\u007e]*$/, 'printable ASCII: safe to store as text');
  assert.notEqual(partitionKey(['ü']), partitionKey(['\\u00fc']), 'escaping does not merge keys');
  assert.throws(() => partitionKey([undefined]), DogwoodError);
  assert.throws(() => canonical(5 as unknown as boolean), DogwoodError);
});

test('events round-trip through the codec exactly', () => {
  const r = rng(3);
  for (let i = 0; i < 3000; i++) {
    const ev = randomEvent(r);
    const text = encodeEvent(ev);
    assert.match(text, /^[\u0020-\u007e]*$/, 'printable ASCII: storable as Postgres text whatever the strings held');
    const back = decodeEvent(text, ev.ts);
    // A decoded event inherits nothing (a missing principal is missing, whatever Object.prototype holds); its fields are the event's.
    assert.equal(Object.getPrototypeOf(Object.getPrototypeOf(back)), null);
    assert.deepStrictEqual(plainEvent(back), ev);
    // Order is part of "exactly": deepStrictEqual does not look at it for Maps.
    assert.deepStrictEqual([...back.logged.keys()], [...ev.logged.keys()]);
    assert.deepStrictEqual([...back.entities.keys()], [...ev.entities.keys()]);
    assert.equal(encodeEvent(back), text);
  }
  // The trace parser's own events too.
  for (const ev of randomTrace(rng(4), 200)) assert.deepStrictEqual(plainEvent(decodeEvent(encodeEvent(ev), ev.ts)), ev);
  // 64-bit integers beyond 2^53, field order with integer-like names, and hostile names.
  const ev = pay(1, 'a', 1);
  ev.logged.set('big', { k: 'record', fields: new Map([['10', { k: 'long', v: 2n ** 63n - 1n }], ['2', { k: 'long', v: -(2n ** 63n) }], ['__proto__', { k: 'decimal', v: 9007199254740993n }]]) });
  const back = decodeEvent(encodeEvent(ev), 1);
  assert.deepStrictEqual(plainEvent(back), ev);
  const big = back.logged.get('big') as { fields: Map<string, { v: bigint }> };
  assert.deepStrictEqual([...big.fields.keys()], ['10', '2', '__proto__']);
  assert.equal(big.fields.get('10')!.v, 9223372036854775807n);
  assert.equal(big.fields.get('__proto__')!.v, 9007199254740993n);
});

test('the codec refuses what it cannot store exactly, and anything it did not write', () => {
  const put = (v: unknown) => { const ev = pay(1, 'a', 1); ev.logged.set('x', v as boolean); return ev; };
  for (const v of [5, null, undefined, 5n, { k: 'long', v: 5 }, { k: 'mystery', v: 1n }, { k: 'set', items: 'no' }, { k: 'record', fields: {} }, { k: 'ip', v: 1n, prefix: 40, bits: 32 }, { k: 'ip', v: 1n, prefix: 1, bits: 64 }, { k: 'entity', type: 'T', id: 5 }]) {
    assert.throws(() => encodeEvent(put(v)), /cannot encode event/, JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x)));
  }
  let deep: unknown = true;
  for (let i = 0; i < 300; i++) deep = { k: 'set', items: [deep] };
  assert.throws(() => encodeEvent(put(deep)), /nested too deeply/);

  const good = JSON.parse(encodeEvent(pay(1, 'a', 1))) as Record<string, unknown>;
  const broken = (change: (j: Record<string, unknown>) => void) => { const j = structuredClone(good); change(j); return JSON.stringify(j); };
  for (const text of [
    'not json', '[]', 'null', '{}',
    broken((j) => { j['v'] = 2; }),
    broken((j) => { j['extra'] = 1; }),
    broken((j) => { delete j['context']; }),
    broken((j) => { j['ns'] = 5; }),
    broken((j) => { j['principal'] = ['Ops::Agent']; }),
    broken((j) => { j['logged'] = [['a', true], ['a', false]]; }),
    broken((j) => { j['logged'] = [['a', 5]]; }),
    broken((j) => { j['logged'] = [['a', ['l', '05']]]; }),
    broken((j) => { j['logged'] = [['a', ['l', 5]]]; }),
    broken((j) => { j['logged'] = [['a', ['l', '5', 'x']]]; }),
    broken((j) => { j['logged'] = [['a', ['z', '5']]]; }),
    broken((j) => { j['logged'] = [['a', { k: 'long' }]]; }),
    broken((j) => { j['logged'] = [['a', ['i', 64, '1', 1]]]; }),
    broken((j) => { j['logged'] = [['a', ['i', 32, '1', 33]]]; }),
    broken((j) => { j['entities'] = [['id', [], []], ['id', [], []]]; }),
    broken((j) => { j['entities'] = [['id', []]]; }),
  ]) assert.throws(() => decodeEvent(text, 1), /stored event is not valid/, text.slice(0, 80));
  assert.throws(() => decodeEvent(JSON.stringify(good), 1.5), /timestamp/);
});

test('the store definition changes with the event schema and partition, and with nothing else', () => {
  const def = (options: Options) => storeDefinition(engineCore(new Engine(options)));
  const d = def(base);
  assert.equal(def({ ...base, eventSchema: `// a comment\n${pinned()}\n` }), d, 'comments and whitespace');
  assert.equal(def({ ...base, policies: threshold(3) }), d, 'policies');
  assert.equal(def({ ...base, historyLimit: 5, stepBudget: 9, onPolicyError: 'skip' }), d, 'engine options');
  assert.equal(def({ ...base, policies: threshold(3), eventSchema: `max_window = 1h\n${pinned()}` }), d, 'max_window');
  assert.notEqual(def({ ...base, eventSchema: unpinned() }), d, 'pins');
  assert.notEqual(def({ ...base, eventSchema: pinned('3h') }), d, 'max_horizon');
  assert.notEqual(def({ ...base, eventSchema: pinned('') }), d, 'no max_horizon');
  assert.notEqual(def({ ...base, eventSchema: pinned().replace('requestId: String }\nevent', 'requestId: String, extra: Long }\nevent') }), d, 'fields');
  assert.notEqual(def({ ...base, eventSchema: pinned().replace('\nevent <A>::response', '\ndecision event <A>::response') }), d, 'which kinds decide');
});

test('KeyedQueue runs one task per key at a time, in order, and keys independently', async () => {
  const q = new KeyedQueue();
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const a1 = q.run('a', async () => { log.push('a1 start'); await gate; log.push('a1 end'); return 1; });
  const a2 = q.run('a', async () => { log.push('a2'); throw new Error('boom'); });
  const a3 = q.run('a', async () => { log.push('a3'); return 3; });
  const b1 = q.run('b', async () => { log.push('b1'); return 'b'; });
  assert.equal(await b1, 'b', 'b does not wait for a');
  assert.deepEqual(log, ['a1 start', 'b1']);
  release();
  assert.equal(await a1, 1);
  await assert.rejects(a2, /boom/);
  assert.equal(await a3, 3, 'a failure does not block the key');
  assert.deepEqual(log, ['a1 start', 'b1', 'a1 end', 'a2', 'a3']);
  await new Promise((r) => setImmediate(r));
  assert.equal(q.size, 0, 'idle keys are forgotten');

  // A bounded wait: a call that has not started in time is refused on time and never runs.
  let free!: () => void;
  const stuck = q.run('c', () => new Promise<void>((r) => { free = r; }));
  let ran = false;
  const started = performance.now();
  await assert.rejects(q.run('c', async () => { ran = true; }, 30), /gave up after waiting 30 ms/);
  assert.ok(performance.now() - started < 1000, 'refused while the earlier call is still stuck');
  const patient = q.run('c', async () => 'later', 10_000);
  free();
  await stuck;
  assert.equal(await patient, 'later', 'the abandoned call does not hold up the ones behind it');
  assert.equal(ran, false);
  assert.equal(await q.run('c', async () => 'fresh', 1), 'fresh', 'no wait, no timeout');
});

// ---------------------------------------------------------------- packaging

/** Every module reachable from `entry` by static or dynamic import, and every non-relative specifier met on the way. */
function importGraph(entry: string): { files: Set<string>; external: Set<string> } {
  const files = new Set<string>(), external = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const src = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const specs = [
      ...src.matchAll(/\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g),
      ...src.matchAll(/\bimport\s*['"]([^'"]+)['"]/g),
      ...src.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((m) => m[1]!);
    // Anything computed at run time would escape this scan, so there must be none.
    assert.doesNotMatch(src, /\b(?:import|require)\s*\(\s*[^'")\s]/, `${file} has a computed import`);
    for (const spec of specs) {
      if (!spec.startsWith('.')) { external.add(spec); continue; }
      const target = resolve(dirname(file), spec);
      assert.ok(existsSync(target), `${file} imports ${spec}, which does not exist`);
      visit(target);
    }
  };
  visit(entry);
  return { files, external };
}

test('the main entry point never reaches pg, the Postgres code, or any dependency at all', () => {
  const main = importGraph(join(root, 'src/index.ts'));
  assert.deepEqual([...main.external], [], 'the core imports nothing but its own files');
  const names = [...main.files].map((f) => f.slice(root.length + 1));
  assert.ok(names.includes('src/store.ts') && names.includes('src/engine.ts'));
  assert.deepEqual(names.filter((n) => /postgres|codec/.test(n)), [], 'Postgres-only modules stay out of the core');
  // The Postgres entry point takes a caller's pool; it does not import the driver either.
  // All it loads from outside the package is a Node built-in, for SHA-256.
  const postgres = importGraph(join(root, 'src/postgres.ts'));
  assert.deepEqual([...postgres.external], ['node:crypto']);
  assert.ok([...postgres.files].some((f) => f.endsWith('src/postgres-store.ts')));
  // The scan itself sees what it should: the tests do import pg.
  assert.ok(importGraph(join(root, 'test/postgres/helpers.ts')).external.has('pg'));
});

test('package.json: a separate postgres entry, pg optional, no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, unknown> | undefined>;
  assert.ok(pkg['exports']?.['./postgres'], 'the `dogwood-ts/postgres` export exists');
  assert.equal(pkg['dependencies'], undefined, 'zero runtime dependencies');
  assert.deepEqual(Object.keys(pkg['peerDependencies'] ?? {}), ['pg']);
  assert.deepEqual(pkg['peerDependenciesMeta'], { pg: { optional: true } });
  assert.ok(pkg['devDependencies']?.['pg']);
});

test('the test-only clock is not reachable from the public Postgres entry point', async () => {
  const entry = await import('../src/postgres.ts');
  const internal = await import('../src/internal/test-hooks.ts');
  assert.equal(typeof internal.unsafeSetTestHooks, 'function');
  assert.equal('unsafeSetTestHooks' in (await import('../src/postgres-store.ts')), false);
  assert.equal('unsafeSetTestHooks' in entry, false);
  for (const [name, value] of Object.entries(entry)) assert.notEqual(value, internal.unsafeSetTestHooks, name);
  // Nor from the constructor: unknown options are not a way in.
  const pool = { connect: () => Promise.reject(new Error('never')) };
  const store = new entry.PostgresStore({ pool, definition: 'x', now: () => 5, hooks: { now: () => 5 } } as never);
  assert.deepEqual(Object.keys(store).filter((k) => /hook|now|clock/i.test(k)), []);
  assert.doesNotMatch(readFileSync(join(root, 'src/postgres.ts'), 'utf8'), /unsafeSetTestHooks|TestHooks|test-hooks/);
});

test('policies', () => {
  // The fixture policy set is the one the Postgres tests replay; keep it loading.
  assert.ok(new Engine({ policies, schema, eventSchema: pinned() }));
  assert.ok(new Engine({ policies: threshold(3), schema, eventSchema: pinned() }));
  assert.equal(new Engine(base).process(approve(0, 'a')).decision!.allowed, true);
  assert.equal(new Engine(base).process(paid(0, 'a', 1)).recorded, true);
});
