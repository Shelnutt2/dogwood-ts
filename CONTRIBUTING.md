# Contributing

Thanks for helping. This is an authorizer, so the bar is specific: a change
may not make the engine allow anything it should deny, and a reviewer must be
able to rerun the proof.

To report a vulnerability, do not open an issue or pull request. See
[SECURITY.md](SECURITY.md).

## Setup

You need Node 22.18 or later (the tests run TypeScript directly) and git.

    git clone https://github.com/Shelnutt2/dogwood-ts
    cd dogwood-ts
    npm ci --ignore-scripts

`--ignore-scripts` is how CI installs too. Nothing in this repository needs a
lifecycle script.

The conformance suite reads the Dogwood reference corpora from a separate
checkout at the pinned commit. They are third-party data: read them, never
run anything from them.

    git clone https://github.com/dogwood-policy/dogwood ../dogwood
    git -C ../dogwood checkout --detach 51a1647ba86f7d6235d7ec6a8dc417de015abbb6

## Run everything

| Command | What it proves |
|---|---|
| `npm run typecheck` | The core in `src/` compiles with no ambient types; the Postgres entry point compiles with Node's types; `src/` and `test/` compile with Node's types; the build and check scripts in `scripts/` type-check too. |
| `npm test` | Every `test/**/*.test.ts` file, with Node's built-in test runner. |
| `npm run build` | `dist/` is rebuilt from scratch: ESM and declarations. |
| `DOGWOOD_REPO=../dogwood npm run conformance` | Every reference corpus is replayed. The wrong-verdict count must be 0. |
| `npm run pack:check` | The tarball has only the allowlisted files, imports no package, installs with no scripts and no dependencies, runs (both entry points, without `pg`), hides its internals, and type-checks for a consumer. Run `npm run build` first. |
| `npm run test:postgres` | The Postgres store's guarantees, against a real server. Needs `DOGWOOD_PG_URL`; see below. |
| `DOGWOOD_REPO=../dogwood node test/postgres/conformance-pg.ts` | Every reference corpus replayed through the Postgres store gives the in-memory engine's outcomes and the expected verdicts. Needs `DOGWOOD_PG_URL`. |
| `npm run lint:workflows` | The workflows obey the security invariants, and the checker's own tests pass. |
| `npm publish --dry-run --ignore-scripts` | What npm would publish. It publishes nothing. |

