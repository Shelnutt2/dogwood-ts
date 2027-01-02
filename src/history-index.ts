/**
 * Per-partition-key indexes over a history, for the incremental temporal
 * evaluator (incremental.ts; design in docs/incremental.md).
 *
 * An index is a function of (what is indexed, the key's live events): a store
 * keeps it beside the events, appends to it when it appends an event and
 * evicts from it when it drops the oldest event. Nothing here decides
 * anything: the evaluator reads candidate positions from a bucket and checks
 * every one against the event itself.
 *
 * A spec names the events of one signature (namespace, action, kind) that log
 * every one of its paths, and groups them by the values of its key paths.
 * Each group (a bucket) is the ascending list of those events' positions.
 * A position is absolute: the n-th event the index has seen is at n, for as
 * long as the index lives, so dropping old events never renumbers anything.
 */
import type { Event } from './trace.ts';
import type { Value } from './values.ts';

/** What a store keeps beside one key's events. Opaque to the store. */
export interface HistoryIndex {
  /** What is indexed. Two indexes with the same signature over the same events are the same index. */
  readonly signature: string;
  /** `event` was appended to the key's history, as its newest event. */
  append(event: Event): void;
  /** `event`, the key's oldest live event, was dropped. */
  evict(event: Event): void;
  /**
   * An upper estimate of the heap bytes the index holds, in the measure of
   * `estimateBytes`. A store counts it against its own limit. An index that
   * does not say is counted as nothing.
   */
  readonly bytes: number | undefined;
}
/** Makes the indexes one engine's policies need. Handed to a store with each record request. */
export interface HistoryIndexer {
  readonly signature: string;
  /** A new index over no events. */
  create(): HistoryIndex;
}

export interface IndexSpec {
  ns: string;
  action: string;
  kind: string;
  /** Logged paths whose values name the bucket, in this order. */
  keys: string[][];
  /** Further logged paths an event must have to be indexed at all. */
  present: string[][];
  /** A logged path whose `Long` values are summed along each bucket. */
  sum: string[] | undefined;
}

/** The text of a spec: what makes two specs the same. */
export const specText = (s: IndexSpec): string => JSON.stringify([s.ns, s.action, s.kind, s.keys, s.present, s.sum ?? null]);

/**
 * One group of a spec. `pos[head..]` are the live positions, ascending.
 * With a sum path, `cum[k]` is the total of that path's `Long` values over
 * every entry the bucket ever held up to and including `pos[k]`, and `base`
 * is that total just before `pos[head]`. Totals are exact: numbers while they
 * are safe integers, bigints from the first one that is not.
 */
export interface Bucket {
  pos: number[];
  head: number;
  cum: (number | bigint)[] | undefined;
  base: number | bigint;
}

const COMPACT_AT = 64;

// What the index holds, in heap bytes on V8 (the measure of `estimateBytes` in store.ts), each an upper figure.
/** An index over nothing: the object, its list of descents and its map of specs. */
const INDEX_BYTES = 400;
/** A spec's map of buckets, when the first event is filed under it, with its entry in the map of specs. */
const SPEC_BYTES = 240;
/** A bucket key: its entry in the spec's map at the table's largest, and its text at two bytes a character. */
const keyBytes = (key: string): number => 56 + 64 + 2 * key.length;
/** A bucket's object and its two arrays at their first size, when its second event arrives. */
const BUCKET_BYTES = 480;
/** One position in a bucket, at the slack an array grows with, and its running total. */
const POSTING_BYTES = 12, TOTAL_BYTES = 44;
/** One entry of the list of descents. */
const DESCENT_BYTES = 12;

/** The logged value at `path`, as the evaluator's `field` reads it. */
export function logged(ev: Event, path: readonly string[]): Value | undefined {
  let v = ev.logged.get(path[0]!);
  for (let k = 1; k < path.length; k++) v = typeof v === 'object' && v.k === 'record' ? v.fields.get(path[k]!) : undefined;
  return v;
}

/** Longest string (or entity id) a bucket key is made from. */
const MAX_KEY_TEXT = 256;
/**
 * Whether events are bucketed by this value. Sets, records and long strings
 * are not: making a key of one takes time that grows with it, and a lookup
 * must cost no more than the comparison it replaces. An event with such a
 * value at a key path is in no bucket of that spec, and a lookup for such a
 * value walks its window instead.
 */
export function keyable(v: Value): boolean {
  if (typeof v === 'string') return v.length <= MAX_KEY_TEXT;
  if (typeof v !== 'object') return true;
  if (v.k === 'entity') return v.id.length <= MAX_KEY_TEXT;
  return v.k !== 'set' && v.k !== 'record';
}
/**
 * The text of one keyable value in a bucket key. Two values have the same
 * text exactly when the evaluator's `equals` holds for them.
 */
