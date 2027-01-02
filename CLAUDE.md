# dogwood-ts: handoff notes

TypeScript implementation of the Dogwood policy language (Cedar plus conditions
over event history).

**Start with BRIEF.md.** It is the assignment: what to build, how to orchestrate
the work, the conformance and performance bars, and the CI security rules.
Then read README.md for current status and limits.

## Run

    npm ci --ignore-scripts                # four pinned dev dependencies: typescript, @types/node, pg, @types/pg
    npm run typecheck                      # the core, the Postgres entry, src + test, then scripts
    npm test                               # every test/**/*.test.ts, with node --test
    npm run build && npm run pack:check    # dist/, then inspect and exercise the npm tarball
    npm run lint:workflows                 # CI security invariants (scripts/check-workflows.mjs)
    npm run bench:quick                    # the quick benchmark matrix; bench:ci adds the scaling-shape check (docs/performance.md)
    git clone https://github.com/dogwood-policy/dogwood ../dogwood   # pinned at 51a1647 when measured
    DOGWOOD_REPO=../dogwood npm run conformance
    DOGWOOD_REPO=../dogwood DOGWOOD_BIN=../dogwood/target/release/dogwood node test/validator-parity.ts
    DOGWOOD_BIN=../dogwood/target/release/dogwood node test/validator-gen/run.ts --seed 1 --cases 3000
    DOGWOOD_REPO=../dogwood DOGWOOD_BIN=../dogwood/target/release/dogwood npm run differential -- --seed 1 --cases 5000 --mode gen
    DOGWOOD_REPO=../dogwood npm run fuzz   # 60 s over every parser; 0 findings

Conformance must stay at zero wrong verdicts. `SHOW=100` prints every case.

The Postgres store has its own tests, which need a server (PostgreSQL 14+
binaries installed; no Docker):

    export "$(scripts/pg-test-cluster.sh start | tail -1)"    # throwaway cluster, unix socket only
    npm run test:postgres                                     # test/postgres/*.pgtest.ts
    DOGWOOD_REPO=../dogwood node test/postgres/conformance-pg.ts   # every corpus through Postgres: 0 differ
    scripts/pg-test-cluster.sh stop

## Layout

- src/lexer.ts, parser.ts, ast.ts: policy, Cedar expression and temporal syntax
- src/macros.ts: `def cedar` / `def temporal` checks and expansion, with the reference's node budget
- src/node-size.ts: node counts of expressions and conditions as the reference counts them for its budgets
- src/validate.ts: static checks on temporal conditions (binding, range restriction, types, windows)
- src/temporal-validity.ts: the temporal checks that need request environments (optional reads and `has` guards, scope paths, pins, binders)
- src/cedar-schema.ts: the Cedar schema as Cedar resolves it (types, hierarchy, actions)
- src/typecheck.ts: Cedar's strict-mode validator for scopes and plain `when { ... }`
- src/typecheck-envs.ts: the request environments a policy is type checked in, and how one check
  stands for every environment it cannot tell apart
- src/internal/typecheck-mode.ts: test-only switch that checks every environment one at a time; stubbed
  in the package. test/typecheck-classes.test.ts compares the two ways, finding for finding
- src/internal/unvalidated.ts: the key to loading without validation; tests only, never exported
- src/internal/test-hooks.ts: `unsafeSetTestHooks` (the Postgres store's test clock, hash and lock
  switches); tests only, never exported
- scripts/dist-stubs.mjs: the inert stubs `npm run build` puts in `dist/internal/` in place of those
  two modules, so the published package has no way to skip validation and no test hooks;
  `npm run pack:check` proves it from the installed tarball by importing every shipped file by path
- src/errors.ts: `EngineLimitError` (with a `code`: step budget, hierarchy budget, history gap, full
  queue, stale replay) and `CedarEvaluationError`, the only kind `onPolicyError: 'skip'` may skip
- src/own.ts: own-property reads (`own`, `hasOwn`, `member`, `ownCopy`), `bare` (a class whose
  instances inherit nothing: stored events) and, at its top, the rules that keep every read in
  `src/` from being answered by a prototype
- src/internal/assert-incremental.ts: the assert-mode switch (every decision reached both ways);
  tests only, never exported, stubbed off in the package; test/assert-incremental.ts turns it on
  (`node --import ./test/assert-incremental.ts ...`). The engine reads no environment variable
- src/snapshot.ts: the boundary: the caller's event is read once into a detached copy
  (`StoredEvent`, `StoredEntity`: instances of a bare class, never `{ __proto__: null }`), payloads
  are checked, the reference's bounds on one event are applied, and its size is estimated once
  (`estimateBytes`, an upper estimate of heap: the unit of every byte limit)
