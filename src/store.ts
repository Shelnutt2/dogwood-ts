/**
 * History stores: where recorded events live, and how a decision gets the
 * window of history it is allowed to see.
 *
 * History is partitioned by key (the values of the pins shared by every event
 * kind; one global key when there are none). A decision sees its own key's
 * events and nothing else, so a store indexes by key and a decision never
 * touches another key's events. Everything a store keeps about time, limits
 * and gaps is kept per key as well: what happens on one key cannot refuse,
 * evict or deny anything on another.
 *
 * A store owns the whole "record, then decide" step so that it can make it
 * atomic: the in-memory store by being synchronous, the Postgres store by
 * running it in one transaction under a per-key lock. See docs/stores.md.
 */
import type { Decision } from './engine.ts';
import type { HistoryIndex, HistoryIndexer } from './history-index.ts';
import { DogwoodError } from './lexer.ts';
import { own } from './own.ts';
import { arrayBytes, asUnreadable, COST, detach, isStored, mapBytes, storedEntity, storedEvent, stringBytes, UnreadableValue } from './snapshot.ts';
import type { EntityData, Event } from './trace.ts';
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
  /**
   * The index the store keeps over exactly these live events, when the
   * request came with an `indexer`. Without it the decision rescans.
   */
  readonly index?: HistoryIndex;
  /**
   * `sizes[i]` is the size of `events[i]` (`estimateBytes`), when the store
   * keeps them. An engine that has to hold on to the window counts it by
   * these; without them it measures the events again.
   */
  readonly sizes?: readonly number[];
}

/**
 * A known hole in one key's history: a history-only event of that key was
 * refused, so a fact that policies may depend on is missing. While a key has
 * an open gap, an engine with `onHistoryGap: 'deny'` (the default) denies
 * every decision on it. See docs/stores.md, "History gaps".
 */
export interface HistoryGap {
  /** The partition key (`partitionKey`, `Engine.keyOf`). */
  key: string;
  /** Why the most recent refused event was refused. */
  cause: string;
  /**
   * A timestamp, in seconds, no earlier than the most recent lost event. The
   * Postgres store takes it from the database clock when it writes the gap.
   * The in-memory store has only the timestamps events carry: it takes the
   * lost event's own when that is credible (an integer, not behind the key's
   * clock and not more than `max_horizon` ahead of it), and otherwise leaves
   * the gap undated (`at` absent) until the next event is recorded on the
   * key, or `prune(now)`, says what time it is. It is then dated there, or at
   * the latest time a lost event claimed if that is later, but at most
   * `max_horizon` later. An idle key's clock says nothing about when the
   * event was lost, so it is never used for this; and because a date is never
   * more than `max_horizon` ahead of the key's clock, the writer of one lost
   * event cannot choose how long its gap lasts.
   */
  at?: number;
  /**
   * The first timestamp at which the gap no longer matters: `at` plus
   * `max_horizon` plus one, when the event schema declares a `max_horizon`.
   * The gap clears by itself when the key's clock gets there. Absent: only
   * `acknowledgeGap` clears it.
   */
  clearsAt?: number;
  /** History events refused on the key since the gap opened. */
  count: number;
  /**
   * Set on the one store-wide gap, whose `key` is `STORE_WIDE`: a history
   * event was lost and the store had no room to say on which key. It denies
   * every key the store did not already hold when it opened.
   */
  storeWide?: true;
}
/** The `key` of the store-wide gap. No partition key is spelled like this. */
export const STORE_WIDE = '*';
/**
 * Which gaps `acknowledgeGaps` clears: those that meet every condition given.
 * Without a filter at all: every one, the store-wide gap included.
 */
export type GapFilter = GapsByCause & Partial<GapsSeen> | GapsSeen & Partial<GapsByCause>;
/** Only gaps whose `cause` (the reason the latest event was refused) begins with this text. */
export interface GapsByCause { cause: string }
/**
 * Only these gaps, as `gaps()` listed them, and only those that are still
 * what was listed: one that another event has been lost on since stays, whole.
 */
export interface GapsSeen { seen: readonly HistoryGap[] }
/** What identifies a gap as the one somebody looked at. */
export interface SeenGap {
  key: string;
  cause: string;
  count: number;
  at: number | undefined;
  /** One of the Postgres engine's `pendingGaps()`: those say why they could not be written (`error`). */
  pending: boolean;
}
/** The parts of a gap a caller says they saw, each read once. Throws if it is not a gap as `gaps()` lists them. */
export function seenGap(gap: unknown): SeenGap {
  const g = typeof gap === 'object' && gap !== null ? (gap as Partial<HistoryGap> & { error?: unknown }) : {};
  const key = own(g, 'key'), cause = own(g, 'cause'), count = own(g, 'count'), at = own(g, 'at');
  if (typeof key !== 'string' || typeof cause !== 'string' || typeof count !== 'number' || (at !== undefined && typeof at !== 'number')) throw new DogwoodError('the gap seen is not a gap as `gaps()` lists them');
  return { key, cause, count, at, pending: typeof own(g, 'error') === 'string' };
}
/**
 * Is the gap as it stands the one that was seen? Every loss adds one to the
 * count, so a gap with another count has one the viewer has not seen. A gap
 * that had no date when it was seen may have been given one since; that is
 * not a loss.
 */
export function sameGap(now: { cause: string; count: number; at?: number | undefined }, seen: SeenGap): boolean {
  return now.count === seen.count && now.cause === seen.cause && (seen.at === undefined || own(now, 'at') === seen.at);
}
/** What a filter asks for. */
export interface GapQuery {
  cause: string | undefined;
  seen: SeenGap[] | undefined;
  /** Does it name this gap, as it stands now? `pending`: one the Postgres store has not written yet. */
  names: (key: string, gap: { cause: string; count: number; at?: number | undefined }, pending?: boolean) => boolean;
}
/**
 * Read a filter. One that names nothing (a misspelt field, a `cause` that
 * turned out undefined or empty) is an error: it must not clear every gap.
 */
