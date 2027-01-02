/**
 * Measures what events and stores cost in V8's heap against what the engine
 * counts them at (security review, G-28). Run by heap-accounting.test.ts in a
 * child process, because it needs `--expose-gc`:
 *
 *     node --expose-gc test/heap-accounting.ts events     # one event, by shape: the snapshot and the store's own copy
 *     node --expose-gc test/heap-accounting.ts stores     # a store filled through an engine, by shape
 *     node --expose-gc --max-old-space-size=1024 test/heap-accounting.ts fill <shape>   # default limits, until the store is full
 *
 * Each prints one JSON line per measurement.
 */
import v8 from 'node:v8';
import { Engine, MemoryStore, parseTraceLine, type Event, type Options, type Value } from '../src/index.ts';
import { readEvent, snapshot } from '../src/snapshot.ts';
import { decodeEvent, encodeEvent } from '../src/codec.ts';
import { cloneEvent, estimateBytes } from '../src/store.ts';

const collect = (globalThis as { gc?: () => void }).gc;
if (!collect) throw new Error('run with --expose-gc');
/** Bytes of heap in use after everything unreachable has gone. */
function heap(): number {
  for (let i = 0; i < 3; i++) collect!();
  return process.memoryUsage().heapUsed;
}
const out = (o: object) => console.log(JSON.stringify(o));

// ---------------------------------------------------------------- events

const long = (n: number | bigint): Value => ({ k: 'long', v: BigInt(n) });
const rec = (o: Record<string, Value>): Value => ({ k: 'record', fields: new Map(Object.entries(o)) });
const set = (items: Value[]): Value => ({ k: 'set', items });
const ent = (type: string, id: string): Value => ({ k: 'entity', type, id });
const many = <T>(n: number, f: (j: number) => T): T[] => Array.from({ length: n }, (_, j) => f(j));

/** An event as a caller builds one, around `input`. */
function event(i: number, input: Value, extra: Partial<Event> = {}): Event {
  const who = `user-${i % 50}`;
  return {
    ts: 1_700_000_000 + i, ns: 'App::Action', action: 'Read', kind: 'request',
    principal: { type: 'App::User', id: who }, resource: { type: 'App::Doc', id: `doc-${i}` },
    logged: new Map<string, Value>([['input', input], ['callerPrincipal', ent('App::User', who)], ['callerResource', ent('App::Doc', `doc-${i}`)], ['requestId', `req-${i}`], ['sessionId', `session-${i % 7}`]]),
    context: new Map<string, Value>([['input', input]]),
    entities: new Map(),
    ...extra,
  };
}
const padded = (i: number, extra: string, padding: number) => parseTraceLine(
  `@5 scope(principal: App::User::"m${i}", resource: App::Doc::"d") request_context(input: { doc: "a-name-of-some-length-${i}"${extra} })${' '.repeat(padding)}` +
  `App::Action::"Read"::request(input: { doc: "a-name-of-some-length-${i}"${extra} }, callerPrincipal: App::User::"m${i}", requestId: "request-identifier-${i}")`);

