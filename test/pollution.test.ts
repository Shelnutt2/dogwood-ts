/**
 * Prototype pollution (security review G-14 and G-30): no property name the
 * source mentions, put on `Object.prototype` or `Array.prototype` by a fault
 * elsewhere in the process, may change what the engine decides.
 *
 * The names are not listed by hand: they are every property name that occurs
 * in `src/` (read with `.name`, `?.name` or `['name']`, written in an object
 * literal, declared in a type, destructured, or tested for), taken from the
 * TypeScript syntax tree. They are set on each prototype, with each of
 * several values, and a set of policy sets and traces is then decided: every
 * outcome must be the one the unpolluted run gave. Two orders: engines built
 * before the pollution (what a running service would see) and engines built
 * under it (so that loading cannot be steered either).
 *
 * The names are set many at a time, since the claim is that none of them has
 * any effect; a run that does differ is split until the names that do it are
 * found, and those are what the failure lists. `test/own-reads.test.ts` is
 * the static half of this check.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, MemoryStore, parseTrace, type Event, type HistoryStore, type Options, type Outcome, type Value } from '../src/index.ts';
import { decodeEvent, encodeEvent } from '../src/codec.ts';
import { DEFAULT_MACROS } from '../src/default-macros.ts';
import { own } from '../src/own.ts';
import { storedEntity, storedEvent } from '../src/snapshot.ts';
import { cloneEvent, estimateBytes } from '../src/store.ts';
import { unvalidated } from '../src/internal/unvalidated.ts';
import { config, events } from './incremental/generate.ts';
import { CASES } from './reference-differential.ts';
import { INDEXES, probing, sourcePropertyNames } from './prototype-probe.ts';
import { approved, base, declarations, policiesWithProvider, randomTrace, rng, unpinned } from './store-fixtures.ts';

// ---------------------------------------------------------------- the cases

interface Case {
  name: string; options: Options; lenient?: boolean; trace: readonly Event[];
  /** Through `processAsync`, every event at once. */
  concurrent?: boolean;
  /** The store has `record` and nothing else, so the engine keeps the gaps itself (src/held-gaps.ts). */
  gapless?: boolean;
}

/** A history event that does not conform: it is refused and leaves a gap on its key. */
const malformed = (at: number): Event => {
  const ev = approved(at, 'a');
  ev.logged.set('requestId', { k: 'long', v: 5n });
  return ev;
};

