# Testing against the reference

dogwood-ts is checked against the reference implementation
([dogwood](https://github.com/dogwood-policy/dogwood), pinned at commit
`51a1647ba86f7d6235d7ec6a8dc417de015abbb6`: dogwood-language 1.3.0, Cedar 4.16.0).
The corpora are the floor (`npm run conformance`), the validator audit
(`docs/validator-audit.md`) covers what loads, and `docs/incremental.md` covers
the incremental evaluator against the rescanning one. This page is about the
rest: generated cases through both implementations, properties, and fuzzing.

| What | Where | Needs the reference | In `npm test` |
|---|---|---|---|
| Differential testing: generated and mutated cases, both implementations, every verdict compared | `test/differential/`, `npm run differential` | yes | 1,000 generated cases against a recording of the reference (`recorded.test.ts`); the known and closed reproducers |
| Property tests: things that must hold for any policy set and trace | `test/property/` | no | yes |
| Parser fuzzing: crashes, hangs, super-linear time | `test/fuzz/`, `npm run fuzz` | no (the corpora add seeds) | the regression fixtures and a short fixed-seed run |
| Depth limits, and regression tests for what the above found | `test/depth-limits.test.ts`, `test/reference-agreement.test.ts` | no (every expectation is checked against a recording of the reference's answer, and against the reference itself when it is there) | yes |

No test here is skipped where there is no reference binary (a CI runner has
the reference's checkout as data, not its CLI): what the reference answers is
recorded in `test/fixtures/`, by a digest of what it was asked, and a test
that has the CLI asks it again and fails if the recording is out of date.

Nothing here adds a dependency. Everything is deterministic from `--seed`.

## Setting up the reference

```
git clone https://github.com/dogwood-policy/dogwood ../dogwood
git -C ../dogwood checkout 51a1647ba86f7d6235d7ec6a8dc417de015abbb6
(cd ../dogwood && cargo build --release -p dogwood-cli)      # builds target/release/dogwood
export DOGWOOD_REPO=$PWD/../dogwood DOGWOOD_BIN=$PWD/../dogwood/target/release/dogwood
```

The corpora in that checkout are read as data and never executed. The CLI is
the only thing that is run, each time with a timeout (`--timeout`, 20 s by
default) and at most `--jobs` processes at once (6 at most). When the driver
is interrupted or terminated it stops the reference processes it started: the
reference has no step budget, and a replay left behind can run for hours.

CI does not build the reference (it has no Rust toolchain, and fetches the
reference as data only). What CI runs is the recording: see "The recording"
below.

## Differential testing

```
npm run differential -- --seed 1 --cases 5000 --mode gen            # generated cases
npm run differential -- --seed 1 --cases 2000 --mode mutate         # mutants of the shipped corpus cases
npm run differential -- --seed 1 --cases 5000 --mode mutate-schema  # the same cases with the schemas mutated
npm run differential -- --mode corpus                               # the corpus cases as they are
npm run differential -- --replay <reproducer directory>             # one case again
node --import ./test/assert-incremental.ts test/differential/run.ts --seed 1 --cases 5000 --mode gen   # and every decision by the rescan too
```

(`npm run differential` is `node test/differential/run.ts`.) Other flags:
`--oracle cli|wasm|both`, `--jobs N` (at most 6), `--timeout MS`, `--strict`
(count the documented differences as disagreements), `--max-repros N`,
`--no-minimize`, `--only TEXT` (cases whose id or one of whose features
contains TEXT), `--scratch DIR`, `--out DIR`, `--verbose`, `--record`;
`FEATURES=1` prints the reference's accept rate for every generator feature.

The reference reads files, so the driver writes each case to disk. The files
go in a directory of the run's own, created under a random name and open to
the user who runs it and to nobody else: under `--scratch DIR` (or
`$DOGWOOD_SCRATCH`) when one is given, and under the system's temporary
directory otherwise. Nothing is ever written to a fixed name in a shared
directory, where another user of the machine could have put something first.
Reproducers are written beneath the run's directory, or in `--out DIR` when
you want them in a place you choose (a reproducer of the same name there is
overwritten). The path of every reproducer is printed, `--replay` takes that
path, and when the run ends its directory is removed unless a reproducer is
in it.

For every case the driver writes the files, runs the reference (`validate`,
then `replay`), runs dogwood-ts in process, and classifies the pair:

- **agree**: both reject the policy set, or both accept it and give the same
  verdict, the same determining policies and the same "had an evaluation
  error" flag at every decision, and reject the same events.
- **verdict-disagree**, **accept-reject-disagree**, **ours-crash** (anything
  but a `DogwoodError` escaped): failures. The exit status is non-zero, and a
  minimized reproducer directory is written (policy, schemas, trace, both
  outputs, the original case) and its path printed.
- **reference-error**: the reference timed out or printed something
  unreadable. Not a disagreement and not a comparison: the case is named in
  the report, its files are kept, and no total of compared cases or decisions
  includes it. See "The reference CLI has no step budget".
- **generator-invalid**: the reference cannot parse the trace, and neither
  can dogwood-ts. (If dogwood-ts reads a trace the reference cannot, that is
  an accept-reject disagreement.)
- **known-difference**: one of the differences documented below, and nothing
  else.

Every run prints how many cases both sides accepted and, of those, how many
produce both ALLOW and DENY, because a run whose cases are all rejected or all
denied proves little. The totals must add up to the number of cases, or the
run fails.

### What is compared, and under which options

dogwood-ts runs every case three times, and every run prints which:

1. **As the reference's CLI reports.** `onPolicyError: 'skip'` (the CLI prints
   Cedar's decision: an erroring policy is skipped) and `onHistoryGap:
   'report'` (the reference reports a refused history event and carries on).
   Every decision must equal the reference's.
2. **With the fail-closed rule.** `onPolicyError` at its default, `'deny'`:
   every decision must equal the reference's after the reference's own
   fail-closed rule (any error makes the decision a deny by no rule), which is
   what its language bindings apply.
3. **With every option at its default**, `onHistoryGap: 'deny'`, the history
   cap and the step budget included. This run may differ from the second only
   where a decision is denied with the code `history-gap` (README, "A refused
   history event locks its key"); the run prints how many decisions that is.
   Any other difference is a disagreement. A decision denied with the code
   `step-budget` is counted apart and fails the run: the reference has no
   budget, so a generated case that runs out of steps here while the
   reference answers is a finding to look at, not a difference to file.

In the first two runs the history cap and the step budget are raised
(1,000,000 events, 50,000,000 steps), so that they are about semantics.
Backwards timestamps are allowed in the comparison only when the generated
trace has them (`monotonicTime: false`), since the CLI accepts any order.

Every run uses the engine as it ships, so decisions are reached by the
incremental evaluator wherever it applies. With `test/assert-incremental.ts`
loaded first (`node --import ./test/assert-incremental.ts ...`; the engine
reads no environment variable) every decision is also reached by the rescan, and a difference between the two
is a deny with an error, which then differs from the reference and is
reported like any disagreement.

### The recording

`test/fixtures/differential-reference.json` holds what the reference answers
for the 1,000 cases `gen` mode writes from seed 1: for each, that it refused
the policy set, or every verdict it gave (time point, ALLOW or DENY,
determining policies, whether it reported an evaluation error) and the events
it refused. `test/differential/recorded.test.ts` regenerates the cases,
checks a digest of them against the recording, and compares all three runs
with it, on every `npm test`; CI runs it a second time with
`--import ./test/assert-incremental.ts`. After a change to the generator:

```
DOGWOOD_BIN=... node test/differential/run.ts --seed 1 --cases 1000 --mode gen --record
```

which writes the file only if the run has no disagreement.

Two smaller recordings work the same way, each written by its own test file
with `UPDATE=1` and `DOGWOOD_BIN` set: the reference's outcome for each known
and closed reproducer (`node --test test/differential/known.test.ts`), and
its answer to each of the 265 questions `test/reference-agreement.test.ts`
puts to it (whether it loads a policy set, a schema or an event schema; its
verdicts for a trace).

### What is generated

`gen` mode builds each case from a seed (`test/differential/gen*.ts`, PRNG in
`prng.ts`):

- **Cedar schema**: one namespace (plain or `A::B`), principal and resource
  entity types with attributes, an entity hierarchy, enumerated entity types,
  action groups, actions with `input`/`output` context records (optional
  fields, an optional `input`, type aliases, trailing commas, awkward names and
  ids). 3% of cases add one more declaration: usually one Cedar's schema
  parser refuses (an undeclared type, a duplicate, a reserved or recursive
  type, a bad `appliesTo`, an action cycle, an empty enum), sometimes a
  harmless one that exercises name resolution.
- **Event schema**: the built-in one, an unpinned one, or a custom one: renamed
  kinds, an extra history-only kind, a second decision kind, pins on the
  principal, the resource, a context attribute, a nested context attribute, or
  on only some kinds, `max_window` and `max_horizon`.
- **Policies**: `permit`/`forbid`, every scope form, `when`/`unless`, one to
  three clauses; Cedar conditions (comparison, arithmetic including overflow,
  `like`, `has`, `is`, `in`, `if`, sets, decimal, datetime, duration and ip
  values, entity attributes); temporal conditions with every operator
  (`formerly`, `previous`, `since`, `exists`, `tp`, `count`, `sum`, count
  distinct, negation, joins and anti-joins, refinements, nested operators,
  `principal.x` terms) and window units; Cedar and temporal conditions in one
  clause; user macros in both dialects, a macro library file, and the default
  library. 4% of clauses are nested close to the depth limit (22 to 36 levels
  of parentheses, `!`, `&&`, `if` or `previous`), so both sides must draw the
  accept/reject line at the same depth.
- **Deliberately invalid input**, at low rates: unknown entity types, ill-typed
  Cedar, unguarded optional reads, zero, negative, oversized and malformed
  windows, a macro that calls a macro, entity-type mismatches in predicates.
- **Traces**: up to 60 events over several principals, resources and
  partition keys; requests, responses, errors and custom kinds; equal
  timestamps, gaps, timestamps placed exactly on, just inside and just outside
  the policy's own window edges; negative timestamps and ones near 2^53;
  values at type boundaries (the ends of the 64-bit range, empty strings and
  sets, unicode, escapes); optional fields absent; entity data absent; events
  of an unknown kind or action; payloads repeated so that aggregates reach
  their thresholds exactly. In one trace in five, some events are faulty: a
  field of the wrong type, missing or undeclared, a principal the action does
  not allow, a timestamp that goes backwards, and entity data the schema does
  not allow (an attribute of the wrong type, missing or undeclared, a parent
  of a type the entity may not be in, an entity of an undeclared type, data
  for an undeclared action).

`mutate` mode reads every shipped corpus case that does not need information
providers, round-robin, and applies one to three mutations: policy constants,
strings and entity ids, window sizes and units, comparison, boolean and
temporal operators, negation, effect, `when`/`unless`, event kinds, wildcards,
token-level syntax damage (12% of mutants), and in the trace: timestamps moved
to a window edge, nudged, tied or shifted, events duplicated, dropped or
swapped, integer, string, boolean and entity values changed, a value replaced
by one of another type, and entity data the schema does not allow added. 8%
of mutants instead damage the syntax of one trace line (a token dropped,
doubled, swapped or inserted, a number respelt, white space of nine kinds put
after a word or at any character, a line cut short, two lines joined). And
one mutant in twelve of a case that declares a variable gets a single edit to
its binding structure (`--only mutation:binding` selects them): a binder
renamed to another binder's name, a request variable or a fresh name; a
binder's type changed; a use of a variable replaced by another variable, a
constant or a wildcard, or a constant by a variable; the variable of a `tp`
changed. Most of these break a rule of the reference's checker and both sides
must refuse them.

`mutate-schema` mode leaves the policy and the trace of each corpus case alone
and makes one to three edits to its Cedar schema or (one mutant in five, when
the case has one) its event schema: a token dropped, doubled or swapped with
its neighbour, a type name replaced by another name from the file or by a
built-in, a keyword replaced, punctuation changed, a statement dropped or
repeated, a number changed. Most mutants are refused by both sides (about 94%),
which is the point: the two must refuse the same ones. The rest change what a
field or an attribute is, so the unchanged policy is now ill-typed in some
particular way, or the unchanged trace no longer conforms.

### What is not generated

Stated plainly, so that "no disagreements" is not read as more than it is:

- **Information providers.** The reference runs a provider as a Rhai script
  and dogwood-ts as a TypeScript function, so a generated case would need
  each provider written twice; none is generated (`gen.ts` has a marked
  `TODO(providers)`), and the corpus cases that need providers are counted
  as "not run (TODO providers)" in `corpus` mode and skipped as mutation
  bases. Those cases are compared with the reference, unmutated, by
  `test/provider-corpus.test.ts`, `test/provider-differential.ts` and the
  validator differential.
- **Policy templates** (`?principal`), which dogwood-ts does not support.
- **More than one namespace per schema**, cross-namespace references, and
  entity tags. (`test/reference-agreement.test.ts` and the audit's
  `cedar-schema` cases cover name resolution across namespaces by hand.)
- **Arithmetic inside temporal comparisons.** The pinned reference build
  rejects it ("not yet supported"; it is behind an experimental feature).
- **`formerly` nested deeper than the two or three levels ordinary generation
  produces.** See "The reference CLI has no step budget" below. Near-limit
  nesting uses `previous` instead.
- **Macro calls nested more than a few deep.** The reference takes time that
  doubles with every level of a call inside a call's argument (3.4 s at 18
  levels, 13 s at 20, here), whatever the macros are.
- **Duplicate record fields in a trace line** (the reference's trace parser
  rejects the line, so the case would be generator-invalid), **timestamps
  beyond 2^53** (dogwood-ts keeps timestamps as JavaScript numbers and refuses
  them: README), and **empty set literals in policies** (Cedar's validator
  rejects them).
- **Entity and action ids containing parentheses.** The reference's trace
  parser looks for the first `(` and `)` without regard to quotes, so it
  cannot read a line whose action id contains `(` or whose scope names an
  entity id containing `)`.
- **Long histories.** Traces stop at 60 events; this is a correctness test.
  Performance is measured elsewhere (`docs/incremental.md`), and so no
  generated case comes near the default step budget.
- **Ill-typed temporal conditions, in `gen` mode.** The generator writes
  conditions that are well typed by construction, plus a few deliberate
  mistakes. The type rules themselves are covered case by case by the
  validator audit (`test/validator-cases/temporal-table.ts` is the table of
  189 policies these tests reduced from disagreements; the reference's
  verdict on each is recorded) and at random by `mutate-schema`, which
  changes the types under a policy that stays the same, and by
  `test/validator-gen/`.
- **Conditions that break the binding rules, in `gen` mode**: a variable
  bound by nothing or only by an equality with another variable, a binder
  with a reserved name, a `for` list naming a variable twice, a `tp` of a
  non-timepoint. Every condition `gen` writes is closed and range-restricted.
  `mutate` mode breaks these rules in corpus policies (the binding edits
  above), and the table covers them by hand.
- **Action literals inside temporal conditions**, and attributes typed
  `Action`, in `gen` mode (`mutate-schema` introduces the type).
- **Event schemas with nested record groups, and event-schema fields typed by
  a common type**, in `gen` mode.
- **The Postgres store.** Every case runs through the in-memory store.
  `test/postgres/` runs the corpora and the recorded fail-closed cases
  through Postgres.
- **Several policy files, policy ids beyond `@id`, and annotations in general.**

### Documented differences

One difference from the reference is a class of its own in the comparison. It
has a small reproducer in `test/differential/known/<label>/`, and
`test/differential/known.test.ts` checks that it is still exactly that
difference: against the reference's recorded answer
(`test/fixtures/differential-known-reference.json`, with a digest of the
reproducer's files) and, when a reference is available, against the reference
itself. If it stops differing the test fails on purpose: delete the directory,
the entry in `compare.ts` and the paragraph here.

- `non-monotone-positional`: a trace whose timestamps go backwards, an event
  schema that pins every kind, and a policy using `previous` or `since`. The
  reference CLI evaluates a formula rewritten over one global history, in
  which an earlier event with a *later* timestamp is invisible; dogwood-ts
  (and the reference's own partitioned engine) evaluates by position within
  the key's history. It needs input that both the reference's live authorizer
  and dogwood-ts's default refuse, and cannot arise with `monotonicTime` on
  (README, "Time is per partition key, and never runs backwards on a key").
  `test/reference-differential.ts` holds the hand-written side of it: 180
  cases named `unordered:` (three operators, six pin layouts, ten orders),
  recorded from the reference, of which exactly 40 differ, each named with
  the reference's verdict (security review G-33).

The third run's differences are by design too, and are counted rather than
classed: under the default `onHistoryGap: 'deny'`, a decision after a refused
history-only event on the same key is denied with the code `history-gap`
where the reference decides (README, "A refused history event locks its
key").

Two more differences are normalized by the harness rather than counted:

- An event of an undeclared kind: the reference lists it as rejected;
  dogwood-ts also returns a deny decision for it (fail closed: if a caller
  treats it as a request, the answer is no). The harness checks that it was
  neither recorded nor allowed, and compares it as a rejection.
- Error text. Only "had an error or not" is compared per decision.

Eight differences that earlier versions of these tests listed are **closed**.
The reproducers of the first seven are in `test/differential/closed/`, where
the same test file checks that both sides now do the same with each; the
lines of the eighth are `TRACE_LINES` in `test/reference-agreement.test.ts`:

| Was | Now |
|---|---|
| `cedar-typecheck`: sets Cedar's type checker refuses loaded here | refused: `src/typecheck.ts` |
| `relativization-budget`: the reference's node budget for `previous` and `since` rewritten under a pin | refused at the same size: `src/relativize-budget.ts` |
| `event-schema-type`: a field type that names nothing was refused here and is "any value" in the reference | loads, and the field holds any value, as in the reference (`namedFieldType`) |
| `temporal-optional-read`, `temporal-entity-typing`, `temporal-scope-attribute`, `temporal-scope-typing` | refused: `src/temporal-validity.ts` |
| `trace-strictness`: damaged trace lines the reference reads and an earlier reader here refused | read as the reference reads them: `src/trace.ts` is a port of its reader |

### The reference CLI has no step budget

Found by the generator: `formerly` nested n deep costs (history length)^n. On
a 30-event trace the reference CLI needs 1 s at 6 levels, 5 s at 7, 23 s at 8,
and does not finish in two minutes at 11; the same happens with `previous`
nested 11 to 15 deep around another past-time operator (`since`, `formerly`,
an aggregation), with or without a pin. dogwood-ts stops at its step budget
(500,000 steps per decision by default) and denies with the code
`step-budget`. This is why the generator nests `previous`, not `formerly`,
near the depth limit, and why a few cases in ten thousand still end as
`reference-error`: the reference did not answer within the 20 seconds a case
is given (one of them did not within 150 seconds, run alone).

A case that ends this way is not compared, and is not counted as agreeing.
The report names it under `reference-error`, with the directory its files
were kept in and what the reference did, and the totals of agreeing cases and
of decisions compared leave it out. The shape above is the one known cause.
Case 481 of seed 31337 is an example that reproduces alone: a trace of 28
lines and a policy set in which one condition is `previous` nested twelve
deep (eleven `previous within 90s` around one `previous within 1s`) around a
conjunction that holds one more, negated, `previous`. The reference spends
more than 20 seconds of CPU on it without answering; dogwood-ts gives its 19
decisions in under a second, within the default step budget. A
`reference-error` of another shape, or one that is not a timeout, is to be
looked into and not taken for this one.

### The wasm build as a second oracle

`--oracle wasm` (or `both`) compares against the published
`@aws/dogwood-wasm@1.2.0` (Apache-2.0). It is third-party code, so:

- it is not a dependency of this repo; install it yourself, outside the
  repo: `mkdir -p "$DIR" && cd "$DIR" && npm install --ignore-scripts @aws/dogwood-wasm@1.2.0`,
  then `export DOGWOOD_WASM_DIR="$DIR"`;
- it is never imported into the test process. It runs in a child process
  (`wasm-child.cjs`) inside a new user and network namespace (`unshare -rn`:
  no network), under Node's permission model (read access to the package
  directory and the child script; no writes, child processes, workers or
  addons), with an environment of two variables. If `unshare -rn` is not
  available the oracle refuses to start.

It is a **different language version**: it reports version 1.2.0, and its
notices list dogwood-language 1.2.0 and Cedar 4.14.0, not the pinned 1.3.0 and
4.16.0. So a difference from it is evidence, not a verdict. `--oracle both`
reports, for each case that differs from the wasm build, whether it agrees
with the pinned CLI (a version split between the two references), differs
from both, or differs from the wasm build where the pinned CLI gave no result
(a timeout), grouped by what the difference is.

Two version splits are known. The wasm build's Cedar rejects a trailing
comma in an `appliesTo` list (`principal: [Agent,]`, "unexpected token `]`"),
which the pinned reference and dogwood-ts accept; the generator writes such
schemas in about 7% of cases (151 of 2,000 at seed 11), so that many cases
differ from the wasm build and agree with the pinned CLI. And the wasm build
refuses to order two decimals in a temporal comparison (`who >=
decimal("100.0")`, "comparison requires numeric operands on both sides"),
which 1.3.0 accepts (2 of the same 2,000). The wasm binding applies the reference's fail-closed rule
itself (an evaluation error makes the decision a deny), so it is compared with
dogwood-ts's default `onPolicyError: 'deny'` rather than with `'skip'`.

### What it has found

On the current engine (after the Cedar type checker, the validator audit, the
engine hardening and incremental evaluation had each been tested on their
own), the harnesses found the following. Each was fixed from the reference's
source, with a case recorded from the reference where main keeps such cases:

- **The reference's nesting limits were not applied**: 27 of the first 600
  generated cases loaded here and were refused there. They are applied now at
  its numbers (next to last section); the audit's twelve rows for them are
  `fixed`, with 32 cases recorded from the reference.
- **An `input` or `output` that is not a record** (a verdict difference).
  `...inputs(A)` spreads a record. Where an action declares `input: Long`, the
  reference gives the event no `input` field at all, so whatever an event logs
  under that name is not checked and its absence is no fault. The validator
  here already read it that way; the run-time check declared a field of that
  type and refused events the reference records, so the request was denied
  here and allowed there, and later decisions did not see it. Five cases in
  `test/reference-differential.ts` (`event types: a spread \`input\` that is
  not a record is no field`).
- **A window in a macro nothing calls.** The reference's grammar reads any
  amount a 64-bit integer holds, `within -5s` and
  `within 9223372036854775807d` included, and its validator refuses a negative
  or overflowing window where a condition uses it; a definition that is never
  called is never looked at. The parser here refused the minus sign, and any
  window longer than 2^53 - 1 seconds, wherever they were written, and with
  them policy sets the reference loads (the long window: 3 of 5,000 cases at
  seed 6). Now the parser refuses only an amount outside 64 bits and
  validation refuses the rest where it is used. Audit rows
  `temporal-syntax-095` and `temporal-syntax-098`, 21 cases.
- **Quadratic and exponential paths**, found by the fuzzer's families and the
  depth tests, each now linear with a fixture or a test: comparing an event's
  pins pair by pair; `like` (pattern x input; now Knuth-Morris-Pratt over the
  pieces between wildcards); the duplicate-key check of a record literal;
  converting a schema type whose common types fan out (2^n copies: 18 levels
  took 4.8 s, 40 ran out of memory); comparing two such types, and printing
  one in a diagnostic (now cut at 1,000 nodes with `<truncated>`, as Cedar
  does); the closure of the action hierarchy (a chain of 8,000 groups took 31
  s to load; members are now found when a scope names the group, within a
  budget of 1,000,000 steps); trimming a trace line with a regular expression
  (quadratic in a run of spaces).

Nothing else differed: see the campaign totals in the pull request that
brought the harnesses to the current engine.

On the prototype these tests were first written against, they found the
differences that the later work closed independently (entity data not checked
against the schema, trace lines read more generously than the reference reads
them, ill-typed temporal conditions that loaded, event schemas and Cedar
schema declarations read too generously, `Action` as a type, binder types,
scope order, macro definitions, 45 kinds of deeply nested input that
overflowed the stack). The regression tests for them are in
`test/reference-agreement.test.ts`, which checks each expectation against the
reference's recorded answer (`test/fixtures/reference-agreement.json`) and
against the reference when it is there, and in the audit's cases.

## Property tests

`test/property/engine.test.ts` runs on the cases the differential generator
produces; `test/property/targeted.test.ts` on random traces over one fixed
schema, with policies chosen so that each property has teeth. Both are fast
and seeded: `PROPERTY_CASES=N` (default 150) and `PROPERTY_SEED=S` scale them.

- Determinism: the same events give the same outcomes, every time.
- An erroring policy denies by default (a deny by no rule, error reported),
  and changes nothing when no policy errors; under `onPolicyError: 'skip'` the
  erroring policy is the one that is lost, even when it is a `forbid`.
- `forbid` always wins: an unconditional `forbid` denies everything; any
  `permit` turned into a `forbid` never allows more and denies wherever the
  `permit` was a reason to allow. Adding a `permit` never denies more (when
  erroring policies are skipped).
- Events for other partition keys never change a key's decisions (and the
  same policies without the pin *are* affected, or the test fails as vacuous).
