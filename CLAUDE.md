# dogwood-ts: handoff notes

TypeScript implementation of the Dogwood policy language (Cedar plus conditions
over event history).

**Start with BRIEF.md.** It is the assignment: what to build, how to orchestrate
the work, the conformance and performance bars, and the CI security rules.
Then read README.md for current status and limits.

## Run

    npm ci --ignore-scripts                # two pinned dev dependencies: typescript, @types/node
    npm run typecheck                      # src, then src + test, then scripts
    npm test                               # every test/**/*.test.ts, with node --test
    npm run build && npm run pack:check    # dist/, then inspect and exercise the npm tarball
    npm run lint:workflows                 # CI security invariants (scripts/check-workflows.mjs)
    git clone https://github.com/dogwood-policy/dogwood ../dogwood   # pinned at 51a1647 when measured
    DOGWOOD_REPO=../dogwood npm run conformance
    DOGWOOD_REPO=../dogwood DOGWOOD_BIN=../dogwood/target/release/dogwood node test/validator-parity.ts

Conformance must stay at zero wrong verdicts. `SHOW=100` prints every case.

## Layout

- src/lexer.ts, parser.ts, ast.ts: policy, Cedar expression and temporal syntax
- src/macros.ts: `def cedar` / `def temporal` expansion
- src/validate.ts: static checks on temporal conditions (binding, range restriction, types, windows)
- src/temporal-validity.ts: the temporal checks that need request environments (optional reads and `has` guards, scope paths, pins, binders)
- src/cedar-schema.ts: the Cedar schema as Cedar resolves it (types, hierarchy, actions)
- src/typecheck.ts: Cedar's strict-mode validator for scopes and plain `when { ... }`
- src/internal/unvalidated.ts: the key to loading without validation; tests only, never exported
- src/cedar.ts: Cedar expression evaluator
- src/temporal.ts: past-time evaluation over a history array (naive rescans)
- src/schema.ts: the run-time view of the Cedar schema (derived from cedar-schema.ts) and Dogwood event schemas
- src/engine.ts: `Engine.process(event)`, `processAsync`; event conformance, pins, decision rule
- src/request-conformance.ts: what fails a decision closed before policies run (scope, request, supplied entities)
- src/providers.ts, src/provider-validate.ts: information providers (docs/providers.md)
- src/provider-typecheck.ts: provider calls typed by the Cedar type checker, with their declared output types
- test/conformance.ts, test/cedar-corpus.ts: replay Dogwood's and Cedar's corpora
- test/rhai.ts, test/rhai-providers.ts: test-only interpreter for the corpus's Rhai provider scripts
- test/validator-parity.ts: accept/reject differential against the reference `dogwood validate`
- test/typecheck-cases.ts: hand-written type-check cases; the unit tests and the differential both run them
- test/reference-differential.ts, test/fixtures/replay-reference.json: fail-closed and name-resolution cases against recorded reference `replay` output
- test/reference-validator-rejections.json: what the reference validator rejects in the passing corpora
  (regenerate with `UPDATE=1` on the differential; conformance reads it)

## Known gaps in this prototype (BRIEF.md has the full scope)

1. History store interface, then a Postgres implementation: append and decide
   in one transaction, ordered per partition key, replay on start.
2. (Done: docs/providers.md.) Information providers are TypeScript functions
   behind the reference's `providers.json`.
3. (Done: src/typecheck.ts.) Cedar type checking for scopes and plain `when { ... }`.
4. Incremental evaluation so a decision does not rescan the window.
5. Load test, then an independent security review.

## Rules

- Fail closed: anything that cannot be evaluated is a deny with a reason.
- Do not weaken validation to make a corpus case pass.
- The validator accepts what the reference validator accepts, on every case compared. A change to
  typecheck.ts, cedar-schema.ts, validate.ts or temporal-validity.ts is checked with
  test/validator-parity.ts; a new rule gets cases in test/typecheck-cases.ts.
- A decision fails closed where the reference's does. A change to request-conformance.ts or to
  what engine.ts records gets a case in test/reference-differential.ts, recorded from the reference.
- Evaluation semantics follow the reference interpreter
  (dogwood-language/src/interpreter/eval.rs); check there before changing them.
