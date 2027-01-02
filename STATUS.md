# Status

Maintained by the orchestrator. Every number here was produced by running the
command next to it; anything not run is listed under "Untested".

Last updated: 2027-01-01, after pull request #15 and the security reviewer's second pass (build-out in progress).

## Conformance

Reference pin: `dogwood-policy/dogwood` at `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`
(the pin has not moved). Every row below was rerun by the orchestrator from a
clean clone, most recently of `cd59b83`, the branch merged as #14, with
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
| Validator accept or reject, ours against the reference | `node test/validator-parity.ts` | 12,675 policy sets, 0 disagreements; 1 difference in which finding is reported first (`must-reject/1135_array_predicate_arg`) |
| Generated policy sets, accept or reject | `node test/validator-gen/run.ts --seed N --cases M` | seed 1 (3,000 cases) and seed 4242 (2,000 cases): 0 disagreements |
| Fail-closed behaviour on each decision | `node test/reference-differential.ts` | 244 of 249 cases match, 5 differ by design (one wording; two history-gap cases; two timestamps at or beyond 2^53, refused here), 0 unexpected |
| Provider behaviour beyond the corpus | `node test/provider-differential.ts` | 9 of 10 match, 1 differs by design (see "Decisions for Seth") |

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

Since #14 a decision does not rescan its window: temporal conditions are
compiled to plans over per-key indexes, and the rescanning evaluator stays as
the oracle. The committed benchmark suite (`bench/`, `docs/performance.md`,
a CI check) is not merged yet; its agent is rebasing it onto #14.

Measured by the orchestrator on a clean clone of `cd59b83` with
`node --expose-gc test/incremental/measure.ts --quick`: one run, three
repeats per row, shared 12-thread machine at load average 5. Milliseconds per
decision, in memory, one key, four typical rules together (separation of duty,
rate cap, spend cap, not revoked since granted):

| Live events on the key | Indexed p50 | Indexed p99 | Rescan p50 | Rescan p99 |
|---|---|---|---|---|
| 100 | 0.025 | 0.055 | 0.248 | 0.745 |
| 10,000 | 0.029 | 0.056 | 32.0 | 41.3 |
| 100,000 | 0.032 | 0.052 | 314 | 315 |

Rule sets, 2,000 events on the key:

| Rules | Load | Indexed p50 | Indexed p99 | Rescan p50 |
|---|---|---|---|---|
| 10 | 5.8 ms | 0.012 | 0.025 | 0.014 |
| 100 | 21 ms | 0.016 | 0.025 | 1.0 |
| 1,000 | 129 ms | 0.032 | 0.067 | 8.7 |
| 5,000 | 603 ms | 0.21 | 0.50 | 71 |
| 10,000, event schema without a pin | 1.27 s | 0.40 | 1.03 | 80 |

Many keys (20,000 keys, 10 events each): indexed p50 0.026 ms, p99 0.045 ms.

Not measured by the orchestrator: 1,000,000 events on a key, and anything
through Postgres. The author of #14 reports p50 0.033 ms at 1,000,000 events
(p99 0.084, 0.23 and 3.2 ms in three runs on a loaded machine) and, through
Postgres with the window cache, p50 0.6 to 0.9 ms on one key and p99 8.8 ms
for 16 concurrent writers over 2,000 keys in one process.

Incremental against rescan, run by the orchestrator: every corpus, 0
differences; generated policies and traces, seed 1 and seed 90210, 50,000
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
| In-memory store, typical rule set, 1,000,000 events on the key | p50 ≤ 0.2 ms, p99 ≤ 2 ms | author: met at p50; p99 met in 2 of 3 runs; not rerun |
| In-memory store, 10,000-rule set | p99 ≤ 10 ms; policy load ≤ 2 s | orchestrator: p99 1.0 ms, load 1.27 s without a pin; 5,000 rules with the default schema, p99 0.5 ms, load 0.6 s; 10,000 with a pin is refused as in the reference |
| Postgres store, local database, concurrent writers on many keys | p99 ≤ 25 ms | author: 8.8 ms with default cache bounds, one process; not rerun |
| Step budget exhausted (worst case) | deny returned in ≤ 50 ms | not met: author measured 78 to 214 ms at the default budget of 500,000 steps |

## Workstreams

