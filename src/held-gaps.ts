/**
 * History gaps an engine keeps itself, because its store could not.
 *
 * Under `onHistoryGap: 'deny'` a refused history-only event must deny later
 * decisions on its partition key. A store that tracks gaps does that
 * (`HistoryStore.openGap`, and the gap it hands `decide`). For a store that
 * has no `openGap`, or whose `openGap` threw, the engine keeps the gap here,
 * in memory, so that the loss still denies: it is what the in-memory store
 * keeps for a key, without the store.
 *
 * What is different from a gap a store keeps, each toward denying:
 *
 * - The engine does not know the key's clock in someone else's store, so a
 *   gap here is never dated by the lost event's own timestamp. It has no
 *   date (`HistoryGap.at` absent) until the next event is recorded on its
 *   key, whose timestamp dates it, or until `prune(now)`. From its date it
 *   clears as any gap does (`clearsAt`, in store.ts).
 * - It is this engine's alone: another engine on the same store does not
 *   know of it, and it is gone when the process ends.
 * - At most `MAX_HELD_GAPS` keys are remembered. A loss on one more is not
 *   dropped: it becomes the store-wide gap (`STORE_WIDE`), which bears on
 *   every key that has no gap of its own, is dated only by `prune(now)`, and
 *   clears when that date has aged out or it is acknowledged. It takes that
 *   many distinct keys, never one event: a key is at most `MAX_KEY_LENGTH`
 *   characters (`partitionKey`), so the keys need no bound of their own.
 */
import { MAX_GAP_CAUSE_LENGTH, STORE_WIDE, clearsAt, causeFilter, type GapFilter, type HistoryGap, type Retention } from './store.ts';

/** Most partition keys whose gap an engine keeps itself (at most 40 MB of key text, at `MAX_KEY_LENGTH` each). */
export const MAX_HELD_GAPS = 10_000;

interface Held { cause: string; at: number | undefined; clearsAt: number | undefined; count: number }

function view(key: string, gap: Held): HistoryGap {
  const out: HistoryGap = { key, cause: gap.cause, count: gap.count };
  if (gap.at !== undefined) out.at = gap.at;
  if (gap.clearsAt !== undefined) out.clearsAt = gap.clearsAt;
  if (key === STORE_WIDE) out.storeWide = true;
  return out;
}

export class HeldGaps {
  /** By partition key; the store-wide gap is under `STORE_WIDE`, which no partition key is. */
  private readonly gaps = new Map<string, Held>();

  /** Keys with a gap held here (the store-wide gap counts as one). */
  get size(): number { return this.gaps.size; }

  /** A history event of `key` was lost: open a gap on it, or add to the one it has. Returns the gap it is now under. */
  open(key: string, cause: string): HistoryGap {
    const reason = typeof cause !== 'string' ? 'a history event was refused' : cause.length > MAX_GAP_CAUSE_LENGTH ? `${cause.slice(0, MAX_GAP_CAUSE_LENGTH)}...` : cause;
    let under = key;
    if (!this.gaps.has(key)) {
      const keys = this.gaps.size - (this.gaps.has(STORE_WIDE) ? 1 : 0);
      // No room to remember which key: the loss becomes every key's.
      if (key !== STORE_WIDE && keys >= MAX_HELD_GAPS) under = STORE_WIDE;
    }
    const was = this.gaps.get(under);
    // No date, and one it had is taken away: the next event on the key dates it, no earlier than this loss.
    const gap: Held = { cause: reason, at: undefined, clearsAt: undefined, count: (was?.count ?? 0) + 1 };
    this.gaps.set(under, gap);
    return view(under, gap);
  }

  /**
   * The gap a decision on `key` at `ts` is under: its own, as it will stand
   * once the event being decided is recorded (dated by it, if it had no
   * date), unless the key's clock has then passed it; else the store-wide
   * one. Changes nothing: the store may yet refuse the event (`recorded`).
   */
  over(key: string, ts: number, retention: Retention): HistoryGap | undefined {
    const gap = key === STORE_WIDE ? undefined : this.gaps.get(key);
    if (gap) {
      const dated = gap.at !== undefined || !Number.isSafeInteger(ts) ? gap : { ...gap, at: ts, clearsAt: clearsAt(ts, retention) };
      // The same edge as in a store: an event at `at` is visible to a decision at `ts` while `at >= ts - max_horizon`.
      if (dated.clearsAt === undefined || !(ts >= dated.clearsAt)) return view(key, dated);
    }
    const wide = this.gaps.get(STORE_WIDE);
    return wide ? view(STORE_WIDE, wide) : undefined;
  }

  /**
   * The store has recorded an event stamped `ts` on `key`: date the key's
   * gap if it has no date, and clear it if the key's clock has passed it.
   */
  recorded(key: string, ts: number, retention: Retention): void {
    const gap = key === STORE_WIDE ? undefined : this.gaps.get(key);
    if (!gap || !Number.isSafeInteger(ts)) return;
    if (gap.at === undefined) {
      gap.at = ts;
      gap.clearsAt = clearsAt(ts, retention);
    }
    if (gap.clearsAt !== undefined && ts >= gap.clearsAt) this.drop(key);
  }

  /** The gap `key` is under, as it stands: its own, else the store-wide one. */
  get(key: string): HistoryGap | null {
    const gap = this.gaps.get(key) ?? this.gaps.get(STORE_WIDE);
    return gap ? view(gap === this.gaps.get(key) ? key : STORE_WIDE, gap) : null;
  }

  list(): HistoryGap[] {
    const out: HistoryGap[] = [];
    for (const [key, gap] of this.gaps) out.push(view(key, gap));
    return out;
  }

  /** Clear the gap held for `key` (`STORE_WIDE` for the store-wide one). Returns what was cleared, or null. */
  acknowledge(key: string): HistoryGap | null {
    const gap = this.gaps.get(key);
    if (!gap) return null;
    this.drop(key);
    return view(key, gap);
  }

  /** Clear every gap `filter` names (all of them, without one), the store-wide one included. Returns how many. */
  acknowledgeAll(filter?: GapFilter): number {
    const prefix = causeFilter(filter) ?? '';
    let cleared = 0;
    for (const [key, gap] of this.gaps) {
      if (!gap.cause.startsWith(prefix)) continue;
      this.drop(key);
      cleared++;
    }
    return cleared;
  }

  /**
   * It is `now`: date every gap that has no date, the store-wide one
   * included, and clear the ones `now` is past. As a store's `prune`, it does
   * nothing without a `max_horizon`: nothing then ever clears by itself.
   */
  prune(now: number, retention: Retention): void {
    if (!Number.isSafeInteger(now) || clearsAt(now, retention) === undefined) return;
    for (const [key, gap] of this.gaps) {
      if (gap.at === undefined) {
        gap.at = now;
        gap.clearsAt = clearsAt(now, retention);
      }
      if (gap.clearsAt !== undefined && now >= gap.clearsAt) this.drop(key);
    }
  }

  private drop(key: string): void {
    this.gaps.delete(key);
  }
}
