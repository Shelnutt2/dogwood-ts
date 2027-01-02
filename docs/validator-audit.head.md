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
limits on *nesting depth* are applied at its numbers, by ports of its own
scans and of its tree measure (`src/limits.ts`): policy text with more than 32
brackets and `if`s open at once, a temporal block whose brackets and operand
keywords pass 32, a condition, scope operand or macro body whose tree is
deeper than 32, a condition deeper than 32 once its macros are expanded, an
event schema with more than 32 brackets open, and an action schema with more
than 64. Each has a case the reference refuses and the nearest one it loads.
Two limits of this package have no counterpart in the reference and are
`by design`: a schema type more than 200 levels deep through the common types
it names, and a policy set that makes us take more than 1,000,000 steps down
the schema's entity and action hierarchies. The limits in the reference's
`dogwood-ops/src/bounds.rs` (value depth 128, 100,000 values and 16 MiB of
strings per event, a 4 MiB MCP manifest nested at most 128 deep) bound events
and MCP manifests at run time, not policy sets at load; they are listed for
completeness.

## Generated cases

The rows prove each rule at one point. `test/validator-gen/` checks the same
accept-or-reject agreement at scale: a deterministic generator (a seeded
PRNG, no dependencies) writes small valid and near-valid policy sets that
between them use every construct of the reference's policy grammar, temporal
grammar and event-schema grammar, and `node test/validator-gen/run.ts --seed N
--cases M` compares the two validators on them, printing the accept rate and
every disagreement, minimized. A third of the
cases carry one planted fault (a token changed, dropped or doubled, or one of
the audit's rules broken on purpose), so both verdicts occur in number.

Measured against the reference at the pinned commit, after the fixes of this
audit: seeds 1 to 8 at 3,000 cases each, 24,000 cases in all. The reference
accepts between 56.3% and 58.4% of a seed's cases (seed 1: 1,752 of 3,000;
1,636 of the 1,909 cases with no planted fault, 116 of the 1,091 with one),
and refuses the others at parsing (745 in seed 1), in the temporal extension
(227), in Cedar's type checker (174) and in lowering (116). The two
validators disagree on none of the 24,000, and none crashes this package.
Before the fixes, the first version of the generator found 185 disagreements
in 9,500 cases (seeds 1 to 4 at 2,000 cases and seed 5 at 1,500); the rows
marked `fixed` below closed them.

`test/fixtures/validator-gen-reference.json` records the reference's verdicts
for seed 1 at 3,000 cases, and `test/validator-gen.test.ts` compares this
package with it on every `npm test`, so the check does not need the reference
binary. What the generator does not do: it does not aim at the numeric limits
(the rows of the stage `limits` do), it writes no provider declarations, and
its policies are small, so it says nothing about rules that need a large
input to reach.