CI runs all of these on every supported Node line. It also runs
[zizmor](https://docs.zizmor.sh/) (`zizmor --pedantic .github/`) and
[actionlint](https://github.com/rhysd/actionlint); install them locally if
you change a workflow.

New test files need no registration: name them `test/<anything>.test.ts`.

The Postgres tests need a server, so they are not part of `npm test` and are
named `test/postgres/<anything>.pgtest.ts`. Without `DOGWOOD_PG_URL` they
fail; they do not skip. `scripts/pg-test-cluster.sh` makes a throwaway local
cluster from installed PostgreSQL 14+ binaries (unix socket only, no Docker):

    export "$(scripts/pg-test-cluster.sh start | tail -1)"
    npm run test:postgres
    DOGWOOD_REPO=../dogwood node test/postgres/conformance-pg.ts
    scripts/pg-test-cluster.sh stop

CI runs these in the `postgres` job. [docs/stores.md](docs/stores.md) says
what each test file proves.

## Rules for every change

1. **Zero wrong verdicts.** `npm run conformance` must report 0 wrong
   verdicts and may not pass fewer cases than `main` does. Paste the totals
   in the pull request.
2. **No silent skips.** A case that does not pass is listed by name with its
   reason. Do not delete, filter or special-case a corpus case.
3. **Fail closed.** Anything that cannot be evaluated is a deny with a reason.
   Never weaken validation or an error path to make a case pass.
4. **Follow the reference.** Evaluation semantics follow the Dogwood
   reference interpreter (`dogwood-language/src/interpreter/eval.rs` in the
   reference repository). Check it before changing behaviour. A deliberate
   difference must err toward denying and be recorded in README.md.
5. **A change in any decision is called out.** If a request that was denied
   is now allowed, or the reverse, say so in the pull request and in
   CHANGELOG.md.
6. **Zero runtime dependencies.** The core package has none and will not gain
   one. `pg` is an optional peer dependency of the `dogwood-ts/postgres`
   entry point, which takes the caller's pool and never imports it. A new dev
   dependency needs a reason in the pull request; there are currently four
   (`typescript`, `@types/node`, and `pg` with `@types/pg` for the Postgres
   tests), pinned to exact versions.
7. **Tests come with the change.** A bug fix includes a test that fails
   without it.

## Source conventions

- Source files import each other with `.ts` extensions and use only erasable
  TypeScript syntax (no enums, namespaces or parameter properties), because
  Node runs them directly. Type-only imports use `import type`.
- `src/` compiles with `"types": []`: the core does not depend on Node's
  globals or modules. The two exceptions are `src/postgres.ts` and
  `src/postgres-store.ts`, which use `node:crypto`; `tsconfig.json` leaves
  them out and `tsconfig.postgres.json` checks them with Node's types. A core
  file that imported either would stop compiling, and `npm run pack:check`
  lists the only Node built-in any shipped file may import.
- An export that is not public API gets a `/** @internal */` comment; the
  build leaves it out of the published declarations.
- Do not edit `dist/`; it is build output and is not committed.

## Pull requests

- All changes reach `main` by pull request and are squash-merged. History on
  `main` is linear; force-pushes are blocked.
- Workflows for pull requests from forks wait for a maintainer to approve the
  run. They run with a read-only token; the repository has no Actions
  secrets.
- Add an entry under **Unreleased** in CHANGELOG.md for anything a user would
  notice.
- By contributing you agree that your contribution is licensed under
  Apache-2.0, the licence of this repository.

## Changing workflows, CI or the release process

Changes under `.github/`, to `package.json`, `package-lock.json`,
`tsconfig*.json` or `scripts/`, and to the security documents need review by
the repository owner (see `.github/CODEOWNERS`). Expect questions.

The rules are in BRIEF.md ("CI security") and are enforced by
`scripts/check-workflows.mjs`. In short:

- `permissions: {}` at the top of every workflow, the minimum per job, each
  scope with a comment saying why. `id-token: write` exists only in the
  `publish` job of `release.yml`.
- Triggers are `pull_request`, `push` and `schedule`. Never
  `pull_request_target` or `workflow_run`.
- Every action is pinned to a full commit SHA with its version in a trailing
  comment, and comes from the allowlist. To find the SHA for a tag:

      git ls-remote https://github.com/actions/checkout 'refs/tags/v7.0.1*'

  If a line ending in `^{}` is printed, the tag is annotated: use that
  line's SHA (the commit), not the tag object's.
- No `${{ }}` inside a `run:` script, ever. Put the value in `env:` and use
  the quoted shell variable.
- `actions/checkout` always has `persist-credentials: false`.
- No caches, no self-hosted runners, no `set -x`, no environment dumps, no
  secrets, no artifact that could contain `.npmrc` or the workspace root.
- The checker reads a strict subset of YAML and rejects anything else
  (anchors, flow mappings, multi-line plain scalars). Write workflows in the
  plain block style the existing ones use.

If you add a rule to `scripts/check-workflows.mjs`, add a fixture to
`scripts/check-workflows.test.mjs` that makes it fire; a test fails
otherwise.

zizmor and actionlint are downloaded in `workflow-lint.yml` as release
binaries and verified against SHA-256 digests written in that file. To update
one, change its version and its digest in the same commit, taking the digest
from the project's release page, and say in the pull request where you got
it. Dependabot does not update these two.

## Releasing

Only the repository owner can release. The procedure is in
[docs/releasing.md](docs/releasing.md).
