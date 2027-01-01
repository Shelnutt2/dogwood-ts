# Validator audit

Does this package refuse to load every policy set the reference refuses, for
the corresponding reason, and load every set the reference accepts? This
document is the inventory that answers it: every diagnostic the reference
(`dogwood-policy/dogwood` at `51a1647`) can raise while loading a policy set
through `dogwood validate`, `check-parse` or `lower`, one row each, with a
hand-written policy set that raises it in the reference, a nearest neighbour
the reference accepts, and what this package says for the same input.

**This file is generated.** The rows are in `test/validator-cases/*.ts`, the
reference's answers in `test/fixtures/validator-reference.json` (recorded from
the reference CLI), and the tables below are rendered from the two by
`DOGWOOD_BIN=… node test/validator-recorded.ts --record`. `npm test` fails if
this file, the rows and the recording disagree, or if this package gives a
hand-written case a verdict other than the recorded one.
`node test/validator-parity.ts` (which needs the reference binary) checks that
the recording is what the binary answers today.

## How to read a row

- **Reference**: where the reference raises the diagnostic, as a path in its
  checkout and a line.
- **Refused case / accepted neighbour**: `<family>: <case name>` in
  `test/validator-cases/*.ts` or `test/typecheck-cases.ts`. The reference
  refuses the first with this diagnostic and accepts the second; both are
  recorded. A row without a refused case records the converse: a form the
  reference accepts that this package used to refuse.
- **Reference says / This package says**: the first diagnostic each side gives
  for the refused case. The wording differs by design (README, "Deliberate
  differences"); the two must be about the same rule.
- **Status**
  - `match`: both refused the case for this reason before the audit.
  - `fixed`: the audit found a difference here and closed it; the note says
    what was wrong.
  - `by design`: a deliberate difference, with its reason; the README lists it.
  - `unreachable`: no input reaches the diagnostic; the note is the argument.
  - `open`: a difference that remains; the note says why and who owns it.

## Limits

Every numeric limit the reference enforces while loading is a row of the
stage `limits` below, with this package's behaviour beside it. The reference's
limits on *nesting depth* (a condition more than 32 levels deep, an action
schema with more than 64 brackets open, a tree deeper than the limit after
macro expansion) are not applied here yet: they are `open`, owned by
workstream F, which is adding depth limits to the lexer and the parsers. The
limits in the reference's `dogwood-ops/src/bounds.rs` (value depth 128,
100,000 values and 16 MiB of strings per event, a 4 MiB MCP manifest nested at
most 128 deep) bound events and MCP manifests at run time, not policy sets at
load; they are listed for completeness.

## Generated cases

The rows prove each rule at one point. `test/validator-gen/` checks the same
accept-or-reject agreement at scale: a deterministic generator (a seeded
PRNG, no dependencies) writes small valid and near-valid policy sets that
between them use every construct of the reference's policy grammar, temporal
grammar and event-schema grammar, and `node test/validator-gen/run.ts --seed N
--cases M` compares the two validators on them, printing the accept rate and
every disagreement, minimized. GENERATED-RESULTS
