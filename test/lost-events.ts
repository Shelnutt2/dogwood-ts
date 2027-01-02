/**
 * Every way the boundary refuses an event (`readTop`, `snapshot`,
 * `nonconformance` and the partition key), as an edit of a good event, with
 * what the refusal leaves (security review G-46): a gap on the key of the
 * event's principal, or only the report. Run through `process`,
 * `processAsync` (test/hardening.test.ts) and the Postgres engine
 * (test/postgres/hardening.pgtest.ts).
 *
 * Under the default event schema, whose one partition pin is
 * `logged.callerPrincipal`, equal to the principal of the request.
 */
import { MAX_EVENT_STRING_LENGTH, MAX_EVENT_VALUES, MAX_VALUE_DEPTH } from '../src/snapshot.ts';
import { MAX_KEY_LENGTH, type Event, type Value } from '../src/index.ts';

type Loose = Record<string, unknown> & { logged: Map<string, unknown>; context: Map<string, unknown>; entities: Map<string, unknown> };
export interface LostShape {
  name: string;
  /** The reason in the outcome. */
  reason: RegExp;
  /** What to hand the engine in place of `ev`. */
  make: (ev: Event) => unknown;
  /** The one fault is the timestamp, which a store that stamps events ignores. */
  clock?: true;
}

const edit = (f: (ev: Loose) => void) => (ev: Event): unknown => { f(ev as unknown as Loose); return ev; };
/** An accessor that counts its calls: nothing may ever run one. */
export const ran = { count: 0 };
const accessor = (o: object, key: string, value: unknown): object => Object.defineProperty(o, key, { get: () => { ran.count++; return value; }, enumerable: true, configurable: true });
class Uid { type: string; id: string; constructor(type: string, id: string) { this.type = type; this.id = id; } }
const huge = 'd'.repeat(MAX_EVENT_STRING_LENGTH + 1);
const deep = (): Value => { let v: Value = true; for (let i = 0; i < MAX_VALUE_DEPTH + 2; i++) v = { k: 'set', items: [v] }; return v; };