function keyText(v: Value): string {
  if (typeof v === 'string') return `s${v}`;
  if (typeof v === 'boolean') return v ? 't' : 'f';
  switch (v.k) {
    case 'long': return `l${v.v}`;
    case 'entity': return `e${v.type.length}:${v.type}${v.id}`;
    case 'ip': return `i${v.bits}:${v.v}/${v.prefix}`;
    case 'set': case 'record': throw new Error('not a keyable value');
    default: return `x${v.k}:${v.v}`;
  }
}
/** The bucket key for a tuple of values (of a fixed length, so length prefixes make it unambiguous). */
export function bucketKey(values: readonly Value[]): string {
  if (values.length === 0) return '';
  if (values.length === 1) return keyText(values[0]!);
  let out = '';
  for (let k = 0; k < values.length; k++) {
    const t = keyText(values[k]!);
    out += k === values.length - 1 ? t : `${t.length}:${t}`;
  }
  return out;
}

const add = (a: number | bigint, b: bigint): number | bigint => {
  if (typeof a === 'number') {
    const n = a + Number(b);
    if (Number.isSafeInteger(n) && b >= -9007199254740991n && b <= 9007199254740991n) return n;
    return BigInt(a) + b;
  }
  return a + b;
};
/** `a - b`, exactly. */
export const difference = (a: number | bigint, b: number | bigint): bigint => BigInt(a) - BigInt(b);

/** The specs of one engine, and the indexes built from them. */
export class Indexer implements HistoryIndexer {
  readonly specs: IndexSpec[] = [];
  readonly signature: string;
  /** kind, then action, then namespace: the ids of the specs over that signature. */
  private bySignature = new Map<string, Map<string, Map<string, number[]>>>();

  constructor(specs: readonly IndexSpec[]) {
    const seen = new Map<string, number>();
    for (const s of specs) {
      const text = specText(s);
      if (seen.has(text)) continue;
      seen.set(text, this.specs.length);
      this.specs.push(s);
    }
    this.specs.forEach((s, id) => {
      let byAction = this.bySignature.get(s.kind);
      if (!byAction) this.bySignature.set(s.kind, (byAction = new Map()));
      let byNs = byAction.get(s.action);
      if (!byNs) byAction.set(s.action, (byNs = new Map()));
      const ids = byNs.get(s.ns);
      if (ids) ids.push(id); else byNs.set(s.ns, [id]);
    });
    this.signature = JSON.stringify(this.specs.map(specText));
  }

  specsFor(ev: Event): readonly number[] | undefined {
    return this.bySignature.get(ev.kind)?.get(ev.action)?.get(ev.ns);
  }
  create(): KeyIndex { return new KeyIndex(this); }
  /** An index over `events[start..]`, oldest first. */
  build(events: readonly Event[], start = 0): KeyIndex {
    const index = new KeyIndex(this);
    for (let i = start; i < events.length; i++) index.append(events[i]!);
    return index;
  }
}

/** One key's index. */
export class KeyIndex implements HistoryIndex {
  readonly indexer: Indexer;
  readonly signature: string;
  /** Position of the oldest live event. */
  first = 0;
  /** Position the next event gets. */
  next = 0;
  /** Positions of the live events that are earlier than the event before them, ascending. Empty when timestamps are in order. */
  private descents: number[] = [];
  /** Set when the index could not be kept up (with the reason). A broken index is never read. */
  broken: string | undefined;
  private lastTs = -Infinity;
  /** By spec id; a spec has a map only once an event is filed under it, so a key costs nothing for the specs it never meets. */
  private buckets = new Map<number, Map<string, Bucket | number>>();
  /** What the index holds, as an upper estimate of heap bytes: added to and taken from as the structure grows and shrinks. */
  bytes = INDEX_BYTES;

  constructor(indexer: Indexer) {
    this.indexer = indexer;
    this.signature = indexer.signature;
  }

  /** Live events. */
  get size(): number { return this.next - this.first; }

