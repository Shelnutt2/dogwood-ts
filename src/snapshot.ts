/**
 * The boundary between a caller's event object and the engine.
 *
 * Everything the engine checks, keys, stores and decides is a snapshot taken
 * here, once, at the top of `process`: a deep copy that shares nothing with
 * the caller's object, so what was checked is what is stored and decided,
 * whatever the caller's object does afterwards.
 *
 * Taking the snapshot reads each property of the caller's event exactly
 * once: object fields through their property descriptors (an accessor is
 * refused, an inherited property is absent), maps through the built-in `Map`
 * operations captured when this module loaded, array elements by index. So
 * an object that answers differently each time it is asked (a getter, a
 * `Proxy`) is asked once, and what it answered is what is checked, stored
 * and decided. It accepts only well-formed values:
 * a `long` that is not a 64-bit `bigint`, an entity id that is not a string,
 * a set whose items are not an array are refused here with a reason, and
 * never reach a comparison that would quietly be false.
 *
 * It also enforces the reference's bounds on one event (its `bounds.rs`), so
 * the cost of everything after this point is bounded by them.
 */
import { DogwoodError } from './lexer.ts';
import type { EntityData, EntityUid, Event } from './trace.ts';
import type { Value } from './values.ts';

/** Deepest nesting of one value, counted as the reference counts it: a top-level field of `logged` or `context`, and an entity attribute, is at depth 0. */
export const MAX_VALUE_DEPTH = 128;
/** Most values (scalars, sets, records, entity references, entities, parents) in one event. */
export const MAX_EVENT_VALUES = 100_000;
/** Most UTF-16 code units in all strings of one event together, field names and entity ids included. */
export const MAX_EVENT_STRING_LENGTH = 16 * 1024 * 1024;

const I64_MIN = -(2n ** 63n), I64_MAX = 2n ** 63n - 1n;

// Captured once: later changes to these prototypes do not change what the boundary does.
const mapForEach = Map.prototype.forEach as (this: Map<unknown, unknown>, f: (v: unknown, k: unknown) => void) => void;
const mapGet = Map.prototype.get as (this: Map<unknown, unknown>, k: unknown) => unknown;
const mapSizeOf = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get as (this: Map<unknown, unknown>) => number;
const { getOwnPropertyDescriptor, getPrototypeOf } = Object;
const isArray = Array.isArray;
const objectPrototype = Object.prototype;

/** The event was refused at the boundary. `tooLarge` when one of the size bounds did it. */
export class EventRefused extends DogwoodError {
  readonly tooLarge: boolean;
  constructor(message: string, tooLarge = false) { super(message); this.tooLarge = tooLarge; }
}
const refuse = (why: string): never => { throw new EventRefused(why); };

/**
 * What the trace reader returns for text that reads as a decimal, or as a
 * call of `decimal`, `datetime`, `duration` or `ip`, but is not a value Cedar
 * accepts (`1.50000`, `datetime("yesterday")`). The reference keeps such
 * text, and so does an event here. Where it is decides what happens, as in
 * the reference:
 *
 * - in a logged field, the event does not conform to the event schema and is
 *   refused at the boundary (it never enters history);
 * - in the request context or in supplied entity data, the event enters
 *   history like any other and the decision on it fails closed
 *   (`request-conformance.ts`), so a later decision sees the attempt.
 *
 * It is not a `Value`: no policy is ever evaluated over one.
 */
export class UnreadableValue {
  readonly k = 'unreadable';
  /** The Cedar type the text claims. */
  readonly type: 'decimal' | 'datetime' | 'duration' | 'ipaddr';
  /** The text as the reference's diagnostics quote it. */
  readonly text: string;
  constructor(type: UnreadableValue['type'], text: string) {
    this.type = type;
    this.text = text;
    Object.freeze(this);
  }
}

/** `v` as unreadable text, if that is what it is. (It is not a `Value`, so the type system needs telling.) */
export const asUnreadable = (v: unknown): UnreadableValue | null => (v instanceof UnreadableValue ? v : null);