/** Each shape: its name, how many to hold, and the i-th event. */
const EVENTS: [string, number, (i: number) => Event][] = [
  ['a small request', 20_000, (i) => event(i, rec({ doc: `doc-${i}`, n: long(i) }))],
  ['a small request with entity data', 10_000, (i) => event(i, rec({ doc: `doc-${i}` }), { entities: new Map([[`App::User::"user-${i}"`, { attrs: new Map<string, Value>([['level', long(3)], ['dept', `engineering-${i}`]]), parents: [{ type: 'App::Group', id: 'staff' }, { type: 'App::Group', id: `g-${i}` }] }]]) })],
  ['a set of 20,000 longs', 40, (i) => event(i, rec({ xs: set(many(20_000, (j) => long(i * 1_000_000 + j))) }))],
  ['a set of 20,000 longs near 2^63', 40, (i) => event(i, rec({ xs: set(many(20_000, (j) => long(2n ** 63n - 1n - BigInt(i * 1_000_000 + j)))) }))],
  ['a set of 20,000 empty records', 20, (i) => event(i, rec({ xs: set(many(20_000, () => rec({}))) }))],
  ['a set of 20,000 empty sets', 20, (i) => event(i, rec({ xs: set(many(20_000, () => set([]))) }))],
  ['a set of 5,000 records of five fields', 20, (i) => event(i, rec({ xs: set(many(5000, (j) => rec({ a: true, b: false, c: true, d: false, e: j % 2 === 0 }))) }))],
  ['a set of 20,000 booleans', 40, (i) => event(i, rec({ xs: set(many(20_000, (j) => (i + j) % 2 === 0)) }))],
  ['a set of 20,000 short strings', 40, (i) => event(i, rec({ xs: set(many(20_000, (j) => `s${i}-${j}`)) }))],
  ['a set of 5,000 strings of 40 characters', 40, (i) => event(i, rec({ xs: set(many(5000, (j) => `${i}-${j}`.padEnd(40, 'x'))) }))],
  ['a set of 5,000 strings of 13 characters', 40, (i) => event(i, rec({ xs: set(many(5000, (j) => `${i}-${j}`.padEnd(13, 'x'))) }))],
  ['a set of 5,000 non-Latin strings of 40 characters', 40, (i) => event(i, rec({ xs: set(many(5000, (j) => `${i}-${j}`.padEnd(40, '\u4e2d'))) }))],
  ['a set of 5,000 entity references', 40, (i) => event(i, rec({ xs: set(many(5000, (j) => ent('App::Doc', `document-number-${i}-${j}`))) }))],
  ['a set of 5,000 ip addresses', 40, (i) => event(i, rec({ xs: set(many(5000, (j) => ({ k: 'ip', v: (1n << 100n) + BigInt(i * 10_000 + j), prefix: 128, bits: 128 }) as Value)) }))],
  ['a set of 5,000 decimals, datetimes and durations', 40, (i) => event(i, rec({ xs: set(many(5000, (j) => ({ k: (['decimal', 'datetime', 'duration'] as const)[j % 3]!, v: BigInt(i) * 1_000_000_000_000n + BigInt(j) }))) }))],
  ['a 900,000-character non-Latin string', 20, (i) => event(i, rec({ text: String(i).padEnd(900_000, '\u4e2d') }))],
  ['a 900,000-character ASCII string', 20, (i) => event(i, rec({ text: String(i).padEnd(900_000, 'x') }))],
  ['a 900,000-character Latin-1 string', 20, (i) => event(i, rec({ text: String(i).padEnd(900_000, '\u00e9') }))],
  ['a record of 1,000 fields', 100, (i) => event(i, rec(Object.fromEntries(many(1000, (j) => [`field${j}of${i}`, long(j)]))))],
  ['a record of 1,025 fields (a table just grown)', 100, (i) => event(i, rec(Object.fromEntries(many(1025, (j) => [`f${j}of${i}`, true]))))],
  ['records nested 100 deep', 2000, (i) => { let v: Value = `leaf-${i}`; for (let d = 0; d < 100; d++) v = rec({ a: v }); return event(i, v); }],
  ['sets nested 100 deep', 2000, (i) => { let v: Value = `leaf-${i}`; for (let d = 0; d < 100; d++) v = set([v]); return event(i, rec({ v })); }],
  ['200 entities with parents and tags', 200, (i) => event(i, rec({}), { entities: new Map(many(200, (j) => [`App::User::"u${i}-${j}"`, { attrs: new Map<string, Value>([['n', long(j)]]), parents: [{ type: 'App::Group', id: `group-${j}` }], tags: new Map<string, Value>([['t', `tag-${j}`]]) }])) })],
  ['an entity with 5,000 parents', 40, (i) => event(i, rec({}), { entities: new Map([[`App::User::"u${i}"`, { attrs: new Map(), parents: many(5000, (j) => ({ type: 'App::Group', id: `group-number-${i}-${j}` })) }]]) })],
  // What the trace reader returns are slices of the line: unless the boundary copies them, each keeps its whole line alive.
  ['fields cut from a 64 KiB trace line', 2000, (i) => padded(i, '', 1 << 16)],
  ['fields cut from a 64 KiB trace line that has one non-Latin character', 2000, (i) => padded(i, `, note: "\u4e2d", text: "${'long ascii text '.repeat(40)}"`, 1 << 16)],
  ['fields cut from a 4 MiB trace line', 50, (i) => padded(i, '', 1 << 22)],
];

