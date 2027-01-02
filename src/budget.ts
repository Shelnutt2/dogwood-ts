/**
 * The step budget of one decision: a bound on the work it may do, so that no
 * policy set and no history can make a decision run long. Every part of
 * evaluation charges what it does to the one budget, and a decision that runs
 * out is denied.
 *
 * A step is a unit of work that takes a bounded, small amount of time
 * whatever the events hold: between 2 and 350 ns on every kind of work
 * measured (docs/incremental.md has the list and the measurements). What is
 * charged: one step for every condition node evaluated at a timepoint, every
 * event a loop over history looks at (in its window or not), every node of a
 * Cedar expression and every policy considered; one for every edge followed
 * when what an entity is a descendant of is worked out (once per entity per
 * decision: `Hierarchy` in cedar.ts) and one for every `in` answered from it;
 * one per element when values are compared, keyed or searched (set members,
 * record fields); for a long text, one for every 256 characters compared and
 * one for every 64 made into a key; one for every 32 characters a `like`
 * search or an extension constructor reads; and `ERROR_STEPS` for a policy
 * whose evaluation ends in an error.
 *
 * The rule behind the list: whoever sends an event chooses how long its
 * strings and how large its sets are, so work proportional to a size the
 * event chose is either done once a decision for each distinct value (an
 * entity's uid, a provider call's arguments) or charged by that size.
 *
 * A decision ends where its budget does: the engine considers no policy
 * after the one that ran out.
 */
import { EngineLimitError } from './errors.ts';

/**
 * The decision ran out of steps: an `EngineLimitError` with code
 * `step-budget` (errors.ts). A resource limit, not an error in a policy: it
 * denies whatever `onPolicyError` says, and is told apart by its class and
 * code, never by its message.
 */
export const BUDGET_MESSAGE = 'evaluation step budget exceeded';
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

/**
 * Steps charged for a policy whose evaluation ends in an error: raising,
 * catching and reporting one takes 5 to 15 microseconds, whatever the policy.
 */
export const ERROR_STEPS = 32;

/**
 * Steps charged, on top of the node's own, for a row a predicate yields where
 * rows are collected (under a quantifier, at the anchor of a `since`, in a
 * count or a sum): the row is built, merged into its environment, projected
 * and keyed to drop duplicates, and the event it came from is read from
 * wherever it lies in memory. Measured at 1.5 to 2 microseconds a row on a
 * key of 99,000 events, whichever evaluator collects it.
 */
export const ROW_STEPS = 4;

/** Characters of text compared or copied for one step. */
export const TEXT_PER_STEP = 256;
/**
 * Characters of text read one at a time for one step: hashed as a key that a
 * table has not met, or quoted into an entity's uid (`Type::"id"`). Reading a
 * character takes 1.5 to 5 ns, where a comparison passes over one in 0.2.
 */
export const KEY_PER_STEP = 64;

/** The steps of comparing a text once. Up to `TEXT_PER_STEP` characters it is part of the step of whatever compares it. */
export const textSteps = (chars: number): number => (chars > TEXT_PER_STEP ? Math.floor(chars / TEXT_PER_STEP) : 0);
/** The steps of making a key of a text and finding it in a table. Up to `TEXT_PER_STEP` characters it is part of the step that asks. */
export const keySteps = (chars: number): number => (chars > TEXT_PER_STEP ? Math.floor(chars / KEY_PER_STEP) : 0);
