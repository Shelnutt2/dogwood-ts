/**
 * Test-only switches for the Postgres store: a clock supplied by the client,
 * a replacement key hash, failure injection, and a way to leave the key lock
 * out. They exist so the tests can replay corpora that carry their own
 * timestamps, force hash collisions, and prove that the lock is what makes
 * decisions serial.
 *
 * This file is not part of the published package. `scripts/build.mjs`
 * replaces it in `dist/` with a stub that has no `unsafeSetTestHooks` and
 * whose `testHooks` always answers with the same empty, frozen object: a
 * published store stamps events from the database clock and takes the key
 * lock, and nothing in the tarball can change that, by any import path.
 */

import { ownCopy, type Own } from '../own.ts';

/** What a hook sees of the connection: enough to run a statement on it. */
export interface HookClient { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

/** TEST ONLY. See `unsafeSetTestHooks`. */
export interface TestHooks {
  /** Replaces the database clock with a value from the client, in seconds. */
  now?: () => number;
  /** Replaces the 64-bit hash of a key (both the lock id and the lookup hash), to force collisions. */
  hash?: (key: string) => bigint;
  /** Called inside the transaction at the named point. Throwing injects a failure there. */
  at?: (point: 'locked' | 'stamped' | 'inserted' | 'committing', client: HookClient) => void | Promise<void>;
  /** Do not take the key lock: the negative control for the serialization test. */
  skipKeyLock?: boolean;
}

const HOOKS = new WeakMap<object, TestHooks>();
/** No hooks: an object with no prototype, so that nothing inherited can pass for one. */
const NONE = ownCopy<TestHooks>(undefined, ['now', 'hash', 'at', 'skipKeyLock']);

/** TEST ONLY. The one way to make a store take a timestamp from the client. */
export function unsafeSetTestHooks(store: object, hooks: TestHooks): void {
  HOOKS.set(store, hooks);
}
/** The hooks of one store, as they are now: own properties only, so that nothing inherited can pass for a hook. */
export function testHooks(store: object): Own<TestHooks> {
  const hooks = HOOKS.get(store);
  return hooks === undefined ? NONE : ownCopy(hooks, ['now', 'hash', 'at', 'skipKeyLock']);
}
