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
 * the cost of everything after this point is bounded by them, and it counts
 * what the copy costs in heap (`Snapshot.bytes`, "What a stored event costs"
 * below): the number every size limit of every store compares.
 */
import { DogwoodError } from './lexer.ts';
import { bare } from './own.ts';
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

// ---------------------------------------------------------------- what a stored event costs
//
// The size of an event is an estimate of the heap its snapshot holds, in
// bytes, on V8 with 64-bit pointers (Node.js): every object, `Map`, array,
// `BigInt` and string of it, at what V8 allocates for it. It is meant as an
// upper bound, and test/heap-accounting.test.ts measures how close it is.
// Where the cost depends on something that cannot be seen from here, the
// larger figure is counted:
//
// - A string is counted at two bytes a character. V8 holds text that is all
//   Latin-1 at one byte a character, unless it was cut from text that is not:
//   a field of a trace line that has one character outside Latin-1 anywhere
//   is held at two. So a long ASCII string is counted at up to twice what it
//   costs, and nothing is counted at less.
// - A string of `SLICE_MIN` characters or more may be a slice of a longer
//   one, which V8 keeps alive whole (a 20-character id cut from a 16 MiB line
//   holds the line). `detach` copies every such string, so that what is kept
//   is what is counted.
//
// The constants are V8's object layouts: an object is three words and a word
// per property, a `Map` a table of 28 bytes an entry at a capacity that is a
// power of two.

/**
 * What a stored event is: the fields of `Event` at fixed places, on an object
 * that inherits nothing (`bare`, in own.ts). Every store's copy of an event
 * is one of these, whether the engine copied it at the boundary or the
 * Postgres store decoded it. An event without a principal or a resource has
 * no such property, and reading it gives undefined whatever
 * `Object.prototype` holds.
 */
class StoredEvent {
  declare ts: number;
  declare ns: string;
  declare action: string;
  declare kind: string;
  declare logged: Map<string, Value>;
  declare context: Map<string, Value>;
  declare entities: Map<string, EntityData>;
  declare principal?: EntityUid;
  declare resource?: EntityUid;
  constructor(ts: number, ns: string, action: string, kind: string, logged: Map<string, Value>, context: Map<string, Value>, entities: Map<string, EntityData>, principal: EntityUid | undefined, resource: EntityUid | undefined) {
    this.ts = ts;
    this.ns = ns;
    this.action = action;
    this.kind = kind;
    this.logged = logged;
    this.context = context;
    this.entities = entities;
    if (principal !== undefined) this.principal = principal;
    if (resource !== undefined) this.resource = resource;
  }
}
bare(StoredEvent);
/** The data of one entity in a stored event, likewise. */
class StoredEntity {
  declare attrs: Map<string, Value>;
  declare parents: EntityUid[];
  declare tags?: Map<string, Value>;
  constructor(attrs: Map<string, Value>, parents: EntityUid[], tags: Map<string, Value> | undefined) {
    this.attrs = attrs;
    this.parents = parents;
    if (tags !== undefined) this.tags = tags;
  }
}
bare(StoredEntity);
const storedEventPrototype: unknown = StoredEvent.prototype, storedEntityPrototype: unknown = StoredEntity.prototype;

/** A stored event of these parts; none of them is copied. */
export function storedEvent(ts: number, ns: string, action: string, kind: string, logged: Map<string, Value>, context: Map<string, Value>, entities: Map<string, EntityData>, principal: EntityUid | undefined, resource: EntityUid | undefined): Event {
  return new StoredEvent(ts, ns, action, kind, logged, context, entities, principal, resource);
}
/** A stored event's entity data of these parts; none of them is copied. */
export function storedEntity(attrs: Map<string, Value>, parents: EntityUid[], tags: Map<string, Value> | undefined): EntityData {
  return new StoredEntity(attrs, parents, tags);
}
/** Whether `o` is an event, or an entity's data, as `storedEvent` and `storedEntity` make them. */
export function isStored(o: object): boolean {
  const proto: unknown = getPrototypeOf(o);
  return proto === storedEventPrototype || proto === storedEntityPrototype;
}