export function gapQuery(filter: GapFilter | undefined): GapQuery {
  if (filter === undefined) return { cause: undefined, seen: undefined, names: () => true };
  const given: { cause?: unknown; seen?: unknown } = typeof filter === 'object' && filter !== null ? filter : {};
  const cause = own(given, 'cause'), listed = own(given, 'seen');
  if ((cause === undefined && listed === undefined) || (cause !== undefined && (typeof cause !== 'string' || cause === '')) || (listed !== undefined && !Array.isArray(listed))) {
    throw new DogwoodError('acknowledgeGaps: a filter is an object with a string `cause` that is not empty, a list `seen` of gaps, or both; pass no filter to clear every gap');
  }
  const seen = listed?.map((gap: unknown) => seenGap(gap));
  // A key can be listed twice: a gap in the store, and one the engine holds or has pending.
  const byKey = new Map<string, SeenGap[]>();
  for (const g of seen ?? []) {
    const same = byKey.get(g.key);
    if (same) same.push(g);
    else byKey.set(g.key, [g]);
  }
  return {
    cause, seen,
    names: (key, gap, pending = false) => (cause === undefined || gap.cause.startsWith(cause)) && (seen === undefined || (byKey.get(key)?.some((g) => g.pending === pending && sameGap(gap, g)) ?? false)),
  };
}

/**
 * The decision step: the verdict for `event`, which is the last event of
 * `window`. Supplied by the engine; does not throw (the engine turns an
 * evaluation error into a deny before it gets here). `gap` is the key's open
 * gap, if the store tracks gaps and the key has one.
 *
 * Under `Engine.processAsync` the verdict may have to wait for an
 * asynchronous information provider. A synchronous store cannot wait, so
 * what this returns then is a deny saying so, and the engine reaches the
 * verdict after `record` has returned, over its own copy of the window. A
 * store must therefore not keep or act on the `Decision` it gets here.
 */
export type DecideFn = (window: HistoryWindow, event: Event, gap?: HistoryGap) => Decision;
/**
 * As `DecideFn`, for stores that hold a key while the decision waits for
 * information providers: the promise settles with the final verdict.
 */
export type AsyncDecideFn = (window: HistoryWindow, event: Event, gap?: HistoryGap) => Decision | Promise<Decision>;

/** Default for `Options.historyLimit`: events kept per partition key. */
export const DEFAULT_HISTORY_LIMIT = 100_000;
/** Default for `Options.maxEventBytes`: 4 MiB. */
export const DEFAULT_MAX_EVENT_BYTES = 4 * 1024 * 1024;
/** Default for `Options.maxWindowBytes`: 64 MiB. */
export const DEFAULT_MAX_WINDOW_BYTES = 64 * 1024 * 1024;
/** Default for `Options.maxPendingBytes`: 256 MiB. */
export const DEFAULT_MAX_PENDING_BYTES = 256 * 1024 * 1024;
/** Default for `MemoryStoreOptions.maxBytes`: 512 MiB. */
export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
/** Default for `MemoryStoreOptions.maxEvents`. */
export const DEFAULT_MAX_EVENTS = 1_000_000;
/** Longest reason a gap keeps, in characters: the rest is cut. */
export const MAX_GAP_CAUSE_LENGTH = 200;
/**
 * A gap's cause as a gap keeps it: at most `MAX_GAP_CAUSE_LENGTH` characters
 * (and `...` when it was cut), in storage of its own. What is cut from a
 * longer text is otherwise a view of that text, which then lives, whole and
 * uncounted, for as long as the gap.
 */
export function gapCause(cause: unknown): string {
  if (typeof cause !== 'string') return 'a history event was refused';
  return detach(cause.length > MAX_GAP_CAUSE_LENGTH ? `${cause.slice(0, MAX_GAP_CAUSE_LENGTH)}...` : cause);
}

/** How much history is kept. Derived by the engine from its options and event schema. */
export interface Retention {
  /**
   * Seconds, from `max_horizon` in the event schema. Events older than this,
   * counted back from the event being recorded on the same key, are dropped
   * and are never visible to a decision. Absent: nothing is ever dropped.
   */
  maxHorizon?: number;
  /** Most events kept for one partition key. When the key is full, the store refuses the event; it never forgets one to make room. */
  historyLimit: number;
  /** Refuse an event whose timestamp is earlier than the last one recorded on the same key. */
  monotonicTime: boolean;
  /** Largest event a store takes, by its size (`estimateBytes`: the heap the event holds). Default `DEFAULT_MAX_EVENT_BYTES`. */
  maxEventBytes?: number;
  /** Most bytes of events kept for one partition key, by the same measure, which is also the most a decision loads. Default `DEFAULT_MAX_WINDOW_BYTES`. */
  maxWindowBytes?: number;
}

export interface RecordRequest<D = DecideFn> {
  /** Canonical partition key of `event` (`partitionKey`). */
  key: string;
  /** An event that already passed the engine's conformance check. */
  event: Event;
  /** Null for history-only event kinds. */
  decide: D | null;
  retention: Retention;
  /** The event's size (`estimateBytes`), when the caller measured it (the engine does, as it copies the event). */
  bytes?: number;
  /**
   * `event` is the store's to keep: nothing else holds a reference to it or
   * to anything inside it. The engine sets this (its event is a private
   * snapshot); without it a store must copy the event before keeping it.
   */
  owned?: boolean;
  /**
   * Makes the index the engine evaluates temporal conditions from. A store
   * that keeps one creates it once per key (`indexer.create()`), calls
   * `append` with every event it appends to the key and `evict` with every
   * event it drops from the key's old end, in order, and hands it to `decide`
   * as `window.index`. A store may ignore this; decisions then rescan the
   * window, with the same verdicts.
   */
  indexer?: HistoryIndexer;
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
      /**
       * The store as a whole is full (not this key): nothing more is recorded
       * on any key until something is pruned, expires or is acknowledged. The
       * engine passes it on as `Outcome.storeFull`.
       */
      storeFull?: true;
    };