/** Running totals for one event. */
interface Tally { values: number; chars: number }

const UNREADABLE_TYPES: readonly unknown[] = ['decimal', 'datetime', 'duration', 'ipaddr'];

function countValue(t: Tally, n = 1): void {
  t.values += n;
  if (t.values > MAX_EVENT_VALUES) throw new EventRefused(`event has more than the limit of ${MAX_EVENT_VALUES} values`, true);
}
function countString(t: Tally, s: string): string {
  t.chars += s.length;
  if (t.chars > MAX_EVENT_STRING_LENGTH) throw new EventRefused(`event strings total more than the limit of ${MAX_EVENT_STRING_LENGTH} characters`, true);
  return s;
}

/** Own data property `key` of a plain object, read once. An accessor is refused; an inherited or missing property is undefined. */
function prop(o: object, key: string, what: string): unknown {
  const d = getOwnPropertyDescriptor(o, key);
  if (d === undefined) return undefined;
  if (!('value' in d)) return refuse(`${what}: \`${key}\` is an accessor property; an event must be plain data`);
  return d.value;
}
function plain(x: unknown, what: string): object {
  if (typeof x !== 'object' || x === null) return refuse(`${what} is not an object`);
  const proto: unknown = getPrototypeOf(x);
  if (proto !== objectPrototype && proto !== null) return refuse(`${what} is not a plain object`);
  return x;
}
/** Call `f` for every entry of a real `Map` (not a subclass's idea of one, not a proxy). */
function entries(m: unknown, what: string, f: (v: unknown, k: unknown) => void): void {
  let size: number;
  try { size = mapSizeOf.call(m as Map<unknown, unknown>); } catch { return refuse(`${what} is not a Map`); }
  if (size > 0) mapForEach.call(m as Map<unknown, unknown>, f);
}

function uidOf(x: unknown, what: string, t: Tally): EntityUid {
  const o = plain(x, what);
  const type = prop(o, 'type', what), id = prop(o, 'id', what);
  if (typeof type !== 'string' || typeof id !== 'string') return refuse(`${what} is not an entity uid: its type and id must be strings`);
  countValue(t, 3);
  countString(t, type);
  countString(t, id);
  return { type, id };
}

function bigintOf(v: unknown, kind: string): bigint {
  if (typeof v !== 'bigint') return refuse(`not a value: a ${kind} holds a ${v === null ? 'null' : typeof v}, not a bigint`);
  if (v < I64_MIN || v > I64_MAX) return refuse(`not a value: a ${kind} outside the 64-bit range`);
  return v;
}

/**
 * A detached copy of a value. `keep` says what to do with unreadable text
 * (`UnreadableValue`): refuse the event (in a logged field) or carry a fresh
 * copy of it along (in the request context and in entity data), for the
 * decision to fail closed on.
 */
