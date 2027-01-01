# Status

Maintained by the orchestrator. Every number here was produced by running the
command next to it; anything not run is listed under "Untested".

Last updated: 2027-01-01, after pull request #3 (build-out in progress).

## Conformance

Reference pin: `dogwood-policy/dogwood` at `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`
(the pin has not moved). Command:
`DOGWOOD_REPO=/path/to/dogwood npm run conformance`, run by the orchestrator
from a clean clone of the providers branch (now `main` at `1f9add5`):

| Corpus | Target | Pass | Right verdict, refused by our validator | Not loaded | Wrong verdict |
|---|---|---|---|---|---|
| Temporal | 589 | 579 | 10 | 0 | 0 |
| Macros | 155 | 155 | 0 | 0 | 0 |
| Mixed | 28 | 24 | 4 | 0 | 0 |
| Provider-only | 94 | 94 | 0 | 0 | 0 |
| Documentation examples | 59 | 59 | 0 | 0 | 0 |
| Must-reject | 262 | 259 rejected | | | 3 accepted |
| Cedar request corpus | 59,736 | 59,736 | | | 0 |
| Provider must-reject diagnostics | 50 | 50 match the reference's text | | | |

Must-reject cases still accepted: `1039_cedar_field_int_for_entity`,
`1040_cedar_field_string_for_entity`, `2084_typographic_quotes`. Workstream C
has a branch, verified by the orchestrator but not yet merged, on which all
262 are rejected and the 14 "right verdict, refused" cases are shown to be
rejected by the reference's validator too.

Provider cases run the corpus's Rhai scripts through a test-only interpreter
for the Rhai subset they use. It is not Rhai; see `docs/providers.md` for what
that does and does not prove.

### Known wrong verdicts outside the corpora

Both were found by sub-agents comparing with the reference CLI, both are
present on `main`, and both are assigned to workstream C. No corpus case
covers either.

1. **Supplied entity data is not checked against the schema.** The reference
   denies a request whose entities do not conform; dogwood-ts evaluates it and
   can allow.
2. **Unqualified entity names in a namespaced action's `appliesTo`** are
   resolved to the namespace only, where Cedar falls back to the top-level
   declaration. The event is refused as non-conforming and not recorded, so a
   later `forbid` gated on it does not fire.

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
| C | Cedar type checking, validator parity | verified on its branch; rebasing, plus the two wrong verdicts above |
| D | History store interface, in-memory store, Postgres store | in progress |
| E | Benchmark suite (baseline), then incremental evaluation | baseline in progress |
| F | Differential, property and fuzz testing; depth limits | in progress |
| G | Independent security review of CI and engine | not started |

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
- No benchmark has been run.
- History stores, incremental evaluation, differential and fuzz testing, and
  the independent security review have not landed.
