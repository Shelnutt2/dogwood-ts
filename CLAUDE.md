# dogwood-ts

TypeScript implementation of the Dogwood policy language: Cedar plus conditions
over event history. It is an authorizer, so a wrong allow is the worst bug it
can have.

README.md says what it does, CONTRIBUTING.md how to change it, STATUS.md what is
verified. This file is the map and the rules that are easy to break.

## Commands

    npm ci --ignore-scripts
    npm run typecheck
    npm test                                  # every test/**/*.test.ts
    npm run build && npm run pack:check       # dist/, then the npm tarball installed and exercised
    npm run lint:workflows                    # CI security rules
    DOGWOOD_REPO=../dogwood npm run conformance    # must report 0 wrong verdicts; SHOW=100 prints every case

Checks against the reference's binary need `DOGWOOD_REPO` and `DOGWOOD_BIN`, and
the Postgres tests a throwaway server (`scripts/pg-test-cluster.sh`).
docs/testing.md has the setup and every suite; "What else to run" in
CONTRIBUTING.md says which one a change needs.

## Layout

**Language**
- `src/lexer.ts`, `parser.ts`, `ast.ts`: policy, Cedar expression and temporal syntax
- `src/macros.ts`, `default-macros.ts`: macro checks and expansion; the default library
- `src/limits.ts`, `node-size.ts`, `relativize-budget.ts`: the reference's nesting limits and node budgets, counted as it counts them
- `src/values.ts`, `trace.ts`: values, and the reader of `.log` traces

**Validation, at load**
- `src/cedar-schema.ts`, `typecheck.ts`, `typecheck-envs.ts`: the Cedar schema, and Cedar's strict-mode type checker
- `src/validate.ts`, `temporal-validity.ts`: temporal conditions
- `src/schema.ts`, `event-schema.ts`: the run-time view of the schema; event schemas and their rules
- `src/provider-validate.ts`, `provider-typecheck.ts`: provider declarations and calls

**Decisions**
- `src/engine.ts`: `Engine`, the decision rule, event conformance, history gaps
- `src/snapshot.ts`: the boundary. The caller's event is read once into a detached, checked and sized copy
- `src/request-conformance.ts`: what denies a request before any policy runs
- `src/cedar.ts`: the Cedar evaluator
- `src/temporal.ts`: temporal conditions by rescanning (`Monitor`). This is the definition, and the oracle for the next line
- `src/incremental.ts`, `history-index.ts`: the same conditions from per-key indexes; `engine.plan()`
- `src/policy-index.ts`: the policies whose scope can match a request
- `src/budget.ts`, `text-map.ts`: the step budget, and how long text is charged
- `src/providers.ts`: information providers
- `src/errors.ts`, `own.ts`: error classes and codes; reads that no prototype can answer

**History stores**
- `src/store.ts`: the store interface, partition keys, `MemoryStore`
- `src/held-gaps.ts`, `keyed-queue.ts`: gaps an engine keeps itself; one decision at a time for each key
- `src/postgres.ts`: the `./postgres` entry point, `PostgresEngine`
- `src/postgres-store.ts`, `codec.ts`, `window-cache.ts`: its store, event encoding and cache; internal

**Test-only code in `src/internal/`** (loading without validation, test hooks, assert mode) is never
exported. `scripts/dist-stubs.mjs` puts inert stubs in its place in the package, and `pack:check` proves it.

**Tests**
- `test/conformance.ts`, `cedar-corpus.ts`: the reference's corpora and Cedar's
- `test/differential/`: generated and mutated cases against the reference
- `test/reference-differential.ts`, `reference-agreement.test.ts`, `provider-differential.ts`: hand-written cases with the reference's recorded answers
- `test/validator-cases/`, `validator-gen/`, `validator-parity.ts`: what loads and what is refused. `docs/validator-audit.md` is generated from the first; never edit it by hand
- `test/incremental/`: indexed against rescanning evaluation
- `test/postgres/`: the Postgres store (`*.pgtest.ts`, not run by `npm test`)
- `test/fuzz/`, `test/property/`, `test/security/`: parser fuzzing, properties, replays of the security findings

`bench/` is the benchmark suite, and `scripts/` the build, release and repository checks.

## Rules

- **Fail closed.** What cannot be evaluated is a deny with a reason. Never weaken validation or an error
  path to make a case pass.
- **The reference decides.** Check `dogwood-language/src/interpreter/eval.rs` before changing evaluation.
  A disagreement is fixed from its source, or recorded as a deliberate difference in README.md and
  docs/testing.md. Never make one go away by not generating or skipping the case.
- **Verdict comparisons run with `onHistoryGap: 'report'`**, because the reference carries on after a
  refused event. The default is `'deny'`.
- **The rescanning evaluator is the oracle.** An index may only propose events; the evaluator checks
  each one.
- **No read is answered by a prototype.** Objects the engine builds have every member of their type
  (`x: T | undefined`, never `x?: T`). Read a caller's object with `own` or copy it with `ownCopy`; look
  up a key from a policy, schema or trace with `own`. The rules are at the top of `src/own.ts`.
- **Work is charged.** Anything a decision does costs steps in proportion to its time. New work gets a
  row in the charge table of docs/incremental.md and a worst case in `bench/lib/budget-worst.ts`.
- **Parsers and walks are linear and bounded.**
- **Sizes never undercount.** Every byte limit uses `estimateBytes`, computed once at the boundary.
- **A lost history event leaves a gap that denies**: in the store, pending in the Postgres engine, or
  held by the engine when its store cannot record one.
- **The Postgres store returns `allowed: true` only after a confirmed COMMIT**, and takes its
  timestamps from the database.
- **The core imports nothing**, not even a Node built-in. Only `src/postgres.ts` and
  `src/postgres-store.ts` may use `node:crypto`. Nothing imports `pg`: the caller hands in a pool.

## Releases and repository settings

- The release path is `.github/workflows/release.yml`, `.github/CODEOWNERS` and
  `scripts/release-shape.json`. Change it in a pull request of its own. An agent never merges one
  without a maintainer's go-ahead for that pull request.
- An agent never creates a `v*` tag, approves the `npm-publish` environment, publishes to npm or
  changes a GitHub setting.

## Documentation

- Write for a reader who knows nothing of how the work was done: current state, no work log, no open
  questions, no names.
- Say a fact once, in the document it belongs to, and link to it.
- State only numbers that a command in the repository produces, and say what is not tested.
