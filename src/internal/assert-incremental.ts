/**
 * Test-only switch: decide every request twice, from the index and by
 * rescanning, and deny, loudly, when the two differ (docs/incremental.md,
 * "Testing"). The tests turn it on by loading `test/assert-incremental.ts`
 * before anything else (`node --import`); nothing in the engine reads the
 * environment.
 *
 * This file is not part of the published package. `scripts/build.mjs`
 * replaces it in `dist/` with a stub in which `assertsIncremental` is always
 * false and there is nothing to set, so a published engine decides once, by
 * any import path.
 */
let on = false;

/** Is every decision being checked against the rescanning evaluator? Read by the engine at each decision. */
export const assertsIncremental = (): boolean => on;

/** TEST ONLY. Turn the double evaluation on or off for every engine in the process. */
export function unsafeAssertIncremental(value: boolean): void {
  on = value === true;
}
