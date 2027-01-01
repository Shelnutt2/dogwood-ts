# Status

Maintained by the orchestrator. Every number here was produced by running the
command next to it; anything not run is listed under "Untested".

Last updated: 2027-01-01, after pull request #5 (build-out in progress).

## Conformance

Reference pin: `dogwood-policy/dogwood` at `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`
(the pin has not moved). Every row below was rerun by the orchestrator from a
clean clone of the branch that is now `main` at `6af55e9`.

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
| Fail-closed behaviour on each decision | `node test/reference-differential.ts` | 99 of 100 cases match, 1 differs by design (wording), 0 unexpected |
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

## Performance

No benchmark has been run yet. Proposed latency targets, for Seth to confirm
or change (they are proposals, not measurements):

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
| D | History store interface, in-memory store, Postgres store | verified on its branch; rebasing onto #2, #3 and #5 |
| E | Benchmark suite (baseline), then incremental evaluation | baseline in progress |
| F | Differential, property and fuzz testing; depth limits | in progress |
| G | Independent security review of CI and engine | not started |
| H | Audit of every load-time diagnostic of the reference | in progress |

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

## Decisions for Seth

1. Confirm or change the proposed latency targets above. The reference states
   no decision-latency target; the benchmark agent is timing the reference on
   the same workloads.
2. Absent provider argument paths. When `context.input.note` is absent, the
   reference interpreter passes a top-level `context.note` if there is one;
   its Lean specification passes "absent". `main` follows the specification,
   which changes verdicts on some policy sets the reference accepts. BRIEF.md
   says to follow the interpreter. `REFERENCE_CONTEXT_FALLBACK` in
   `src/providers.ts` switches it.
3. `npm publish` directly, or npm staged publishing, which adds a second
   approval on npmjs.com that a GitHub-only compromise cannot pass. The
   release workflow publishes directly today. See `docs/releasing.md`.

## Cannot be done by the orchestrator

- Creating the `dogwood-ts` package on npm and configuring its trusted
  publisher (needs Seth's npm login). npm only lets a trusted publisher be
  configured on a package that exists, and a new configuration expires unless
  its first publish happens within two days. The checklist is in
  `docs/releasing.md`.
- Approving the `npm-publish` environment for a release (Seth's approval by design).

## Untested

- The release workflow has never run: the artifact hand-off, the OIDC
  exchange, provenance and the environment gate are unexercised.
- No benchmark result is committed.
- History stores, incremental evaluation, differential and fuzz testing, and
  the independent security review have not landed.
- The reference refuses expression nesting deeper than 32; dogwood-ts does not
  apply that limit yet (workstream F).
- Entity tags and `null` attributes in supplied entities have no case checked
  against the reference.