/** Most characters of a caller's own text that a message quotes. */
export const MAX_QUOTED_LENGTH = 64;
/**
 * A caller's text as a message quotes it: whole when it is short, else its
 * beginning and how long it is. What a message says is kept (with a gap, in
 * logs, in a stored decision), so it never carries a caller's text at
 * whatever length the caller chose, nor a slice that holds on to it.
 */
export function quotable(s: string): string {
  return s.length <= MAX_QUOTED_LENGTH ? s : `${detach(s.slice(0, MAX_QUOTED_LENGTH))}... (${s.length} characters)`;
}

/** Strings shorter than this are never slices of, or ropes over, other strings (V8's `SlicedString::kMinLength`). */
const SLICE_MIN = 13;
/**
 * A copy of `s` that shares no storage with any other string. (The
 * concatenation makes a rope; cutting the rope makes V8 flatten it into new
 * storage, of which the result is all but the first character.)
 */
export function detach(s: string): string {
  return s.length < SLICE_MIN ? s : (' ' + s).slice(1);
}
/** Heap bytes of a string of `length` characters after `detach`, at two bytes a character. */
export function stringBytes(length: number): number {
  // A short string: its header and its characters, to a multiple of a word. A longer one: that, for one character more, and the slice that names it.
  return length < SLICE_MIN ? 16 + ((2 * length + 7) & ~7) : 48 + ((2 * length + 9) & ~7);
}
/** Heap bytes of a `Map` of `n` entries that was only ever added to, without its keys and values. */
export function mapBytes(n: number): number {
  let capacity = 4;
  while (capacity < n) capacity *= 2;
  return 72 + 28 * capacity;
}
/** Heap bytes of an array of exactly `n` elements, without the elements. */
export function arrayBytes(n: number): number {
  return n === 0 ? 32 : 48 + 8 * n;
}
/** Heap bytes of parts of an event, each without what it refers to. */
export const COST = {
  /**
   * The event object (`StoredEvent`: seven fields in the object, 80 bytes), the
   * two optional ones beside it (40), and a timestamp that is not a small
   * integer (16). `logged`, `context` and `entities` are `mapBytes` more each.
   */
  event: 136,
  /** An entity uid: `{ type, id }`. */
  uid: 40,
  /** `{ k, v }` and a 64-bit `BigInt`: a long, a decimal, a datetime or a duration. */
  scalar: 64,
  /** `{ k, type, id }`. */
  entityRef: 48,
  /** `{ k, v, prefix, bits }` and a `BigInt` of up to 128 bits. */
  ip: 88,
  /** `{ k, items }`; the array is `arrayBytes` more. */
  set: 40,
  /** `{ k, fields }`; the `Map` is `mapBytes` more. */
  record: 40,
  /** Unreadable text (`UnreadableValue`), without the text. */
  unreadable: 48,
  /** An entity's data (`StoredEntity`: two fields in the object, 40 bytes, and `tags` beside it, 40); its maps and its parent list are more. */
  entity: 80,
} as const;

/** Running totals for one event. */
interface Tally { values: number; chars: number; bytes: number }

const UNREADABLE_TYPES: readonly unknown[] = ['decimal', 'datetime', 'duration', 'ipaddr'];

function countValue(t: Tally, n = 1): void {
  t.values += n;
  if (t.values > MAX_EVENT_VALUES) throw new EventRefused(`event has more than the limit of ${MAX_EVENT_VALUES} values`, true);
}
/** Count a string the snapshot keeps, and return the copy of it to keep. */
function countString(t: Tally, s: string): string {
  t.chars += s.length;
  if (t.chars > MAX_EVENT_STRING_LENGTH) throw new EventRefused(`event strings total more than the limit of ${MAX_EVENT_STRING_LENGTH} characters`, true);
  t.bytes += stringBytes(s.length);
  return detach(s);
}