/** What `prune` removed, and what it left of the gaps. */
export interface PruneResult {
  /** Events deleted. */
  events: number;
  /** Key rows deleted. */
  keys: number;
  /** Gaps still open afterwards, the store-wide one included. Absent when the store does not say. */
  gaps?: number;
  /**
   * Of those, the keys that hold a gap and no event: what refused history
   * events on keys that record nothing else leave behind. They count against
   * the store's limits until the gap clears or is acknowledged.
   */
  gapOnlyKeys?: number;
}

/**
 * A synchronous store. `record` must be atomic: either the event is in
 * history and `decide` (if any) ran over a window that ends with it, or
 * nothing changed and the result says why. Throwing counts as a refusal; the
 * store must then be unchanged.
 *
 * The optional methods are how a store takes part in gap tracking
 * (`onHistoryGap`). A store that has `openGap` has all four, and hands
 * `decide` the gap of the key it is deciding on. For a store without
 * `openGap` the engine keeps the gaps itself, in memory (held-gaps.ts): they
 * deny on that engine only and do not outlive it, so a store that is shared
 * between engines, or that outlives a process, should track its own.
 */
export interface HistoryStore {
  record(request: RecordRequest): RecordResult;
  /** Open a gap on `key`, or add to the one it has. `at` is the refused event's timestamp, when it had a usable one. */
  openGap?(key: string, cause: string, at: number | undefined, retention: Retention): HistoryGap;
  /** Clear the key's gap. Returns what was cleared, or null when it had none. */
  acknowledgeGap?(key: string): HistoryGap | null;
  /** Clear every gap `filter` names (all of them, without one). Returns how many were cleared. */
  acknowledgeGaps?(filter?: GapFilter): number;
  /** Every open gap. */
  gaps?(): HistoryGap[];
  /** The open gap of one key, or null. */
  gap?(key: string): HistoryGap | null;
  /**
   * Drop what `max_horizon` has expired as of `now` (seconds, in the epoch
   * of event timestamps) on keys that are not being written to.
   */
  prune?(now: number, retention: Retention, options?: { dropEmptyKeys?: boolean }): PruneResult;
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
 * Most characters in a partition key's text. The text is what gaps are kept
 * under (in a store, in an engine, pending a database), so its length is
 * what one refused event can cost: this bounds it. A character outside
 * printable ASCII takes six (`\uXXXX`).
 */
export const MAX_KEY_LENGTH = 4096;
const KEY_TOO_LONG = `the partition key is longer than ${MAX_KEY_LENGTH} characters`;
/** `key`, if it is no longer than a partition key may be. For whatever keeps something under a key it was handed. */
export function checkedKeyLength(key: string): string {
  if (typeof key !== 'string' || key.length > MAX_KEY_LENGTH) throw new DogwoodError(KEY_TOO_LONG);
  return key;
}

/**
 * The canonical partition key for the values of the partition pins, in pin
 * order. Every component must be present: an event with a missing pinned
 * field has no key (and the engine refuses it before asking for one).
 *
 * The key is printable ASCII (JSON with everything else escaped), so a store
 * can keep it as text and hash it without caring about encodings.
 *
 * It is at most `MAX_KEY_LENGTH` characters: values that would make a longer
 * one have no key, and the engine refuses their event, request or not. So no
 * decision is ever made on such a key, and nothing has to remember what was
 * lost on one.
 */
export function partitionKey(values: readonly (Value | undefined)[]): string {
  // The common pins are a string or an entity: those are measured before anything is built from them.
  let least = 2;
  for (const v of values) {
    if (v === undefined) throw new DogwoodError('a pinned field is missing, so the event has no partition key');
    if (typeof v === 'string') least += v.length;
    else if (typeof v === 'object' && v !== null && v.k === 'entity' && typeof v.type === 'string' && typeof v.id === 'string') least += v.type.length + v.id.length;
    if (least > MAX_KEY_LENGTH) throw new DogwoodError(KEY_TOO_LONG);
  }
  const json = `[${values.map((v) => canonical(v!)).join(',')}]`;
  // Escaping only lengthens it.
  if (json.length > MAX_KEY_LENGTH) throw new DogwoodError(KEY_TOO_LONG);
  return checkedKeyLength(asciiJson(json));
}

// ---------------------------------------------------------------- the in-memory store

function cloneValue(v: Value): Value {
  if (typeof v === 'string') return detach(v);
  if (typeof v !== 'object' || v === null) return v;
  const unreadable = asUnreadable(v);
  if (unreadable) return new UnreadableValue(unreadable.type, detach(unreadable.text)) as unknown as Value;
  if (v.k === 'set') return { k: 'set', items: v.items.map(cloneValue) };
  if (v.k === 'record') return { k: 'record', fields: cloneFields(v.fields) };
  if (v.k === 'entity') return { k: 'entity', type: detach(v.type), id: detach(v.id) };
  return { ...v }; // every other kind is flat, and holds no string but its tag
}
function cloneFields(fields: Map<string, Value>): Map<string, Value> {
  const out = new Map<string, Value>();
  for (const [k, v] of fields) out.set(detach(k), cloneValue(v));
  return out;
}
const cloneUid = (u: { type: string; id: string }) => ({ type: detach(u.type), id: detach(u.id) });
/**
 * A deep copy of an event that shares nothing with it, not even the storage
 * of its strings, so that what a store holds cannot be changed from outside
 * and is no larger than `estimateBytes` says. Equal to `structuredClone` on
 * anything shaped like an `Event` (and several times cheaper); anything else
 * falls back to `structuredClone`.
 */
export function cloneEvent(ev: Event): Event {
  try {
    // The copy is the kind of object it copies (an engine's snapshot is a stored event, which inherits nothing), with the same own properties.
    const like = <T extends object>(o: T): T => (Object.getPrototypeOf(o) === null ? { __proto__: null, ...o } : { ...o });
    const entities = new Map<string, EntityData>();
    for (const [id, e] of ev.entities) {
      const tags = own(e, 'tags');
      const attrs = cloneFields(e.attrs), parents = e.parents.map(cloneUid), tagged = tags ? cloneFields(tags) : undefined;
      let data: EntityData;
      if (isStored(e)) data = storedEntity(attrs, parents, tagged);
      else {
        data = like(e);
        data.attrs = attrs;
        data.parents = parents;
        if (tagged) data.tags = tagged;
      }
      entities.set(detach(id), data);
    }
    const principal = own(ev, 'principal'), resource = own(ev, 'resource');
    const ns = detach(ev.ns), action = detach(ev.action), kind = detach(ev.kind), logged = cloneFields(ev.logged), context = cloneFields(ev.context);
    if (isStored(ev)) return storedEvent(ev.ts, ns, action, kind, logged, context, entities, principal ? cloneUid(principal) : undefined, resource ? cloneUid(resource) : undefined);
    const out = like(ev);
    out.ns = ns;
    out.action = action;
    out.kind = kind;
    if (principal) out.principal = cloneUid(principal);
    if (resource) out.resource = cloneUid(resource);
    out.logged = logged;
    out.context = context;
    out.entities = entities;
    return out;
  } catch {
    return structuredClone(ev);
  }
}

/**
 * The size of an event: an estimate, meant as an upper bound, of the bytes of
 * heap a stored copy of it holds (on V8 with 64-bit pointers; the model is in
 * `snapshot.ts`, and test/heap-accounting.test.ts measures it against the
 * heap). It is the measure `maxEventBytes` and `maxWindowBytes` use, in every
 * store. The engine counts exactly this as it copies an event; this function
 * is for callers that hand a store an event directly.
 */
export function estimateBytes(ev: Event): number {
  let bytes: number = COST.event + stringBytes(ev.ns.length) + stringBytes(ev.action.length) + stringBytes(ev.kind.length);
  const uid = (u: { type: string; id: string }): void => { bytes += COST.uid + stringBytes(u.type.length) + stringBytes(u.id.length); };
  const value = (v: Value): void => {
    if (typeof v === 'string') { bytes += stringBytes(v.length); return; }
    if (typeof v !== 'object' || v === null) return;
    const unreadable = asUnreadable(v);
    if (unreadable) { bytes += COST.unreadable + stringBytes(unreadable.text.length); return; }
    if (v.k === 'entity') bytes += COST.entityRef + stringBytes(v.type.length) + stringBytes(v.id.length);
    else if (v.k === 'set') { bytes += COST.set + arrayBytes(v.items.length); for (const x of v.items) value(x); }
    else if (v.k === 'record') { bytes += COST.record; fields(v.fields); }
    else if (v.k === 'ip') bytes += COST.ip;
    else bytes += COST.scalar;
  };
  const fields = (m: Map<string, Value>): void => {
    bytes += mapBytes(m.size);
    for (const [k, v] of m) { bytes += stringBytes(k.length); value(v); }
  };
  const principal = own(ev, 'principal'), resource = own(ev, 'resource');
  if (principal) uid(principal);
  if (resource) uid(resource);
  fields(ev.logged);
  fields(ev.context);
  bytes += mapBytes(ev.entities.size);
  for (const [id, e] of ev.entities) {
    bytes += stringBytes(id.length) + COST.entity + arrayBytes(e.parents.length);
    for (const p of e.parents) uid(p);
    fields(e.attrs);
    const tags = own(e, 'tags');
    if (tags) fields(tags);
  }
  return bytes;
}

/** A gap as a store keeps it. `bytes` is what it was charged against `maxBytes` for its reason. */
interface Gap {
  cause: string;
  at: number | undefined;
  clearsAt: number | undefined;
  /** While the gap has no date: the latest time one of its lost events claimed, or the date the gap had before. */
  claim: number | undefined;
  count: number;
  bytes: number;
}

/** One key: its live events (`events[head..]`), their sizes, its clock and its gap. */
interface KeyLog {
  events: Event[];
  /** `sizes[i]` is the size of `events[i]`. */
  sizes: number[];
  head: number;
  /** Size of the live events together: what `maxWindowBytes` compares. */
  bytes: number;
  /** Timestamp of the last event recorded on this key: its clock. Kept when the key's events have all expired. */
  last: number | undefined;
  /** Always present, `undefined` when the key has no open gap: never deleted, so never read off a prototype. */
  gap: Gap | undefined;
  /** Each over exactly the live events. */
  indexes: Kept[];
  /** What the indexes were last counted at, together. */
  indexBytes: number;
  /** Events ever appended to the key: the clock `Kept.used` is read on. */
  appended: number;
  /** The store's count of keys ever created when this one was: what a store-wide gap is compared with. */
  born: number;
  /** No index is built for the key before its append count reaches this: the last one built did not fit the store. */
  noIndexBefore: number;
}
/** An index kept beside a key's events, and when (by the key's append count) a request last asked for it. */
interface Kept { index: HistoryIndex; used: number }

/** Indexes kept per key: one per engine sharing the store, and seldom more than one. */
const MAX_INDEXES = 2;
/** An index nobody asked for during this many appends (or as many as the key holds, if more) is dropped. */
const IDLE_APPENDS = 64;

/** Drop a dead prefix once it is at least this long and at least half the array, so compaction is amortized O(1) per dropped entry. */
const COMPACT_AT = 64;

// What the store itself holds, in the measure of `estimateBytes` (heap bytes on V8), beside the events.
/**
 * For each event: its slot in the key's `events` and `sizes` arrays, at the
 * slack V8 grows an array with (half again, and 16 elements) and the dead
 * prefix the log keeps until it compacts (up to as many slots again).
 */
const SLOT_BYTES = 48;
/**
 * For each key: its log, the two arrays at their first size, its entry in the
 * store's `Map` at the table's largest, the record of a gap, and the list
 * that holds its index. The key's own text is `stringBytes` more.
 */
const KEY_BYTES = 520;
/** The reason a gap shows when the store had no room to keep the one it was given. */
const NO_ROOM_CAUSE = 'a history event was refused (the store had no room to keep the reason)';

/** What a key costs the store before it holds anything. */
const keyBytes = (key: string): number => KEY_BYTES + stringBytes(key.length);

export interface MemoryStoreOptions {
  /**
   * Most events held over all partition keys. When reached, every new event
   * is refused until events expire (`max_horizon`) or are pruned. Default
   * 1,000,000. The per-key limit is the engine's `historyLimit`. At the
   * default `maxBytes` that is reached first: an event costs more than a
   * kilobyte.
   */
  maxEvents?: number;
  /**
   * Most bytes held over all partition keys: the events, by their size
   * (`estimateBytes`, an upper estimate of the heap they hold), and what the
   * store keeps beside them (each key, each gap, each index an engine asked
   * for). Default 512 MiB, which with the engine fits a 1 GiB heap
   * (`node --max-old-space-size=1024`); see docs/stores.md for raising it.
   */
  maxBytes?: number;
}
export interface MemoryPruneOptions {
  /**
   * Also forget a key that has no events left and no open gap. That forgets
   * its clock, so an event stamped before `now` would then be accepted on it
   * with its expired history gone: turn this on only if no event older than
   * `now` can still arrive. Default false.
   */
  dropEmptyKeys?: boolean;
}

const limit = (n: unknown, fallback: number, what: string): number => {
  if (n === undefined) return fallback;
  if (typeof n !== 'number' || Number.isNaN(n) || n < 0 || (n !== Infinity && !Number.isSafeInteger(n))) throw new DogwoodError(`${what} must be a non-negative integer or Infinity`);
  return n;
};

/**
 * The default store: everything in this process's memory, nothing shared,
 * nothing persisted.
 *
 * - Events are indexed by partition key; a decision reads only its key's log.
 * - Time is per key. With `monotonicTime`, an event may not be earlier than
 *   the last event recorded on the same key; what other keys have recorded
 *   does not matter. (The reference's live authorizer keeps one clock for the
 *   whole instance. Here one key's clock cannot refuse another key's events.)
 * - `max_horizon` eviction is per key and costs O(evicted): recording an
 *   event drops that key's events that are older than the horizon, counted
 *   back from it. A key that is not written to keeps its last events until
 *   `prune(now)` is called. (With `monotonicTime` off nothing is evicted.)
 * - Limits are per key first: `historyLimit` events and `maxWindowBytes`
 *   bytes. A full key refuses its own events and nobody else's. The store as
 *   a whole is capped too (`maxEvents`, `maxBytes`), as the bound on the
 *   process's memory: `maxBytes` counts everything the store holds (events,
 *   keys, gaps, indexes) at an upper estimate of its heap. Nothing is ever
 *   forgotten to make room.
 * - Gaps are per key (`openGap`, `acknowledgeGap`, `gaps`), and are counted
 *   like everything else. When there is no room to open one on a key the
 *   store does not hold yet, the store opens its one store-wide gap instead
 *   (`STORE_WIDE`), which denies every key it did not hold at that moment.
 * - The index an engine asks for (`RecordRequest.indexer`) lives with the
 *   key's log: appended to and evicted from with it, gone when the key has no
 *   events left. An engine with other policies sharing the store gets its
 *   own, built from the log the first time it asks (docs/incremental.md).
 * - Nothing it hands out is what it holds: `events` returns copies.
 */
export class MemoryStore implements HistoryStore {
  private logs = new Map<string, KeyLog>();
  private count = 0;
  private bytes = 0;
  private nonEmpty = 0;
  private last: number | undefined;
  private maxEvents: number;
  private maxBytes: number;
  /** Keys ever created. */
  private created = 0;
  /** The store-wide gap, and the value of `created` when it opened: keys born since, and keys not held, are under it. */
  private wide?: Gap & { since: number };

