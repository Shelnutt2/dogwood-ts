/**
 * The error classes and codes that decide how a failure is treated.
 *
 * Everything the engine cannot evaluate is a deny. The one exception is
 * `onPolicyError: 'skip'`, which ignores a policy whose evaluation ended in
 * an error Cedar itself defines (a type error, a missing attribute or entity,
 * an overflow, a bad extension value): those are `CedarEvaluationError`.
 * Every other error denies whatever the option says, and the ones below name
 * themselves with a `code` so that nothing has to match on message text.
 */
import { DogwoodError } from './lexer.ts';

/**
 * Why the engine itself refused to go on. Stable: a caller may branch on
 * these (`Decision.code`), and so may the engine.
 *
 * - `step-budget`: temporal evaluation used up `stepBudget`.
 * - `hierarchy-budget`: an entity-hierarchy walk (`in`) was longer than the engine allows.
 * - `history-gap`: the key has an open gap in its history (`onHistoryGap: 'deny'`).
 * - `queue-full`: too many decisions are waiting (`maxPendingPerKey`, `maxPending`).
 * - `stale-replay`: an idempotency-key replay found a stored allow it may not
 *   return (made under other policies, too old, or on a key with a gap).
 */
export type LimitCode = 'step-budget' | 'hierarchy-budget' | 'history-gap' | 'queue-full' | 'stale-replay';
/** Every `LimitCode`. */
export const LIMIT_CODES: readonly LimitCode[] = ['step-budget', 'hierarchy-budget', 'history-gap', 'queue-full', 'stale-replay'];

/** One of the engine's own limits was reached. Always a deny; never skipped by `onPolicyError: 'skip'`. */
export class EngineLimitError extends DogwoodError {
  readonly code: LimitCode;
  constructor(code: LimitCode, message: string) { super(message); this.code = code; }
}

/**
 * An evaluation error as Cedar defines one: the policy that raised it has no
 * verdict. The only kind of error `onPolicyError: 'skip'` skips.
 */
export class CedarEvaluationError extends DogwoodError {}

/**
 * The message of anything that was thrown. Total: a thrown value that cannot
 * be converted to a string (an object with no prototype, a revoked proxy, an
 * error whose `message` getter throws) still has a description.
 */
export function messageOf(e: unknown): string {
  try {
    if (e instanceof Error) {
      const m: unknown = e.message;
      return typeof m === 'string' ? m : 'an error with no message';
    }
    return String(e);
  } catch {
    return 'a thrown value that cannot be described';
  }
}