/** Own data property `key` of a plain object, read once. An accessor is refused; an inherited or missing property is undefined. */
function prop(o: object, key: string, what: string): unknown {
  const d = getOwnPropertyDescriptor(o, key);
  if (d === undefined) return undefined;
  if (!Object.hasOwn(d, 'value')) return refuse(`${what}: \`${key}\` is an accessor property; an event must be plain data`);
  return d.value;
}
function plain(x: unknown, what: string): object {
  if (typeof x !== 'object' || x === null) return refuse(`${what} is not an object`);
  const proto: unknown = getPrototypeOf(x);
  // A stored event handed back (from `store.events`, say) is plain data too: its prototype is empty and frozen.
  if (proto !== objectPrototype && proto !== null && proto !== storedEventPrototype && proto !== storedEntityPrototype) return refuse(`${what} is not a plain object`);
  return x;
}
/** Call `f` for every entry of a real `Map` (not a subclass's idea of one, not a proxy). */
function entries(m: unknown, what: string, f: (v: unknown, k: unknown) => void): void {
  let size: number;
  try { size = mapSizeOf.call(m as Map<unknown, unknown>); } catch { return refuse(`${what} is not a Map`); }
  if (size > 0) mapForEach.call(m as Map<unknown, unknown>, f);
}
/**
 * The length of a caller's array, read once: a number that is a length,
 * whatever a proxy answers, and no more than one event's values can be at
 * `each` values an element. Everything sized or counted by it uses this.
 */
function lengthOf(a: unknown, what: string, each: number, t: Tally): { items: readonly unknown[]; n: number } {
  if (!isArray(a)) return refuse(`${what} are not an array`);
  const items: readonly unknown[] = a;
  const n: unknown = items.length;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return refuse(`${what} are an array whose length is not a length`);
  // Each element counts itself when it is read; this only fails early on a huge array.
  countValue(t, each * n);
  t.values -= each * n;
  return { items, n };
}

function uidOf(x: unknown, what: string, t: Tally): EntityUid {
  const o = plain(x, what);
  const type = prop(o, 'type', what), id = prop(o, 'id', what);
  if (typeof type !== 'string' || typeof id !== 'string') return refuse(`${what} is not an entity uid: its type and id must be strings`);
  countValue(t, 3);
  t.bytes += COST.uid;
  return { type: countString(t, type), id: countString(t, id) };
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
    if (!keep) return refuse(type === 'decimal' ? `the text \`${quotable(text)}\` is not a \`decimal\` Cedar accepts` : `\`${quotable(text)}\` is not a \`${type as string}\` Cedar accepts`);
    countValue(t);
    t.bytes += COST.unreadable;
    return new UnreadableValue(type as UnreadableValue['type'], countString(t, text)) as unknown as Value;
  }
  if (depth > MAX_VALUE_DEPTH) throw new EventRefused(`event value nested deeper than the limit of ${MAX_VALUE_DEPTH} (or is cyclic)`, true);
  const o = plain(x, 'a value');
  const k = prop(o, 'k', 'a value');
  switch (k) {
    case 'long': case 'decimal': case 'datetime': case 'duration':
      countValue(t);
      t.bytes += COST.scalar;
      return { k, v: bigintOf(prop(o, 'v', 'a value'), k) };
    case 'entity': {
      const type = prop(o, 'type', 'a value'), id = prop(o, 'id', 'a value');
      if (typeof type !== 'string' || typeof id !== 'string') return refuse('not a value: an entity whose type and id are not both strings');
      // The reference's host form of an entity reference is an object in an object with two strings.
      countValue(t, 4);
      t.bytes += COST.entityRef;
      return { k, type: countString(t, type), id: countString(t, id) };
    }
    case 'ip': {
      const bits = prop(o, 'bits', 'a value'), prefix = prop(o, 'prefix', 'a value'), v = prop(o, 'v', 'a value');
      if (bits !== 32 && bits !== 128) return refuse('not a value: an ip whose width is not 32 or 128');
      if (typeof prefix !== 'number' || !Number.isInteger(prefix) || prefix < 0 || prefix > bits) return refuse('not a value: an ip whose prefix is out of range');
      if (typeof v !== 'bigint' || v < 0n || v >= 1n << BigInt(bits)) return refuse('not a value: an ip whose address is out of range');
      countValue(t);
      t.bytes += COST.ip;
      return { k, v, prefix, bits };
    }
    case 'set': {
      countValue(t);
      const { items, n } = lengthOf(prop(o, 'items', 'a value'), 'not a value: a set whose items', 1, t);
      t.bytes += COST.set + arrayBytes(n);
      const out: Value[] = new Array<Value>(n);
      for (let i = 0; i < n; i++) out[i] = valueOf(items[i], depth + 1, t, keep);
      return { k, items: out };
    }
    case 'record':
      countValue(t);
      t.bytes += COST.record;
      return { k, fields: fieldsOf(prop(o, 'fields', 'a value'), 'a record\'s fields', depth + 1, t, keep) };
    default:
      return refuse('not a value: an object of an unknown kind');
  }
}