  constructor(options: MemoryStoreOptions = {}) {
    const has = (k: keyof MemoryStoreOptions) => own(options, k);
    this.maxEvents = limit(has('maxEvents'), DEFAULT_MAX_EVENTS, 'maxEvents');
    this.maxBytes = limit(has('maxBytes'), DEFAULT_MAX_BYTES, 'maxBytes');
  }

  /** Events currently held, over all keys. */
  get size(): number { return this.count; }
  /** What `maxBytes` compares: the bytes of everything currently held (events, keys, gaps, indexes), over all keys. */
  get byteSize(): number { return this.bytes; }
  /** Partition keys that currently hold at least one event. */
  get keyCount(): number { return this.nonEmpty; }
  /** Partition keys the store holds anything for: events, a clock or a gap. */
  get keysHeld(): number { return this.logs.size; }
  /** Timestamp of the most recently recorded event, on any key. */
  get lastTimestamp(): number | undefined { return this.last; }
  /** The clock of one key: the timestamp of the last event recorded on it. */
  lastTimestampOf(key: string): number | undefined { return this.logs.get(key)?.last; }

  /**
   * The live events of one key, oldest first: copies, so that nothing done to
   * them changes history (or leaves an index describing what history no
   * longer says). Costs a copy of the key's window; it is for inspection.
   */
  events(key: string): Event[] {
    const log = this.logs.get(key);
    if (!log) return [];
    const out: Event[] = [];
    for (let i = log.head; i < log.events.length; i++) out.push(cloneEvent(log.events[i]!));
    return out;
  }