const CEDAR_SCHEMA = `namespace App {
  entity Team in [Team];
  entity User in [Team] { dept: String, level?: Long, manager?: User } tags String;
  entity Doc { owner: User, labels: Set<String> };
  action "all"; action "rw" in ["all"];
  action "Read", "Write" in ["rw"] appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String, n: Long, tags: Set<String>, ip: ipaddr, opt?: { a: Long } } } };
}`;
const CEDAR_POLICIES = `
permit (principal, action in App::Action::"rw", resource);
forbid (principal in App::Team::"blocked", action, resource);
forbid (principal, action == App::Action::"Write", resource is App::Doc) when { resource.owner != principal && !(principal in App::Team::"admins") };
forbid (principal is App::User, action, resource) when { context.input.doc like "secret-*" && !principal.hasTag("cleared") };
forbid (principal, action, resource) when { context.input.tags.containsAny(["x", "y"]) && context.input.n > 3 };
forbid (principal, action, resource) when { context.input has opt.a && context.input.opt.a == context.input.n };
forbid (principal, action, resource) unless { context.input.ip.isInRange(ip("10.0.0.0/8")) };
forbid (principal, action, resource) when { principal has manager && principal.manager in App::Team::"blocked" };
forbid (principal, action == App::Action::"Write", resource) when { resource.labels.contains("frozen") || principal.dept == "none" };
forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Write"::request{ input.doc: context.input.doc } };
forbid (principal, action == App::Action::"Read", resource) when temporal { count_within(1h, App::Action::"Read"::request{ input.doc: context.input.doc }) > 2 };
`;
function cedarTrace(): Event[] {
  const r = rng(5);
  const user = (id: string): Value => ({ k: 'entity', type: 'App::User', id });
  const out: Event[] = [];
  for (let i = 0; i < 28; i++) {
    const who = r.pick(['u1', 'u2', 'u3']), doc = r.pick(['d1', 'secret-1', 'd2']);
    const input = (): Value => ({ k: 'record', fields: new Map<string, Value>([
      ['doc', doc], ['n', { k: 'long', v: BigInt(r.int(6)) }], ['tags', { k: 'set', items: r.int(3) === 0 ? ['x'] : ['z'] }],
      ['ip', { k: 'ip', v: r.int(4) === 0 ? 0xc0a80001n : 0x0a000001n, prefix: 32, bits: 32 }],
      ...(r.int(3) === 0 ? [['opt', { k: 'record', fields: new Map<string, Value>([['a', { k: 'long', v: BigInt(r.int(6)) }]]) }] as [string, Value]] : []),
    ]) });
    const shared = input();
    const teams = who === 'u1' ? [{ type: 'App::Team', id: 'admins' }] : who === 'u3' ? [{ type: 'App::Team', id: 'sub' }] : [];
    out.push({
      ts: i * 7, ns: 'App::Action', action: r.int(2) === 0 ? 'Read' : 'Write', kind: 'request',
      principal: { type: 'App::User', id: who }, resource: { type: 'App::Doc', id: doc },
      logged: new Map<string, Value>([['input', shared], ['callerPrincipal', user(who)], ['callerResource', { k: 'entity', type: 'App::Doc', id: doc }], ['requestId', `r${i}`], ['sessionId', 's']]),
      context: new Map<string, Value>([['input', structuredClone(shared)]]),
      entities: new Map([
        [`App::User::"${who}"`, { attrs: new Map<string, Value>([['dept', who === 'u2' ? 'none' : 'eng'], ...(who === 'u3' ? [['manager', user('u2')] as [string, Value]] : [])]), parents: teams, ...(who === 'u1' ? { tags: new Map<string, Value>([['cleared', 'yes']]) } : {}) }],
        ['App::User::"u2"', { attrs: new Map<string, Value>([['dept', 'none']]), parents: [{ type: 'App::Team', id: 'blocked' }] }],
        ['App::Team::"sub"', { attrs: new Map(), parents: r.int(2) === 0 ? [{ type: 'App::Team', id: 'blocked' }] : [] }],
        [`App::Doc::"${doc}"`, { attrs: new Map<string, Value>([['owner', user(r.pick(['u1', 'u2']))], ['labels', { k: 'set', items: r.int(4) === 0 ? ['frozen'] : [] }]]), parents: [] }],
      ]),
    });
  }
  return out;
}

function cases(): Case[] {
  const fixtures = randomTrace(rng(7), 36, ['a', 'b']);
  fixtures.splice(24, 0, malformed(fixtures[23]!.ts));
  const risk = { declarations, implementations: { 'Risk::Check': (invoice: unknown) => ({ ok: invoice !== 'inv2' }) } };
  const slow = { declarations, implementations: { 'Risk::Check': async (invoice: unknown) => { await Promise.resolve(); return { ok: invoice !== 'inv2' }; } } };
  const out: Case[] = [
    { name: 'the store fixtures (pinned; formerly, sum, previous, count, since) with a refused history event and the gap it leaves', options: base, trace: fixtures },
    { name: 'the store fixtures with a provider', options: { ...base, policies: policiesWithProvider, providers: risk }, trace: fixtures.slice(0, 16) },
    { name: 'the store fixtures with an asynchronous provider, through processAsync', options: { ...base, policies: policiesWithProvider, providers: slow }, trace: fixtures.slice(0, 16), concurrent: true },
    // The limits of the hardening tests: a full key, an oversized event, a spent budget, a reported gap, time that runs backwards.
    // A store of the caller's that tracks no gaps: the refused history event's gap is held by the engine, dated by the next event, and denies.
    { name: 'the store fixtures over a store with `record` alone: the engine holds the gap', options: base, trace: fixtures, gapless: true },
    { name: 'the same without a pin (one key), rescanning', options: { ...base, eventSchema: unpinned('2h'), incremental: false }, trace: fixtures, gapless: true },
    { name: 'the store fixtures under tight limits', options: { ...base, historyLimit: 6, maxEventBytes: 700, stepBudget: 150, onHistoryGap: 'report', onPolicyError: 'skip' }, trace: fixtures },
    { name: 'the store fixtures without a pin, out of order, rescanning', options: { ...base, eventSchema: unpinned('2h'), monotonicTime: false, incremental: false }, trace: [...fixtures.slice(0, 12), ...fixtures.slice(0, 6)] },
    { name: 'Cedar: hierarchy, is, like, has, tags, sets, ip, and two temporal rules', options: { schema: CEDAR_SCHEMA, policies: CEDAR_POLICIES }, trace: cedarTrace() },
  ];
  // Generated policy sets and traces (the equivalence harness's generator): every operator, several pin layouts.
  for (const n of GENERATED) {
    const c = config(3, n);
    out.push({ name: `generated configuration ${n}`, options: c.options, lenient: true, trace: events(c).slice(0, 24) });
  }
  return out;
}
const GENERATED = [0, 1, 2, 4, 7];
/**
 * The cases recorded from the reference (test/reference-differential.ts): the fail-closed checks, name
 * resolution, time, unreadable values. Each loads its own engine, so they run where engines are built
 * under the pollution; a third of them, to keep this test to a few seconds.
 */
