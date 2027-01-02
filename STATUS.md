# Status

Maintained by the orchestrator. Every number here was produced by running the
command next to it; anything not run is listed under "Untested".

Last updated: 2027-01-02: the reviewer has re-tested the third security pass's fixes, and its document is in the repository (`docs/security-review.md`).

## Conformance

Reference pin: `dogwood-policy/dogwood` at `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`
(the pin has not moved). Every row below was rerun by the orchestrator from a
clean clone, most recently of the branch merged as #30 (`main` at
`880e1fb`), with
`onHistoryGap: 'report'` (see the next section).

`DOGWOOD_REPO=/path/to/dogwood npm run conformance`:

| Corpus | Target | Pass | Verdicts match; policy set rejected by both validators | Not loaded | Wrong verdict |
|---|---|---|---|---|---|
| Temporal | 589 | 579 | 10 | 0 | 0 |
| Macros | 155 | 155 | 0 | 0 | 0 |
| Mixed | 28 | 24 | 4 | 0 | 0 |
| Provider-only | 94 | 90 | 4 | 0 | 0 |
| Documentation examples | 59 | 59 | 0 | 0 | 0 |
| Must-reject | 262 | 262 rejected | | | 0 accepted |
| Cedar request corpus | 59,736 | 59,736 | | | 0 |
| Cedar corpus, validation verdict | 7,467 | 7,467 | | | 0 |
| Provider must-reject diagnostics | 50 | 50 match the reference's text | | | |

The 18 cases in the fourth column give the reference's verdicts at every time
point, but their policy sets fail validation, in the reference's validator as
well as ours (checked with the reference CLI). The reference's corpus harness
replays them without validating; ours does the same through a test-only path
that the published package does not export. They are listed by name in
`test/reference-validator-rejections.json`.

Checks that need the reference CLI built from source at the pin
(`DOGWOOD_BIN=/path/to/dogwood/target/release/dogwood`):