  private newLog(key: string): KeyLog {
    const log: KeyLog = { events: [], sizes: [], head: 0, bytes: 0, last: undefined, gap: undefined, indexes: [], indexBytes: 0, appended: 0, born: this.created++, noIndexBefore: 0 };
    this.logs.set(key, log);
    this.bytes += keyBytes(key);
    return log;
  }

  record(request: RecordRequest): RecordResult {
    const { key, event: ev, decide, retention } = request;
    // Read once: everything below uses this number, whatever `ev` is.
    const ts = ev.ts;
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return { recorded: false, reason: 'timestamp is not an integer', nonconforming: true };
    if (typeof key !== 'string' || key.length > MAX_KEY_LENGTH) return { recorded: false, reason: KEY_TOO_LONG };
    let log = this.logs.get(key);
    if (retention.monotonicTime && log?.last !== undefined && ts < log.last) return { recorded: false, reason: 'timestamp went backwards', nonconforming: true };
    // Optional fields are read as own properties: a request or a retention object that lacks one lacks it.
    const maxHorizon = own(retention, 'maxHorizon');
    const bytes = own(request, 'bytes') ?? estimateBytes(ev);
    const maxEventBytes = own(retention, 'maxEventBytes') ?? DEFAULT_MAX_EVENT_BYTES;
    if (!(bytes <= maxEventBytes)) return { recorded: false, reason: `the event is larger than maxEventBytes (about ${bytes} bytes; the limit is ${maxEventBytes})` };