const RECORDED = CASES.filter((_, i) => i % 3 === 0);

// ---------------------------------------------------------------- outcomes

/** An outcome as text: own properties only, in a fixed order. */
function show(o: unknown): string {
  const seen = (v: unknown): unknown => {
    if (typeof v === 'bigint') return `${v}n`;
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof Map) return Array.from(v, ([k, x]) => [k, seen(x)]);
    if (Array.isArray(v)) return Array.from(v, seen);
    return Object.keys(v).sort().map((k) => [k, seen((v as Record<string, unknown>)[k])]);
  };
  return JSON.stringify(seen(o));
}

/** A store an engine can keep while the history behind it is replaced: every run starts from nothing. */
function resettable(gapless = false): { store: HistoryStore; reset: () => void } {
  let inner = new MemoryStore();
  if (gapless) return { store: { record: (request) => inner.record(request) }, reset: () => { inner = new MemoryStore(); } };
  const store: HistoryStore = {
    record: (request) => inner.record(request),
    openGap: (key, cause, at, retention) => inner.openGap(key, cause, at, retention),
    acknowledgeGap: (key) => inner.acknowledgeGap(key),
    gap: (key) => inner.gap(key),
    gaps: () => inner.gaps(),
    prune: (now, retention, options) => inner.prune(now, retention, options),
  };
  return { store, reset: () => { inner = new MemoryStore(); } };
}

interface Loaded { engine: Engine; reset: () => void }
function load(c: Case): Loaded {
  const { store, reset: empty } = resettable(c.gapless);
  const options = { ...c.options, store };
  let engine: Engine;
  if (!c.lenient) engine = new Engine(options);
  else { try { engine = new Engine(options); } catch { engine = unvalidated(() => new Engine(options)); } }
  // The gaps an engine holds itself are the engine's, not the store's: a new run starts without them too.
  const reset = (): void => { empty(); if (c.gapless) for (const g of engine.gaps()) engine.acknowledgeGap(g.key); };
  return { engine, reset };
}
/** One recorded case, loaded, parsed and decided here: every outcome, or why it does not load. */
function recorded(c: (typeof CASES)[number]): string {
  try {
    const eventSchema = Object.hasOwn(c, 'eventSchema') ? c.eventSchema : undefined;
    const engine = new Engine({ policies: c.policies, schema: c.schema, ...(eventSchema === undefined ? {} : { eventSchema }) });
    return parseTrace(c.trace.join('\n')).map((ev) => show(engine.process(ev))).join('\n');
  } catch (e) { return `FAILED ${(e as Error)?.message}`; }
}
async function run(loaded: Loaded, c: Case): Promise<string> {
  loaded.reset();
  const out: string[] = [];
  if (c.concurrent) {
    const all = await Promise.allSettled(c.trace.map((ev) => loaded.engine.processAsync(ev)));
    for (const o of all) out.push(o.status === 'fulfilled' ? show(o.value) : `REJECTED ${(o.reason as Error)?.message}`);
    return out.join('\n');
  }
  for (const ev of c.trace) {
    let o: Outcome | string;
    try { o = loaded.engine.process(ev); } catch (e) { o = `THREW ${(e as Error)?.message}`; }
    out.push(show(o));
  }
  return out.join('\n');
}

