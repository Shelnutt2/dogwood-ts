/**
 * Loading a policy set without validation. It exists for the conformance
 * tests only: the reference's corpus harness replays some policy sets its own
 * validator rejects, and comparing verdicts on those needs the same path.
 *
 * `unvalidated(() => new Engine(options))` turns validation off for the
 * engines constructed, synchronously, inside the callback.
 *
 * This file is not part of the published package. `scripts/build.mjs`
 * replaces it in `dist/` with a stub in which `validationIsOff` is always
 * false and `unvalidated` throws, so a published `Engine` always validates
 * and nothing in the tarball can turn that off, by any import path.
 */
let depth = 0;

/** Is an `unvalidated` callback running? Read by the `Engine` constructor. */
export const validationIsOff = (): boolean => depth > 0;

/** Run `build` with validation off. Tests only. */
export function unvalidated<T>(build: () => T): T {
  depth++;
  try { return build(); } finally { depth--; }
}