    // What max_horizon has expired on this key, counted back from this event. Nothing is dropped yet:
    // a refused event changes nothing.
    const maxWindowBytes = own(retention, 'maxWindowBytes') ?? DEFAULT_MAX_WINDOW_BYTES;
    const cutoff = maxHorizon && retention.monotonicTime ? ts - maxHorizon : undefined;
    let expired = 0, expiredBytes = 0;
    if (log && cutoff !== undefined && Number.isSafeInteger(cutoff)) {
      for (let i = log.head; i < log.events.length && log.events[i]!.ts < cutoff; i++) { expired++; expiredBytes += log.sizes[i]!; }
    }
    const held = log ? log.events.length - log.head - expired : 0;
    const heldBytes = log ? log.bytes - expiredBytes : 0;
    if (held >= retention.historyLimit) return { recorded: false, reason: 'history is full' };
    if (!(heldBytes + bytes <= maxWindowBytes)) return { recorded: false, reason: `history is full: the key's events would take more than maxWindowBytes (${maxWindowBytes} bytes)` };
    if (this.count - expired >= this.maxEvents) return { recorded: false, reason: `the history store is full (maxEvents: ${this.maxEvents} events over all keys)`, storeFull: true };
    // Everything the store would then hold: what it holds, less what expires, and this event with its slot and (if new) its key.
    const cost = bytes + SLOT_BYTES + (log ? 0 : keyBytes(key));
    if (!(this.bytes - expiredBytes - expired * SLOT_BYTES + cost <= this.maxBytes)) return { recorded: false, reason: `the history store is full (maxBytes: ${this.maxBytes} bytes over all keys)`, storeFull: true };

    // Accepted. No policy the schema accepts can look further back than max_horizon.
    if (log && cutoff !== undefined) this.evict(log, cutoff);
    if (log) this.settleGap(log, ts, retention);

    const stored = own(request, 'owned') === true ? ev : cloneEvent(ev);
    // The timestamp that was checked is the one that is stored.
    if (stored.ts !== ts) stored.ts = ts;
    if (!log) log = this.newLog(key);
    if (log.events.length === log.head) {
      this.nonEmpty++;
      // Arrays of one element, not empty ones pushed to: a key with one event then holds two slots, not thirty-four.
      log.events = [stored];
      log.sizes = [bytes];
      log.head = 0;
    } else {
      log.events.push(stored);
      log.sizes.push(bytes);
    }
    log.bytes += bytes;
    log.last = ts;
    this.count++;
    this.bytes += bytes + SLOT_BYTES;
    this.last = ts;
    const index = this.indexed(log, stored, own(request, 'indexer'));
    if (!decide) return { recorded: true };
    const gap = log.gap ? view(key, log.gap) : this.wideOver(log);
    const window: HistoryWindow = index ? { events: log.events, start: log.head, sizes: log.sizes, index } : { events: log.events, start: log.head, sizes: log.sizes };
    return { recorded: true, decision: gap ? decide(window, stored, gap) : decide(window, stored) };
  }

  /** Count again what the key's indexes hold (each reports its own: `HistoryIndex.bytes`). */
  private recount(log: KeyLog): void {
    let now = 0;
    for (const k of log.indexes) now += indexBytes(k.index);
    this.bytes += now - log.indexBytes;
    log.indexBytes = now;
  }

  /**
   * Bring the log's indexes up to date with the event just appended, and
   * return the one this request asked for (built from the log if the key
   * does not have it yet).
   */
  private indexed(log: KeyLog, stored: Event, indexer: HistoryIndexer | undefined): HistoryIndex | undefined {
    const at = ++log.appended;
    let mine: Kept | undefined;
    for (const k of log.indexes) {
      k.index.append(stored);
      if (indexer && k.index.signature === indexer.signature) mine = k;
    }
    /** Built for this request and not kept: there was no room for it. */
    let unkept: HistoryIndex | undefined;
    if (indexer && !mine && at >= log.noIndexBefore) {
      const index = indexer.create();
      for (let i = log.head; i < log.events.length; i++) index.append(log.events[i]!);
      this.recount(log);
      if (this.bytes + indexBytes(index) <= this.maxBytes) {
        mine = { index, used: at };
        if (log.indexes.length) log.indexes.push(mine); else log.indexes = [mine];
      } else {
        // The decision uses it and the store lets it go; the key's next decisions rescan, and the store tries again later.
        unkept = index;
        log.noIndexBefore = at + IDLE_APPENDS;
      }
    }
    if (mine) mine.used = at;
    if (log.indexes.length > (mine ? 1 : 0)) {
      // Drop what no engine asks for any more (a policy set that was replaced); beyond a few, the ones asked for longest ago.
      const idle = Math.max(IDLE_APPENDS, log.events.length - log.head);
      const kept = log.indexes.filter((k) => k === mine || at - k.used <= idle);
      // `mine` was asked for just now, so it sorts first and stays.
      log.indexes = kept.length > MAX_INDEXES ? kept.sort((x, y) => y.used - x.used).slice(0, MAX_INDEXES) : kept;
    }
    this.recount(log);
    return mine?.index ?? unkept;
  }