const RICH = (): unknown => ({ type: 'X', id: 'y', k: 'long', v: 1n, t: 'lit', c: 'pred', op: '==', name: 'x', path: ['x'], length: 1, size: 1, seconds: 1, 0: 'x' });
const VALUES: [string, () => unknown][] = [['true', () => true], ['"x"', () => 'x'], ['an object', RICH], ['0', () => 0], ['1', () => 1], ['null', () => null], ['[]', () => []]];
// `undefined` is left out: a property that holds it reads as an absent one does.
const PROTOTYPES: [string, object][] = [['Object.prototype', Object.prototype], ['Array.prototype', Array.prototype]];

/** Index names: an array read past its end asks `Array.prototype`, then `Object.prototype`, for the index. */

type Order = 'built before' | 'built under';
interface Sweep { order: Order; /** How many groups the names are set in. */ groups: number; seed: number; values?: typeof VALUES; prototypes?: typeof PROTOTYPES; /** A read the sweep must catch, and the one case it then runs: see the last test. */ canary?: string }

async function sweep(o: Sweep): Promise<{ names: number; runs: number; differ: string[] }> {
  const all = o.canary === undefined ? cases() : cases().slice(0, 1);
  const r = rng(o.seed);
  const names = [...sourcePropertyNames(), ...INDEXES];
  // A different grouping for each seed: two names whose effects hid each other in one run are apart in the next.
  for (let i = names.length - 1; i > 0; i--) { const j = r.int(i + 1); [names[i], names[j]] = [names[j]!, names[i]!]; }
  const differ: string[] = [];
  let runs = 0;
  const engines = all.map(load);
  const outcomes = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const [i, c] of all.entries()) {
      try { out.push(await run(o.order === 'built before' ? engines[i]! : load(c), c)); } catch (e) { out.push(`LOAD THREW ${(e as Error)?.message}`); }
    }
    if (o.order === 'built under') out.push(RECORDED.map(recorded).join('\n--\n'));
    if (o.canary !== undefined) out.push(String(({} as Record<string, unknown>)[o.canary]));
    return out;
  };
  const label = (i: number): string => all[i]?.name ?? (o.order === 'built under' && i === all.length ? 'the recorded reference cases' : 'the canary');
  const control = await outcomes();
  assert.ok(control.every((x) => !x.includes('THREW') && !x.includes('REJECTED')), 'the unpolluted run loads and decides');
  // Most recorded cases load and are decided; the ones that are refused at load say so, which is compared as well.
  if (o.order === 'built under') assert.ok(control.at(-1)!.split('\n--\n').filter((x) => !x.startsWith('FAILED')).length > RECORDED.length / 2);
  for (const [where, proto] of o.prototypes ?? PROTOTYPES) {
    const existing = new Set<string>(['then', ...Object.getOwnPropertyNames(Object.prototype), ...Object.getOwnPropertyNames(proto)]);
    const free = names.filter((n) => !existing.has(n));
    for (const [what, value] of o.values ?? VALUES) {
      const changed = async (group: readonly string[]): Promise<number[]> => {
        runs++;
        const target = proto as Record<string, unknown>;
        let got: string[];
        // Plain assignment: an enumerable, writable property, as a merge into a polluted object makes it.
        try { for (const name of group) target[name] = value(); got = await outcomes(); } finally { for (const name of group) delete target[name]; }
        return got.flatMap((x, i) => (x === control[i] ? [] : [i]));
      };
      const narrow = async (group: readonly string[]): Promise<void> => {
        const which = await changed(group);
        if (!which.length) return;
        if (group.length === 1) { differ.push(`${where}.${group[0]} = ${what} (engines ${o.order}): ${which.map(label).join('; ')}`); return; }
        const half = group.length >> 1;
        const before = differ.length;
        await narrow(group.slice(0, half));
        await narrow(group.slice(half));
        if (differ.length === before) differ.push(`${where}: ${group.length} names together = ${what} (engines ${o.order}), though no half of them alone: ${group.join(', ')}`);
      };
      const size = Math.ceil(free.length / o.groups);
      for (let i = 0; i < free.length; i += size) await narrow(free.slice(i, i + size));
    }
  }
  return { names: names.length, runs, differ };
}

