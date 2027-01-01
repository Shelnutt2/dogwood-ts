/**
 * History stores: where recorded events live, and how a decision gets the
 * window of history it is allowed to see.
 *
 * History is partitioned by key (the values of the pins shared by every event
 * kind; one global key when there are none). A decision sees its own key's
 * events and nothing else, so a store indexes by key and a decision never
 * touches another key's events.
 *
 * A store owns the whole "record, then decide" step so that it can make it
 * atomic: the in-memory store by being synchronous, the Postgres store by
 * running it in one transaction under a per-key lock. See docs/stores.md.
 */
import type { Decision } from './engine.ts';
import { DogwoodError } from './lexer.ts';
import type { Event } from './trace.ts';
import type { Value } from './values.ts';

/** One key's history as a decision sees it. */
export interface HistoryWindow {
  /**
   * The key's events, oldest first. The last one is the event being decided.
   * Valid only until the store is next written to: do not keep it.
   */
  readonly events: readonly Event[];
  /** Index of the oldest live event. Entries before it have been evicted and must not be read. */
  readonly start: number;
}

/**
 * The decision step: the verdict for `event`, which is the last event of
 * `window`. Supplied by the engine; does not throw (the engine turns an
 * evaluation error into a deny before it gets here).
 *
 * Under `Engine.processAsync` the verdict may have to wait for an
 * asynchronous information provider. A synchronous store cannot wait, so
 * what this returns then is a deny saying so, and the engine reaches the
 * verdict after `record` has returned, over its own copy of the window. A
 * store must therefore not keep or act on the `Decision` it gets here.
 */
export type DecideFn = (window: HistoryWindow, event: Event) => Decision;
/**
 * As `DecideFn`, for stores that hold a key while the decision waits for
 * information providers: the promise settles with the final verdict.
 */
export type AsyncDecideFn = (window: HistoryWindow, event: Event) => Decision | Promise<Decision>;

/** How much history is kept. Derived by the engine from its options and event schema. */
export interface Retention {
  /**
   * Seconds, from `max_horizon` in the event schema. Events older than this,
   * counted back from the event being recorded, are dropped and are never
   * visible to a decision. Absent: nothing is ever dropped.
   */
  maxHorizon?: number;
  /** Most events kept. When full, the store refuses the event; it never forgets one to make room. */
  historyLimit: number;
  /** Refuse an event whose timestamp is earlier than the last recorded one. */
  monotonicTime: boolean;
}

export interface RecordRequest<D = DecideFn> {
  /** Canonical partition key of `event` (`partitionKey`). */
  key: string;
  /** An event that already passed the engine's conformance check. */
  event: Event;
  /** Null for history-only event kinds. */
  decide: D | null;
  retention: Retention;
}

export type RecordResult =
  | {
      recorded: true;
      /** Present when the request had a `decide`. */
      decision?: Decision;
      /** The timestamp the event was recorded under, when the store assigns it. */
      ts?: number;
      /** The event's position in its key's total order, when the store assigns one. */
      seq?: number;
    }
  | {
      recorded: false;
      reason: string;
      /**
       * The event itself is at fault, not the store: its timestamp is out of
       * order. The engine reports it as it reports any event that does not
       * conform. Absent when the store could not take a good event (it is
       * full, or failed).
       */
      nonconforming?: true;
    };

/**
 * A synchronous store. `record` must be atomic: either the event is in
 * history and `decide` (if any) ran over a window that ends with it, or
 * nothing changed and the result says why. Throwing counts as a refusal; the
 * store must then be unchanged.
 */
export interface HistoryStore {
  record(request: RecordRequest): RecordResult;
}

/**
 * An asynchronous store (a database). Same contract as `HistoryStore`, plus:
 * calls for one key are serialized, across every client of the store, for the
 * whole of record-then-decide. A rejected promise means the event must be
 * treated as not recorded and the request as denied.
 */
export interface AsyncHistoryStore {
  record(request: RecordRequest<AsyncDecideFn>): Promise<RecordResult>;
}

// ---------------------------------------------------------------- partition keys

const quote = (s: string) => JSON.stringify(s);

/**
 * JSON text with every character outside printable ASCII escaped. Still the
 * same JSON document: `JSON.stringify` puts such characters only inside
 * strings, and has already escaped control characters and lone surrogates.
 */
export function asciiJson(json: string): string {
  return /[\u007f-\uffff]/.test(json) ? json.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) : json;
}

/**
 * Canonical text of a value: two values have the same text exactly when the
 * engine's `equals` holds for them (sets ignore order and duplicates, records
 * ignore field order). The text is JSON.
 */
export function canonical(v: Value): string {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') return quote(v);
  if (typeof v !== 'object' || v === null) throw new DogwoodError('not a value');
  switch (v.k) {
    case 'long': return `{"long":"${bigText(v.v)}"}`;
    case 'decimal': return `{"decimal":"${bigText(v.v)}"}`;
    case 'datetime': return `{"datetime":"${bigText(v.v)}"}`;
    case 'duration': return `{"duration":"${bigText(v.v)}"}`;
    case 'entity': return `{"entity":[${quote(text(v.type))},${quote(text(v.id))}]}`;
    case 'ip': return `{"ip":[${int(v.bits)},"${bigText(v.v)}",${int(v.prefix)}]}`;
    case 'set': return `{"set":[${[...new Set(v.items.map(canonical))].sort().join(',')}]}`;
    case 'record': {
      const fields = [...v.fields].map(([k, x]) => [text(k), canonical(x)] as const);
      fields.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return `{"record":{${fields.map(([k, x]) => `${quote(k)}:${x}`).join(',')}}}`;
    }
    default: throw new DogwoodError('not a value');
  }
}
function bigText(v: unknown): string {
  if (typeof v !== 'bigint') throw new DogwoodError('not a value');
  return v.toString();
}
function text(v: unknown): string {
  if (typeof v !== 'string') throw new DogwoodError('not a value');
  return v;
}
function int(v: unknown): string {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new DogwoodError('not a value');
  return String(v);
}

