// What the published package has in place of the test-only modules in
// src/internal/. scripts/build.mjs writes these files into dist/ over what
// tsc emitted; scripts/pack-check.mjs requires the tarball to hold exactly
// these bytes, and then proves from the installed package, importing the
// files by path, that neither switch exists.
//
// In the repository, src/internal/unvalidated.ts lets the conformance tests
// load a policy set the validator rejects, and src/internal/test-hooks.ts
// lets the Postgres tests supply a clock, replace a key hash, inject a
// failure and leave the key lock out, and src/internal/assert-incremental.ts
// lets the tests have every decision evaluated twice and compared, and
// src/internal/typecheck-mode.ts lets them have every policy type checked in
// every request environment one at a time and count what was shared. A
// published build can do none of that:
// the stubs hold no state and export no way to set any.

/** Path in dist/ -> the whole file. */
export const STUBS = Object.freeze({
  'internal/unvalidated.js': `/**
 * Published build: a policy set is always validated. In the repository this
 * module lets the conformance tests construct an engine without validation;
 * here there is no such switch, and nothing to set.
 */
export const validationIsOff = () => false;
`,
  'internal/unvalidated.d.ts': `/** Published build: always false. Validation cannot be turned off. */
export declare const validationIsOff: () => boolean;
`,
  'internal/assert-incremental.js': `/**
 * Published build: a decision is reached once. In the repository this module
 * lets the tests have every decision checked against the rescanning
 * evaluator; here there is no such switch, and nothing to set.
 */
export const assertsIncremental = () => false;
`,
  'internal/assert-incremental.d.ts': `/** Published build: always false. Decisions are not evaluated twice. */
export declare const assertsIncremental: () => boolean;
`,
  'internal/test-hooks.js': `/**
 * Published build: a store has no test hooks. In the repository this module
 * lets the tests supply a clock, replace a key hash, inject a failure and
 * leave the key lock out; here every store gets the same empty, frozen
 * object with no prototype, and there is nothing to set.
 */
const NONE = Object.freeze(Object.create(null));
export function testHooks() {
    return NONE;
}
`,
  'internal/test-hooks.d.ts': `/** Published build: always the same empty, frozen object with no prototype. A store has no hooks. */
export declare function testHooks(store: object): Readonly<Record<string, undefined>>;
`,
  'internal/typecheck-mode.js': `/**
 * Published build: a policy set is type checked one way, and nobody is told
 * how. In the repository this module lets the tests have every policy checked
 * in every request environment one at a time, to compare the findings with
 * the ordinary way's, and count the checks; here there is no such switch,
 * and nothing to set.
 */
export const checksEveryEnvironment = () => false;
export const typecheckObserver = () => undefined;
`,
  'internal/typecheck-mode.d.ts': `/** Published build: always false. */
export declare const checksEveryEnvironment: () => boolean;
/** Published build: always undefined. Nobody observes a type check. */
export declare const typecheckObserver: () => undefined;
`,
});

/** What each stub exports: the only names another shipped file may import from it. */
export const STUB_EXPORTS = Object.freeze({
  'internal/unvalidated.js': ['validationIsOff'],
  'internal/assert-incremental.js': ['assertsIncremental'],
  'internal/test-hooks.js': ['testHooks'],
  'internal/typecheck-mode.js': ['checksEveryEnvironment', 'typecheckObserver'],
});

/**
 * Identifiers that exist only in the repository's own versions of those
 * modules. No shipped file may contain one, in code or in a comment.
 */
export const REPOSITORY_ONLY = Object.freeze(['unsafeSetTestHooks', 'unsafeAssertIncremental', 'unsafeSetTypecheckMode', 'UNVALIDATED', 'unvalidated(']);
