/**
 * The step budget of one decision: a bound on the work it may do, so that no
 * policy set and no history can make a decision run long. Every part of
 * evaluation charges what it does to the one budget, and a decision that runs
 * out is denied.
 *
 * A step is a unit of work that takes a bounded, small amount of time
 * whatever the events hold. What is charged (docs/incremental.md has the
 * list): one step for every condition node evaluated at a timepoint, every
 * event a loop over history looks at (in its window or not), every node of a
 * Cedar expression, every policy considered and every edge of the entity
 * hierarchy walked; and one step per element when values are compared, keyed
 * or searched (set members, record fields, every 256 characters of a long
 * string).
 */
import { EngineLimitError } from './errors.ts';

/**
 * The decision ran out of steps: an `EngineLimitError` with code
 * `step-budget` (errors.ts). A resource limit, not an error in a policy: it
 * denies whatever `onPolicyError` says, and is told apart by its class and
 * code, never by its message.
 */
export const BUDGET_MESSAGE = 'temporal evaluation budget exceeded';
export const outOfSteps = (): EngineLimitError => new EngineLimitError('step-budget', BUDGET_MESSAGE);

export const DEFAULT_STEP_BUDGET = 500_000;

export class Budget {
  /** Steps charged so far. */
  steps = 0;
  readonly limit: number;
  constructor(limit: number = DEFAULT_STEP_BUDGET) { this.limit = limit; }
  charge(n: number): void {
    if ((this.steps += n) > this.limit) throw outOfSteps();
  }
}

/** Characters of text compared, copied or hashed for one step. */
export const TEXT_PER_STEP = 256;