function fieldsOf(m: unknown, what: string, depth: number, t: Tally, keep: boolean): Map<string, Value> {
  const out = new Map<string, Value>();
  entries(m, what, (v, key) => {
    if (typeof key !== 'string') return refuse(`${what} has a key that is not a string`);
    out.set(countString(t, key), valueOf(v, depth, t, keep));
  });
  t.bytes += mapBytes(out.size);
  return out;
}

function entitiesOf(m: unknown, t: Tally): Map<string, EntityData> {
  const out = new Map<string, EntityData>();
  entries(m, 'entities', (x, id) => {
    if (typeof id !== 'string') return refuse('entities has a key that is not a string');
    const key = countString(t, id);
    const o = plain(x, 'an entity');
    // The entity, its uid and the uid's two strings, its attribute record and its parent list.
    countValue(t, 6);
    const { items: parents, n } = lengthOf(prop(o, 'parents', 'an entity'), 'an entity\'s parents', 3, t);
    t.bytes += COST.entity + arrayBytes(n);
    const up: EntityUid[] = new Array<EntityUid>(n);
    for (let i = 0; i < n; i++) up[i] = uidOf(parents[i], 'an entity\'s parent', t);
    const tags = prop(o, 'tags', 'an entity');
    const attrs = fieldsOf(prop(o, 'attrs', 'an entity'), 'an entity\'s attrs', 0, t, true);
    let tagged: Map<string, Value> | undefined;
    if (tags !== undefined) { countValue(t); tagged = fieldsOf(tags, 'an entity\'s tags', 0, t, true); }
    // Nothing inherited: `tags` of an entity that has none is undefined.
    out.set(key, storedEntity(attrs, up, tagged));
  });
  t.bytes += mapBytes(out.size);
  return out;
}

/**
 * The top-level fields of a caller's event, each read exactly once. The
 * scalar ones are checked and copied; `logged`, `context` and `entities` are
 * the caller's own objects, still to be copied by `snapshot`.
 */
