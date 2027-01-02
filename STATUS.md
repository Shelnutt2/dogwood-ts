# Status

Maintained by the orchestrator. Every number here was produced by running the
command next to it; anything not run is listed under "Untested".

Last updated: 2027-01-01, after pull request #11 (build-out in progress).

## Conformance

Reference pin: `dogwood-policy/dogwood` at `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`
(the pin has not moved). Every row below was rerun by the orchestrator from a
clean clone, most recently of `5d05168`, the branch merged as #11, with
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
| Validator accept or reject, ours against the reference | `node test/validator-parity.ts` | 9,095 policy sets, 0 disagreements; 1 difference in which finding is reported first (`must-reject/1135_array_predicate_arg`) |
| Fail-closed behaviour on each decision | `node test/reference-differential.ts` | 189 of 194 cases match, 5 differ by design (one wording; two history-gap cases; two timestamps at or beyond 2^53, refused here), 0 unexpected |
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
  by probing are ported; workstream H is auditing every load-time diagnostic
  of the reference so that nothing rests on probing.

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
- The recorded reference differential: 189 of 194 cases match, 5 differ by
  design, 0 differ unexpectedly.
- A refused request is denied but is not in history, so a policy that counts
  past attempts does not see it. This is not new in #11 for late requests and
  a full key; #11 adds the size bounds and the queue limit as causes. Whether
  a refused request should also open a gap is a decision for Seth (below).

## Performance

No benchmark result is committed on `main` yet. The benchmark suite exists on
a branch; its agent is rebasing it onto `main`, re-measuring there and adding
Postgres scenarios. Its first baseline was taken on the imported prototype,
before the history stores, and has not been rerun by the orchestrator, so no
figure from it is quoted here.

The reference states no decision-latency target. Proposed targets, for Seth
to confirm or change (proposals, not measurements):

| Scenario | Proposed target |
|---|---|
| In-memory store, typical rule set (up to 100 rules), 1,000,000 events on the key | p50 ≤ 0.2 ms, p99 ≤ 2 ms |
| In-memory store, 10,000-rule set | p99 ≤ 10 ms; policy load ≤ 2 s |
| Postgres store, local database, concurrent writers on many keys | p99 ≤ 25 ms |
| Step budget exhausted (worst case) | deny returned in ≤ 50 ms |

## Workstreams

| | Workstream | State |
|---|---|---|
| A | Packaging, repo docs, CI security | merged (#2) |
| B | Information providers and provider corpora | merged (#3) |
| C | Cedar type checking, validator parity, fail-closed checks | merged (#5) |
| D | History store interface, in-memory store, Postgres store | merged (#7) |
| E | Benchmark suite; incremental evaluation | suite: rebasing and re-measuring; incremental evaluation and the G-01 fix: written, being rebased onto #11, then verified by the orchestrator |
| F | Differential, property and fuzz testing; depth limits | in progress |
| G | Independent security review of CI and engine | review done; fixes merged (#9, #11) except G-01; re-test by the reviewer to follow |
| H | Audit of every load-time diagnostic of the reference | in progress |
| I | Fixes for the review's engine, store and package findings | merged (#11) |
| J | Fixes for the review's CI and release findings | merged (#9) |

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
- Open: G-01 (the step budget). Its fix is written with the incremental
  evaluator and has not merged.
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
(Seth's decision).

Held under attack, per the reviewer: fork pull requests cannot reach a secret,
an OIDC token or the release; no allow without a confirmed COMMIT in 96
Postgres fault-injection cases; SQL injection and partition-key confusion
attempts failed; no late provider result was accepted.

Not reviewed: the release workflow has never run; the npm account is not
visible; the type checker and validator files were not read line by line;
no real failover, PgBouncer, or PostgreSQL other than 16.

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

Not applied, by Seth's decision on 2027-01-01: required code-owner review for
`.github/`. `CODEOWNERS` is in the repo, so review is requested but not
required.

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

## Decisions made by Seth

- 2027-01-01: required code-owner review on `.github/` stays off for now.
- 2027-01-01: releases use npm staged publishing (a second approval on
  npmjs.com with 2FA). Workstream J is making it the only release path.
- 2027-01-01: a partition key with a known gap in its history (a refused
  history-only event) denies every decision until the gap ages out past
  `max_horizon` or is acknowledged, by default, with an option to fall back
  to report-only. Workstream I is implementing it.

## Decisions for Seth

1. Confirm or change the proposed latency targets above.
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
5. A narrower GitHub credential for agent sessions, so the token that opens
   pull requests cannot also push release tags or approve the release
   environment (G-05). The orchestrator has not and will not do either.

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

## Untested

- The release workflow has never run: the two builds agreeing on a runner,
  the artifact hand-off, the OIDC exchange, provenance, the environment gate
  and staged publishing are unexercised, as is everything on npmjs.com.
- No benchmark result is committed.
- Incremental evaluation, differential and fuzz testing, the validator audit
  and the security fixes have not landed.
- The reference refuses expression nesting deeper than 32; dogwood-ts does not
  apply that limit yet (workstream F).
- Postgres store: no real failover or network partition, no connection
  pooler, no PostgreSQL version other than 16.
- Entity tags and `null` attributes in supplied entities have no case checked
  against the reference.