- src/trace.ts: the `.log` trace reader: linear, and a line over 16,777,216 code units is refused
- src/limits.ts: the reference's nesting limits (32; 64 in a Cedar schema), as ports of its text scans and tree measure
- src/cedar.ts: Cedar expression evaluator
- src/temporal.ts: past-time evaluation over one partition key's history array by rescanning
  (`Monitor`): the definition, the fallback, and the oracle for incremental.ts
- src/incremental.ts, src/history-index.ts: temporal conditions compiled to plans over per-key
  indexes; `engine.plan()` (docs/incremental.md). The index proposes timepoints, the evaluator
  checks every one; anything it cannot plan is left to `Monitor`
- src/policy-index.ts: finds the policies whose scope can match a request
- src/text-map.ts: `TextMap` and `TextSet`, for tables an event can fill with long keys (V8 in Node 22
  and 24 hashes a string over 16,383 characters by its length alone)
- bench/lib/long-values.ts, test/long-values.test.ts: a long value in every place an event can hold one,
  under every operator, each decided within a bound on processor time
- src/budget.ts: the step budget every part of a decision charges (`EngineLimitError`, `step-budget`);
  the charge table and the measured worst decision are in docs/incremental.md
- src/schema.ts: the run-time view of the Cedar schema (derived from cedar-schema.ts) and Dogwood event schemas
- src/event-schema.ts: the event-schema rules checked against the Cedar schema's actions (the reference's derivation errors)
- src/relativize-budget.ts: the node budget of temporal leaves after pins, counted as the reference spends it
- src/engine.ts: `Engine.process(event)`, `processAsync`; event conformance, pins, decision rule,
  history gaps (`onHistoryGap`, `onRefused`, `gaps`, `acknowledgeGap`);
  `engineCore` (internal) is what the Postgres engine is built from
- src/request-conformance.ts: what fails a decision closed before policies run (scope, request, supplied entities)
- src/store.ts: the history store interface, partition keys, `MemoryStore` (the default). Time,
  eviction, limits and gaps are per partition key; quiet keys are pruned by `Engine.prune`