export interface RawEvent {
  readonly complete: true;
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

/**
 * What could be read of an event that is refused at its top level: every
 * field that is well formed by itself, whatever is wrong with the others.
 * Good for one thing only, saying which partition key lost the event
 * (`Engine`'s attribution): it is never checked, stored or decided.
 */
export interface PartialEvent {
  readonly complete: false;
  /** What the first field that could not be read threw: why the event is refused. */
  readonly fault: unknown;
  ts: number;
  kind: string | undefined;
  principal: EntityUid | undefined;
  resource: EntityUid | undefined;
  logged: unknown;
  context: unknown;
}

/**
 * Read the top level of a caller's event, each field once and by the same
 * rules whether or not another one is at fault: own data properties only, no
 * accessor run, nothing inherited. Never throws: whatever reading a field
 * threw (a `Proxy`'s trap can throw anything) makes that field unreadable and
 * the event partial. A field that is over the bounds on one event does not
 * count against the ones after it.
 */
export function readTop(ev: unknown): RawEvent | PartialEvent {
  const tally: Tally = { values: 0, chars: 0, bytes: COST.event };
  let complete = true;
  let fault: unknown;
  const attempt = <T>(read: () => T): T | undefined => {
    const values = tally.values, chars = tally.chars, bytes = tally.bytes;
    try { return read(); } catch (e) {
      if (complete) fault = e;
      complete = false;
      tally.values = values;
      tally.chars = chars;
      tally.bytes = bytes;
      return undefined;
    }
  };
  attempt(() => plain(ev, 'the event'));
  if (typeof ev !== 'object' || ev === null) return { complete: false, fault, ts: NaN, kind: undefined, principal: undefined, resource: undefined, logged: undefined, context: undefined };
  // Not a plain object (an instance of a class, say): refused, and its own data properties are still data.
  const o: object = ev;
  // The frame of the reference's host event: the event object and its scalar fields.
  countValue(tally, 8);
  const field = (key: string): unknown => attempt(() => prop(o, key, 'the event'));
  const text = (key: 'kind' | 'ns' | 'action'): string | undefined => attempt(() => {
    const v = prop(o, key, 'the event');
    return typeof v === 'string' ? countString(tally, v) : refuse(`the event's \`${key}\` is not a string`);
  });
  const scope = (key: 'principal' | 'resource'): EntityUid | undefined => attempt(() => {
    const v = prop(o, key, 'the event');
    return v === undefined || v === null ? undefined : uidOf(v, `the event's ${key}`, tally);
  });
  const given = field('ts');
  const ts = typeof given === 'number' ? given : NaN;
  const kind = text('kind'), ns = text('ns'), action = text('action');
  const principal = scope('principal'), resource = scope('resource');
  const logged = field('logged'), context = field('context'), entities = field('entities');
  // `attempt` cleared `complete` if any of the three strings is missing.
  if (!complete || kind === undefined || ns === undefined || action === undefined) return { complete: false, fault, ts, kind, principal, resource, logged, context };
  return { complete: true, ts, kind, ns, action, principal, resource, logged, context, entities, tally };
}

/** The top level of a caller's event (`readTop`). Throws `EventRefused` if it is not plain data. */
export function readEvent(ev: unknown): RawEvent {
  const raw = readTop(ev);
  if (!raw.complete) throw raw.fault;
  return raw;
}

export interface Snapshot {
  /** A detached, well-formed copy of the caller's event. */
  event: Event;
  /**
   * The event's size: an estimate, meant as an upper bound, of the bytes of
   * heap `event` holds ("What a stored event costs", above). This is the
   * number `maxEventBytes` and `maxWindowBytes` compare, in every store.
   */
  bytes: number;
}

/**
 * The detached copy of an event whose top level `readEvent` read, with
 * timestamp `ts`. Throws `EventRefused` when anything in it is not a
 * well-formed value or the event is over the reference's size bounds.
 */
export function snapshot(raw: RawEvent, ts: number = raw.ts): Snapshot {
  const t: Tally = { values: raw.tally.values, chars: raw.tally.chars, bytes: raw.tally.bytes };
  // Unreadable text in a logged field refuses the event; in the context or in entity data it is the decision's to refuse.
  const logged = fieldsOf(raw.logged, 'logged', 0, t, false);
  const context = fieldsOf(raw.context, 'context', 0, t, true);
  const entities = entitiesOf(raw.entities, t);
  // An object that inherits nothing: reading an optional field that is absent reads nothing inherited.
  return { event: storedEvent(ts, raw.ns, raw.action, raw.kind, logged, context, entities, raw.principal, raw.resource), bytes: t.bytes };
}

/**
 * A detached copy of the value at `path` of the caller's `logged` or
 * `context` map, or undefined when there is none or it cannot be copied. Used
 * to attribute an event that was refused (too large, or malformed somewhere
 * else) to its partition key: it reads only the values on the path, and no
 * value of more than `maxChars` characters, or as many parts.
 */
export function valueAt(rawMap: unknown, path: readonly string[], maxChars: number): Value | undefined {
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
    return path.length ? valueOf(at, 0, { values: MAX_EVENT_VALUES - maxChars, chars: MAX_EVENT_STRING_LENGTH - maxChars, bytes: 0 }, false) : undefined;
  } catch {
    return undefined;
  }
}