  /**
   * Whether no event at positions `from + 1` to `to` is earlier than the
   * event before it: the timestamps of `from..to` never go backwards. Window
   * bounds are only binary-searched when so.
   */
  sortedBetween(from: number, to: number): boolean {
    const d = this.descents;
    let lo = 0, hi = d.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (d[mid]! <= from) lo = mid + 1; else hi = mid;
    }
    return lo === d.length || d[lo]! > to;
  }

  /** The bucket key of `ev` under a spec, or undefined when the event does not log every path. */
  private keyOf(spec: IndexSpec, ev: Event): string | undefined {
    for (const p of spec.present) if (logged(ev, p) === undefined) return undefined;
    if (spec.sum && logged(ev, spec.sum) === undefined) return undefined;
    if (spec.keys.length === 0) return '';
    const values: Value[] = [];
    for (const p of spec.keys) {
      const v = logged(ev, p);
      if (v === undefined || !keyable(v)) return undefined;
      values.push(v);
    }
    return bucketKey(values);
  }

  append(ev: Event): void {
    const at = this.next++;
    if (this.broken !== undefined) return;
    if (ev.ts < this.lastTs && at > this.first) { this.descents.push(at); this.bytes += DESCENT_BYTES; }
    this.lastTs = ev.ts;
    const ids = this.indexer.specsFor(ev);
    if (!ids) return;
    try {
      for (const id of ids) {
        const spec = this.indexer.specs[id]!;
        const key = this.keyOf(spec, ev);
        if (key === undefined) continue;
        let map = this.buckets.get(id);
        if (!map) { this.buckets.set(id, (map = new Map())); this.bytes += SPEC_BYTES; }
        const had = map.get(key);
        if (spec.sum) {
          const v = logged(ev, spec.sum)!;
          const amount = typeof v === 'object' && v.k === 'long' ? v.v : 0n;
          let b = had as Bucket | undefined;
          if (!b) { map.set(key, (b = { pos: [], head: 0, cum: [], base: 0 })); this.bytes += keyBytes(key) + BUCKET_BYTES; }
          const before = b.cum!.length ? b.cum![b.cum!.length - 1]! : b.base;
          b.pos.push(at);
          b.cum!.push(add(before, amount));
          this.bytes += POSTING_BYTES + TOTAL_BYTES;
        } else if (had === undefined) { map.set(key, at); this.bytes += keyBytes(key); } // one entry: no array yet
        else if (typeof had === 'number') { map.set(key, { pos: [had, at], head: 0, base: 0, cum: undefined }); this.bytes += BUCKET_BYTES; }
        else { had.pos.push(at); this.bytes += POSTING_BYTES; }
      }
    } catch (e) {
      this.broken = `an event could not be indexed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  evict(ev: Event): void {
    const at = this.first++;
    if (this.broken !== undefined) return;
    if (at >= this.next) { this.broken = 'more events were dropped than were appended'; return; }
    // A step down from the dropped event to the next no longer counts: the pair is gone.
    while (this.descents.length && this.descents[0]! <= this.first) { this.descents.shift(); this.bytes -= DESCENT_BYTES; }
    const ids = this.indexer.specsFor(ev);
    if (!ids) return;
    try {
      for (const id of ids) {
        const spec = this.indexer.specs[id]!;
        const key = this.keyOf(spec, ev);
        if (key === undefined) continue;
        const map = this.buckets.get(id);
        const b = map?.get(key);
        if (!map) { this.broken = 'the index does not hold the event being dropped'; return; }
        // The oldest live event is the oldest entry of each of its buckets, or the index is not of this history.
        if (typeof b === 'number') {
          if (b !== at) { this.broken = 'the index does not hold the event being dropped'; return; }
          map.delete(key);
          this.bytes -= keyBytes(key);
          continue;
        }
        if (!b || b.pos[b.head] !== at) { this.broken = 'the index does not hold the event being dropped'; return; }
        if (b.cum) b.base = b.cum[b.head]!;
        b.head++;
        // A bucket is counted at its key, its object, and each position its array physically holds (but for the two a bucket without totals starts with).
        const each = b.cum ? POSTING_BYTES + TOTAL_BYTES : POSTING_BYTES;
        if (b.head === b.pos.length) {
          map.delete(key);
          this.bytes -= keyBytes(key) + BUCKET_BYTES + (b.cum ? b.pos.length : b.pos.length - 2) * each;
        } else if (b.head >= COMPACT_AT && b.head * 2 >= b.pos.length) {
          b.pos.splice(0, b.head);
          b.cum?.splice(0, b.head);
          this.bytes -= b.head * each;
          b.head = 0;
        }
      }
    } catch (e) {
      this.broken = `an event could not be dropped from the index: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /** The bucket of a spec under a key: a bucket, its single position, or undefined when it is empty. */
  bucket(spec: number, key: string): Bucket | number | undefined {
    return this.buckets.get(spec)?.get(key);
  }

  /** Buckets and postings held, for measurement. */
  stats(): { buckets: number; postings: number } {
    let buckets = 0, postings = 0;
    for (const map of this.buckets.values()) {
      buckets += map.size;
      for (const b of map.values()) postings += typeof b === 'number' ? 1 : b.pos.length - b.head;
    }
    return { buckets, postings };
  }
}

/** Index in `b.pos` of the first live entry at or after position `at` (`b.pos.length` when none). */
export function lowerBound(b: Bucket, at: number): number {
  let lo = b.head, hi = b.pos.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (b.pos[mid]! < at) lo = mid + 1; else hi = mid;
  }
  return lo;
}
