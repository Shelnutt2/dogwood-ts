/** Per-key serialization of asynchronous work inside one process. */
import { DogwoodError } from './lexer.ts';

/** Runs tasks for one key one at a time, in arrival order; different keys do not wait for each other. */
export class KeyedQueue {
  private tails = new Map<string, Promise<void>>();
  /** Keys with a task running or waiting. */
  get size(): number { return this.tails.size; }
  /** Whether a task for `key` is running or waiting. */
  busy(key: string): boolean { return this.tails.has(key); }
  /**
   * Run `task` after every earlier task for `key` has finished (whether it
   * succeeded or failed). With `maxWaitMs`, a task that has not started by
   * then is abandoned: the promise rejects on time and the task never runs.
   */
  run<T>(key: string, task: () => Promise<T>, maxWaitMs?: number): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let state: 'waiting' | 'running' | 'abandoned' = 'waiting';
    let slot!: Promise<void>;
    const result = new Promise<T>((resolve, reject) => {
      const timer = maxWaitMs === undefined ? undefined : setTimeout(() => {
        if (state !== 'waiting') return;
        state = 'abandoned';
        reject(new DogwoodError(`gave up after waiting ${maxWaitMs} ms for earlier calls on the same key`));
      }, maxWaitMs);
      slot = previous.then(async () => {
        if (state === 'abandoned') return;
        state = 'running';
        if (timer !== undefined) clearTimeout(timer);
        try { resolve(await task()); } catch (e) { reject(e); }
      });
    });
    this.tails.set(key, slot);
    void slot.then(() => { if (this.tails.get(key) === slot) this.tails.delete(key); });
    return result;
  }
}