  /** Drop one key's oldest events while they are older than `cutoff`. Stops at the first that is not. Returns how many went. */
  private evict(log: KeyLog, cutoff: number): number {
    // A cutoff that is not a number in range evicts nothing: `ts >= NaN` is never true, and would drop everything.
    if (!Number.isSafeInteger(cutoff)) return 0;
    const from = log.head;
    while (log.head < log.events.length && log.events[log.head]!.ts < cutoff) {
      for (const k of log.indexes) k.index.evict(log.events[log.head]!);
      // Release the reference now; the slot itself goes at the next compaction.
      log.events[log.head] = undefined as unknown as Event;
      const size = log.sizes[log.head]!;
      log.bytes -= size;
      this.bytes -= size + SLOT_BYTES;
      log.head++;
    }
    const dropped = log.head - from;
    if (dropped === 0) return 0;
    this.count -= dropped;
    if (log.head === log.events.length) {
      // The key stays, empty: its clock and its gap outlive its events.
      this.nonEmpty--;
      log.events = [];
      log.sizes = [];
      log.head = 0;
      log.bytes = 0;
      // An index over no events is rebuilt for nothing when the key is next written to.
      log.indexes = [];
    } else if (log.head >= COMPACT_AT && log.head * 2 >= log.events.length) {
      log.events.splice(0, log.head);
      log.sizes.splice(0, log.head);
      log.head = 0;
    }
    this.recount(log);
    return dropped;
  }

  /** Date a gap that has no time yet, and clear one the key's clock has passed. `ts` is the clock the key is about to have. */
  private settleGap(log: KeyLog, ts: number, retention: Retention): void {
    const gap = log.gap;
    if (!gap) return;
    if (gap.at === undefined) {
      gap.at = gapDate(ts, gap.claim, retention);
      gap.clearsAt = clearsAt(gap.at, retention);
      gap.claim = undefined;
    }
    // The same edge as eviction: an event at `at` is visible to a decision at `ts` while `at >= ts - max_horizon`.
    if (gap.clearsAt !== undefined && ts >= gap.clearsAt) this.closeGap(log);
  }
  private closeGap(log: KeyLog): void {
    if (log.gap) this.bytes -= log.gap.bytes;
    log.gap = undefined;
  }
  /**
   * An operator cleared the gap of `key`. A key that never recorded an event
   * held nothing else, so it goes too: what refused events on such keys took
   * from the store's limits comes back. (A gap that ages out leaves the key
   * and its clock, as expired events do: forgetting that is `dropEmptyKeys`.)
   */
  private acknowledged(key: string, log: KeyLog): void {
    this.closeGap(log);
    if (log.appended === 0) this.dropKey(key);
  }
  private dropKey(key: string): void {
    if (this.logs.delete(key)) this.bytes -= keyBytes(key);
  }

  /** The store-wide gap as it bears on `log` (or on a key the store does not hold), or undefined. */
  private wideOver(log: KeyLog | undefined): HistoryGap | undefined {
    const wide = this.wide;
    if (!wide || (log && log.born < wide.since)) return undefined;
    return { ...view(STORE_WIDE, wide), storeWide: true };
  }

  /**
   * Open a gap on `key`, or add to the one it has. The gap is dated at `at`,
   * the lost event's timestamp, when that is credible: an integer, not behind
   * the key's clock, and (under a `max_horizon`) not more than the horizon
   * ahead of it. Otherwise it has no date until something says what time it
   * is: the next event recorded on the key, or `prune(now)` (`settleGap`).
   * What the lost event claimed is then believed up to the same bound. A date
   * only ever moves later.
   *
   * Either way the gap lasts at least as long as the lost event could have
   * mattered, unless the next event on the key is stamped more than a whole
   * `max_horizon` before the lost one. And it is over, at the latest, two
   * horizons after the clock that dated it: the writer of a lost event cannot
   * choose how long its gap lasts. (A *recorded* event stamped far ahead
   * moves the key's clock there, and everything earlier is then refused on
   * the key; a lost one is not given that effect.) A key with no clock has
   * nothing to measure the timestamp against, so under a `max_horizon` its
   * gap starts undated. The store-wide gap never takes a date from an event.
   *
   * On a key the store holds, this always succeeds: room for the gap was
   * counted with the key. On a key it does not hold, the key is created, and
   * when `maxBytes` leaves no room for that, the store-wide gap is opened (or
   * added to) and returned instead.
   */
  openGap(key: string, cause: string, at: number | undefined, retention: Retention): HistoryGap {
    const reason = gapCause(cause);
    checkedKeyLength(key);
    let log = this.logs.get(key);
    const ts = typeof at === 'number' && Number.isSafeInteger(at) ? at : undefined;
    if (!log && !(this.bytes + keyBytes(key) <= this.maxBytes)) {
      const was = this.wide;
      // The store has no one clock to measure a lost event's timestamp against: this gap has no date until `prune(now)` gives it one.
      this.wide = { cause: was ? was.cause : NO_ROOM_CAUSE, at: undefined, clearsAt: undefined, claim: undefined, count: (was?.count ?? 0) + 1, bytes: 0, since: was ? was.since : this.created };
      return { ...view(STORE_WIDE, this.wide), storeWide: true };
    }
    if (!log) log = this.newLog(key);
    const was = log.gap;
    const maxHorizon = horizonOf(retention);
    // Credible: not behind the key's clock, and not further ahead of it than anything is remembered for. (Without a
    // horizon no gap clears by itself, and the date is only what is shown.) An undated gap stays undated: one of its
    // events had no credible time.
    const credible = ts !== undefined && (log.last === undefined ? !maxHorizon : ts >= log.last && (!maxHorizon || ts - log.last <= maxHorizon));
    const usable = credible ? ts : undefined;
    const when = was ? (was.at === undefined || usable === undefined ? undefined : Math.max(usable, was.at)) : usable;
    // Undated: remember the latest time it may have to be dated at (a time behind the key's clock can never be it).
    let claim: number | undefined;
    if (when === undefined) for (const t of [was?.at, was?.claim, ts]) if (t !== undefined && (claim === undefined || t > claim)) claim = t;
    // The reason is kept when there is room for it; the gap itself always is.
    const charged = this.bytes - (was?.bytes ?? 0) + stringBytes(reason.length) <= this.maxBytes ? stringBytes(reason.length) : 0;
    this.bytes += charged - (was?.bytes ?? 0);
    log.gap = { cause: charged ? reason : NO_ROOM_CAUSE, at: when, clearsAt: when === undefined ? undefined : clearsAt(when, retention), claim, count: (was?.count ?? 0) + 1, bytes: charged };
    return view(key, log.gap);
  }