- src/held-gaps.ts: the gaps an engine keeps itself, in memory, for a store that has no `openGap`
  or whose `openGap` threw (docs/stores.md, the store author's contract)
- src/keyed-queue.ts: per-partition-key serialization inside one process
- src/postgres.ts: the `dogwood-ts/postgres` entry point, `PostgresEngine` (docs/stores.md)
- src/postgres-store.ts, src/codec.ts: the Postgres store (one transaction per event, key lock,
  database clock, retention, byte bounds, gaps, idempotency keys) and the exact event encoding.
  Internal; not reachable through the package's `exports`
- src/window-cache.ts: the Postgres store's per-process cache of decoded events and their
  indexes; the store validates each entry under the key lock (docs/incremental.md)
- src/providers.ts, src/provider-validate.ts: information providers (docs/providers.md)
- src/provider-typecheck.ts: provider calls typed by the Cedar type checker, with their declared output types
- test/conformance.ts, test/cedar-corpus.ts: replay Dogwood's and Cedar's corpora
- test/rhai.ts, test/rhai-providers.ts: test-only interpreter for the corpus's Rhai provider scripts
- test/validator-parity.ts: accept/reject differential against the reference `dogwood validate`
- test/typecheck-cases.ts: hand-written type-check cases; the unit tests and the differential both run them
- docs/validator-audit.md: every load-time diagnostic of the reference, one row each, with the case that raises it and ours; generated, never edited
- test/validator-cases/*.ts: the audit's rows and hand-written cases by stage (`DIAGNOSTICS`, `CASES`); index.ts gathers them, known.ts lists the cases that knowingly differ, audit.ts renders the document, check.ts checks one stage against the reference binary
- test/validator-recorded.ts, test/fixtures/validator-reference.json: the reference's verdict on every hand-written case, recorded; `--record` re-records and rewrites the audit
- test/reference-validator.ts: runs one policy set through the reference CLI and through this package (used by the scripts above and below)
- test/validator-gen/: seeded generator of valid and near-valid policy sets (gen.ts) and its accept/reject differential against the reference (run.ts); test/fixtures/validator-gen-reference.json is one recorded run
- test/reference-differential.ts, test/fixtures/replay-reference.json: fail-closed and name-resolution cases against recorded reference `replay` output
- test/reference-validator-rejections.json: what the reference validator rejects in the passing corpora
  (regenerate with `UPDATE=1` on the differential; conformance reads it)
- test/store.test.ts, test/store-async.test.ts: the store interface, the in-memory store, `processAsync` ordering
- test/hardening.test.ts, test/postgres/hardening.pgtest.ts: one regression test per engine, store and
  package finding of the security review, and the history-gap tests
- test/lost-events.ts: every way the boundary refuses an event, and whether that leaves a gap; a new
  refusal gets a row
- test/heap-accounting.ts, test/heap-accounting.test.ts: counted bytes against measured heap (never
  undercounted); test/trace-linearity.test.ts: the trace reader at n and 4n
- scripts/check-repo-settings.mjs (`npm run check:settings`), scripts/check-release-path.mjs
  (`npm run check:release-path`), scripts/check-agent-credential.mjs (`npm run check:agent-credential`):
  read-only checks of the live repository settings, of the last commits to the release path, and of
  whose credential a session holds (docs/repo-settings.md)
- test/security/replay-findings.ts: replays the review's reproducers, one line per finding
  (needs `npm run build`, and `DOGWOOD_PG_URL` for the store findings)
- test/fixtures/history-gap-differences.json: the corpus cases the default gap denial denies where the
  reference allows; conformance fails if the list changes
- test/postgres/: the Postgres tests (`*.pgtest.ts`, not run by `npm test`) and `conformance-pg.ts`;
  `DOGWOOD_PG_CACHE=off` runs them without the window cache
- test/incremental/: incremental against rescanning evaluation: `equivalence.ts` (`--corpora`,
  `--postgres`, `--seed N --decisions M`), the generator, and the unit tests
- test/budget.test.ts: what the step budget charges, and that the worst decisions are denied promptly
- test/own-reads.test.ts: the type checker over every property read in `src/` (no optional member,
  index signature or computed key read directly); test/pollution.test.ts, test/prototype-probe.ts:
  every property name the source mentions set on `Object.prototype` and `Array.prototype`, same
  outcomes required; test/postgres/security-round2.pgtest.ts: the same through the Postgres store
- test/differential/: generated and mutated cases through the reference CLI and this engine, every
  verdict compared (docs/testing.md): `run.ts` (`npm run differential`), the generators (`gen*.ts`,
  `mutate.ts`), `compare.ts`, `minimize.ts`, `known/` and `closed/` (one reproducer per documented
  and per closed difference), `recorded.test.ts` with test/fixtures/differential-reference.json (the
  reference's answers for 1,000 generated cases, replayed by `npm test`), the optional wasm oracle
- test/fuzz/: the parser fuzzer (`npm run fuzz`), its repeated-construct families, and
  `regressions/`, the fixtures `npm test` replays
- test/property/: properties of the engine on generated cases
- test/reference-agreement.test.ts: regression tests for what the differential found, each checked
  against the reference's recorded answer (test/fixtures/reference-agreement.json; `UPDATE=1` with
  `DOGWOOD_BIN` records again) and against the reference when it is there. No test is skipped
  without the CLI: CI fails on a skipped unit test
- test/depth-limits.test.ts, test/depth-shapes.ts: nesting 100,000 deep of every kind, the limits at
  the reference's numbers, and the linear-time guarantees
- scripts/pg-test-cluster.sh: a throwaway local PostgreSQL cluster for them
- bench/: the benchmark suite (`run.ts`, `scenarios.ts`, `compare.ts`, `lib/`); every scenario by the
  indexed and the rescanning evaluator; results in bench/results/, the scaling-shape baseline CI checks
  in bench/shape-baseline.json. Not in the package. docs/performance.md

## Known gaps in this prototype (BRIEF.md has the full scope)

1. (Done: docs/stores.md.) History store interface, in-memory store and a
   Postgres store: append and decide in one transaction, serialized per
   partition key, stamped by the database, no replay on start. Open there: a
   real failover test, PostgreSQL versions other than 16.
2. (Done: docs/providers.md.) Information providers are TypeScript functions
   behind the reference's `providers.json`.
3. (Done: src/typecheck.ts.) Cedar type checking for scopes and plain `when { ... }`.
4. (Done: docs/incremental.md.) Incremental evaluation, a policy index, a window cache for
   the Postgres store, and a step budget that bounds all of a decision's work.
5. Load test, then an independent security review.

## Rules

- Fail closed: anything that cannot be evaluated is a deny with a reason.
- Do not weaken validation to make a corpus case pass.
- The validator accepts what the reference validator accepts, on every case compared. A change to
  typecheck.ts, cedar-schema.ts, validate.ts or temporal-validity.ts is checked with
  test/validator-parity.ts; a new rule gets a row and cases (one the reference refuses, its nearest
  neighbour the reference accepts) in test/validator-cases/, then
  `DOGWOOD_BIN=... node test/validator-recorded.ts --record`.
- The type checker reads its request environment only through `EnvReader` (src/typecheck-envs.ts), and
  `ClassReader` divides by each answer. A new question gets a case in test/typecheck-classes.test.ts
  that fails without the division.
- A decision fails closed where the reference's does. A change to request-conformance.ts or to
  what engine.ts records gets a case in test/reference-differential.ts, recorded from the reference.
  test/postgres/reference.pgtest.ts runs the same cases through the Postgres store: every store
  records and refuses the same events.
- Evaluation semantics follow the reference interpreter
  (dogwood-language/src/interpreter/eval.rs); check there before changing them.
- The rescanning evaluator is the oracle; a change to the incremental evaluator is checked with
  test/incremental/equivalence.ts.
- No read is answered by a prototype (the rules at the top of src/own.ts): an object the engine
  builds has every member of its type (`x: T | undefined`, never `x?: T`), or is an instance of a
  class made `bare` (stored events); what a caller hands in is read with `own` or copied with `ownCopy`; a key from a policy, schema or trace is looked up
  with `own`. test/own-reads.test.ts and test/pollution.test.ts fail otherwise.
- Work a decision does is charged to its step budget in proportion to the time it takes (a step
  is well under a microsecond). New work gets a row in the charge table of docs/incremental.md and
  a worst case in `bench/lib/budget-worst.ts` (`node --expose-gc bench/run.ts --only probe-budget-worst`).
  Anything proportional to a size the caller chose (a string, a set, parents, tags) is done once a decision
  for each distinct value, or charged per unit of that size; a new operator, or a new place for a value, gets
  a line in `bench/lib/long-values.ts`.
- A verdict is the reference's verdict. A change to evaluation is checked with `npm run differential`
  (`--mode gen` and `--mode mutate`; again in assert mode, `node --import ./test/assert-incremental.ts test/differential/run.ts ...`), and a change to the
  generator with `--record`. A disagreement is fixed from the reference's source with a case in the
  homes above, or listed by name in docs/testing.md with its README entry; it is never made to go
  away by not generating the shape.
- Every parser and walk is linear and bounded: a change to lexer.ts, parser.ts, macros.ts,
  cedar-schema.ts, schema.ts or trace.ts is checked with `npm run fuzz`, and a finding becomes a
  fixture in test/fuzz/regressions/.
- Sizes (`maxEventBytes`, `maxWindowBytes`, `MemoryStore.maxBytes`, the window cache's `maxBytes`,
  Postgres `events.size`) are `estimateBytes`, computed once at the boundary. It may overcount and
  must not undercount; a change to what a stored event holds is checked with
  test/heap-accounting.test.ts, on every Node version CI runs.
- A lost history event always leaves a gap that denies: in the store, or pending in the Postgres
  engine until a confirmed commit settles it, or held by the engine when the store cannot record it.
- A refused event leaves a gap unless its kind is known to be a decision kind, its pinned fields cannot
  be read or contradict the request, or its partition key is longer than `MAX_KEY_LENGTH` (requests on
  such a key are refused too). One refused event costs at most its own key. Text kept with a gap goes
  through `gapCause`, and a message quotes a caller's text through `quotable`.
- The release path is `.github/workflows/release.yml`, `.github/CODEOWNERS` and
  `scripts/release-shape.json`. GitHub does not hold back a pull request from the owner's account
  that touches them (docs/repo-settings.md), so an agent session never merges one without the
  owner's go-ahead for that pull request, and never creates a `v*` tag or approves the
  `npm-publish` environment.
- The core (everything `src/index.ts` reaches) imports nothing: no package and
  no Node built-in. Only `src/postgres.ts` and `src/postgres-store.ts` may use
  Node (`node:crypto`), and nothing may import `pg`: the caller hands in a pool.
- The Postgres store may return `allowed: true` only after a confirmed COMMIT,
  and takes its timestamps from the database. The one way to feed it a clock is
  `unsafeSetTestHooks` in `src/internal/test-hooks.ts`, for tests; never export
  it, and keep its stub in `scripts/dist-stubs.mjs` inert.
- A partition key with a known gap in its history (a refused history-only
  event) denies by default (`onHistoryGap: 'deny'`). The reference reports and
  carries on, so a comparison of verdicts with the reference or its corpora
  runs with `onHistoryGap: 'report'` and says so (`test/conformance.ts`,
  `test/postgres/conformance-pg.ts`). `test/conformance.ts` also replays every
  case under the default and pins the cases that then differ;
  `test/reference-differential.ts` runs under the default and lists each gap
  denial as a by-design difference.
