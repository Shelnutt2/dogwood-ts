/**
 * A bounded, per-process cache of decoded history windows, for a store whose
 * history lives somewhere else (the Postgres store). It holds what the store
 * would otherwise read and decode again for every decision on a key: the
 * key's live events and the index over them.
 *
 * The cache knows nothing about validity. An entry carries the store's own
 * marks of the state it was built from (`WindowMarks`), and the store decides,
 * inside its transaction and under the key's lock, whether those marks are
 * still the authoritative ones. docs/incremental.md has that argument.
 *
 * An entry is taken out while a transaction works on it and put back only
 * when that transaction is known to have committed, so a failed or unconfirmed
 * transaction leaves nothing behind, and two calls never work on one entry.
 */
import type { HistoryIndex, HistoryIndexer } from './history-index.ts';
import { ownCopy } from './own.ts';
import type { Event } from './trace.ts';

/** What the store recorded about the state an entry reflects. Opaque here. */
export interface WindowMarks {
  /** The store-wide epoch. */
  epoch: string;
  /** The key's row. */
  keyId: string;
  /** The key's generation: set anew by every committed write to the key. */
  gen: string;
  /** Sequence number of the newest event held. */
  seq: number;
}

/**
 * One key's live events, oldest first from `head`, with the size of each as
 * the store counts it (the size recorded with its row: `estimateBytes`, an
 * upper estimate of the heap the event holds), and the index over exactly
 * those events.
 */
export class CachedWindow {
  marks: WindowMarks;
  events: Event[];
  /** `sizes[i]` is the stored size of `events[i]`. */
  sizes: number[];
  head = 0;
  /** Stored bytes of the live events. */
  bytes = 0;
  index: HistoryIndex | undefined;

  constructor(marks: WindowMarks, events: Event[], sizes: number[]) {
    if (events.length !== sizes.length) throw new RangeError('a cached window needs one size per event');
    this.marks = marks;
    this.events = events;
    this.sizes = sizes;
    for (const n of sizes) this.bytes += n;
  }

  /** Live events. */
  get live(): number { return this.events.length - this.head; }

  /** The index `indexer` makes over the live events: the one held, or a new one built from them. */
  indexFor(indexer: HistoryIndexer | undefined): HistoryIndex | undefined {
    if (!indexer) { this.index = undefined; return undefined; }
    if (this.index?.signature !== indexer.signature) {
      const index = indexer.create();
      for (let i = this.head; i < this.events.length; i++) index.append(this.events[i]!);
      this.index = index;
    }
    return this.index;
  }

  append(ev: Event, size: number): void {
    this.events.push(ev);
    this.sizes.push(size);
    this.bytes += size;
    this.index?.append(ev);
  }

  /** Drop the oldest events while they are older than `cutoff`. Returns how many went, and their stored bytes. */
  expire(cutoff: number): { events: number; bytes: number } {
    const from = this.head;
    let bytes = 0;
    while (this.head < this.events.length && this.events[this.head]!.ts < cutoff) {
      this.index?.evict(this.events[this.head]!);
      bytes += this.sizes[this.head]!;
      this.head++;
    }
    this.bytes -= bytes;
    const dropped = this.head - from;
    if (this.head >= 64 && this.head * 2 >= this.events.length) {
      this.events.splice(0, this.head);
      this.sizes.splice(0, this.head);
      this.head = 0;
    }
    return { events: dropped, bytes };
  }
}

/** Default for `maxEvents`: two keys at the engine's default `historyLimit`. */
export const DEFAULT_CACHE_EVENTS = 200_000;
/** Default for `maxBytes`: two keys at the engine's default `maxWindowBytes` (128 MiB of events, by their size). */
export const DEFAULT_CACHE_BYTES = 128 * 1024 * 1024;
/** Default for `maxKeys`. */
export const DEFAULT_CACHE_KEYS = 5_000;