  /** Clear the gap of `key` (`STORE_WIDE` for the store-wide one). Returns what was cleared, or null. */
  acknowledgeGap(key: string): HistoryGap | null {
    if (key === STORE_WIDE) {
      const wide = this.wide;
      if (!wide) return null;
      this.wide = undefined;
      return { ...view(STORE_WIDE, wide), storeWide: true };
    }
    const log = this.logs.get(key);
    if (!log?.gap) return null;
    const cleared = view(key, log.gap);
    this.acknowledged(key, log);
    return cleared;
  }

  /**
   * Clear every gap `filter` names: all of them, the store-wide one
   * included, without a filter. One pass over the keys. Returns how many
   * were cleared. The keys that held only a gap go with it, so a store that
   * refused events on very many keys is usable again after this.
   */
  acknowledgeGaps(filter?: GapFilter): number {
    const { names } = gapQuery(filter);
    let cleared = 0;
    for (const [key, log] of this.logs) {
      if (!log.gap || !names(key, log.gap)) continue;
      this.acknowledged(key, log);
      cleared++;
    }
    if (this.wide && names(STORE_WIDE, this.wide)) {
      this.wide = undefined;
      cleared++;
    }
    return cleared;
  }

  /** The open gap that bears on one key, or null: its own, or else the store-wide gap if the key is under it. */
  gap(key: string): HistoryGap | null {
    if (key === STORE_WIDE) return this.wideOver(undefined) ?? null;
    const log = this.logs.get(key);
    if (log?.gap) {
      if (log.gap.clearsAt !== undefined && log.last !== undefined && log.last >= log.gap.clearsAt) this.closeGap(log);
      else return view(key, log.gap);
    }
    return this.wideOver(log) ?? null;
  }

  /** Every open gap: one per key that has one, and the store-wide gap if it is open. */
  gaps(): HistoryGap[] {
    const out: HistoryGap[] = [];
    for (const [key, log] of this.logs) {
      if (!log.gap) continue;
      if (log.gap.clearsAt !== undefined && log.last !== undefined && log.last >= log.gap.clearsAt) this.closeGap(log);
      else out.push(view(key, log.gap));
    }
    const wide = this.wideOver(undefined);
    if (wide) out.push(wide);
    return out;
  }

  /**
   * Tell the store what time it is, in the unit and epoch of event
   * timestamps, so that keys nobody writes to can let go of what
   * `max_horizon` has expired. Every key's clock moves up to `now` (an event
   * stamped earlier is then refused), its expired events are dropped, a gap
   * without a date is dated (at `now`, unless a lost event claimed a later
   * time), and a gap `now` has passed is cleared, the store-wide one
   * included. With `dropEmptyKeys`, a key left with no event and no gap is
   * forgotten. Without a `max_horizon`, or with `monotonicTime` off, nothing
   * ever expires and this removes nothing.
   *
   * Always says what is left of the gaps (`gaps`, `gapOnlyKeys`): a count
   * that grows is refused history events piling up.
   */
  prune(now: number, retention: Retention, options: MemoryPruneOptions = {}): PruneResult {
    if (typeof now !== 'number' || !Number.isSafeInteger(now)) throw new DogwoodError('prune needs the current time as an integer number of seconds');
    let events = 0, keys = 0;
    const result = (): PruneResult => {
      let gaps = this.wide ? 1 : 0, gapOnlyKeys = 0;
      for (const log of this.logs.values()) {
        if (!log.gap) continue;
        gaps++;
        if (log.events.length === log.head) gapOnlyKeys++;
      }
      return { events, keys, gaps, gapOnlyKeys };
    };
    const maxHorizon = own(retention, 'maxHorizon');
    if (!maxHorizon || !retention.monotonicTime) return result();
    const drop = own(options, 'dropEmptyKeys') === true;
    for (const [key, log] of this.logs) {
      // Also a key that never recorded an event: once its gap has aged out, nothing old may be decided on it as if nothing had been lost.
      if (log.last === undefined || log.last < now) log.last = now;
      events += this.evict(log, log.last - maxHorizon);
      this.settleGap(log, log.last, retention);
      if (drop && log.events.length === log.head && !log.gap) {
        this.dropKey(key);
        keys++;
      }
    }
    const wide = this.wide;
    if (wide) {
      if (wide.at === undefined) {
        wide.at = now;
        wide.clearsAt = clearsAt(now, retention);
      }
      if (wide.clearsAt !== undefined && now >= wide.clearsAt) this.wide = undefined;
    }
    return result();
  }
}

/** What an index says it holds; nothing, if it does not say. */
function indexBytes(index: HistoryIndex): number {
  const n = own(index as { bytes?: unknown }, 'bytes');
  return typeof n === 'number' && n >= 0 ? n : 0;
}

/** The horizon past which nothing matters, when there is one and time only moves forward. */
function horizonOf(retention: Retention): number | undefined {
  const maxHorizon = own(retention, 'maxHorizon');
  return maxHorizon && retention.monotonicTime ? maxHorizon : undefined;
}
/**
 * The date of a gap that had none, given by the clock `ts`: no earlier than
 * that, and no earlier than its lost events claimed to be (`claim`, the
 * latest), which is believed up to one `max_horizon` past the clock.
 */
export function gapDate(ts: number, claim: number | undefined, retention: Retention): number {
  if (claim === undefined) return ts;
  const horizon = horizonOf(retention);
  return Math.max(ts, horizon === undefined ? claim : Math.min(claim, ts + horizon));
}
/** When a gap at `at` stops mattering, under `retention`. */
export function clearsAt(at: number, retention: Retention): number | undefined {
  const maxHorizon = horizonOf(retention);
  if (maxHorizon === undefined) return undefined;
  const t = at + maxHorizon + 1;
  return Number.isSafeInteger(t) ? t : undefined;
}
function view(key: string, gap: Gap): HistoryGap {
  const out: HistoryGap = { key, cause: gap.cause, count: gap.count };
  if (gap.at !== undefined) out.at = gap.at;
  if (gap.clearsAt !== undefined) out.clearsAt = gap.clearsAt;
  return out;
}
