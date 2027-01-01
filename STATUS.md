# Status

Maintained by the orchestrator. Every number here was produced by running the
command next to it; anything not run is listed under "Untested".

Last updated: 2027-01-01 (build-out in progress).

## Conformance

Reference pin: `dogwood-policy/dogwood` at `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`
(the pin has not moved). Command:
`DOGWOOD_REPO=/path/to/dogwood npm run conformance`, run on the imported
prototype (commit `49e7131`):

| Corpus | Target | Pass | Right verdict, refused by our validator | Not loaded | Wrong verdict |
|---|---|---|---|---|---|
| Temporal | 589 | 579 | 10 | 0 | 0 |
| Macros | 155 | 155 | 0 | 0 | 0 |
| Mixed | 28 | 14 | 4 | 10 (providers) | 0 |
| Provider-only | 94 | 1 | 0 | 93 (providers) | 0 |
| Documentation examples | 59 | 45 | 0 | 14 (providers) | 0 |
| Must-reject | 262 | 259 rejected | | | 3 accepted |
| Cedar request corpus | 59,736 | 59,736 | | | 0 |

Must-reject cases still accepted: `1039_cedar_field_int_for_entity`,
`1040_cedar_field_string_for_entity`, `2084_typographic_quotes`.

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
| A | Packaging, repo docs, CI security | in progress |
| B | Information providers and provider corpora | in progress |
| C | Cedar type checking, validator parity | in progress |
| D | History store interface, in-memory store, Postgres store | waiting on B |
| E | Benchmark suite (baseline), then incremental evaluation | baseline in progress |
| F | Differential, property and fuzz testing; depth limits | in progress |
| G | Independent security review of CI and engine | not started |

## Repository settings applied

Applied with `gh api` on 2027-01-01 and read back:

- Public repo `Shelnutt2/dogwood-ts`; squash merges only; branches deleted on merge.
- Actions: default token read-only; Actions cannot create or approve pull
  requests; only GitHub-owned actions allowed; full-SHA pinning required; fork
  pull request workflows need approval for all external contributors.
- Secret scanning and push protection on; Dependabot alerts and security
  updates on; private vulnerability reporting on.
- Ruleset on `main`: pull requests only, linear history, no force-push, no deletion.
- Ruleset on `v*` tags: only repository admins can create them; no update, no deletion.
- Environment `npm-publish`: required reviewer `Shelnutt2`; deployable only from `v*` tags.

Not yet applied: required status checks on `main` (CI does not exist yet);
required code-owner review for `.github/` (see "Decisions for Seth").

## Decisions for Seth

1. Confirm or change the proposed latency targets above.
2. Every pull request is opened from Seth's own GitHub account, and GitHub does
   not let an author approve their own pull request. A "require code-owner
   review" rule on `.github/` would therefore block every workflow change made
   from that account unless admins may bypass it. Options: (a) require
   code-owner review with an admin bypass limited to pull requests, or (b) give
   agents a separate machine account so Seth's review really gates workflow
   changes. Until Seth chooses, the rule is off and workflow pull requests
   merged during the build-out are listed here for his review.

## Cannot be done by the orchestrator

- Configuring the npm trusted publisher for `dogwood-ts` (needs Seth's npm
  login). Checklist to follow in `docs/releasing.md` (workstream A).
- Approving the `npm-publish` environment for a release (Seth's approval by design).

## Untested

Everything in BRIEF.md beyond the table above.