/**
 * The canonical partition key for the values of the partition pins, in pin
 * order. Every component must be present: an event with a missing pinned
 * field has no key (and the engine refuses it before asking for one).
 *
 * The key is printable ASCII (JSON with everything else escaped), so a store
 * can keep it as text and hash it without caring about encodings.
 */
export function partitionKey(values: readonly (Value | undefined)[]): string {
  return asciiJson(`[${values.map((v) => {
    if (v === undefined) throw new DogwoodError('a pinned field is missing, so the event has no partition key');
    return canonical(v);
  }).join(',')}]`);
}

// ---------------------------------------------------------------- the in-memory store

function cloneValue(v: Value): Value {
  if (typeof v !== 'object' || v === null) return v;
  if (v.k === 'set') return { k: 'set', items: v.items.map(cloneValue) };
  if (v.k === 'record') return { k: 'record', fields: cloneFields(v.fields) };
  return { ...v }; // every other kind is flat
}
function cloneFields(fields: Map<string, Value>): Map<string, Value> {
  const out = new Map<string, Value>();
  for (const [k, v] of fields) out.set(k, cloneValue(v));
  return out;
}
/**
 * A deep copy of an event that shares nothing mutable with it, so that what
 * a store holds cannot be changed from outside. Equal to `structuredClone`
 * on anything shaped like an `Event` (and about ten times cheaper); anything
 * else falls back to `structuredClone`.
 */
export function cloneEvent(ev: Event): Event {
  try {
    const out: Event = { ...ev, logged: cloneFields(ev.logged), context: cloneFields(ev.context), entities: new Map() };
    if (ev.principal) out.principal = { ...ev.principal };
    if (ev.resource) out.resource = { ...ev.resource };
    for (const [id, e] of ev.entities) {
      const data = { ...e, attrs: cloneFields(e.attrs), parents: e.parents.map((p) => ({ ...p })) };
      if (e.tags) data.tags = cloneFields(e.tags);
      out.entities.set(id, data);
    }
    return out;
  } catch {
    return structuredClone(ev);
  }
}

/** A FIFO of one key's events: `events[head..]` are live. */
interface KeyLog { events: Event[]; head: number }

/** Drop a dead prefix once it is at least this long and at least half the array, so compaction is amortized O(1) per dropped entry. */
const COMPACT_AT = 64;

/**
 * The default store: everything in this process's memory, nothing shared,
 * nothing persisted.
 *
 * - Events are indexed by partition key; a decision reads only its key's log.
 * - `monotonicTime` is global, as in the reference's live authorizer: one
 *   store is one ordered history, so an event may not be earlier than the
 *   last event recorded under any key.
 * - `max_horizon` eviction is global and costs O(evicted): because time is
 *   monotonic, the oldest event overall is the head of a queue, and it is
 *   also the head of its own key's log. (With `monotonicTime` off nothing is
 *   evicted, as before.)
 * - `historyLimit` counts events over all keys, after eviction. When it is
 *   reached the event is refused; nothing is forgotten to make room.
 */
export class MemoryStore implements HistoryStore {
  private logs = new Map<string, KeyLog>();
  /** The key of every live event, in arrival order. */
  private order: string[] = [];
  private orderHead = 0;
  private count = 0;
  private last: number | undefined;

  /** Events currently held, over all keys. */
  get size(): number { return this.count; }
  /** Partition keys that currently hold at least one event. */
  get keyCount(): number { return this.logs.size; }
  /** Timestamp of the most recently recorded event. */
  get lastTimestamp(): number | undefined { return this.last; }

  /** The live events of one key, oldest first (a copy). */
  events(key: string): Event[] {
    const log = this.logs.get(key);
    return log ? log.events.slice(log.head) : [];
  }

  record(request: RecordRequest): RecordResult {
    const { key, event: ev, decide, retention } = request;
    if (retention.monotonicTime && this.last !== undefined && ev.ts < this.last) return { recorded: false, reason: 'timestamp went backwards', nonconforming: true };
    // No policy the schema accepts can look further back than max_horizon.
    if (retention.maxHorizon && retention.monotonicTime) this.evict(ev.ts - retention.maxHorizon);
    if (this.count >= retention.historyLimit) return { recorded: false, reason: 'history is full' };

    const stored = cloneEvent(ev);
    let log = this.logs.get(key);
    if (!log) this.logs.set(key, (log = { events: [], head: 0 }));
    log.events.push(stored);
    this.order.push(key);
    this.count++;
    this.last = ev.ts;
    if (!decide) return { recorded: true };
    return { recorded: true, decision: decide({ events: log.events, start: log.head }, ev) };
  }

  /** Drop the oldest events while they are older than `cutoff`. Stops at the first that is not. */
  private evict(cutoff: number): void {
    while (this.orderHead < this.order.length) {
      const key = this.order[this.orderHead]!;
      const log = this.logs.get(key)!;
      if (log.events[log.head]!.ts >= cutoff) break;
      // Release the reference now; the slot itself goes at the next compaction.
      log.events[log.head] = undefined as unknown as Event;
      log.head++;
      this.orderHead++;
      this.count--;
      if (log.head === log.events.length) this.logs.delete(key);
      else if (log.head >= COMPACT_AT && log.head * 2 >= log.events.length) { log.events.splice(0, log.head); log.head = 0; }
    }
    if (this.orderHead >= COMPACT_AT && this.orderHead * 2 >= this.order.length) { this.order.splice(0, this.orderHead); this.orderHead = 0; }
  }
}
