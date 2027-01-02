# Validator audit

This package should refuse every policy set the reference refuses, for the
corresponding reason, and load every set the reference accepts. This document is
the inventory that shows where it does. It has one row for each diagnostic that
the reference (`dogwood-policy/dogwood` at `51a1647`) can raise while loading a
policy set through `dogwood validate`, `check-parse` or `lower`. A row names a
hand-written policy set that raises the diagnostic in the reference, a nearest
neighbor that the reference accepts, and what this package says about the same
input.

**This file is generated; do not edit it.** The rows are in
`test/validator-cases/*.ts`, this introduction is in
`docs/validator-audit.head.md`, and the reference's answers are in
`test/fixtures/validator-reference.json`.

| Command | What it does |
|---|---|
| `node test/validator-recorded.ts --render` | Renders this file again from the rows and the recording |
| `DOGWOOD_BIN=… node test/validator-recorded.ts --record` | Records the reference's answers again, then renders |
| `DOGWOOD_REPO=… DOGWOOD_BIN=… node test/validator-parity.ts` | Checks the recording against the reference binary |

`npm test` fails if this file, the rows and the recording disagree, or if this
package gives a hand-written case a verdict other than the recorded one and the
case is not listed under [Known differences](#known-differences).

## How to read a row

- **Reference**: where the reference raises the diagnostic, as a path in its
  checkout and a line.
- **Refused case / accepted neighbor**: `<family>: <case name>` in
  `test/validator-cases/*.ts` or `test/typecheck-cases.ts`. The reference
  refuses the first with this diagnostic and accepts the second. A row without a
  refused case records the converse: a form that the reference accepts and a
  stricter validator might refuse.
- **Reference says / This package says**: the first diagnostic each side gives
  for the refused case. The wording differs by design (README.md, "Deliberate
  differences from the reference"); the two must be about the same rule.
- **Status**: one of these.

| Status | Meaning |
|---|---|
| `match` | Both sides agree. |
| `fixed` | Both sides agree, and the audit found a difference here first. The note says what was wrong, which is what the case guards against. |
| `by design` | A deliberate difference. The note gives the reason, and README.md lists it. |
| `unreachable` | No input reaches the diagnostic. The note is the argument. |
| `open` | A difference that remains. The note says why. |

## Numeric limits

Every numeric limit that the reference enforces while loading is a row of the
stage [Limits](#limits), with this package's behavior beside it. The nesting
limits are the reference's own; [testing.md](testing.md#depth-limits)
has the table.

Two limits of this package have no counterpart in the reference and are
`by design`: a schema type may be at most 200 levels deep through the common
types it names, and a policy set may take at most 1,000,000 steps down the
schema's entity and action hierarchies.

The limits in the reference's `dogwood-ops/src/bounds.rs` apply to events and
MCP manifests at run time, not to policy sets at load. They are listed for
completeness.

## Generated cases

The rows prove each rule at one point. `test/validator-gen/` checks the same
agreement at scale. A seeded generator writes small valid and near-valid policy
sets that between them use every construct of the reference's policy, temporal
and event-schema grammars. A third of them carry one planted fault, so that both
verdicts occur often. To compare the two validators on them, and print every
disagreement in its smallest form:

    DOGWOOD_BIN=… node test/validator-gen/run.ts --seed N --cases M

Over seeds 1 to 8 at 3,000 cases each, 24,000 in all, the two validators
disagree on none, and none crashes this package. The reference accepts between
56.3% and 58.4% of a seed's cases.

`test/fixtures/validator-gen-reference.json` records the reference's verdicts
for seed 1, and `npm test` compares this package with them, so that check does
not need the reference binary.

The generator does not aim at the numeric limits, writes no provider
declarations, and keeps its policies small, so it says nothing about rules that
only a large input reaches.
