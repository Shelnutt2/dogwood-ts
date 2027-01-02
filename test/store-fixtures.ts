/** Shared by the store tests (in-memory and Postgres): a small pinned policy set, event builders, and random generators. */
import { parseTraceLine, type Event, type Options, type Value } from '../src/index.ts';
import type { EntityData } from '../src/trace.ts';

export const schema = `
namespace Ops {
  entity Agent; entity Gateway;
  action "Approve" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String } } };
  action "Pay" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String, amount: Long } } };
}`;

/** Pinned on the caller: every agent has a history of its own. */
export const pinned = (horizon = '2h') => `
${horizon ? `max_horizon = ${horizon}` : ''}
decision event <A>::request { ...inputs(A), pin callerPrincipal: principalType(A) = principal, callerResource: resourceType(A), requestId: String }
event <A>::response { ...inputs(A), ...outputs(A), pin callerPrincipal: principalType(A) = principal, callerResource: resourceType(A), requestId: String }`;

/** No pins: one global history. */
export const unpinned = (horizon = '2h') => `
${horizon ? `max_horizon = ${horizon}` : ''}
decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }
event <A>::response { ...inputs(A), ...outputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }`;

/** A spread of temporal operators, so that window offsets, eviction and ordering all show up in verdicts. */
export const policies = `
permit (principal, action == Ops::Action::"Pay", resource)
when temporal { formerly within 1h Ops::Action::"Approve"::response{ input.invoice: context.input.invoice } };

forbid (principal, action == Ops::Action::"Pay", resource)
when temporal {
  exists (total: Long). (
    (sum a for (a: Long), (t: Timepoint). where (formerly within 1h (Ops::Action::"Pay"::request{ input.amount: a } && tp(t)))) == total && total > 1000
  )
};

forbid (principal, action == Ops::Action::"Pay", resource)
when temporal { previous within 10m Ops::Action::"Pay"::request{ input.invoice: context.input.invoice } };

permit (principal, action == Ops::Action::"Approve", resource)
when temporal {
  (count for (t: Timepoint). where (formerly within 2h (Ops::Action::"Approve"::request{ input.invoice: * } && tp(t)))) <= 4
};

forbid (principal, action == Ops::Action::"Approve", resource)
when temporal {
  !Ops::Action::"Pay"::request{ input.invoice: * } since within 30m Ops::Action::"Approve"::response{ input.invoice: context.input.invoice }
};`;

/** Permit a payment unless this is more than the `k`-th payment request on the key within the hour. Denied attempts count. */
export const threshold = (k: number) => `
permit (principal, action == Ops::Action::"Pay", resource)
when temporal {
  (count for (t: Timepoint). where (formerly within 1h (Ops::Action::"Pay"::request{ input.invoice: * } && tp(t)))) <= ${k}
};
permit (principal, action == Ops::Action::"Approve", resource);`;

export const base: Options = { policies, schema, eventSchema: pinned() };

const quote = (s: string) => JSON.stringify(s);
export const line = (ts: number, who: string, action: string, kind: string, input: string, id = `r${ts}`) =>
  parseTraceLine(`@${ts} scope(principal: Ops::Agent::${quote(who)}, resource: Ops::Gateway::"g") request_context(input: ${input}) ` +
    `Ops::Action::"${action}"::${kind}(input: ${input}, callerPrincipal: Ops::Agent::${quote(who)}, callerResource: Ops::Gateway::"g", requestId: ${quote(id)})`);
export const pay = (ts: number, who: string, amount: number, invoice = 'inv1') => line(ts, who, 'Pay', 'request', `{ invoice: ${quote(invoice)}, amount: ${amount} }`);
export const paid = (ts: number, who: string, amount: number, invoice = 'inv1') => line(ts, who, 'Pay', 'response', `{ invoice: ${quote(invoice)}, amount: ${amount} }`);
export const approve = (ts: number, who: string, invoice = 'inv1') => line(ts, who, 'Approve', 'request', `{ invoice: ${quote(invoice)} }`);
export const approved = (ts: number, who: string, invoice = 'inv1') => line(ts, who, 'Approve', 'response', `{ invoice: ${quote(invoice)} }`);

/** A small deterministic generator (mulberry32), so a failing seed can be replayed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  return { next, int, pick };
}
export type Rng = ReturnType<typeof rng>;

/** A random trace over a few agents: mostly forwards in time, with gaps from nothing to beyond the horizon. */
export function randomTrace(r: Rng, length: number, agents = ['a', 'b', 'c']): Event[] {
  const out: Event[] = [];
  let ts = r.int(100);
  for (let i = 0; i < length; i++) {
    ts += r.pick([0, 0, 0, 1, 1, 5, 30, 60, 300, 600, 1800, 3600, 3601, 7200, 7201, 9000]);
    // Now and then, a timestamp that goes backwards: by a little, or by enough to be behind the same agent's last event.
    const at = r.int(40) === 0 ? ts - r.int(50) - 1 : r.int(40) === 0 ? ts - r.int(8000) - 1 : ts;
    const who = r.pick(agents), invoice = r.pick(['inv1', 'inv2']);
    const make = r.pick([
      () => pay(at, who, r.pick([1, 200, 600, 1001]), invoice),
      () => pay(at, who, r.pick([1, 200, 600]), invoice),
      () => paid(at, who, 1, invoice),
      () => approve(at, who, invoice),
      () => approved(at, who, invoice),
      () => approved(at, who, invoice),
    ]);
    const ev = make();
    ev.logged.set('requestId', `r${i}`);
    out.push(ev);
  }
  return out;
}