/** The event's own principal can be read, and the pinned field that names it: the loss is that key's, whatever else is wrong. */
export const ATTRIBUTED: readonly LostShape[] = [
  // readTop: a field of the event itself
  { name: 'no `ns`', reason: /the event's `ns` is not a string/, make: edit((ev) => { delete ev['ns']; }) },
  { name: '`ns` a number', reason: /the event's `ns` is not a string/, make: edit((ev) => { ev['ns'] = 7; }) },
  { name: 'no `action`', reason: /the event's `action` is not a string/, make: edit((ev) => { delete ev['action']; }) },
  { name: '`action` an accessor', reason: /the event: `action` is an accessor property/, make: edit((ev) => { accessor(ev, 'action', 'Approve'); }) },
  { name: '`action` too long to read', reason: /event strings total more than/, make: edit((ev) => { ev['action'] = huge; }) },
  { name: '`ts` an accessor', reason: /the event: `ts` is an accessor property/, make: edit((ev) => { accessor(ev, 'ts', 5); }) },
  { name: 'the resource a string', reason: /the event's resource is not an object/, make: edit((ev) => { ev['resource'] = 'Ops::Ledger::"l"'; }) },
  { name: 'the resource an accessor', reason: /the event: `resource` is an accessor property/, make: edit((ev) => { accessor(ev, 'resource', ev['resource']); }) },
  { name: 'the resource\'s id a number', reason: /the event's resource is not an entity uid/, make: edit((ev) => { ev['resource'] = { type: 'Ops::Ledger', id: 7 }; }) },
  { name: 'the resource\'s id an accessor', reason: /the event's resource: `id` is an accessor property/, make: edit((ev) => { ev['resource'] = accessor({ type: 'Ops::Ledger' }, 'id', 'l'); }) },
  { name: 'the resource a class instance', reason: /the event's resource is not a plain object/, make: edit((ev) => { ev['resource'] = new Uid('Ops::Ledger', 'l'); }) },
  { name: 'the resource\'s id too long to read', reason: /event strings total more than/, make: edit((ev) => { ev['resource'] = { type: 'Ops::Ledger', id: huge }; }) },
  { name: '`context` an accessor', reason: /the event: `context` is an accessor property/, make: edit((ev) => { accessor(ev, 'context', ev.context); }) },
  { name: '`entities` an accessor', reason: /the event: `entities` is an accessor property/, make: edit((ev) => { accessor(ev, 'entities', ev.entities); }) },
  { name: 'the event a class instance', reason: /the event is not a plain object/, make: (ev) => Object.assign(new (class Shaped {})(), ev) },
  { name: 'a proxy whose trap throws null for one field', reason: /./, make: (ev) => new Proxy(ev, { getOwnPropertyDescriptor: (t, k) => { if (k === 'resource') throw null; return Reflect.getOwnPropertyDescriptor(t, k); } }) },
  // The kind: unknown, or not to be read. It may have been a fact.
  { name: 'an unknown kind', reason: /unknown event kind 'mystery'/, make: edit((ev) => { ev['kind'] = 'mystery'; }) },
  { name: 'a long unknown kind', reason: /^unknown event kind 'k{64}\.\.\. \(5000 characters\)'$/, make: edit((ev) => { ev['kind'] = 'k'.repeat(5000); }) },
  { name: 'no kind', reason: /the event's `kind` is not a string/, make: edit((ev) => { delete ev['kind']; }) },
  { name: 'the kind an accessor', reason: /the event: `kind` is an accessor property/, make: edit((ev) => { accessor(ev, 'kind', 'request'); }) },
  { name: 'the kind too long to read', reason: /event strings total more than/, make: edit((ev) => { ev['kind'] = huge; }) },
  // snapshot: what the event holds
  { name: 'a logged field that is not a value', reason: /not a value: a long holds a string, not a bigint/, make: edit((ev) => { ev.logged.set('extra', { k: 'long', v: '7' }); }) },
  { name: 'a logged field name that is not a string', reason: /logged has a key that is not a string/, make: edit((ev) => { ev.logged.set(7 as never, true); }) },
  { name: 'a logged field nested too deep', reason: /nested deeper than/, make: edit((ev) => { ev.logged.set('extra', deep()); }) },
  { name: 'too many values', reason: /event has more than the limit of/, make: edit((ev) => { ev.logged.set('extra', { k: 'set', items: Array.from({ length: MAX_EVENT_VALUES }, () => true) }); }) },
  { name: 'a logged text too long to read', reason: /event strings total more than/, make: edit((ev) => { ev.logged.set('extra', huge); }) },
  { name: '`context` not a map', reason: /context is not a Map/, make: edit((ev) => { ev.context = {} as never; }) },
  { name: '`entities` not a map', reason: /entities is not a Map/, make: edit((ev) => { ev.entities = [] as never; }) },
  { name: 'an entity that is not an object', reason: /an entity is not an object/, make: edit((ev) => { ev.entities.set('x', 7); }) },
  { name: 'an entity without a parent list', reason: /an entity's parents are not an array/, make: edit((ev) => { ev.entities.set('x', { attrs: new Map() }); }) },
  // nonconformance
  { name: 'an undeclared action', reason: /^unknown action Ops::Action::"Nope"$/, make: edit((ev) => { ev['action'] = 'Nope'; }) },
  { name: 'an undeclared namespace', reason: /^unknown action Other::Action::"Approve"$/, make: edit((ev) => { ev['ns'] = 'Other::Action'; }) },
  { name: 'a field of the wrong type', reason: /field requestId has the wrong type/, make: edit((ev) => { ev.logged.set('requestId', { k: 'long', v: 7n }); }) },
  { name: 'a mirrored field that contradicts the request, not a pinned one', reason: /field callerResource does not match the request/, make: edit((ev) => { ev.logged.set('callerResource', { k: 'entity', type: (ev['resource'] as Uid).type, id: 'another' }); }) },
  { name: 'a timestamp that is not an integer', reason: /timestamp is not an integer/, clock: true, make: edit((ev) => { ev['ts'] = 1.5; }) },
  { name: 'a timestamp that is not a number', reason: /timestamp is not an integer/, clock: true, make: edit((ev) => { ev['ts'] = '5'; }) },
];

const caller = (v: unknown) => edit((ev) => { ev.logged.set('callerPrincipal', v); });
/** The pinned field, or the principal it must equal, is absent, unreadable or contradicted: the event does not say whose history lacks it. */
export const UNATTRIBUTED: readonly LostShape[] = [
  { name: 'null', reason: /the event is not an object/, make: () => null },
  { name: 'a string', reason: /the event is not an object/, make: () => 'event' },
  { name: 'an array', reason: /the event is not a plain object/, make: () => [] },
  { name: 'a revoked proxy', reason: /./, make: (ev) => { const r = Proxy.revocable(ev, {}); r.revoke(); return r.proxy; } },
  { name: 'no principal', reason: /field callerPrincipal does not match the request/, make: edit((ev) => { delete ev['principal']; }) },
  { name: 'the principal an accessor', reason: /the event: `principal` is an accessor property/, make: edit((ev) => { accessor(ev, 'principal', ev['principal']); }) },
  { name: 'the principal\'s id a number', reason: /the event's principal is not an entity uid/, make: edit((ev) => { ev['principal'] = { type: 'Ops::Agent', id: 7 }; }) },
  { name: 'the principal a class instance', reason: /the event's principal is not a plain object/, make: edit((ev) => { const p = ev['principal'] as Uid; ev['principal'] = new Uid(p.type, p.id); }) },
  { name: 'the principal inherited', reason: /the event is not a plain object/, make: edit((ev) => { const principal = ev['principal']; delete ev['principal']; Object.setPrototypeOf(ev, { principal }); }) },
  { name: 'no `logged`', reason: /logged is not a Map/, make: edit((ev) => { delete (ev as Partial<Loose>).logged; }) },
  { name: '`logged` not a map', reason: /logged is not a Map/, make: edit((ev) => { ev.logged = {} as never; }) },
  { name: '`logged` an accessor', reason: /the event: `logged` is an accessor property/, make: edit((ev) => { accessor(ev, 'logged', ev.logged); }) },
  { name: 'the pinned field not logged', reason: /pinned field callerPrincipal is not logged|required field callerPrincipal is not logged/, make: edit((ev) => { ev.logged.delete('callerPrincipal'); }) },
  { name: 'the pinned field of another type', reason: /field callerPrincipal has the wrong type/, make: caller('Ops::Agent::"a"') },
  { name: 'the pinned field naming another principal', reason: /field callerPrincipal does not match the request/, make: caller({ k: 'entity', type: 'Ops::Agent', id: 'other' }) },
  { name: 'the pinned field\'s id an accessor', reason: /a value: `id` is an accessor property/, make: edit((ev) => { ev.logged.set('callerPrincipal', accessor({ k: 'entity', type: 'Ops::Agent' }, 'id', 'a')); }) },
  // Nothing on a key this long is ever decided: every request on it is refused by the same bound (G-40).
  {
    name: 'a partition key that is too long', reason: new RegExp(`the partition key is longer than ${MAX_KEY_LENGTH} characters`),
    make: edit((ev) => { const id = 'x'.repeat(MAX_KEY_LENGTH); ev['principal'] = { type: 'Ops::Agent', id }; ev.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id }); }),
  },
  {
    name: 'a partition key that is too long, and no `ns`', reason: /the event's `ns` is not a string/,
    make: edit((ev) => { const id = 'x'.repeat(MAX_KEY_LENGTH); delete ev['ns']; ev['principal'] = { type: 'Ops::Agent', id }; ev.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id }); }),
  },
];