/** One shape, held `n` times: what it is counted at and what the heap grew by. In a function of its own, so that nothing of it outlives the call. */
function measureEvents(name: string, n: number, make: (i: number) => Event, via: 'snapshot' | 'cloneEvent' | 'decoded'): object {
  const one = (i: number): [Event, number] => {
    if (via === 'snapshot') { const s = snapshot(readEvent(make(i))); return [s.event, s.bytes]; }
    // What the Postgres store holds in its window cache: the event as decoded from its row, counted at the size stored with it.
    if (via === 'decoded') { const s = snapshot(readEvent(make(i))); return [decodeEvent(encodeEvent(s.event), s.event.ts), s.bytes]; }
    const e = make(i);
    return [cloneEvent(e), estimateBytes(e)];
  };
  // Once first, so that what the shape compiles and caches is not measured as the events'.
  for (let i = 0; i < 3; i++) { const [e, b] = one(i); if (estimateBytes(e) !== b) throw new Error(`${name} (${via}): estimateBytes says ${estimateBytes(e)} and the snapshot ${b}`); }
  const before = heap();
  const hold: Event[] = new Array<Event>(n);
  let counted = 0;
  for (let i = 0; i < n; i++) { const [e, b] = one(i + 3); hold[i] = e; counted += b; }
  const used = heap() - before;
  return { name, via, n: hold.length, counted: Math.round(counted / n), heap: Math.round(used / n), ratio: counted / used };
}
function events(): void {
  for (const [name, n, make] of EVENTS) for (const via of ['snapshot', 'cloneEvent', 'decoded'] as const) out(measureEvents(name, n, make, via));
}

// ---------------------------------------------------------------- stores

const SCHEMA = `namespace App { entity User; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String } } };
 action "Pay" appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String, amount: Long } } };
 action "Blob" appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String }, output?: { items?: Set<Long>, recs?: Set<{ a?: Long }>, text?: String } } };
}`;
const PERMIT = 'permit (principal, action, resource);';
/** Four indexes: by document, by document and amount, a count and a running total. */
const INDEXED = `${PERMIT}
forbid (principal, action == App::Action::"Read", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.doc: "never" } };
forbid (principal, action == App::Action::"Pay", resource) when temporal { formerly within 1h App::Action::"Pay"::request{ input.doc: context.input.doc, input.amount: context.input.amount } };
forbid (principal, action == App::Action::"Pay", resource) when temporal { count_within(1h, App::Action::"Pay"::request{ input.doc: * }) > 1000000 };
forbid (principal, action == App::Action::"Pay", resource) when temporal { exists (total: Long). (sum_within(a, 1h, App::Action::"Pay"::request{ input.amount: a }) == total && total > 9000000000000000) };`;
const HORIZON = `max_horizon = 2h
decision event <A>::request { ...inputs(A), pin callerPrincipal: principalType(A) = principal, callerResource: resourceType(A), requestId: String }
event <A>::response { ...inputs(A), ...outputs(A), pin callerPrincipal: principalType(A) = principal, callerResource: resourceType(A), requestId: String }`;
const NO_PINS = `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }
event <A>::response { ...inputs(A), ...outputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }`;

const q = (s: string) => JSON.stringify(s);
function line(ts: number, who: string, action: string, kind: string, input: string, rest = ''): Event {
  return parseTraceLine(`@${ts} scope(principal: App::User::${q(who)}, resource: App::Doc::"d1") ${kind === 'request' ? `request_context(input: ${input}) ` : ''}` +
    `App::Action::"${action}"::${kind}(input: ${input}, ${rest}callerPrincipal: App::User::${q(who)}, callerResource: App::Doc::"d1", requestId: "r${ts}", sessionId: "s")`);
}
const read = (ts: number, who: string, doc = 'd') => line(ts, who, 'Read', 'request', `{ doc: ${q(doc)} }`);
const pay = (ts: number, who: string, doc: string, amount: number | string) => line(ts, who, 'Pay', 'request', `{ doc: ${q(doc)}, amount: ${amount} }`);
const blob = (ts: number, who: string, output: string) => line(ts, who, 'Blob', 'response', '{ doc: "d" }', `output: ${output}, `);
const LONGS = many(4000, (j) => String(1_000_000 + j)).join(', ');
const RECORDS = many(4000, () => '{}').join(', ');