// ---------------------------------------------------------------- the probe

/** Every read that a prototype answers while the cases are loaded and decided, by source line (prototype-probe.ts). */
const probe = (): Promise<{ names: number; asked: Map<string, number> }> => probing(async () => {
  for (const c of cases()) { try { await run(load(c), c); } catch { /* a case that does not load here is the sweep's to report */ } }
  RECORDED.map(recorded);
});

test('while the cases are loaded and decided, no read of any of those names is answered by a prototype', async () => {
  const { names, asked } = await probe();
  assert.deepEqual([...asked].map(([at, n]) => `${at} (${n} times)`).sort(), []);
  assert.ok(names > 500, `${names} names`);
});

test('no property name the source mentions changes an outcome when it is on Object.prototype or Array.prototype: engines built before it was put there', async () => {
  const s = await sweep({ order: 'built before', groups: 2, seed: 1 });
  assert.deepEqual(s.differ, []);
  assert.ok(s.names > 500 && s.runs === 2 * VALUES.length * 2, `${s.names} names, ${s.runs} runs`);
});

test('...nor when the engines are built with it there, which also replays the recorded reference cases', async () => {
  // Loading is the slow part, so fewer values here: one of each kind that a check could tell apart.
  const values = VALUES.filter(([what]) => ['true', '"x"', 'an object', 'null'].includes(what));
  const s = await sweep({ order: 'built under', groups: 1, seed: 2, values });
  assert.deepEqual(s.differ, []);
  assert.ok(s.names > 500 && s.runs === 2 * values.length, `${s.names} names, ${s.runs} runs`);
});

test('the sweep finds a read that a prototype answers, and names it', async () => {
  // `indexAt` is one of the names of G-30. The canary reads it the way the engine used to: off an object that does not have it.
  const s = await sweep({ order: 'built before', groups: 1, seed: 3, values: VALUES.slice(0, 1), prototypes: PROTOTYPES.slice(0, 1), canary: 'indexAt' });
  assert.deepEqual(s.differ, ['Object.prototype.indexAt = true (engines built before): the canary']);
});

// ---------------------------------------------------------------- stored events

test('a stored event that has no principal, no resource and no tags reads them as absent whatever the prototypes hold, by a direct read too', () => {
  // The one kind of engine-built object that may lack a member (the rules at the top of src/own.ts): an instance of a class made `bare`.
  const bare = storedEvent(5, 'App', 'Read', 'request', new Map(), new Map(), new Map([['App::User::"u"', storedEntity(new Map(), [], undefined)]]), undefined, undefined);
  const made: [string, Event][] = [
    ['storedEvent', bare],
    ['cloneEvent', cloneEvent(bare)],
    ['decodeEvent', decodeEvent(encodeEvent(bare), 5)],
    ['MemoryStore.events', (() => { const store = new MemoryStore(); store.record({ key: 'k', event: bare, retention: { historyLimit: 10, monotonicTime: true }, decide: null }); return store.events('k')[0]!; })()],
  ];
  const planted = { type: 'App::User', id: 'planted' }, tags = new Map<string, Value>([['planted', true]]);
  const protos = [Object.prototype, Function.prototype] as unknown as Record<string, unknown>[];
  for (const proto of protos) { proto['principal'] = planted; proto['resource'] = planted; proto['tags'] = tags; }
  try {
    assert.equal(({} as Event).principal, planted, 'the pollution is in place: an ordinary object answers with it');
    for (const [how, ev] of made) {
      const entity = ev.entities.get('App::User::"u"')!;
      // Direct reads, as a caller of `events()` or a provider handed the event would make them.
      assert.deepEqual([ev.principal, ev.resource, entity.tags], [undefined, undefined, undefined], how);
      assert.deepEqual(['principal' in ev, 'resource' in ev, 'tags' in entity], [false, false, false], how);
      assert.deepEqual([own(ev, 'principal'), own(ev, 'resource'), own(entity, 'tags')], [undefined, undefined, undefined], how);
      for (const o of [ev, entity]) {
        const proto = Object.getPrototypeOf(o) as object;
        assert.ok(Object.getPrototypeOf(proto) === null && Object.isFrozen(proto) && !Object.hasOwn(proto, 'constructor'), `${how}: the prototype has no prototype, is frozen and names no constructor`);
      }
      // What is derived from it does not see the planted values either.
      assert.equal(encodeEvent(ev), encodeEvent(bare), how);
      assert.equal(estimateBytes(ev), estimateBytes(bare), how);
    }
  } finally {
    for (const proto of protos) { delete proto['principal']; delete proto['resource']; delete proto['tags']; }
  }
  // And nothing can be added for such an object to inherit.
  assert.throws(() => { (Object.getPrototypeOf(bare) as Record<string, unknown>)['principal'] = planted; }, TypeError);
});