const STRINGS = ['', 'a', 'inv1', 'with "quotes" and \\ slashes', 'nul\u0000inside', 'lone\ud800surrogate', 'emoji \u{1F600}', '__proto__', 'constructor', '10', '2', 'ü', ' line\nbreak\ttab '];
const BIGS = [0n, 1n, -1n, 2n ** 53n, 2n ** 53n + 1n, -(2n ** 53n) - 1n, 2n ** 63n - 1n, -(2n ** 63n), 12345678901234567890n, 2n ** 127n - 1n];

/** A random value of any type the engine has, nested up to `depth`. */
export function randomValue(r: Rng, depth = 3): Value {
  const kind = r.int(depth > 0 ? 11 : 9);
  switch (kind) {
    case 0: return r.int(2) === 0;
    case 1: return r.pick(STRINGS);
    case 2: return { k: 'long', v: r.pick(BIGS) };
    case 3: return { k: 'long', v: BigInt(r.int(2000) - 1000) };
    case 4: return { k: 'decimal', v: r.pick(BIGS) };
    case 5: return { k: 'datetime', v: r.pick(BIGS) };
    case 6: return { k: 'duration', v: r.pick(BIGS) };
    case 7: return { k: 'entity', type: r.pick(['Ops::Agent', 'A', 'N::S::T']), id: r.pick(STRINGS) };
    case 8: return r.int(2) === 0
      ? { k: 'ip', v: BigInt(r.int(2 ** 32)), prefix: r.int(33), bits: 32 }
      : { k: 'ip', v: r.pick(BIGS.filter((b) => b >= 0n)), prefix: r.int(129), bits: 128 };
    case 9: return { k: 'set', items: Array.from({ length: r.int(4) }, () => randomValue(r, depth - 1)) };
    default: return { k: 'record', fields: randomFields(r, depth - 1) };
  }
}
export function randomFields(r: Rng, depth = 3): Map<string, Value> {
  const out = new Map<string, Value>();
  for (let i = r.int(5); i > 0; i--) out.set(r.pick(STRINGS), randomValue(r, depth));
  return out;
}
/** A random event: not one the engine would accept, but everything a store must be able to hold. */
export function randomEvent(r: Rng): Event {
  const uid = () => ({ type: r.pick(['Ops::Agent', 'Ops::Gateway', 'X']), id: r.pick(STRINGS) });
  const entities = new Map<string, EntityData>();
  for (let i = r.int(4); i > 0; i--) {
    const data: EntityData = { attrs: randomFields(r), parents: Array.from({ length: r.int(3) }, uid) };
    if (r.int(2) === 0) data.tags = randomFields(r, 1);
    entities.set(`${r.pick(['Ops::Agent', 'X'])}::${JSON.stringify(r.pick(STRINGS))}`, data);
  }
  const ev: Event = { ts: r.int(2_000_000_000), ns: r.pick(['Ops::Action', 'Action', '']), action: r.pick(STRINGS), kind: r.pick(['request', 'response', 'error']), logged: randomFields(r), context: randomFields(r), entities };
  if (r.int(4) > 0) ev.principal = uid();
  if (r.int(4) > 0) ev.resource = uid();
  return ev;
}

// ---------------------------------------------------------------- information providers

/** `Risk::Check(invoice) -> { ok: bool }`. */
export const declarations = {
  availableProviders: {
    'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } },
  },
};
/** A payment needs the provider's yes and may be at most the `k`-th payment request on the key within the hour. */
export const guarded = (k: number) => `
permit (principal, action == Ops::Action::"Pay", resource)
when { Risk::Check(context.input.invoice).ok }
when temporal {
  (count for (t: Timepoint). where (formerly within 1h (Ops::Action::"Pay"::request{ input.invoice: * } && tp(t)))) <= ${k}
};
permit (principal, action == Ops::Action::"Approve", resource);`;
/** The store fixtures' policy set, with every payment also needing the provider's yes. */
export const policiesWithProvider = `${policies}
forbid (principal, action == Ops::Action::"Pay", resource) unless { Risk::Check(context.input.invoice).ok };`;

/** A promise settled from outside. */
export interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void }
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
/**
 * An implementation of `Risk::Check` that answers when the test says so: a
 * call for an invoice named in `held` waits for `release(invoice)`; any other
 * invoice is answered at once, synchronously. `calls` lists every call made.
 */
export function gate(held: string[], answer: (invoice: string) => boolean = () => true) {
  const calls: string[] = [];
  const waiting = new Map<string, Deferred<{ ok: boolean }>[]>();
  const implementation = ([invoice]: readonly unknown[]) => {
    const name = String(invoice);
    calls.push(name);
    if (!held.includes(name)) return { ok: answer(name) };
    const d = deferred<{ ok: boolean }>();
    waiting.set(name, [...(waiting.get(name) ?? []), d]);
    return d.promise;
  };
  /** Answer the oldest waiting call for `invoice`. Throws if there is none: a test must know what is waiting. */
  const release = (invoice: string) => {
    const d = waiting.get(invoice)?.shift();
    if (!d) throw new Error(`no call for ${invoice} is waiting`);
    d.resolve({ ok: answer(invoice) });
  };
  return { implementation, calls, release, waiting: (invoice: string) => waiting.get(invoice)?.length ?? 0 };
}

/**
 * The own properties of an event as plain objects, for comparing a stored
 * event (whose object, and whose entities' objects, inherit nothing) with the
 * event it was made from by `deepStrictEqual`, which compares prototypes.
 */
export function plainEvent(ev: Event): Event {
  return { ...ev, entities: new Map([...ev.entities].map(([id, data]): [string, EntityData] => [id, { ...data }])) };
}