interface StoreShape { name: string; options: Options; n: number; make: (i: number) => Event; refused?: true; engines?: number }
const STORES: StoreShape[] = [
  { name: 'small requests, 50 principals', options: { policies: PERMIT, schema: SCHEMA }, n: 40_000, make: (i) => read(i, `m${i % 50}`) },
  { name: 'small requests, 50 principals, four indexes', options: { policies: INDEXED, schema: SCHEMA }, n: 40_000, make: (i) => read(i, `m${i % 50}`, `doc-${i % 100}`) },
  { name: 'a principal each: one event to a key', options: { policies: PERMIT, schema: SCHEMA }, n: 20_000, make: (i) => read(i, `principal-${i}`) },
  { name: 'a principal each, four indexes', options: { policies: INDEXED, schema: SCHEMA }, n: 20_000, make: (i) => pay(i, `principal-${i}`, 'd', 5) },
  { name: 'a principal with a long name each', options: { policies: PERMIT, schema: SCHEMA }, n: 5000, make: (i) => read(i, `${i}-`.padEnd(400, 'x')) },
  { name: 'payments, one principal, a bucket each (four indexes)', options: { policies: INDEXED, schema: SCHEMA }, n: 40_000, make: (i) => pay(i, 'm', `document-${i}`, i) },
  { name: 'payments, one principal, long document names (four indexes)', options: { policies: INDEXED, schema: SCHEMA }, n: 10_000, make: (i) => pay(i, 'm', `${i}-`.padEnd(250, '\u4e2d'), i) },
  { name: 'payments, one principal, one bucket (four indexes)', options: { policies: INDEXED, schema: SCHEMA }, n: 40_000, make: (i) => pay(i, 'm', 'd', 7) },
  { name: 'payments, one principal, totals past 2^53 (four indexes)', options: { policies: INDEXED, schema: SCHEMA }, n: 40_000, make: (i) => pay(i, 'm', 'd', '9000000000000000000') },
  { name: 'payments, 200 principals, two buckets each (four indexes)', options: { policies: INDEXED, schema: SCHEMA }, n: 40_000, make: (i) => pay(i, `m${i % 200}`, `d${i % 2}`, i % 3) },
  { name: 'payments under max_horizon, evicted as they go', options: { policies: INDEXED, schema: SCHEMA, eventSchema: HORIZON }, n: 60_000, make: (i) => pay(i, `m${i % 5}`, `d${i % 50}`, i) },
  { name: 'timestamps that go backwards (monotonicTime off, four indexes)', options: { policies: INDEXED, schema: SCHEMA, monotonicTime: false }, n: 3000, make: (i) => pay(i % 2 ? 100_000 - i : i, 'm', `d${i % 10}`, 1) },
  { name: 'one key for everything (no pins), four indexes', options: { policies: INDEXED, schema: SCHEMA, eventSchema: NO_PINS }, n: 40_000, make: (i) => pay(i, `m${i % 50}`, `d${i % 500}`, i) },
  { name: 'two engines with different policies on one store', options: { policies: INDEXED, schema: SCHEMA }, engines: 2, n: 20_000, make: (i) => pay(i, `m${i % 20}`, `d${i % 50}`, i) },
  { name: 'responses with a set of 4,000 longs', options: { policies: PERMIT, schema: SCHEMA }, n: 400, make: (i) => blob(i, `m${i % 50}`, `{ items: [${LONGS}] }`) },
  { name: 'responses with a set of 4,000 empty records', options: { policies: PERMIT, schema: SCHEMA }, n: 200, make: (i) => blob(i, `m${i % 50}`, `{ recs: [${RECORDS}] }`) },
  { name: 'responses with a 200,000-character non-Latin string', options: { policies: PERMIT, schema: SCHEMA }, n: 200, make: (i) => blob(i, `m${i % 50}`, `{ text: "${String(i).padEnd(200_000, '\u4e2d')}" }`) },
  { name: 'a gap and nothing else, a principal each', options: { policies: PERMIT, schema: SCHEMA }, n: 20_000, refused: true, make: (i) => line(i, `principal-${i}`, 'Read', 'response', '{ doc: 7 }') },
  { name: 'a gap for an event over maxEventBytes, a principal each', options: { policies: PERMIT, schema: SCHEMA, maxEventBytes: 3000 }, n: 10_000, refused: true, make: (i) => line(i, `principal-${i}`, 'Read', 'response', `{ doc: "${'x'.repeat(2000)}" }`) },
];