// ---------------------------------------------------------------- names the text gives

/**
 * The other way a prototype answers: no pollution at all, and a name that the policy, a schema or a
 * trace gives is looked up in one of the engine's tables, which has `constructor`, `toString` and the
 * rest by inheritance. (A window unit named `constructor` was once a window of NaN seconds.) Every
 * name `Object.prototype` has is written wherever the text names something, and must be treated as
 * any other name nobody declared: the outcome is the one a made-up name gets, with the name replaced.
 */
const NAMED_SCHEMA = 'namespace App { entity User = { label: String }; entity Doc; action "Read", "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }';
const NAMED_EVENT = '@5 scope(principal: App::User::"u", resource: App::Doc::"d") entities(App::User::"u": { label: "n" }) request_context(input: { s: "x" }) App::Action::"Read"::request(input: { s: "x" }, callerPrincipal: App::User::"u", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")';
const when = (condition: string): Partial<Named> => ({ policies: `permit (principal, action, resource) when { ${condition} };` });
const temporal = (condition: string): Partial<Named> => ({ policies: `permit (principal, action, resource) when temporal { ${condition} };` });
interface Named { policies: string; schema: string; eventSchema: string | undefined; macros: string | undefined; trace: string; providers: string | undefined }
/** Where the text names something, with `NAME` for the name. */
const NAMED: [where: string, text: Partial<Named>][] = [
  ['a window unit', temporal('formerly within 5NAME App::Action::"Read"::request{}')],
  ['a window unit after a space', temporal('formerly within 5 NAME App::Action::"Read"::request{}')],
  ['a window unit in a macro definition', { policies: 'def temporal unused() { formerly within 5 NAME App::Action::"Read"::request{} };\npermit (principal, action, resource);' }],
  ['an extension function', when('NAME("1.0") == decimal("1.0")')],
  ['a method', when('context.input.s.NAME("x")')],
  ['a method of no argument', when('context.input.s.NAME()')],
  ['an attribute of the context', when('context.input.NAME == "x"')],
  ['an attribute of the principal', when('principal.NAME == "x"')],
  ['an attribute tested with `has`', when('context.input has NAME')],
  ['an attribute read with an index', when('context.input["NAME"] == "x"')],
  ['a record literal\'s attribute', when('{ NAME: 1 }.NAME == 1')],
  ['a variable', when('NAME.s == "x"')],
  ['an entity type in `is`', when('principal is App::NAME')],
  ['an entity type in a scope', { policies: 'permit (principal == App::NAME::"x", action, resource);' }],
  ['a namespace', { policies: 'permit (principal == NAME::User::"x", action, resource);' }],
  ['an action', { policies: 'permit (principal, action == App::Action::"NAME", resource);' }],
  ['an action in a predicate', temporal('formerly within 5m App::Action::"NAME"::request{}')],
  ['an event kind in a predicate', temporal('formerly within 5m App::Action::"Read"::NAME{}')],
  ['a field in a predicate', temporal('formerly within 5m App::Action::"Read"::request{ NAME: "x" }')],
  ['a field of the input in a predicate', temporal('formerly within 5m App::Action::"Read"::request{ input.NAME: "x" }')],
  ['a temporal operator or macro', temporal('NAME within 5m App::Action::"Read"::request{}')],
  ['a temporal macro call', temporal('NAME(5m)')],
  ['an aggregate', temporal('NAME(App::Action::"Read"::request{} within 5m) >= 2')],
  ['a Cedar macro call', when('NAME(principal)')],
  ['a binder', temporal('exists (NAME) formerly within 5m App::Action::"Read"::request{ input.s: NAME }')],
  ['a policy annotation', { policies: '@NAME("x")\npermit (principal, action, resource);' }],
  ['a type in the schema', { schema: NAMED_SCHEMA.replace('s: String', 's: NAME') }],
  ['an entity type the schema declares', { schema: NAMED_SCHEMA.replace('entity Doc;', 'entity Doc; entity NAME;') }],
  ['a parent type in the schema', { schema: NAMED_SCHEMA.replace('entity Doc;', 'entity Doc in [NAME];') }],
  ['a common type the schema declares', { schema: NAMED_SCHEMA.replace('entity Doc;', 'entity Doc; type NAME = { a: Long };') }],
  ['an attribute the schema declares', { schema: NAMED_SCHEMA.replace('label: String', 'label: String, NAME: String') }],
  ['a field type in the event schema', { eventSchema: 'decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: NAME, sessionId: String }' }],
  ['a selector in the event schema', { eventSchema: 'decision event <A>::request { ...NAME(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String }' }],
  ['a type function in the event schema', { eventSchema: 'decision event <A>::request { ...inputs(A), callerPrincipal: NAME(A), callerResource: resourceType(A), requestId: String, sessionId: String }' }],
  ['an event kind in the event schema', { eventSchema: 'decision event <A>::NAME { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String }' }],
  ['a field the event schema declares', { eventSchema: 'decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String, NAME: String }' }],
  ['a unit in the event schema', { eventSchema: 'max_window 5NAME;\ndecision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String }' }],
  ['a directive of the event schema', { eventSchema: 'NAME 5m;\ndecision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String }' }],
  ['a pin target in the event schema', { eventSchema: 'decision event <A>::request { ...inputs(A), pin callerPrincipal: principalType(A) = NAME, callerResource: resourceType(A), requestId: String, sessionId: String }' }],
  ['an event kind in a trace', { trace: NAMED_EVENT.replace('::request(', '::NAME(') }],
  ['a section of a trace line', { trace: NAMED_EVENT.replace('request_context(', 'NAME(') }],
  ['a field a trace line logs', { trace: NAMED_EVENT.replace('requestId: "r"', 'requestId: "r", NAME: "x"') }],
  ['an attribute of a supplied entity', { trace: NAMED_EVENT.replace('{ label: "n" }', '{ label: "n", NAME: "x" }') }],
  ['an attribute of the context in a trace', { trace: NAMED_EVENT.replaceAll('{ s: "x" }', '{ s: "x", NAME: "x" }') }],
  ['an extension function in a trace', { trace: NAMED_EVENT.replaceAll('{ s: "x" }', '{ s: NAME("1.0") }') }],
  ['a macro the macros file defines', { macros: 'def cedar NAME(?x) { ?x == ?x };', ...when('NAME(principal)') }],
  ['a macro parameter', { macros: 'def cedar same(?NAME) { ?NAME == ?NAME };', ...when('same(principal)') }],
  ['a provider the policy calls', { ...when('App::NAME(context.input.s)') }],
  ['a provider the declarations name', { providers: '{ "providers": [{ "name": "NAME", "methods": [{ "name": "Check", "inputType": [{ "type": "String" }], "outputType": { "type": "Boolean" } }] }] }' }],
  ['a provider type the declarations name', { providers: '{ "providers": [{ "name": "Risk", "methods": [{ "name": "Check", "inputType": [{ "type": "NAME" }], "outputType": { "type": "Boolean" } }] }] }' }],
  ['a provider method', { providers: '{ "providers": [{ "name": "Risk", "methods": [{ "name": "NAME", "inputType": [{ "type": "String" }], "outputType": { "type": "Boolean" } }] }] }', ...when('Risk::NAME(context.input.s)') }],
];
/** What the engine makes of one text with `name` written in: that it is refused, and how, or what it decides. */
function named(text: Partial<Named>, name: string): string {
  const put = (s: string | undefined) => s?.replaceAll('NAME', name);
  // Without where in the text a fault was found, which moves with the name's length.
  const take = (s: string) => s.replace(/\b(offset|line|column|position|at) \d+/g, '$1 N');
  try {
    const providers = put(text.providers);
    const engine = new Engine({
      policies: put(text.policies) ?? 'permit (principal, action, resource);', schema: put(text.schema) ?? NAMED_SCHEMA,
      ...(text.eventSchema === undefined ? {} : { eventSchema: put(text.eventSchema)! }), ...(text.macros === undefined ? {} : { macros: put(text.macros)! }),
      ...(providers === undefined ? {} : { providers: { declarations: providers, implementations: { [`Risk::${name}`]: () => true, [`${name}::Check`]: () => true, 'Risk::Check': () => true } } }),
    });
    const o = engine.process(parseTrace(put(text.trace) ?? NAMED_EVENT)[0]!);
    return take(`decided: ${show(o)}`);
  } catch (e) { return take(`${(e as Error).constructor.name}: ${(e as Error).message}`); }
}