export interface WindowCacheOptions {
  /**
   * Most events held, over all keys. Default 200000. When there are more,
   * the keys used longest ago are dropped. The key used last always stays,
   * whatever its size: no key is too large to cache, and what bounds one key
   * is the engine's `historyLimit` and `maxWindowBytes`.
   */
  maxEvents?: number;
  /**
   * Most bytes of events held, over all keys, counted as the store counts
   * them: by the size recorded with each (`estimateBytes`, an upper estimate
   * of the heap the decoded event holds). The index over them is not
   * counted, see docs/incremental.md. Default 134217728 (128 MiB). Enforced
   * like `maxEvents`.
   */
  maxBytes?: number;
  /** Most keys held. Default 5000. */
  maxKeys?: number;
}
export interface WindowCacheStats {
  keys: number;
  events: number;
  /** Stored bytes of the events held. */
  bytes: number;
  /** Decisions and appends served from an entry the store found current. */
  hits: number;
  /** Entries the store found out of date and threw away. */
  stale: number;
  /** Times there was no entry. */
  misses: number;
  /** Entries dropped to stay within the bounds. */
  evicted: number;
}

const positive = (n: unknown, fallback: number, what: string): number => {
  if (n === undefined) return fallback;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) throw new RangeError(`${what} must be a positive integer`);
  return n;
};

/** Least recently used first. */
export class WindowCache {
  readonly maxEvents: number;
  readonly maxBytes: number;
  readonly maxKeys: number;
  private entries = new Map<string, CachedWindow>();
  private held = 0;
  private bytes = 0;
  private counts = { hits: 0, stale: 0, misses: 0, evicted: 0 };

  constructor(options: WindowCacheOptions = {}) {
    // Own properties only, read once: nothing inherited can pass for an option.
    if (options === null || typeof options !== 'object') throw new RangeError('cache must be false or an object of options');
    const o = ownCopy(options, ['maxEvents', 'maxBytes', 'maxKeys']);
    this.maxEvents = positive(o.maxEvents, DEFAULT_CACHE_EVENTS, 'cache.maxEvents');
    this.maxBytes = positive(o.maxBytes, DEFAULT_CACHE_BYTES, 'cache.maxBytes');
    this.maxKeys = positive(o.maxKeys, DEFAULT_CACHE_KEYS, 'cache.maxKeys');
  }

  private drop(key: string, w: CachedWindow): void {
    this.entries.delete(key);
    this.held -= w.live;
    this.bytes -= w.bytes;
  }

  /** Take a key's entry out of the cache. It is gone until `put` back. */
  take(key: string): CachedWindow | undefined {
    const w = this.entries.get(key);
    if (w) this.drop(key, w);
    return w;
  }

  /**
   * Put an entry (back), as the most recently used. An entry already there
   * for a later state of the same key stays instead. While the cache is over
   * a bound, the entries used longest ago are dropped; the one just put is
   * never dropped for its own size.
   */
  put(key: string, w: CachedWindow): void {
    const there = this.entries.get(key);
    if (there) {
      if (there.marks.epoch === w.marks.epoch && there.marks.keyId === w.marks.keyId && there.marks.seq >= w.marks.seq) return;
      this.drop(key, there);
    }
    this.entries.set(key, w);
    this.held += w.live;
    this.bytes += w.bytes;
    for (const [k, old] of this.entries) {
      if ((this.held <= this.maxEvents && this.bytes <= this.maxBytes && this.entries.size <= this.maxKeys) || old === w) break;
      this.drop(k, old);
      this.counts.evicted++;
    }
  }

  /** Forget everything. */
  clear(): void {
    this.entries.clear();
    this.held = 0;
    this.bytes = 0;
  }

  count(what: 'hits' | 'stale' | 'misses'): void { this.counts[what]++; }

  stats(): WindowCacheStats {
    return { keys: this.entries.size, events: this.held, bytes: this.bytes, ...this.counts };
  }
}
