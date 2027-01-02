/**
 * An exact, versioned JSON encoding of events, for stores that persist them.
 *
 * Exact means `decodeEvent(encodeEvent(e), e.ts)` is the event again: every
 * value type, 64-bit (and wider) integers, field order, set order and
 * duplicates, entity attributes, parents and tags. Nothing is coerced and
 * nothing is canonicalized, so a stored history is the history that was
 * recorded. The timestamp is not part of the encoding: a store keeps it in
 * its own column, because the store assigns it.
 *
 * Compound values are tagged arrays, never JSON objects or numbers: JSON
 * numbers lose integers beyond 2^53, and JSON objects reorder integer-like
 * keys and cannot hold `__proto__` safely. The text is printable ASCII (every
 * other character is a `\uXXXX` escape), so it can be stored in a Postgres
 * `text` column unchanged whatever the database encoding, and whatever the
 * strings held: NUL, control characters, lone surrogates.
 *
 * Decoding is strict: anything that is not exactly what `encodeEvent` writes
 * throws, so a corrupted or foreign row fails closed instead of becoming a
 * slightly different event.
 */
import { DogwoodError } from './lexer.ts';
import { own } from './own.ts';
import { UnreadableValue, asUnreadable, storedEntity, storedEvent } from './snapshot.ts';
import { asciiJson } from './store.ts';
import type { EntityData, EntityUid, Event } from './trace.ts';
import type { Value } from './values.ts';

/** Version of the event encoding. Bump on any change to what `encodeEvent` writes. */
export const EVENT_FORMAT = 1;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const bad = (what: string): never => { throw new DogwoodError(`cannot encode event: ${what}`); };
const corrupt = (what: string): never => { throw new DogwoodError(`stored event is not valid: ${what}`); };

const INT = /^-?(0|[1-9][0-9]*)$/;
const bigOut = (v: unknown, what: string): string => (typeof v === 'bigint' ? v.toString() : bad(`${what} is not a bigint`));
const strOut = (v: unknown, what: string): string => (typeof v === 'string' ? v : bad(`${what} is not a string`));

/** Maximum nesting of sets and records. The trace parser and the engine get depth limits of their own; this one keeps the codec from overflowing the stack on its own. */
const MAX_DEPTH = 256;

function valueOut(v: Value, depth: number): Json {
  if (typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v !== 'object' || v === null) return bad(`a ${v === null ? 'null' : typeof v} is not a value`);
  if (depth > MAX_DEPTH) return bad('value is nested too deeply');
  // Text that is not a value Cedar accepts, kept where a request or an entity held it (see `snapshot.ts`).
  const unreadable = asUnreadable(v);
  if (unreadable) return ['x', strOut(unreadable.type, 'unreadable type'), strOut(unreadable.text, 'unreadable text')];
  switch (v.k) {
    case 'long': return ['l', bigOut(v.v, 'long')];
    case 'decimal': return ['d', bigOut(v.v, 'decimal')];
    case 'datetime': return ['t', bigOut(v.v, 'datetime')];
    case 'duration': return ['u', bigOut(v.v, 'duration')];
    case 'entity': return ['e', strOut(v.type, 'entity type'), strOut(v.id, 'entity id')];
    case 'ip':
      if (v.bits !== 32 && v.bits !== 128) return bad('ip width is not 32 or 128');
      if (!Number.isInteger(v.prefix) || v.prefix < 0 || v.prefix > v.bits) return bad('ip prefix is out of range');
      return ['i', v.bits, bigOut(v.v, 'ip'), v.prefix];
    case 'set':
      if (!Array.isArray(v.items)) return bad('set items are not an array');
      return ['s', v.items.map((x) => valueOut(x, depth + 1))];
    case 'record': return ['r', fieldsOut(v.fields, depth + 1)];
    default: return bad(`unknown value kind ${JSON.stringify(own(v as { k?: unknown }, 'k'))}`);
  }
}
function fieldsOut(fields: Map<string, Value>, depth: number): Json {
  if (!(fields instanceof Map)) return bad('fields are not a Map');
  return [...fields].map(([k, x]) => [strOut(k, 'field name'), valueOut(x, depth)]);
}
const uidOut = (u: EntityUid): Json => [strOut(u?.type, 'entity type'), strOut(u?.id, 'entity id')];

/** The JSON text of an event, without its timestamp. Throws if the event holds anything that is not a value. */
export function encodeEvent(ev: Event): string {
  if (!(ev.entities instanceof Map)) bad('entities are not a Map');
  const entities: Json = [...ev.entities].map(([id, e]) => {
    if (!Array.isArray(e?.parents)) bad('entity parents are not an array');
    const out: Json[] = [strOut(id, 'entity uid'), fieldsOut(e.attrs, 0), e.parents.map(uidOut)];
    const tags = own(e, 'tags');
    if (tags !== undefined) out.push(fieldsOut(tags, 0));
    return out;
  });
  return asciiJson(JSON.stringify({
    v: EVENT_FORMAT,
    ns: strOut(ev.ns, 'namespace'),
    action: strOut(ev.action, 'action'),
    kind: strOut(ev.kind, 'kind'),
    principal: own(ev, 'principal') === undefined ? null : uidOut(own(ev, 'principal')!),
    resource: own(ev, 'resource') === undefined ? null : uidOut(own(ev, 'resource')!),
    logged: fieldsOut(ev.logged, 0),
    context: fieldsOut(ev.context, 0),
    entities,
  } satisfies Record<string, Json>));
}

