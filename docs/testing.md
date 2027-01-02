# Testing

dogwood-ts is checked against the reference implementation,
[dogwood](https://github.com/dogwood-policy/dogwood), pinned at commit
`51a1647ba86f7d6235d7ec6a8dc417de015abbb6` (dogwood-language 1.3.0, Cedar
4.16.0). This page says what each suite checks, how to run it, and where the two
implementations differ on purpose.

- [The suites](#the-suites)
- [Setting up the reference](#setting-up-the-reference)
- [Conformance](#conformance)
- [The validator](#the-validator)
- [Differential testing](#differential-testing)
  - [What is compared](#what-is-compared)
  - [What is generated](#what-is-generated)
  - [What is not generated](#what-is-not-generated)
  - [Documented differences](#documented-differences)
  - [The reference CLI has no step budget](#the-reference-cli-has-no-step-budget)
  - [The wasm build as a second oracle](#the-wasm-build-as-a-second-oracle)
- [Recorded reference answers](#recorded-reference-answers)
- [Incremental against rescanning evaluation](#incremental-against-rescanning-evaluation)
- [Information providers](#information-providers)
- [The Postgres store](#the-postgres-store)
- [Property tests](#property-tests)
- [Fuzzing the parsers](#fuzzing-the-parsers)
- [Depth limits](#depth-limits)
- [Budget, memory and hardening tests](#budget-memory-and-hardening-tests)

## The suites

| Command | What it checks | Needs |
|---|---|---|
| `npm test` | every `test/**/*.test.ts`: unit, property and regression tests, and the recorded answers of the reference | nothing |
| `npm run typecheck` | the core, the Postgres entry, tests, scripts and benchmarks | nothing |
| `npm run conformance` | Dogwood's and Cedar's corpora, every verdict | `DOGWOOD_REPO` |
| `npm run differential -- ...` | generated and mutated cases through both implementations | `DOGWOOD_BIN`; `DOGWOOD_REPO` for the modes that use the corpora |
| `node test/validator-parity.ts` | what loads and what is refused, on every corpus and hand-written case | `DOGWOOD_REPO`, `DOGWOOD_BIN` |
| `node test/validator-gen/run.ts --seed 1 --cases 3000` | the same on generated policy sets | `DOGWOOD_BIN` |
| `node test/incremental/equivalence.ts ...` | the incremental evaluator against the rescanning one | `DOGWOOD_REPO` for `--corpora` |
| `npm run fuzz` | every parser: crashes, hangs, super-linear time | optionally `DOGWOOD_REPO`, for more seeds |
| `npm run test:postgres` | the Postgres store | `DOGWOOD_PG_URL` |
| `node test/postgres/conformance-pg.ts` | the corpora through the Postgres store | `DOGWOOD_PG_URL`, `DOGWOOD_REPO` |
| `npm run build && npm run pack:check` | the npm tarball, installed and exercised | nothing |

`npm test` needs no reference binary: what the reference answers is
[recorded](#recorded-reference-answers). One test, over the provider cases that
must be rejected, reads the reference's corpora and is skipped unless
`DOGWOOD_REPO` is set. CI sets it, and fails on a skipped test.

CI runs `typecheck`, `npm test`, the package check, conformance, the equivalence
runs, the recorded differential in [assert mode](#assert-mode) and the fuzzer on
Node 22, 24 and 26, and the Postgres suites with the window cache on and off. It
does not build the reference, so the live differentials are run by hand.

## Setting up the reference

```sh
git clone https://github.com/dogwood-policy/dogwood ../dogwood
git -C ../dogwood checkout 51a1647ba86f7d6235d7ec6a8dc417de015abbb6
(cd ../dogwood && cargo build --release -p dogwood-cli)      # builds target/release/dogwood
export DOGWOOD_REPO=$PWD/../dogwood DOGWOOD_BIN=$PWD/../dogwood/target/release/dogwood
```

The corpora in that checkout are read as data and never executed. The CLI is the
only thing that is run.

## Conformance

`npm run conformance` replays every trace of the reference's corpora and Cedar's,
and fails on any wrong verdict. `SHOW=100` prints every case.

Because the reference reports a refused history event and carries on, verdicts are
compared under `onHistoryGap: 'report'`. Every case is also replayed under the
default, `'deny'`, and the cases that then differ are pinned in
`test/fixtures/history-gap-differences.json`: the run fails if that list changes.

## The validator

Whatever the reference's validator accepts or refuses, this one must too.

- `test/validator-cases/` has a row for every load-time diagnostic of the
  reference, with the cases that raise it. [validator-audit.md](validator-audit.md)
  is generated from it and lists every row, including those that differ by design.
- `test/validator-parity.ts` runs every corpus case and hand-written case through
  both. `SHOW=all` lists them. `UPDATE=1` rewrites
  `test/reference-validator-rejections.json`, which conformance reads.
- `test/validator-recorded.ts --record` records the reference's verdict on each
  hand-written case and rewrites the audit; `npm test` compares with the
  recording.
- `test/validator-gen/run.ts` compares generated valid and near-valid policy sets.
  `--case N` runs one case, `--minimize N` bounds how many disagreements are
  minimized (default 40), `--jobs N` the reference processes at once (default 6),
  `--dump FILE` writes the disagreements, and `--record` records a run for
  `npm test`.

## Differential testing

```sh
npm run differential -- --seed 1 --cases 5000 --mode gen            # generated cases
npm run differential -- --seed 1 --cases 2000 --mode mutate         # mutants of the corpus cases
npm run differential -- --seed 1 --cases 5000 --mode mutate-schema  # the same cases with the schemas mutated
npm run differential -- --mode corpus                               # the corpus cases as they are
npm run differential -- --replay <reproducer directory>             # one case again
```

Everything is deterministic from `--seed`.

| Flag | Meaning |
|---|---|
| `--jobs N` | reference processes at once, at most 6 |
| `--timeout MS` | time one reference process gets, 20 s by default |
| `--only TEXT` | only cases whose id or one of whose features contains TEXT |
| `--strict` | count the documented differences as disagreements |
| `--max-repros N`, `--no-minimize` | how many reproducers to write, and whether to minimize them |
| `--scratch DIR`, `--out DIR` | where the case files go (also `DOGWOOD_SCRATCH`), and where reproducers go |
| `--oracle cli\|wasm\|both` | what to compare with ([below](#the-wasm-build-as-a-second-oracle)) |
| `--record`, `--verbose` | write the [recording](#recorded-reference-answers); print more |

`FEATURES=1` prints the reference's accept rate for every generator feature. Case
files go in a directory of the run's own, under a random name and readable by its
user only, which is removed at the end unless it holds a reproducer.

Each case gets one result:

| Result | Meaning | Fails the run |
|---|---|---|
| `agree` | both refuse the policy set; or both accept it, refuse the same events, and give the same verdict, determining policies and "had an evaluation error" flag at every decision | no |
| `verdict-disagree`, `accept-reject-disagree` | they do not. A minimized reproducer is written and its path printed | yes |
| `ours-crash` | something other than a `DogwoodError` escaped | yes |
| `known-difference` | the [documented difference](#documented-differences), and nothing else | no |
| `reference-error` | the reference timed out or printed something unreadable. Named in the report, and in no total of compared cases | no |
| `generator-invalid` | neither side can parse the trace | no |

The run prints how many accepted cases produce both ALLOW and DENY, because a run
whose cases are all denied proves little.

### What is compared

dogwood-ts runs every case three times:

1. **As the reference's CLI reports**: `onPolicyError: 'skip'` and
   `onHistoryGap: 'report'`. Every decision must equal the reference's.
2. **With the fail-closed rule**: `onPolicyError: 'deny'`. Every decision must
   equal the reference's after its own fail-closed rule (any error is a deny by no
   rule), which its language bindings apply.
3. **With every option at its default.** This may differ from the second run only
   in decisions denied with the code `history-gap`, which are counted. A decision
   denied with `step-budget` fails the run.

In the first two the history cap is raised to 1,000,000 events and the step budget
to 50,000,000. `monotonicTime: false` is used only when the trace has backwards
timestamps. Decisions are reached by the incremental evaluator wherever it
applies; in [assert mode](#assert-mode) by both.

### What is generated

**`gen`** builds each case from the seed (`test/differential/gen*.ts`): a Cedar
schema, a built-in, unpinned or custom event schema, policies with every scope
form, Cedar conditions, every temporal operator and macros in both dialects, and a
trace of up to 60 events with timestamps on and around the policy's own window
edges. Low rates of invalid input are deliberate: 3% of cases add another schema
declaration, usually one Cedar refuses; 4% of clauses nest close to the depth
limit; in one trace in five some events are faulty.

**`mutate`** applies one to three mutations to a corpus case that needs no
provider: constants, windows, operators, effects, event kinds, binders, timestamps,
values, entity data, and syntax damage to policies (12% of mutants) and trace lines
(8%). `--only mutation:binding` selects the edits to a condition's variables.

**`mutate-schema`** leaves the policy and trace alone and makes one to three edits
to the Cedar schema or the event schema. Both sides refuse about 94% of these
mutants, and must refuse the same ones.

### What is not generated

"No disagreements" says nothing about these. Where another suite covers one, it is
named.

- Information providers ([their own comparison](#information-providers)), and
  corpus cases that need them.
- The Postgres store ([its own suites](#the-postgres-store)).
- Policy templates (`?principal`), which dogwood-ts does not support.
- More than one namespace per schema, cross-namespace references and entity tags
  (`test/reference-agreement.test.ts` and the audit's `cedar-schema` cases).
- Arithmetic inside temporal comparisons, which the pinned reference build refuses.
- Deeply nested `formerly` and macro calls, which the reference does not finish
  ([below](#the-reference-cli-has-no-step-budget)). It takes 3.4 s for a macro call
  inside a call's argument 18 levels deep and 13 s at 20.
- Timestamps beyond 2^53, which dogwood-ts refuses; duplicate record fields in a
  trace line and empty set literals in policies, which the reference refuses; and
  entity or action ids with parentheses, which its trace reader misreads.
- Histories over 60 events. Performance is in [performance.md](performance.md).
- In `gen` mode, ill-typed conditions and broken variable binding beyond a few
  deliberate mistakes, action literals inside temporal conditions, attributes typed
  `Action`, nested record groups in event schemas, and event-schema fields typed by
  a common type. The validator audit and `mutate-schema` cover the type rules, and
  `mutate` the binding rules.
- Several policy files, policy ids beyond `@id`, and annotations in general.

### Documented differences

**`unordered-history`.** With `monotonicTime: false` and an event schema in which
every kind shares a pin, a decision that reaches a temporal condition using
`previous` or `since`, on a key whose timestamps go backwards, is denied here with
the code `unordered-history`. The reference's `replay` decides it, over a formula
rewritten for one global history, and its own partitioned engine reads such a
history differently. `formerly`, and every operator under a schema without such a
pin, is decided as `replay` decides it. By default neither dogwood-ts nor the
reference's live authorizer accepts backwards timestamps at all.

Only decisions that carry the code are excused. Every other decision of the trace
must agree. The reproducer is `test/differential/known/unordered-history/`, and
`test/differential/known.test.ts` fails if it stops being exactly this difference:
then delete the directory, its entry in `compare.ts` and this paragraph.

**`history-gap`.** Under the default `onHistoryGap: 'deny'`, a decision after a
refused history-only event on the same key is denied where the reference decides
([stores.md](stores.md#history-gaps)). These are counted in the third run.

**An event of an undeclared kind.** The reference lists it as rejected; dogwood-ts
also returns a deny for it. The harness checks that it was neither recorded nor
allowed, and compares it as a rejection.

**Error text** is not compared, only whether a decision had an error.

`test/differential/closed/` holds reproducers on which the two implementations must
agree.

`test/reference-differential.ts` covers by hand how malformed requests fail closed,
what enters history and how names resolve. Of its 434 cases 377 match the reference
and 57 differ by design, each listed with the reference's verdict: 52 of its 180
`unordered:` cases, all denied here as `unordered-history`, and the rest, gap
denials among them.

### The reference CLI has no step budget

`formerly` nested n deep costs (history length)^n. On a 30-event trace the
reference CLI needs 1 s at 6 levels, 5 s at 7, 23 s at 8, and does not finish in
two minutes at 11. The same happens with `previous` nested 11 to 15 deep around
another past-time operator. dogwood-ts stops at its step budget and denies with the
code `step-budget`.

So the generator nests `previous`, not `formerly`, near the depth limit, and a few
cases in ten thousand still end as `reference-error` by timeout. Case 481 of seed
31337 is an example that reproduces alone. A `reference-error` of another shape, or
one that is not a timeout, needs looking into.

### The wasm build as a second oracle

`--oracle wasm` compares against the published `@aws/dogwood-wasm@1.2.0`
(Apache-2.0). It is not a dependency. Install it outside the repository:

```sh
mkdir -p "$DIR" && cd "$DIR" && npm install --ignore-scripts @aws/dogwood-wasm@1.2.0
export DOGWOOD_WASM_DIR="$DIR"
```

It runs in a child process without network (`unshare -rn`) under Node's permission
model, with read access to its own files only. If `unshare -rn` is not available
the oracle refuses to start.

It is another language version (dogwood-language 1.2.0, Cedar 4.14.0), so a
difference from it is evidence, not a verdict. `--oracle both` says for each
whether dogwood-ts agrees with the pinned CLI. Two version splits are known: the
wasm build refuses a trailing comma in an `appliesTo` list, and refuses to order two
decimals in a temporal comparison.

## Recorded reference answers

`npm test` needs no reference binary because its answers are in `test/fixtures/`,
each with a digest of what was asked. Where the CLI is available, the tests of the
last two rows ask it again and fail if the recording is out of date. Record again
with `DOGWOOD_BIN` set:

| What is recorded | Command |
|---|---|
| The 1,000 cases `gen` mode writes from seed 1 | `node test/differential/run.ts --seed 1 --cases 1000 --mode gen --record` |
| Hand-written validator cases, and the audit | `node test/validator-recorded.ts --record` |
| A generated validator run | `node test/validator-gen/run.ts --record` |
| Fail-closed and name-resolution cases | `node test/reference-differential.ts --record` |
| Provider cases | `node test/provider-differential.ts --record <reference binary>` |
| The known and closed reproducers | `UPDATE=1 node --test test/differential/known.test.ts` |
| 265 questions about single policy sets, schemas and traces | `UPDATE=1 node --test test/reference-agreement.test.ts` |

The first is written only if the run has no disagreement.

## Incremental against rescanning evaluation

The rescanning evaluator is the definition
([incremental.md](incremental.md#the-idea)). `test/incremental/equivalence.ts` runs
two engines side by side and compares every outcome: allowed, determining rules,
errors, code, recorded or refused, and the gap a refusal left.

```sh
node test/incremental/equivalence.ts --corpora                    # every corpus trace, under five option variants
node test/incremental/equivalence.ts --corpora --postgres         # through two Postgres stores, cache on and off
node test/incremental/equivalence.ts --seed 1 --decisions 50000   # generated policy sets and traces
```

The generated traces cover window edges, equal and backwards timestamps, eviction,
thresholds at exactly N, tiny step budgets, values that are not keyable, shadowed
binders and refused events. `test/incremental/incremental.test.ts` covers the plan
report, index maintenance, wrong indexes and the policy index.

### Assert mode

In assert mode every decision is reached both ways, and a difference is a deny whose
error begins `INCREMENTAL EVALUATION MISMATCH`. Load
`test/assert-incremental.ts` first:

```sh
NODE_OPTIONS="--import=$PWD/test/assert-incremental.ts" npm test
node --import ./test/assert-incremental.ts test/conformance.ts "$DOGWOOD_REPO"
node --import ./test/assert-incremental.ts test/differential/run.ts --seed 1 --cases 5000 --mode gen
```

It is a switch for this repository's tests. The published package has an inert stub
in its place, and the engine reads no environment variable.

## Information providers

The corpora ship their providers as Rhai scripts. `test/rhai.ts` interprets the
subset of Rhai they use and `test/rhai-providers.ts` wraps each script as a
`ProviderImplementation`, so `npm run conformance` runs them unmodified through the
public interface. The interpreter reads a script as data; a script can reach nothing
but its own values and three regex functions. Anything the interpreter does not
implement exactly makes the case "not loaded", which fails the run.

- `DOGWOOD_PROVIDER_EVALUATION=reached` replays the same corpora with
  `evaluation: 'reached'`.
- `node test/provider-rejects.ts <dogwood checkout>` prints this package's message
  beside the reference's for the 50 provider cases that must be rejected.
- `test/provider-differential.ts` holds 10 further cases (output type checks, enums,
  sets, argument forms, method chains), compared line by line with the reference's
  recorded output. All 10 match.

What this does not show:

- The interpreter is not Rhai. A script it computed differently would show only if a
  verdict changed.
- Script error text and the reference's sandbox limits are not compared.
- It says nothing about a given TypeScript provider.

## The Postgres store

The tests need a server. To run them against a throwaway local cluster, on a unix
socket only:

```sh
export "$(scripts/pg-test-cluster.sh start | tail -1)"   # sets DOGWOOD_PG_URL
npm run test:postgres
DOGWOOD_REPO=/path/to/dogwood node test/postgres/conformance-pg.ts
scripts/pg-test-cluster.sh stop
```

The script needs the server binaries of PostgreSQL 14 or later (`initdb`, `pg_ctl`,
`psql`). It looks in `PG_BINDIR`, then PATH, then `pg_config --bindir`, then
`/usr/lib/postgresql/*/bin`. The cluster lives in `DOGWOOD_PG_DIR`, by default
`${TMPDIR:-/tmp}/dogwood-ts-pg-test`, and `stop` deletes it. Without
`DOGWOOD_PG_URL` the tests fail; they do not skip.

| File in `test/postgres/` | Covers |
|---|---|
| `store.pgtest.ts` | [guarantees](stores.md#guarantees) 1 to 8 |
| `providers.pgtest.ts` | guarantee 9: providers inside the transaction |
| `idempotency.pgtest.ts` | guarantee 10: replays, unknown commits, simultaneous duplicates |
| `hardening.pgtest.ts`, `security-round2.pgtest.ts` | guarantees 11 and 12, gaps through every failure, byte bounds, prototype pollution |
| `serialization.pgtest.ts` | many simultaneous requests on one key from several pools and processes, against a policy that allows exactly K; `DOGWOOD_PG_SERIAL_ITERATIONS` rounds (default 200). It also checks that the test fails with the lock turned off |
| `cache.pgtest.ts` | the window cache and what it notices |
| `reference.pgtest.ts` | the cases of `test/reference-differential.ts` |
| `conformance-pg.ts` | every Dogwood corpus; each outcome must equal the in-memory engine's |

`DOGWOOD_PG_CACHE=off` runs them without the window cache.

## Property tests

`test/property/` checks statements that hold for any policy set and trace, on
generated cases. `PROPERTY_CASES` (default 150) and `PROPERTY_SEED` scale it.

- The same events give the same outcomes.
- An erroring policy denies by default. Under `onPolicyError: 'skip'` it is the one
  that is lost, even when it is a `forbid`.
- `forbid` always wins, and adding a `permit` never denies more when erroring
  policies are skipped.
- Events of other partition keys never change a key's decisions.
- History older than every window, or dropped past `max_horizon`, never changes a
  decision.
- A rejected history-only event changes nothing under `onHistoryGap: 'report'`. By
  default it denies what follows on its key and changes nothing else.
- A full key drops nothing, and allows no request whose event is not in history. A
  budget of one step never allows what the full budget denies.

## Fuzzing the parsers

```sh
npm run fuzz                    # every target for 60 s, seed 1, nothing saved: what CI runs
node test/fuzz/run.ts --target policy|schema|event-schema|trace|all --seconds N --seed S
     [--max-nesting K] [--max-length N] [--hang-ms N] [--time-factor K]
     [--table] [--no-families] [--out DIR] [--no-save]
```

Each target runs the parser and what is downstream of it: loading an engine,
validating, replaying a fixed trace. First come 117 families of repeated constructs,
each at 100,000 repetitions and timed at n, 2n and 4n; then byte-level and
token-aware mutation of the seeds. A finding is any of:

- something other than `DogwoodError` escapes, or the worker dies;
- `Engine.process` gives an internal JavaScript error as its deny reason;
- a malformed result, or an error message out of proportion to its input;
- an input takes longer than 100 ms plus 0.01 ms per character (times
  `--time-factor`, which is 3 in `npm run fuzz`), three times over;
- t(4n)/t(n) is above 9, with t(4n) at least 20 ms, and confirmed at a larger size;
- more than 256 MB of heap growth after a collection.

Findings are saved as fixtures in `test/fuzz/regressions/`, which `npm test` replays
along with 250 mutated inputs per target. Provider declarations, the `macros` option
as a target of its own, and long traces are not fuzzed.

## Depth limits

Every kind of nesting is bounded before anything recurses. Input nested 100,000 deep,
of every kind, raises a `DogwoodError` (`test/depth-limits.test.ts`). The limits are
the reference's (`src/limits.ts`) except where the table says otherwise:

| What | dogwood-ts | Reference |
|---|---|---|
| Policy text: open `(`, `[`, `{` plus open `if`s | 32 | 32 |
| The body of a temporal block or of a `def temporal`: brackets plus `exists`, `where`, `formerly`, `previous`, `since`, `count`, `sum`, `for` | 32 | 32 |
| The tree of a condition, a scope operand, a `def cedar` body, a temporal block, a `def temporal` body | 32 | 32 |
| The tree of a condition once its macros are expanded | 32 | 32 |
| Event schema brackets | 32 | 32 |
| Cedar schema: `(`, `[`, `{`, `<` open at once | 64 | 64 |
| What an event schema spreads (`input`, `output`), with common types followed | 64 deep, 10,000 fields | the same |
| A schema type, counted through the common types it names | 200 levels (**by design**, audit row `cedar-schema-116`) | none |
| A chain of common types that only alias one another | any length | any length |
| Steps down the schema's entity and action hierarchies for one policy set | 1,000,000, `hierarchy-budget` (**by design**, audit row `cedar-schema-117`) | none |
| A value in a trace line or in an event passed to `process` | 128 | 128 |
| `providers.json`: arrays and objects inside one another | 127 | 127 |
| Macro expansion | 1,000,000 nodes for the set | the same |
| A type printed in a diagnostic | 1,000 nodes, then `<truncated>` | 1,000 |

`test/depth-shapes.ts` lists 20 nesting shapes with the deepest nesting the reference
accepts for each. dogwood-ts accepts exactly the same depth for all 20.

## Budget, memory and hardening tests

| File in `test/` | Checks |
|---|---|
| `budget.test.ts` | what the [step budget](incremental.md#the-step-budget) charges, and that the worst decisions are denied promptly |
| `long-values.test.ts` | a long value in every place an event can hold one, read many times by every operator, within a time bound |
| `heap-accounting.test.ts` | counted bytes against measured heap: never undercounted |
| `trace-linearity.test.ts` | the trace reader is linear |
| `own-reads.test.ts`, `pollution.test.ts` | no read in `src/` is answered by a prototype |
| `store.test.ts`, `store-async.test.ts` | the store interface, the in-memory store, `processAsync` ordering |
| `hardening.test.ts` | one regression test per engine, store and package finding of the [security review](security-review.md) |
| `security/replay-findings.ts` | replays the review's reproducers, one line per finding (run with `node`; needs `npm run build`, and `DOGWOOD_PG_URL` for the store findings) |