function valueOf(x: unknown, depth: number, t: Tally, keep: boolean): Value {
  if (typeof x === 'boolean') { countValue(t); return x; }
  if (typeof x === 'string') { countValue(t); return countString(t, x); }
  if (typeof x !== 'object' || x === null) return refuse(`not a value: a ${x === null ? 'null' : typeof x}`);
  if (x instanceof UnreadableValue) {
    const text = prop(x, 'text', 'a value'), type = prop(x, 'type', 'a value');
    if (typeof text !== 'string' || !UNREADABLE_TYPES.includes(type)) return refuse('not a value: unreadable text of no known type');
    if (!keep) return refuse(type === 'decimal' ? `the text \`${text}\` is not a \`decimal\` Cedar accepts` : `\`${text}\` is not a \`${type as string}\` Cedar accepts`);
    countValue(t);
    countString(t, text);
    return new UnreadableValue(type as UnreadableValue['type'], text) as unknown as Value;
  }
  if (depth > MAX_VALUE_DEPTH) throw new EventRefused(`event value nested deeper than the limit of ${MAX_VALUE_DEPTH} (or is cyclic)`, true);
  const o = plain(x, 'a value');
  const k = prop(o, 'k', 'a value');
  switch (k) {
    case 'long': case 'decimal': case 'datetime': case 'duration':
      countValue(t);
      return { k, v: bigintOf(prop(o, 'v', 'a value'), k) };
    case 'entity': {
      const type = prop(o, 'type', 'a value'), id = prop(o, 'id', 'a value');
      if (typeof type !== 'string' || typeof id !== 'string') return refuse('not a value: an entity whose type and id are not both strings');
      // The reference's host form of an entity reference is an object in an object with two strings.
      countValue(t, 4);
      countString(t, type);
      countString(t, id);
      return { k, type, id };
    }
    case 'ip': {
      const bits = prop(o, 'bits', 'a value'), prefix = prop(o, 'prefix', 'a value'), v = prop(o, 'v', 'a value');
      if (bits !== 32 && bits !== 128) return refuse('not a value: an ip whose width is not 32 or 128');
      if (typeof prefix !== 'number' || !Number.isInteger(prefix) || prefix < 0 || prefix > bits) return refuse('not a value: an ip whose prefix is out of range');
      if (typeof v !== 'bigint' || v < 0n || v >= 1n << BigInt(bits)) return refuse('not a value: an ip whose address is out of range');
      countValue(t);
      return { k, v, prefix, bits };
    }
    case 'set': {
      const items = prop(o, 'items', 'a value');
      if (!isArray(items)) return refuse('not a value: a set whose items are not an array');
      const n = items.length;
      countValue(t, 1 + n);
      const out: Value[] = new Array<Value>(n);
      t.values -= n; // each item counts itself below; the line above only fails early on a huge set
      for (let i = 0; i < n; i++) out[i] = valueOf(items[i], depth + 1, t, keep);
      return { k, items: out };
    }
    case 'record':
      countValue(t);
      return { k, fields: fieldsOf(prop(o, 'fields', 'a value'), 'a record\'s fields', depth + 1, t, keep) };
    default:
      return refuse('not a value: an object of an unknown kind');
  }
}

function fieldsOf(m: unknown, what: string, depth: number, t: Tally, keep: boolean): Map<string, Value> {
  const out = new Map<string, Value>();
  entries(m, what, (v, key) => {
    if (typeof key !== 'string') return refuse(`${what} has a key that is not a string`);
    countString(t, key);
    out.set(key, valueOf(v, depth, t, keep));
  });
  return out;
}

function entitiesOf(m: unknown, t: Tally): Map<string, EntityData> {
  const out = new Map<string, EntityData>();
  entries(m, 'entities', (x, id) => {
    if (typeof id !== 'string') return refuse('entities has a key that is not a string');
    countString(t, id);
    const o = plain(x, 'an entity');
    // The entity, its uid and the uid's two strings, its attribute record and its parent list.
    countValue(t, 6);
    const parents = prop(o, 'parents', 'an entity');
    if (!isArray(parents)) return refuse('an entity\'s parents are not an array');
    const up: EntityUid[] = new Array<EntityUid>(parents.length);
    for (let i = 0; i < parents.length; i++) up[i] = uidOf(parents[i], 'an entity\'s parent', t);
    const tags = prop(o, 'tags', 'an entity');
    // No prototype: `tags` of an entity that has none is undefined, never inherited.
    const data: EntityData = { __proto__: null, attrs: fieldsOf(prop(o, 'attrs', 'an entity'), 'an entity\'s attrs', 0, t, true), parents: up } as unknown as EntityData;
    if (tags !== undefined) { countValue(t); data.tags = fieldsOf(tags, 'an entity\'s tags', 0, t, true); }
    out.set(id, data);
  });
  return out;
}

/**
 * The top-level fields of a caller's event, each read exactly once. The
 * scalar ones are checked and copied; `logged`, `context` and `entities` are
 * the caller's own objects, still to be copied by `snapshot`.
 */