const bigIn = (j: Json | undefined, what: string): bigint => (typeof j === 'string' && INT.test(j) ? BigInt(j) : corrupt(`${what} is not an integer`));
const strIn = (j: Json | undefined, what: string): string => (typeof j === 'string' ? j : corrupt(`${what} is not a string`));
const arrIn = (j: Json | undefined, what: string, length?: number): Json[] =>
  Array.isArray(j) && (length === undefined || j.length === length) ? j : corrupt(`${what} is malformed`);

function valueIn(j: Json | undefined, depth: number): Value {
  if (typeof j === 'boolean' || typeof j === 'string') return j;
  if (!Array.isArray(j)) return corrupt('a value is neither a scalar nor a tagged array');
  if (depth > MAX_DEPTH) return corrupt('value is nested too deeply');
  switch (j[0]) {
    case 'l': return { k: 'long', v: bigIn(arrIn(j, 'long', 2)[1], 'long') };
    case 'd': return { k: 'decimal', v: bigIn(arrIn(j, 'decimal', 2)[1], 'decimal') };
    case 't': return { k: 'datetime', v: bigIn(arrIn(j, 'datetime', 2)[1], 'datetime') };
    case 'u': return { k: 'duration', v: bigIn(arrIn(j, 'duration', 2)[1], 'duration') };
    case 'e': arrIn(j, 'entity', 3); return { k: 'entity', type: strIn(j[1], 'entity type'), id: strIn(j[2], 'entity id') };
    case 'i': {
      arrIn(j, 'ip', 4);
      const bits = j[1], prefix = j[3];
      if (bits !== 32 && bits !== 128) return corrupt('ip width is not 32 or 128');
      if (typeof prefix !== 'number' || !Number.isInteger(prefix) || prefix < 0 || prefix > bits) return corrupt('ip prefix is out of range');
      return { k: 'ip', v: bigIn(j[2], 'ip'), prefix, bits };
    }
    case 's': return { k: 'set', items: arrIn(arrIn(j, 'set', 2)[1], 'set items').map((x) => valueIn(x, depth + 1)) };
    case 'r': return { k: 'record', fields: fieldsIn(arrIn(j, 'record', 2)[1], depth + 1) };
    case 'x': {
      arrIn(j, 'unreadable text', 3);
      const type = j[1];
      if (type !== 'decimal' && type !== 'datetime' && type !== 'duration' && type !== 'ipaddr') return corrupt('unreadable text of no known type');
      return new UnreadableValue(type, strIn(j[2], 'unreadable text')) as unknown as Value;
    }
    default: return corrupt('unknown value tag');
  }
}
function fieldsIn(j: Json | undefined, depth: number): Map<string, Value> {
  const out = new Map<string, Value>();
  for (const pair of arrIn(j, 'fields')) {
    const [k, v] = arrIn(pair, 'field', 2);
    const name = strIn(k, 'field name');
    if (out.has(name)) corrupt(`duplicate field ${JSON.stringify(name)}`);
    out.set(name, valueIn(v, depth));
  }
  return out;
}
const uidIn = (j: Json | undefined): EntityUid => {
  const [type, id] = arrIn(j, 'entity uid', 2);
  return { type: strIn(type, 'entity type'), id: strIn(id, 'entity id') };
};

/** The event `encodeEvent` was given, with timestamp `ts`. Throws on anything else. */
export function decodeEvent(text: string, ts: number): Event {
  if (!Number.isSafeInteger(ts)) corrupt('timestamp is not an integer');
  let j: Json;
  try { j = JSON.parse(text) as Json; } catch { return corrupt('not JSON'); }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return corrupt('not an object');
  const keys = Object.keys(j).sort().join();
  if (keys !== 'action,context,entities,kind,logged,ns,principal,resource,v') return corrupt('unexpected fields');
  // Exactly those keys, and each read as an own property.
  const stored = j;
  const at = (k: string): Json | undefined => own(stored, k);
  if (at('v') !== EVENT_FORMAT) return corrupt(`unknown format version ${JSON.stringify(at('v'))}`);
  // The object an event copied at the boundary is (`storedEvent`): it inherits nothing, and an event without a principal has no `principal` at all.
  const ev: Event = storedEvent(
    ts, strIn(at('ns'), 'namespace'), strIn(at('action'), 'action'), strIn(at('kind'), 'kind'), fieldsIn(at('logged'), 0), fieldsIn(at('context'), 0), new Map(),
    at('principal') !== null ? uidIn(at('principal')) : undefined, at('resource') !== null ? uidIn(at('resource')) : undefined,
  );
  for (const item of arrIn(at('entities'), 'entities')) {
    const e = arrIn(item, 'entity');
    if (e.length !== 3 && e.length !== 4) corrupt('entity is malformed');
    const id = strIn(e[0], 'entity uid');
    if (ev.entities.has(id)) corrupt(`duplicate entity ${JSON.stringify(id)}`);
    const attrs = fieldsIn(e[1], 0), parents = arrIn(e[2], 'entity parents').map(uidIn);
    const data: EntityData = storedEntity(attrs, parents, e.length === 4 ? fieldsIn(e[3], 0) : undefined);
    ev.entities.set(id, data);
  }
  return ev;
}