- History older than every window never changes a decision.
- Dropping history past `max_horizon` gives the same decisions as keeping it,
  for windows right up to the horizon.
- A rejected history-only event changes no decision when gaps are only
  reported; by default it denies what follows on its key, with the code
  `history-gap`, and changes nothing else.
- The history cap fails closed: until a key is full the decisions are those
  of an engine without the cap; from then on nothing is dropped to make room,
  and no request is allowed without its event entering history. A step
  budget of one step never allows what the full budget denies.

There is no "parse, print, parse again" property because the package has no
printer. The properties were checked against deliberately broken copies of the
prototype's engine (evicting early, evicting the event exactly at the horizon,
ignoring the partition, letting a permit beat a forbid, ignoring errors,
keeping a rejected event, windows that never expire): each is caught by at
least one.

## Fuzzing the parsers

```
npm run fuzz                    # every target, 60 s, seed 1, time bounds x 3, nothing saved: what CI runs
node test/fuzz/run.ts --target policy|schema|event-schema|trace|all --seconds N --seed S
     [--max-nesting K] [--max-length N] [--hang-ms N] [--time-factor K] [--table] [--no-families] [--out DIR] [--no-save]
```

Seeds are built-in inputs plus, with `DOGWOOD_REPO` set, every policy, schema,
event schema and trace in the reference's corpora (read as data). Each target
runs the parser and then everything downstream of it (loading an engine,
validating, replaying a fixed trace). Two phases:

1. **Families**: 117 repeated-construct recipes (nested parentheses, sets and
   records, `&&`/`||`/`!`/`+` chains, nested `if`, `formerly` and `exists`,
   macro-call nesting, long strings with escapes, `like` patterns with many
   wildcards, alias chains and fan-out in schemas, a chain of action groups,
   many pins, deep trace values, and so on), each run at 100,000 repetitions and timed at n, 2n and 4n.
2. **Mutation**: byte-level and token-aware mutation of the seeds.

A finding is any of: something other than `DogwoodError` escapes (or the
worker dies); `Engine.process` reports an internal JavaScript error as its
deny reason; a parser returns a malformed result (a NaN window, a Long outside
64 bits, a type that never resolves) or an error message out of proportion to
its input (more than 2,000 characters plus 64 for each of the input's); an input takes longer than 100 ms plus
0.01 ms per character (times `--time-factor`: the slowest family, a set
literal of 100,000 members, takes about half its bound on the machine the
bounds were set on, so `npm run fuzz` gives a slower CI runner three times
the room), three times over (the lesser of wall-clock time and
the processor time the worker used, so that waiting for a processor on a busy
machine is not counted), or the watchdog has to kill the worker; t(4n)/t(n) above 9 with t(4n) at least 20 ms, confirmed one size up
(and a second size up when every time involved is under 250 ms, where a busy
machine decides the ratio: without that, a linear family was flagged once in
four runs on a loaded host);
more than 256 MB of heap growth after a collection. Findings are saved as
fixtures in `test/fuzz/regressions/`, deduplicated by a stored key, and the
exit status is non-zero. `test/fuzz/regressions.test.ts` replays every fixture
in a watchdogged child process on each `npm test`, and runs 250 mutated inputs
per target with a fixed seed.

Not fuzzed: provider declarations, the `macros` option as a target of its own,
traces longer than a few lines per seed, and evaluation cost other than `like`
and set operations. Hangs caught by the watchdog are saved as found, not
minimized.

## Depth and size limits

Every parser is recursive descent and every evaluator walks the tree it is
given, so each kind of nesting is bounded by a loop over the text or the
tokens (or a walk with an explicit stack) before anything recurses. Input
nested 100,000 deep, of every kind, raises a `DogwoodError`
(`test/depth-limits.test.ts`). The nesting limits are the reference's, in
`src/limits.ts`, each a port of the reference's own measure:

| What | dogwood-ts | Reference (1.3.0) |
|---|---|---|
| Policy text: open `(`, `[`, `{` plus open `if`s, strings and comments skipped | 32 (`nesting exceeds the maximum depth of 32`) | 32 (`dogwood_syntax::DEFAULT_MAX_DEPTH`, `nesting_scan`) |
| The body of a temporal block or of a `def temporal`: brackets plus `exists`, `where`, `formerly`, `previous`, `since`, `count`, `sum`, `for` | 32 | 32 (`NESTING_KEYWORDS`) |
| The tree of a condition, a scope operand, a `def cedar` body; of a temporal block and a `def temporal` body | 32 (`expression nested deeper than the limit of 32`, `temporal expression ...`) | 32 (`parser::tree_measure`) |
| The tree of a condition once its macros are expanded | 32 (`macro expansion nested deeper than the limit of 32`) | 32 |
| Event schema brackets | 32 | 32 |
| Cedar schema: `(`, `[`, `{`, `<` open at once | 64 (`schema: nested too deeply`) | 64 (`policy_schema::ACTION_SCHEMA_NESTING`) |
| What an event schema spreads (`input`, `output`), with common types followed | 64 deep, 10,000 fields | 64 and 10,000 (`derive::MAX_RECORD_DEPTH`, `MAX_RECORD_NODES`) |
| A schema type, counted through the common types it names | 200 levels (`type nesting is too deep`): **by design**, audit row `cedar-schema-116` | none (5,000 tried) |
| A chain of common types that only alias one another | any length (100,000 tested) | any length (5,000 tried) |
| Steps down the schema's entity and action hierarchies for one policy set | 1,000,000 (`hierarchy-budget`): **by design**, audit row `cedar-schema-117` | none: the closure is built whole (3 s for a chain of 2,000 action groups, more than 4 GiB for 4,000) |
| A value in a trace line or in an event passed to `process` | 128 | 128 (`log_parse::MAX_VALUE_DEPTH`) |
| Provider declarations (`providers.json`): arrays and objects inside one another, in what a declaration reads | 127 (`providers.json: recursion limit exceeded`); already so before these tests | 127 (serde_json's recursion limit of 128) |
| Macro expansion | 1,000,000 nodes for the set, charged as the reference charges them | 1,000,000 |
| A type printed in a diagnostic | 1,000 nodes, then `<truncated>` | 1,000 (Cedar's `DISPLAY_NODE_BUDGET`) |

Each of the first six rows has a case the reference refuses and the nearest
one it loads among the audit's recorded cases, and `test/depth-shapes.ts`
lists 20 nesting shapes with the deepest nesting the reference accepts for
each, measured with `dogwood check-parse`: dogwood-ts accepts exactly the same
depth for all 20. The generator's near-limit nesting keeps comparing the two.

Linear time: `like` is matched by splitting the pattern at its wildcards and
searching the pieces left to right with Knuth-Morris-Pratt, O(pattern + input)
with no backtracking, and is charged to the step budget by the characters it
reads; set equality and `containsAll`/`containsAny` use canonical keys beyond
a handful of members; the parser memoizes the rules it retries at one
position; record literals, pins, trace trimming and the walks over a schema's
types and hierarchies are single passes, shared where the types are.