function fillStore(shape: StoreShape, n: number, from: number): { store: MemoryStore; engines: Engine[]; recorded: number } {
  const store = new MemoryStore({ maxBytes: Infinity, maxEvents: Infinity });
  const options = { ...shape.options, store, historyLimit: Infinity, maxWindowBytes: Infinity };
  const engines = [new Engine(options)];
  // A second engine with other policies asks the store for an index of its own.
  if (shape.engines === 2) engines.push(new Engine({ ...options, policies: `${shape.options.policies}\nforbid (principal, action == App::Action::"Pay", resource) when temporal { formerly within 2h App::Action::"Pay"::request{ input.amount: 123456789 } };` }));
  let recorded = 0;
  for (let i = 0; i < n; i++) if (engines[i % engines.length]!.process(shape.make(from + i)).recorded) recorded++;
  return { store, engines, recorded };
}
/** One store filled through an engine: what the store counts and what the heap grew by. In a function of its own, so that nothing of it outlives the call. */
function measureStore(shape: StoreShape): object {
  fillStore(shape, 50, 0);
  const before = heap();
  const kept = fillStore(shape, shape.n, 50);
  const used = heap() - before;
  if (kept.recorded !== (shape.refused ? 0 : shape.n)) throw new Error(`${shape.name}: ${kept.recorded} of ${shape.n} recorded`);
  const counted = kept.store.byteSize;
  return { name: shape.name, n: shape.n, events: kept.store.size, keys: kept.store.keysHeld, gaps: kept.engines[0]!.gaps().length, counted, heap: used, per: Math.round(used / shape.n), ratio: counted / used };
}
function stores(): void {
  for (const shape of STORES) out(measureStore(shape));
}

// ---------------------------------------------------------------- a store filled to its default limits

/** Fill a store with default limits until nothing more goes in, and report the heap it took. */
function fillToTheLimits(which: string): void {
  const store = new MemoryStore();
  const engine = new Engine({ policies: which === 'indexed' ? INDEXED : PERMIT, schema: SCHEMA, store });
  const full = /the history store is full/;
  let sent = 0, recorded = 0, reason = '';
  // The most heap the process had from the system while it filled (garbage included), looked at every 256 events and after every large one.
  let peakTotal = 0;
  const look = (): void => { const total = process.memoryUsage().heapTotal; if (total > peakTotal) peakTotal = total; };
  const send = (ev: Event): boolean => {
    const o = engine.process(ev);
    sent++;
    if ((sent & 255) === 0 || which === 'records') look();
    if (o.recorded) { recorded++; return true; }
    reason = o.reason ?? '';
    return false;
  };
  if (which === 'records') {
    // The worst shape for the count: empty records, which cost exactly what they are counted at. Each event is under maxEventBytes.
    const big = blob(1, 'm', `{ recs: [${many(16_000, () => '{}').join(', ')}] }`);
    for (let k = 0; !full.test(reason); k++) {
      const ev = { ...big, principal: { type: 'App::User', id: `m${k}` }, logged: new Map(big.logged).set('callerPrincipal', ent('App::User', `m${k}`)) };
      // One key until it is full (maxWindowBytes), then the next.
      while (send(ev));
      if (k > 1000) throw new Error('the store never filled');
    }
  } else if (which === 'small') {
    for (let i = 0; !full.test(reason); i++) send(read(i, `m${i % 5000}`));
  } else if (which === 'indexed') {
    for (let i = 0; !full.test(reason); i++) send(pay(i, `m${i % 5000}`, `document-${i}`, i));
  } else if (which === 'keys') {
    for (let i = 0; !full.test(reason); i++) send(read(i, `principal-${i}`));
  } else if (which === 'gaps') {
    // Refused history events, a principal each: keys that hold a gap and nothing else, until there is no room for a key.
    for (let i = 0; engine.gap('*') === null; i++) { engine.process(line(i, `principal-${i}`, 'Read', 'response', '{ doc: 7 }')); sent++; if ((sent & 255) === 0) look(); }
    reason = `the store-wide gap opened: ${engine.gap('*')!.cause}`;
  } else throw new Error(`no such shape: ${which}`);
  look();
  const used = heap();
  out({ shape: which, node: process.version, sent, recorded, keys: store.keysHeld, counted: store.byteSize, heapUsed: used, peakHeapTotal: peakTotal, heapLimit: v8.getHeapStatistics().heap_size_limit, reason });
  if (store.size !== recorded) throw new Error('the store lost count');
}

const [mode, arg] = process.argv.slice(2);
if (mode === 'events') events();
else if (mode === 'stores') stores();
else if (mode === 'fill') fillToTheLimits(arg ?? 'small');
else throw new Error('usage: node --expose-gc test/heap-accounting.ts events | stores | fill <records|small|indexed|keys|gaps>');