export interface RawEvent {
  /** NaN when the caller's `ts` is not a number: conformance then refuses the event by name. */
  ts: number;
  kind: string;
  ns: string;
  action: string;
  principal: EntityUid | undefined;
  resource: EntityUid | undefined;
  logged: unknown;
  context: unknown;
  entities: unknown;
  /** The totals so far; `snapshot` continues from them. */
  tally: Tally;
}

/** Read the top level of a caller's event. Throws `EventRefused` if it is not plain data. */
export function readEvent(ev: unknown): RawEvent {
  const o = plain(ev, 'the event');
  const tally: Tally = { values: 0, chars: 0 };
  // The frame of the reference's host event: the event object and its scalar fields.
  countValue(tally, 8);
  const ts = prop(o, 'ts', 'the event');
  const text = (key: 'kind' | 'ns' | 'action'): string => {
    const v = prop(o, key, 'the event');
    return typeof v === 'string' ? countString(tally, v) : refuse(`the event's \`${key}\` is not a string`);
  };
  const kind = text('kind'), ns = text('ns'), action = text('action');
  const scope = (key: 'principal' | 'resource'): EntityUid | undefined => {
    const v = prop(o, key, 'the event');
    return v === undefined || v === null ? undefined : uidOf(v, `the event's ${key}`, tally);
  };
  return {
    ts: typeof ts === 'number' ? ts : NaN,
    kind, ns, action,
    principal: scope('principal'),
    resource: scope('resource'),
    logged: prop(o, 'logged', 'the event'),
    context: prop(o, 'context', 'the event'),
    entities: prop(o, 'entities', 'the event'),
    tally,
  };
}

export interface Snapshot {
  /** A detached, well-formed copy of the caller's event. */
  event: Event;
  /**
   * The event's size in bytes, estimated without encoding it: one per string
   * character and 16 per value. The Postgres store measures the exact encoded
   * size as well.
   */
  bytes: number;
}

/** What `maxEventBytes` compares: see `Snapshot.bytes`. */
const estimate = (t: Tally): number => t.chars + 16 * t.values;

/**
 * The detached copy of an event whose top level `readEvent` read, with
 * timestamp `ts`. Throws `EventRefused` when anything in it is not a
 * well-formed value or the event is over the reference's size bounds.
 */
export function snapshot(raw: RawEvent, ts: number = raw.ts): Snapshot {
  const t: Tally = { values: raw.tally.values, chars: raw.tally.chars };
  // Every optional field is an own property of an object with no prototype: reading one that is absent reads nothing inherited.
  const event = {
    __proto__: null,
    ts,
    principal: raw.principal,
    resource: raw.resource,
    ns: raw.ns,
    action: raw.action,
    kind: raw.kind,
    // Unreadable text in a logged field refuses the event; in the context or in entity data it is the decision's to refuse.
    logged: fieldsOf(raw.logged, 'logged', 0, t, false),
    context: fieldsOf(raw.context, 'context', 0, t, true),
    entities: entitiesOf(raw.entities, t),
  } as unknown as Event;
  return { event, bytes: estimate(t) };
}

/**
 * A detached copy of the value at `path` of the caller's `logged` or
 * `context` map, or undefined when there is none or it cannot be copied. Used
 * to attribute an event that was refused (too large, or malformed somewhere
 * else) to its partition key: it reads only the values on the path.
 */
export function valueAt(rawMap: unknown, path: readonly string[]): Value | undefined {
  try {
    let at: unknown = rawMap;
    for (let i = 0; i < path.length; i++) {
      if (i > 0) {
        if (typeof at !== 'object' || at === null) return undefined;
        const o = plain(at, 'a value');
        if (prop(o, 'k', 'a value') !== 'record') return undefined;
        at = prop(o, 'fields', 'a value');
      }
      mapSizeOf.call(at as Map<unknown, unknown>);
      at = mapGet.call(at as Map<unknown, unknown>, path[i]);
      if (at === undefined) return undefined;
    }
    return path.length ? valueOf(at, 0, { values: 0, chars: 0 }, false) : undefined;
  } catch {
    return undefined;
  }
}
