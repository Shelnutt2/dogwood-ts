/**
 * Test-only switch: type check every policy in every request environment,
 * one at a time, as Cedar defines it, with no check standing for a class of
 * environments (`src/typecheck-envs.ts`), no action standing for those like it
 * in the rules on temporal conditions (`src/temporal-validity.ts`), and no
 * answer about a scope kept for the next policy. The tests use it to compare
 * the two ways of checking, finding for finding (`test/typecheck-classes.test.ts`),
 * and to count what was shared. Nothing in the engine reads the environment
 * variables of the process.
 *
 * Neither way accepts what the other refuses: this is not a way to weaken
 * validation, only to take the slow path to the same findings.
 *
 * This file is not part of the published package. `scripts/build.mjs`
 * replaces it in `dist/` with a stub in which `checksEveryEnvironment` is
 * always false and `typecheckObserver` always answers undefined, and there
 * is nothing to set, by any import path.
 */

/** What one call of `typecheckPolicies` did. */
export interface TypecheckCount {
  /** Policies that reached the environment checks (one that fails to lower does not). */
  policies: number;
  /** Request environments of the schema. */
  environments: number;
  /** Checks run on the first environment of a class. */
  classChecks: number;
  /** Policies checked in every environment: the switch was on, or a class check had a finding or could not stand for its class. */
  everyEnvironment: number;
  /** Class checks that did not retrace the check that set their class aside. Always 0: determinism rules it out. */
  diverged: number;
}

let every = false;
let observer: ((count: TypecheckCount) => void) | undefined;

/** Is every policy being checked in every environment? Read by `typecheckPolicies` once a call. */
export const checksEveryEnvironment = (): boolean => every;
/** Who is told what each call of `typecheckPolicies` did, if anyone. */
export const typecheckObserver = (): ((count: TypecheckCount) => void) | undefined => observer;

/** TEST ONLY. Check every environment (or stop), and have each call of `typecheckPolicies` counted (or stop). */
export function unsafeSetTypecheckMode(mode: { everyEnvironment: boolean; observer: ((count: TypecheckCount) => void) | undefined }): void {
  every = mode.everyEnvironment === true;
  observer = mode.observer;
}
