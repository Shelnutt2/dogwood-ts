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
 * - `step-budget`: the decision used up `stepBudget` (whatever it spent it on: policies, expressions,
 *   the entity hierarchy, comparing values, conditions over history).
 * - `hierarchy-budget`: following a hierarchy took more than `MAX_HIERARCHY_STEPS`: at load, the entity
 *   types and action groups the policies name; in a decision made without a step budget, the entities above one.
 * - `history-gap`: the key has an open gap in its history (`onHistoryGap: 'deny'`).
 * - `unordered-history`: a `previous` or `since` was reached on a key whose timestamps go backwards (`monotonicTime: false`, partition pins).
 * - `queue-full`: too many decisions are waiting (`maxPendingPerKey`, `maxPending`), or they hold too much history (`maxPendingBytes`).
 * - `stale-replay`: an idempotency-key replay found a stored allow it may not
 *   return (made under other policies, too old, or on a key with a gap).
 */
export type LimitCode = 'step-budget' | 'hierarchy-budget' | 'history-gap' | 'unordered-history' | 'queue-full' | 'stale-replay';
/** Every `LimitCode`. */
export const LIMIT_CODES: readonly LimitCode[] = ['step-budget', 'hierarchy-budget', 'history-gap', 'unordered-history', 'queue-full', 'stale-replay'];

/**
 * Most steps along a hierarchy before the engine gives up, with `hierarchy-budget`.
 *
 * No hierarchy is closed whole. What is above or below a node is worked out the first time something
 * asks (iteratively, every node visited once, so a cycle ends the walk), kept, and looked up afterwards:
 * - at load, the members of an entity type or an action group, when a scope or a type check first names
 *   it (cedar-schema.ts, `descendantsIn`). The steps of one schema are counted together against this limit;
 * - in a decision, what an entity is a descendant of, when an `in` first asks (cedar.ts, `Hierarchy`).
 *   Every edge is charged to the decision's step budget, which is the smaller bound by default; this
 *   limit is what bounds one walk made with no budget.
 * An event holds at most 100,000 values, its entities and their parents included, so no request the
 * engine admits comes near it.
 */
export const MAX_HIERARCHY_STEPS = 1_000_000;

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
