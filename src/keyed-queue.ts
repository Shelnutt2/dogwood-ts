/** Per-key serialization of asynchronous work inside one process. */
import { EngineLimitError } from './errors.ts';
import { DogwoodError } from './lexer.ts';
import { own } from './own.ts';

export interface KeyedQueueLimits {
  /** Most tasks running or waiting for one key. Default: no limit. */
  maxPerKey?: number;
  /** Most tasks running or waiting over all keys. Default: no limit. */
  maxTotal?: number;
}

/**
 * Runs tasks for one key one at a time, in arrival order; different keys do
 * not wait for each other. With limits, a task that would exceed one is not
 * queued: `run` rejects at once with an `EngineLimitError` (`queue-full`).
 */
export class KeyedQueue {
  private tails = new Map<string, Promise<void>>();
  private counts = new Map<string, number>();
  private total = 0;
  private maxPerKey: number;
  private maxTotal: number;

  constructor(limits: KeyedQueueLimits = {}) {
    this.maxPerKey = own(limits, 'maxPerKey') ?? Infinity;
    this.maxTotal = own(limits, 'maxTotal') ?? Infinity;
  }

  /** Keys with a task running or waiting. */
  get size(): number { return this.tails.size; }
  /** Tasks running or waiting, over all keys. */
  get pending(): number { return this.total; }
  /** Whether a task for `key` is running or waiting. */
  busy(key: string): boolean { return this.tails.has(key); }
  /** Why a task for `key` cannot be queued now, or null when it can. */
  full(key: string): string | null {
    if ((this.counts.get(key) ?? 0) >= this.maxPerKey) return `too many calls are waiting on this key (the limit is ${this.maxPerKey})`;
    if (this.total >= this.maxTotal) return `too many calls are waiting (the limit is ${this.maxTotal} over all keys)`;
    return null;
  }
  /**
   * Run `task` after every earlier task for `key` has finished (whether it
   * succeeded or failed). With `maxWaitMs`, a task that has not started by
   * then is abandoned: the promise rejects on time and the task never runs.
   */
  run<T>(key: string, task: () => Promise<T>, maxWaitMs?: number): Promise<T> {
    const full = this.full(key);
    if (full !== null) return Promise.reject(new EngineLimitError('queue-full', full));
    const previous = this.tails.get(key) ?? Promise.resolve();
    let state: 'waiting' | 'running' | 'abandoned' = 'waiting';
    let slot!: Promise<void>;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    this.total++;
    let counted = true;
    const leave = (): void => {
      if (!counted) return;
      counted = false;
      this.total--;
      const n = (this.counts.get(key) ?? 1) - 1;
      if (n > 0) this.counts.set(key, n); else this.counts.delete(key);
    };
    const result = new Promise<T>((resolve, reject) => {
      const timer = maxWaitMs === undefined ? undefined : setTimeout(() => {
        if (state !== 'waiting') return;
        state = 'abandoned';
        // An abandoned task no longer counts: it will never run.
        leave();
        reject(new DogwoodError(`gave up after waiting ${maxWaitMs} ms for earlier calls on the same key`));
      }, maxWaitMs);
      slot = previous.then(async () => {
        if (state === 'abandoned') return;
        state = 'running';
        if (timer !== undefined) clearTimeout(timer);
        try { resolve(await task()); } catch (e) { reject(e); } finally { leave(); }
      });
    });
    this.tails.set(key, slot);
    void slot.then(() => { if (this.tails.get(key) === slot) this.tails.delete(key); });
    return result;
  }
}