test('a name the text gives that Object.prototype also has is any other undeclared name', () => {
  // Not the names the language itself defines (`bind` is one of its macros), which are declared names.
  const defined = new Set([...DEFAULT_MACROS.matchAll(/\bdef\s+(?:cedar|temporal)\s+(\w+)/g)].map((m) => m[1]!));
  const inherited = [...Object.getOwnPropertyNames(Object.prototype), ...Object.getOwnPropertyNames(Function.prototype), ...Object.getOwnPropertyNames(Array.prototype)]
    .filter((n, i, all) => /^[A-Za-z_]\w*$/.test(n) && all.indexOf(n) === i && !defined.has(n));
  assert.ok(inherited.includes('constructor') && inherited.includes('__proto__') && inherited.includes('valueOf') && inherited.length > 40);
  const differ: string[] = [];
  const kinds = { decided: 0, refused: 0 };
  for (const [where, text] of NAMED) {
    // A made-up name with the same first letter: a window's unit is one letter, and `5hasOwnProperty` is `5h`, then a name.
    const controls = new Map<string, string>();
    const control = (first: string): string => {
      const made = `${first}qqqq`;
      let want = controls.get(first);
      if (want === undefined) {
        controls.set(first, want = named(text, made));
        // The outcome does not depend on the made-up name itself, and is an answer, not an accident.
        assert.equal(named(text, `${first}zzzzzzzz`).replaceAll(`${first}zzzzzzzz`, made), want, `${where}: the outcome does not depend on the name`);
        assert.doesNotMatch(want, /^(?:TypeError|RangeError|ReferenceError|SyntaxError|Error):/, `${where}: ${want}`);
        assert.doesNotMatch(want, /NaN|undefined|\[object/, `${where}: ${want}`);
        kinds[want.startsWith('decided') ? 'decided' : 'refused']++;
      }
      return want;
    };
    for (const name of inherited) {
      const made = `${name[0]}qqqq`;
      const want = control(name[0]!).replaceAll(made, name), got = named(text, name);
      if (got !== want) differ.push(`${where}, named \`${name}\`:\n    got    ${got.slice(0, 300)}\n    wanted ${want.slice(0, 300)}`);
    }
  }
  assert.deepEqual(differ, []);
  // Both happen: some of these texts may name anything, most name something that has to exist.
  assert.ok(kinds.decided >= 20 && kinds.refused >= 100, JSON.stringify(kinds));
});