| | Workstream | State |
|---|---|---|
| A | Packaging, repo docs, CI security | merged (#2) |
| B | Information providers and provider corpora | merged (#3) |
| C | Cedar type checking, validator parity, fail-closed checks | merged (#5) |
| D | History store interface, in-memory store, Postgres store | merged (#7) |
| E | Benchmark suite; incremental evaluation | incremental evaluation, policy index, Postgres window cache and the G-01 fix: merged (#14); benchmark suite and CI performance check: being rebased onto #14 |
| F | Differential, property and fuzz testing; depth limits | written against the imported prototype; being ported onto `main`, where its campaigns have not run yet |
| G | Independent security review of CI and engine | two passes done; the second found 14 new findings in the fixes (1 high); their fixes are in progress (E, I, J) |
| H | Audit of every load-time diagnostic of the reference | merged (#13) |
| I | Fixes for the review's engine, store and package findings | first round merged (#11); second round in progress |
| J | Fixes for the review's CI and release findings | first round merged (#9); second round in progress |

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
- Open: G-23 (nesting-depth limits), with workstream F.
- Not re-tested by the reviewer yet: everything above.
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
informational. All are open on `main`. The orchestrator reran three
reproducers (G-26, G-29, G-39); all three reproduce.

| | Severity | Finding | Fix owner |
|---|---|---|---|
| G-26 | high | The trace reader (`parseTrace`, `parseTraceLine`) is quadratic in a run of white space: one valid event with 20,000 spaces in a string took 5.5 s (orchestrator's run); the reference takes 0.01 s. It matters only where trace text comes from outside; events passed as objects are not affected. | I |
| G-27 | medium | Postgres: when a refused history event's gap cannot be written (key lock timeout, pool full), no gap exists and the next request on that key is allowed. | I |
| G-28 | medium | The in-memory byte limits count 2 to 15 times less than the heap holds, so default options can exhaust the heap; the abort loses all in-memory history. | I |
| G-29 | medium | `in` against a principal with many parents, and `like`, are undercharged by the step budget: 20,000 scope policies against 15,000 parents took 39 s with no budget error (orchestrator's run). | E |
| G-30 | low | Three inherited property names (`target`, `indexAt`, `sum`) turn denies into allows if something else in the process has polluted `Object.prototype`. | E |
| G-31 | low | The Postgres byte limits count encoded text, so the two stores refuse different events. | I |
| G-32 | low | Gap records are outside every limit and `prune` does not remove them; a gap can be dated before the lost event; with no pins a malformed history event opens no gap. | I |
| G-33 | low | With `monotonicTime: false` and pins, `previous` and `since` give ALLOW where the reference gives DENY. The default refuses out-of-order events, so this needs the non-default option. | E |
| G-34 | low | `MemoryStore.events(key)` returns the stored objects; changing one makes the indexed and rescanning evaluators disagree. | I |
| G-35 | low | zizmor and actionlint can be silenced from a pull request by adding their configuration files or inline ignore comments; nothing checks that a pinned action commit belongs to its repository. | J. Fixed by #17, not yet re-tested by the reviewer. |
| G-36 | low | Node and npm in the release jobs are pinned by version, not by content. | J. Fixed by #17; the check printed the pinned digests on GitHub's runners for Node 24.24.0 and 22.0.0. |
| G-37 | low | The release checklist has Seth `npm login` on the machine where agent sessions run. | J. Fixed by #17 (documentation). |
| G-38 | informational | The publish job does not repeat the tip-of-`main` and version checks and can be re-run for 30 days. | J. Fixed by #17, not exercised: no release has run. |
| G-39 | informational | The default step budget of 500,000 denies ordinary role-based sets: 5,000 `principal in` policies with a principal in 100 groups is denied (orchestrator's run). | E |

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

CodeQL also flagged one line each in #11 (`scripts/build.mjs`, a check
followed by a write) and #13 (a table-cell escaper in the audit renderer).
Both were rewritten before merge; no alert was dismissed.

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
  (`docs/validator-audit.md`, 688 rows); 12 remain open, all nesting depth.

## Untested

- The release workflow has never run: the two builds agreeing on a runner,
  the artifact hand-off, the OIDC exchange, provenance, the environment gate
  and staged publishing are unexercised, as is everything on npmjs.com.
- No benchmark suite is committed; 1,000,000 events on a key and every
  Postgres figure are the author's, not rerun by the orchestrator.
- The differential and fuzz campaigns have not run against `main`.
- The fixes for the second-pass findings are not written yet, and nothing
  has re-tested them.
- The reference refuses expression nesting deeper than 32; dogwood-ts does not
  apply that limit yet (workstream F).
- Postgres store: no real failover or network partition, no connection
  pooler, no PostgreSQL version other than 16. The window cache does not
  detect event rows edited behind the store's back.
- Entity tags and `null` attributes in supplied entities have no case checked
  against the reference.