| Check | Command | Result |
|---|---|---|
| Validator accept or reject, ours against the reference | `node test/validator-parity.ts` | 12,890 policy sets, 0 disagreements; 1 difference in which finding is reported first (`must-reject/1135_array_predicate_arg`) |
| Generated policy sets, accept or reject | `node test/validator-gen/run.ts --seed N --cases M` | seed 1 (3,000 cases) and seed 4242 (2,000 cases): 0 disagreements |
| Fail-closed behaviour on each decision | `node test/reference-differential.ts` | 389 of 434 cases match, 45 differ by design: the 5 that follow, and 40 of 180 cases with `monotonicTime: false` (G-33, see "Decisions for Seth"); (one wording; two history-gap cases; two timestamps at or beyond 2^53, refused here), 0 unexpected |
| Provider behaviour beyond the corpus | `node test/provider-differential.ts` | 9 of 10 match, 1 differs by design (see "Decisions for Seth") |
| Generated policy sets, schemas and traces: every verdict | `npm run differential -- --seed N --cases M --mode gen\|mutate` | Third-pass fixes (#28 to #30), seeds 5501 (1,500 cases), 7703 (1,200) and 8807 (1,500): 42,708 decisions, and 2,500 mutated cases, 0 disagreements of any kind. Before them, seeds 1 (5,000 cases), 777 (3,000), 778 (2,000 mutated corpus cases), 31337 (2,000), 4711 (1,500), 1618 (2,000), 2236 (1,500) and 8128 (2,500): 182,608 decisions compared, 0 verdict disagreements, 0 accept/reject disagreements. Three cases were not compared: the reference did not answer within 20 s (below). One was the known difference with backwards timestamps (G-33) |

The differential harness (#20) compares under `onHistoryGap: 'report'` and
again with every option at its default, where only history-gap denials may
differ. The author reports a further 50,000 generated cases (504,193
decisions) with 0 verdict disagreements; those runs are the author's.

**A case the reference does not finish.** Generated case `gen-31337-481`: a
28-event trace under a policy that nests `previous within` twelve deep. The
reference CLI did not answer in 9 minutes of CPU (orchestrator's run);
dogwood-ts gives its 19 decisions at once, and its two evaluators agree. It is
reported by name by the harness and cannot be compared. Not reported upstream.

Fuzzing (`npm run fuzz`, 60 s over the four parsers, fixed seed, also in CI):
0 crashes, hangs or super-linear findings in each of the orchestrator's three
runs. The author reports 300 s per parser, about 1.9 million inputs, 0
findings.

Provider cases run the corpus's Rhai scripts through a test-only interpreter
for the Rhai subset they use. It is not Rhai; see `docs/providers.md` for what
that does and does not prove.

### Wrong verdicts found outside the corpora

No corpus case covered any of these. All were found by comparing with the
reference CLI and are fixed on `main` (#5), each with a recorded case:

- Supplied entity data was not checked against the schema: 22 wrong ALLOWs in
  39 cases.
- Decision events whose request did not conform, or that had no principal or
  resource in scope, were not recorded, so a later `forbid` gated on them did
  not fire: 12 wrong ALLOWs.
- Schema names were not resolved as Cedar resolves them: eight bugs, two of
  them a wrong ALLOW.
- The temporal validator lacked rules the reference applies. The rules found
  by probing were ported in #5; #13 then audited every load-time diagnostic
  of the reference (see "Found and fixed outside the corpora since #5").

## Behaviour that differs from the reference by default

Since #11 (Seth's decision of 2027-01-01), a partition key with a known gap in
its history denies every decision until the gap is older than `max_horizon` or
is acknowledged. A gap opens when a history-only event that can be attributed
to the key is refused. The reference reports the refusal and carries on.

- The conformance figures above are measured with `onHistoryGap: 'report'`,
  the reference's behaviour. Run by the orchestrator on `5d05168`: every
  corpus total unchanged, 0 wrong verdicts.
- Under the default, three corpus cases deny a request the reference allows:
  `temporal_only/0236_null_required_field_temporal_join`,
  `0237_null_field_one_permit_errors` and
  `0238_null_field_forbid_errors_permit_fires`. They are pinned in
  `test/fixtures/history-gap-differences.json`; conformance fails if the list
  grows or shrinks.
- With no pins in the event schema, all history is one key, so one refused
  history event denies everything until it is cleared.
- A refused request is denied but is not in history, so a policy that counts
  past attempts does not see it. This is not new in #11 for late requests and
  a full key; #11 adds the size bounds and the queue limit as causes. Whether
  a refused request should also open a gap is a decision for Seth (below).

## Performance

A decision does not rescan its window (#14): temporal conditions are compiled
to plans over per-key indexes, and the rescanning evaluator stays as the
oracle. The benchmark suite is merged (#22): `bench/`, `npm run bench:quick`,
`npm run bench`, and `docs/performance.md` with the method, every table and
the command that produces it.

**Measured by the orchestrator** on a clean clone of the suite merged with
`main` at `6298498`, shared 12-thread machine at load average 8 to 9,
`node --expose-gc bench/run.ts --only history-mixed-1M,history-mixed-100k`.
Milliseconds per decision, in memory, one key, the typical ten-rule set:

| Events on the key | Indexed p50 | Indexed p99 | Indexed max | Rescan p50 | Decisions (indexed / rescan) |
|---|---|---|---|---|---|
| 100,000 | 0.055 | 0.153 | 2.7 | 152.8 | 4,000 / 30 |
| 1,000,000 | 0.105 | 0.480 | 39.2 | 245.4 | 2,000 / 5 |

Memory: 2,344 bytes of heap per retained event (2.5 GB peak RSS at 1,000,000
events).

Postgres, the suite's quick scenarios on the throwaway test cluster (unix
socket, fsync off: a floor, not a prediction), orchestrator's run:

| Scenario | Window cache on, p50 / p99 | Cache off, p50 / p99 |
|---|---|---|
| One caller, key of 1,000 events | 0.83 / 1.25 | 15.0 / 24.5 |
| 4 calls in flight over 64 keys | 2.67 / 10.2 | 4.17 / 11.0 |
| 4 calls in flight, 2 processes | 3.35 / 16.7 | 5.23 / 15.7 |
| 4 calls in flight on one key | 4.42 / 9.03 | 12.8 / 24.2 |

**The CI performance check** (`bench` job, `npm run bench:ci`) compares eight
within-run ratios with a recorded baseline, with a tolerance of 3 times; no
milliseconds are compared. It also fails if the two evaluators disagree on a
verdict. Orchestrator's runs: exit 0 in 88 s locally; with the indexes
disabled by fault injection, exit 1 (a key of 10,000 events against one of
100: 83.6x against a limit of 3.32x). On GitHub's runner it passed first time
in 1 min 36 s, with size ratios of 0.77x to 1.02x.

**Not rerun by the orchestrator:** the 40-minute full matrix whose results
are committed (`bench/results/2027-01-02-10a3425-full.md`), measured by the
author at load 5 to 14. From it: the typical set is flat from 100 to
1,000,000 events (p50 0.056 to 0.078 ms); 10,000 rules with ten in scope
decide in p50 0.11 to 0.14 ms; 1,000,000 events stream at about 34,000
events per second on one thread; eight worker threads give 33,800 decisions
per second on six cores; and the reference CLI's cost per decision grows
from 0.33 ms at 100 events to 1,017 ms at 100,000.

Incremental against rescan, run by the orchestrator: every corpus, 0
differences; generated policies and traces, seeds 1 and 90210, 50,000
decisions each, 0 differences; the corpora through Postgres, 0 differences.
CI runs the corpus and seed-1 comparisons on every pull request.

A 10,000-rule set of temporal rules under the default (pinned) event schema
does not load: `lowering exceeds the node budget of 1000000`. The reference
refuses the same set (checked with the reference CLI: 5,000 rules validate,
10,000 fail at rule 5,012, and 10,000 validate without the pin).

The reference states no decision-latency target. Proposed targets, for Seth
to confirm or change:

| Scenario | Proposed target | So far |
|---|---|---|
| In-memory store, typical rule set, 1,000,000 events on the key | p50 ≤ 0.2 ms, p99 ≤ 2 ms | met: orchestrator 0.105 / 0.480 ms; author 0.078 / 0.242 ms |
| Same, aggregation-heavy rule set | same | not met (author): 1.62 / 7.67 ms |
| In-memory store, 10,000-rule set | p99 ≤ 10 ms; policy load ≤ 2 s | p99 met (author: 0.43 to 2.70 ms). Load met: 0.6 s over 10 and over 1,000 actions since #29 (orchestrator; rules that each name one action); it was 11.3 s over 1,000 |
| Postgres store, local database, concurrent writers on many keys | p99 ≤ 25 ms | met at 4 calls in flight (orchestrator 10.2 ms; author 7.0 ms); not met at 16 and above (author: 30 ms, 108 ms at 64). Those runs are closed loops at saturation; nothing measures an offered load below it |
| Step budget exhausted (worst case) | deny returned in ≤ 50 ms | not met (author): 89 to 262 ms |

### Open performance findings

From `docs/performance.md`, "Open", each with its command. All figures are
the author's.

| Finding | Figure | Owner |
|---|---|---|
| A count of distinct values costs what its window holds | 100,000-event key: 0.05 ms over a minute, 0.63 ms over an hour, 32.6 ms over a day | #25 reports it honestly (`enumerating`) and charges it; it is not made incremental. Open |
| A budget deny takes longer on a longer history | 89 ms at 3,000 events, 242 ms at 30,000 | After #24 and #25 the author measures 33 to 54 ms; the worst decision found under defaults is about 170 ms. The 50 ms target is not met |
| The rescanning evaluator had become slow since #11 (stored events slow to read) | `incremental: false`, ten-rule set, 100,000 events: 9.04 ms | Fixed by #24 (author: 1.03 ms). It still reads every event of the key once per decision |
| Policy load time is proportional to rules times actions; half the samples are in the type checker | 10,000 rules: 1.0 s over 10 actions, 16.1 s over 1,000 | workstream K, in progress |
| A hot key written from several processes gets nothing from the window cache | 233 events per second against 215 without | not assigned yet |

## Workstreams

| | Workstream | State |
|---|---|---|
| A | Packaging, repo docs, CI security | merged (#2) |
| B | Information providers and provider corpora | merged (#3) |
| C | Cedar type checking, validator parity, fail-closed checks | merged (#5) |
| D | History store interface, in-memory store, Postgres store | merged (#7) |
| E | Benchmark suite; incremental evaluation | merged (#14, #22, #25, #30) |
| F | Differential, property and fuzz testing; depth limits | merged (#20) |
| G | Independent security review of CI and engine | three passes done and the third's fixes re-tested; `docs/security-review.md` |
| H | Audit of every load-time diagnostic of the reference | merged (#13) |
| I | Fixes for the review's engine, store and package findings | merged (#11, #24, #28) |
| K | Policy load time with many actions | merged (#29) |
| J | Fixes for the review's CI and release findings | merged (#9, #17, #21) |

## Independent security review (workstream G)

Reviewed `main` at `75e8ec8` on 2027-01-01, by an agent that wrote none of
the code. Result: 0 critical, 1 high, 7 medium, 14 low, 3 informational. The
full findings, with reproducers, land as `docs/security-review.md` together
with the fixes, after the reviewer has re-tested each one. On `main` today:

- Fixed by #9: G-18 to G-22 and the CI parts of G-05, G-24 and G-25. The
  orchestrator reran its acceptance test: all nineteen of the reviewer's
  workflow-checker bypass fixtures now fail the checker, and two clean builds
  give one SHA-256.
- Fixed by #11: G-02 to G-04, G-06 to G-17 and the engine parts of G-24 and
  G-25. The orchestrator reran its acceptance test (below) and pointed three
  of the reviewer's original reproducers at it: G-03, G-04 and G-07 show the
  fixed behaviour. `node test/security/replay-findings.ts` replays eighteen
  reproducers; all eighteen show the fixed behaviour.
- Fixed by #14: G-01 (the step budget). The orchestrator ran the reviewer's
  original reproducer at full size: the reviewer measured 466 s ending in
  ALLOW with no budget error; it is now DENY, budget exceeded, in 0.2 s.
  `replay-findings.ts` now replays nineteen reproducers, all fixed.
- G-23 (nesting-depth limits): fixed by #20, not re-tested by the reviewer.
- The reviewer has since re-tested all of the above (second and third pass, below).
- Unchanged: the name on npm (G-18) is unreserved until Seth reserves it, and
  the agent-session credential (G-05) is the same.

Before the fixes, the orchestrator reran four reproducers: G-03, G-04 and
G-07 reproduced as described; G-01 was run only at a small size, where the decision finished in
0.1 s with no budget error, so the long run times are the reviewer's numbers.

| | Severity | Finding | Fix owner |
|---|---|---|---|
| G-01 | high | The step budget does not bound a decision: work outside the window, and set comparisons, are not counted. The reviewer measured one decision at 466 s. | E |
| G-02 | medium | `PostgresEngine.process` checks the event at call time but stores and decides what the object holds later; reusing one object gave a wrong allow and a row under another key. | I |
| G-03 | medium | `onPolicyError: 'skip'` also skips a `forbid` when an engine limit trips, where the reference denies. | I |
| G-04 | medium | A refused history-only event is only `recorded: false`, and the time check is global, so a later `forbid` gated on the lost fact does not fire. | I |
| G-05 | medium | One GitHub credential can push a release tag and approve the release environment. | J, and Seth |
| G-06 | medium | An idempotency-key replay returns a stored allow after a policy change or where a fresh decision denies. | I |
| G-07 | medium | The in-memory history limit is global: one principal can fill it and every principal is denied until restart. | I |
| G-08 | medium | The Postgres store has no byte bound; large events on one key exhaust the heap. | I |
| G-09 to G-17 | low | Trace reader and value checks laxer than the reference; unbounded async queue; macro expansion not bounded; options read through the prototype chain; test-only hooks present in `dist/`; two Postgres edge cases. | I |
| G-18 to G-22 | low | Package name not reserved; bypasses of the workflow-invariant checker (ten pass the checker, zizmor and actionlint together); the publish job trusts the build job's own digest; any ancestor of `main` can be tagged; Node floats in the publish job. | J |
| G-23 to G-25 | informational | Depth limits incomplete (F); stale or overstated documentation. | F, I, J |

Against BRIEF.md "CI security", the reviewer found 34 sub-clauses met, 3
partly met and none unmet. The three: the tag-on-default-branch check runs
only inside the workflow the tag itself supplies; the environment approval can
be given by the token agent sessions hold; code-owner review is not required
(Seth's decision at the time; since changed, see "The release path" below).

Held under attack, per the reviewer: fork pull requests cannot reach a secret,
an OIDC token or the release; no allow without a confirmed COMMIT in 96
Postgres fault-injection cases; SQL injection and partition-key confusion
attempts failed; no late provider result was accepted.

Not reviewed: the release workflow has never run; the npm account is not
visible; the type checker and validator files were not read line by line;
no real failover, PgBouncer, or PostgreSQL other than 16.

### Second pass, on `main` at `51752e6`

The reviewer re-tested all 25 findings with its own reproducers and then
attacked the fixes. Its verdicts: 17 fixed, 3 partly fixed (G-01, G-14, G-25),
3 changed by Seth's decisions (G-05, G-06, G-17), 1 not fixed (G-18, the name
on npm, which only Seth can reserve), 1 pending (G-23, nesting depth,
workstream F).

It found 14 new findings, none critical: 1 high, 3 medium, 8 low, 2
informational. The table gives each one's state now. The orchestrator reran three
reproducers (G-26, G-29, G-39); all three reproduce.

| | Severity | Finding | Fix owner |
|---|---|---|---|
| G-26 | high | The trace reader (`parseTrace`, `parseTraceLine`) is quadratic in a run of white space: one valid event with 20,000 spaces in a string took 5.5 s (orchestrator's run); the reference takes 0.01 s. It matters only where trace text comes from outside; events passed as objects are not affected. | I. Fixed by #20 (linear scan); the orchestrator reran the reviewer's reproducer and the reviewer confirmed it in the third pass. |
| G-27 | medium | Postgres: when a refused history event's gap cannot be written (key lock timeout, pool full), no gap exists and the next request on that key is allowed. | I. Fixed by #24; the orchestrator reran the reviewer's reproducer where one exists. Third pass: partly fixed; another engine, or a restart, can still allow before the gap is written (documented). |
| G-28 | medium | The in-memory byte limits count 2 to 15 times less than the heap holds, so default options can exhaust the heap; the abort loses all in-memory history. | I. Fixed by #24; the orchestrator reran the reviewer's reproducer where one exists and the reviewer confirmed it in the third pass. |
| G-29 | medium | `in` against a principal with many parents, and `like`, are undercharged by the step budget: 20,000 scope policies against 15,000 parents took 39 s with no budget error (orchestrator's run). | E. Fixed by #25; the orchestrator reran the reviewer's reproducer where one exists and the reviewer confirmed it in the third pass. |
| G-30 | low | Three inherited property names (`target`, `indexAt`, `sum`) turn denies into allows if something else in the process has polluted `Object.prototype`. | E. Fixed by #25; the orchestrator reran the reviewer's reproducer where one exists and the reviewer confirmed it in the third pass. |
| G-31 | low | The Postgres byte limits count encoded text, so the two stores refuse different events. | I. Fixed by #24; the orchestrator reran the reviewer's reproducer where one exists and the reviewer confirmed it in the third pass. |
| G-32 | low | Gap records are outside every limit and `prune` does not remove them; a gap can be dated before the lost event; with no pins a malformed history event opens no gap. | I. Fixed by #24; the orchestrator reran the reviewer's reproducer where one exists and the reviewer confirmed it in the third pass. |
| G-33 | low | With `monotonicTime: false` and pins, `previous` and `since` give ALLOW where the reference gives DENY. The default refuses out-of-order events, so this needs the non-default option. | E. Not changed: recorded by #25 as a difference by design, with 180 cases from the reference (40 differ). A decision for Seth. |
| G-34 | low | `MemoryStore.events(key)` returns the stored objects; changing one makes the indexed and rescanning evaluators disagree. | I. Fixed by #24; the orchestrator reran the reviewer's reproducer where one exists and the reviewer confirmed it in the third pass. |
| G-35 | low | zizmor and actionlint can be silenced from a pull request by adding their configuration files or inline ignore comments; nothing checks that a pinned action commit belongs to its repository. | J. Fixed by #17; confirmed in the third pass. |
| G-36 | low | Node and npm in the release jobs are pinned by version, not by content. | J. Partly fixed by #17 (third pass); the rest is pull request #27, which waits for Seth; the check printed the pinned digests on GitHub's runners for Node 24.24.0 and 22.0.0. |
| G-37 | low | The release checklist has Seth `npm login` on the machine where agent sessions run. | J. Fixed by #17 (documentation). |
| G-38 | informational | The publish job does not repeat the tip-of-`main` and version checks and can be re-run for 30 days. | J. Fixed by #17, not exercised: no release has run. |
| G-39 | informational | The default step budget of 500,000 denies ordinary role-based sets: 5,000 `principal in` policies with a principal in 100 groups is denied (orchestrator's run). | E. Fixed by #25; the orchestrator reran the reviewer's reproducer where one exists. Third pass: partly fixed; the rest by #28. |

Costs of decisions already made, as the reviewer measured them (not findings):

- One refused history event locks its key until `max_horizon` passes or the
  gap is acknowledged; with no `max_horizon` that is until acknowledged. With
  a schema that has no pins, one oversized response denies every principal.
- With code-owner review off, a pull request that edits `release.yml` and
  three lines of `scripts/release-shape.json` adds a step to the job that
  holds `id-token: write`, with every check green. Only review of the diff
  stops it. Turning the rule on did not change that for pull requests from
  the owner's account (see "The release path" below).

Held, per the reviewer: incremental against rescanning evaluation, 0
differences in 7,749,580 decisions over 270,000 generated traces of its own;
against the reference, 7,530 traces, 0 differences; the window cache under
ten two-engine scenarios and eight commit-failure points; replay binding; the
`dist/` stubs unreachable from the installed tarball; 213,000 mutated
workflow files with no parser difference in the checker.

BRIEF.md "CI security" is unchanged at 34 sub-clauses met, 3 partly met, 0
unmet; four of the met ones now carry a note that they rest on linters G-35
can silence.

### Third pass, on `main` at `1206a1b`

The reviewer's verdicts on G-01 to G-39: 30 fixed, 4 partly fixed (G-25, G-27,
G-36, G-39), 4 as they are by decision or design (G-05, G-06, G-17, G-33), 1
not fixed (G-18, the npm name). It found 8 new findings, none critical or
high. BRIEF.md "CI security": 34 met, 3 partly met, 0 unmet, as before.

The orchestrator reproduced G-41, G-43, G-44, G-46 and G-47 before the fixes,
and ran the replay of every fixed one after them
(`node test/security/replay-findings.ts`: 42 of 43 fixed, 1 by design).

| | Severity | Finding | State |
|---|---|---|---|
| G-40 | medium | Postgres: one refused event with a very long principal id denied every key. | fixed (#28) |
| G-41 | medium | Reading an entity with a very long id was slow and barely charged: 20,000 rules took 23 s (reviewer); now 35 ms (orchestrator). | fixed (#30) |
| G-42 | medium | Gaps on many keys denied everyone, and clearing them took a call a key. | partly fixed (#28): one call clears them. Enough refused events from enough principals (61,455 or more with default limits, reviewer) still deny every new principal until somebody acknowledges; documented |
| G-43 | low | An array with a lying length, from code inside the process, put a live object into history. | fixed (#28) |
| G-44 | low | Events held by waiting decisions were outside every byte limit. | fixed (#28) |
| G-45 | informational | One trace line at the maximum length takes about ten seconds to read (reviewer). Reading is linear. | open, no fix assigned |
| G-46 | low by the reviewer, treated as the most urgent | A malformed history event could be refused without a gap, so a later write was allowed. | fixed (#28) |
| G-47 | medium | A gap's reason kept the whole refused text in memory: 100 gaps held 380 MiB. | fixed (#28) |

Left open by #28: when `logged` itself cannot be read, the pinned field is
unreadable and the event leaves no gap, as for any event that cannot be
attributed to a key. See "Decisions for Seth".

**Re-test at `6e59729`:** G-39, G-40, G-41, G-43, G-44, G-46 and G-47 fixed;
G-42 partly fixed; G-45 not fixed. It found one new defect, G-48 (low, a wrong
allow): a gap the engine keeps for a caller's own store without `openGap` could
clear too early when events arrive out of order. The orchestrator reproduced
it with the reviewer's script and fixed it in the pull request that carries
this update; the reviewer has not re-tested that fix. `MemoryStore` and the
Postgres store were not affected.

`docs/security-review.md` leaves out the detail of G-36 until #27 merges.

## Repository settings applied

Applied with `gh api` on 2027-01-01 and read back. `docs/repo-settings.md` has
the command that verifies each one.

- Public repo `Shelnutt2/dogwood-ts`; squash merges only; branches deleted on merge.
- Actions: default token read-only; Actions cannot create or approve pull
  requests; only GitHub-owned actions plus `ossf/scorecard-action` allowed;
  full-SHA pinning required; fork pull request workflows need approval for all
  external contributors.
- Secret scanning and push protection on; Dependabot alerts and security
  updates on; private vulnerability reporting on.
- Ruleset on `main`: pull requests only, linear history, no force-push, no
  deletion, and seven required status checks (`CI passed`, `Repository
  invariants`, `zizmor`, `actionlint`, both CodeQL analyses, `Review
  dependency changes`). No bypass.
- Rulesets on `v*` tags: only repository admins can create them; nobody,
  admins included, can move or delete them.
- Environment `npm-publish`: required reviewer `Shelnutt2`, no admin bypass,
  deployable only from `v*` tags.

### The release path: what was tried, and what it did not do

Seth asked on 2027-01-01 for `release.yml` to be made safe against a pull
request that edits it together with its pinned shape. What was done:

- #17 narrowed `CODEOWNERS` to the three files that decide what the publishing
  job runs (`.github/workflows/release.yml`, `.github/CODEOWNERS`,
  `scripts/release-shape.json`), added a checker rule that keeps that job free
  of repository code, and added `npm run check:agent-credential`.
- After #17 merged the orchestrator turned on `require_code_owner_review` in
  the `main` ruleset (one value changed; read back; `npm run check:settings`
  reports 22 groups matching).

**The rule does not stop the case it was turned on for.** The orchestrator
tested it with pull request #18: one comment line changed in
`.github/CODEOWNERS`, authored by the owner's account, as every agent pull
request is. With all 15 checks passed, GitHub reported it mergeable with no
review required (`mergeStateStatus: CLEAN`, `reviewDecision` empty). It was
closed without merging. GitHub asks for no code-owner review when the author
is the code owner, and no approval count is required. The rule binds only a
pull request with another author: Dependabot today, an agent account later.

So today nothing GitHub enforces stops a holder of the owner's credential,
an agent session included, from merging a change to `release.yml`. What
stands in its place:

- The orchestrator does not merge a pull request that touches any of the
  three files without Seth's go-ahead for that pull request. A procedure, not
  a control.
- Releases need a `v*` tag, the environment approval and the npm approval
  with 2FA. The first two can be given with the credential agent sessions
  hold; the third cannot.
- `npm run check:agent-credential` fails, as it should, until agent sessions
  stop running as the owner.

`docs/repo-settings.md` and the checker's notice, as merged in #17, still say
such a pull request cannot merge. That is wrong; workstream J is correcting
them and adding a check for Seth to make in the browser before tagging.

### Workflow pull requests merged by the orchestrator, for Seth's review

- #2: every workflow, `dependabot.yml`, `CODEOWNERS`, `scripts/check-workflows.mjs`.
  CodeQL flagged one regular expression in the checker on the first run
  (`js/redos`); it was replaced before merge.
- #7: a `postgres` job in `ci.yml`, added to the `CI passed` gate; one comment
  in `dependabot.yml`.
- #9: `release.yml` rewritten (a second, independent `rebuild` job; `publish`
  refuses unless both digests and the tarball agree, and ends in `npm stage
  publish`); `ci.yml` (`tarball` and `reproducible` jobs, exact Node pins);
  `workflow-lint.yml` (exact Node pin); `codeql.yml` (both caches off);
  comments in `dependency-review.yml`, `CODEOWNERS` and `dependabot.yml`.
  CodeQL flagged five warnings in two new release scripts on the first run
  (package names encoded into URLs by single replacement); one strict name
  check replaced them before merge. No alert was dismissed.
- #14: `ci.yml`, 26 lines added, no new job, permission or action: two steps
  in `test` (incremental against rescan on the corpora and on a fixed seed)
  and two in `postgres` (the store tests again with the window cache off; the
  corpora through Postgres against the rescan).
- #17: `release.yml` (a step in each of the three jobs that checks Node and
  npm by content; a step in `publish` that stages only on the first attempt,
  from the tip of `main`, above every published version), `ci.yml` (the same
  toolchain step in three jobs; the reference is fetched before the unit
  tests, which now fail if any is skipped), `workflow-lint.yml` (the toolchain
  step, a notice when an owned file changes, linters run with configuration
  discovery off), `CODEOWNERS` (narrowed to the release path),
  `dependabot.yml` (a comment). No new action, secret, trigger or permission.
- #20: `ci.yml`, 17 lines: two steps in `test` (the recorded differential
  with the incremental assertion; 60 s of fuzzing on a fixed seed). No new
  job, action, permission or secret.
- #21: `workflow-lint.yml`, a comment only.
- #22: `ci.yml`, one new job `bench` (`contents: read`; checkout without
  credentials, the pinned `setup-node`, the toolchain content check,
  `npm ci --ignore-scripts`, `npm run bench:ci`) and `bench` added to the
  jobs `CI passed` waits for. No secret, artifact or new action.
- #25: `ci.yml`, one step: the recorded differential runs with
  `node --import ./test/assert-incremental.ts` in place of the
  `DOGWOOD_ASSERT_INCREMENTAL` environment variable.

- **#27, open and not merged:** `release.yml`, `ci.yml`, `workflow-lint.yml`, a
  comment in `CODEOWNERS`, and the pinned shape. Every job with an exact Node
  version compares the archive's SHA-256 before unpacking or running it. It
  touches the release path, so it waits for Seth's go-ahead.

#28 to #31 change no workflow.

`CLAUDE.md` was changed by #20, #22 and #25 (layout lines and stricter
rules, written by the agents) and by the orchestrator in #12, #26, #28, #29
and the pull request that carries this update. The
orchestrator read every such line after the merges: none loosens a rule or
grants anything.

CodeQL failed #20 (14 warnings) and #22 (6 warnings), all in test and
benchmark code: files under a predictable path in the temp directory, a check
followed by a use, and two escapers. Each was fixed in code by its author
and verified before merge; no alert was dismissed.

CodeQL also flagged one line each in #11 (`scripts/build.mjs`, a check
followed by a write) and #13 (a table-cell escaper in the audit renderer).
Both were rewritten before merge; no alert was dismissed.
#25 raised one more (a pattern in a test that anchored only its first
alternative); the orchestrator split it into two assertions before merge.
#24 failed one unit test on Node 24 only (an assertion on the heap limit
Node reports); its author rewrote the test to assert on measured heap use.

CI on `main` failed after #29 and after #30, though both pull requests had
passed. The two causes differ, and neither was in the change just merged:

- After #29, the fuzzer found that loading an event schema with many pins took
  time in proportion to the square of their number. Real, and there since #13.
  Fixed by #31: 32,768 pins load in 0.8 s, where they took about 16 s.
- After #30, a fixed limit of 2 microseconds a character in
  `test/trace-linearity.test.ts` was missed (2.3) on a slow runner; the
  growth check in the same test passed. Measured from 0.24 to 7.7 million
  characters on Node 22, 24 and 26, the time per character is flat at 0.7 to
  1.0. The limit is now 6; the growth check is unchanged.

## Decisions made by Seth

- 2027-01-01: required code-owner review on `.github/` stays off for now.
  Superseded the same day for the release path: "make the release.yaml safe".
  The rule is on; see "The release path" above for what it does not do.
- 2027-01-01: releases use npm staged publishing (a second approval on
  npmjs.com with 2FA). Workstream J is making it the only release path.
- 2027-01-01: a partition key with a known gap in its history (a refused
  history-only event) denies every decision until the gap ages out past
  `max_horizon` or is acknowledged, by default, with an option to fall back
  to report-only. Workstream I is implementing it.

## Decisions for Seth

1. Confirm or change the proposed latency targets above. Two need a ruling:
   the 10,000-rule target (the reference refuses 10,000 temporal rules under
   a pinned event schema; the orchestrator proposes "10,000 rules where the
   reference admits them"), and the budget-exhausted target (not met; either
   accept about 0.25 s or lower the default step budget, which would deny
   more legitimate rescans).
2. Absent provider argument paths. When `context.input.note` is absent, the
   reference interpreter passes a top-level `context.note` if there is one;
   its Lean specification passes "absent". `main` follows the specification,
   which changes verdicts on some policy sets the reference accepts. BRIEF.md
   says to follow the interpreter. `REFERENCE_CONTEXT_FALLBACK` in
   `src/providers.ts` switches it.
3. The package name on npm. `dogwood-ts` is free and is the orchestrator's
   recommendation; `@shelnutt2/dogwood-ts` is the scoped alternative.
4. Should a refused request (too large, behind its key's clock, key full,
   queue full) also open a history gap on its key? Today it is denied and not
   recorded. Opening a gap is stricter but turns a burst of refused requests
   into a lockout of that key. The orchestrator recommends leaving it as it
   is: the refused request was itself denied.
5. **Needed before the first release:** a separate GitHub identity for agent
   sessions. Required code-owner review is on and was shown not to bind pull
   requests from the owner's account ("The release path" above), so it
   protects `release.yml` only once agent pull requests have another author.
   The checklist is in `docs/repo-settings.md`, "A separate identity for
   agent sessions": a machine account with 2FA invited as a collaborator, its
   token used by agent sessions over HTTPS, and Seth's own token and SSH key
   taken out of agents' reach on this machine. The same step closes G-05:
   that account cannot create release tags, approve the release environment
   or change a ruleset. The orchestrator has not done and will not do any of
   those with the credential it holds.
6. `monotonicTime: false` with pins (G-33). Under that non-default option,
   `previous` and `since` over a key whose own timestamps go backwards allow
   where the reference CLI denies (40 of 180 recorded cases). The reference's
   proof assumes timestamps never go backwards and its live authorizer
   refuses such input, so neither answer is defined behaviour. Proposed, and
   the orchestrator's recommendation: deny a decision on such a key, with a
   reason, when it evaluates `previous` or `since`. Not implemented.
7. Merge pull request #27 (release path)? It waits for Seth's go-ahead.
8. An event whose `logged` is not a record leaves no history gap when the
   event schema has pins (the rest of G-46). The key could be guessed from the
   request's principal alone, but that changes the rule Seth chose: events
   that cannot be attributed are report-only. The orchestrator recommends
   leaving it.

## Cannot be done by the orchestrator

All of these need Seth's npm login and 2FA. `docs/releasing.md` is the
ordered checklist (steps A1 to A4, then one section per release).

- Reserve the package name and create the package on npm (a staged
  placeholder, then reject it; needs npm 11.15.0 or later locally).
- Set "Require two-factor authentication and disallow tokens" on the
  package, straight after reserving it.
- Configure the trusted publisher (`Shelnutt2`, `dogwood-ts`, `release.yml`,
  environment `npm-publish`, stage-only), no more than two days before the
  first release tag.
- For each release: approve the `npm-publish` environment on GitHub, then
  approve the staged version on npmjs.com.

## Found and fixed outside the corpora since #5

- #13: a `//` comment ended only at a line feed, so a `forbid` after a comment
  ending in a bare carriage return was dropped: a wrong ALLOW. The
  orchestrator ran the case by hand: the reference denies by rule 1, `main`
  before #13 allowed, `main` now denies.
- #13: events with a `Boolean` field, or an entity type written without its
  namespace, were denied where the reference decides them. Fixed, with 55
  replay cases recorded from the reference. In the same change, a field whose
  declared type is neither a built-in nor an entity type now admits any
  value, as in the reference; this is looser than before.
- #13: 157 load-time differences from the reference closed
  (`docs/validator-audit.md`, 688 rows); 12 remained open, all nesting depth.
- #20: the nesting-depth limits at the reference's numbers, which closes
  those 12 rows and review finding G-23.
- #20: an event whose `input` or `output` is not a record was denied here and
  allowed by the reference. Fixed.
- #20: the trace reader was quadratic on a run of white space (G-26, the
  second pass's high finding). It is a linear scan now: the reviewer's
  reproducer reads a 78 kB line in 0.00 s, where 39 kB took 5.45 s
  (orchestrator's runs). The reviewer has not re-tested it.
- #20: one new by-design difference, `cedar-schema-117`: a chain of 1,450
  action groups, each named in a scope, is refused here by the hierarchy
  budget; the reference loads it in 1.4 s.

## Untested

- The release workflow has never run: the two builds agreeing on a runner,
  the artifact hand-off, the OIDC exchange, provenance, the environment gate
  and staged publishing are unexercised, as is everything on npmjs.com.
- The benchmark suite's full matrix has not been rerun by the orchestrator,
  and no figure was taken on an idle machine, on a durable or remote
  Postgres, or at an offered load below saturation.
- The fix for G-48 has not been re-tested by the reviewer.
- Figures marked as the author's in #24 and #25 (heap peaks on three Node
  versions, budget-deny times, the worst decision under defaults) were not
  rerun by the orchestrator.
- Postgres store: no real failover or network partition, no connection
  pooler, no PostgreSQL version other than 16. The window cache does not
  detect event rows edited behind the store's back.
- Entity tags and `null` attributes in supplied entities have no case checked
  against the reference.
