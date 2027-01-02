# Contributing

dogwood-ts is an authorizer, so the bar is specific: a change may not make the
engine allow anything it should deny, and a reviewer must be able to rerun the
proof. Report a vulnerability as [SECURITY.md](SECURITY.md) says, not in an
issue or pull request.

## Set up

You need git and Node 22.18 or later, which runs the TypeScript tests directly.

    git clone https://github.com/Shelnutt2/dogwood-ts && cd dogwood-ts
    npm ci --ignore-scripts

Conformance reads the Dogwood reference's corpora from a checkout at a pinned
commit. They are third-party data: read them, never run anything from them.

    git clone https://github.com/dogwood-policy/dogwood ../dogwood
    git -C ../dogwood checkout --detach 51a1647ba86f7d6235d7ec6a8dc417de015abbb6

Some checks compare with the reference's own binary, `DOGWOOD_BIN`.
[docs/testing.md](docs/testing.md) says how to build it.

## Run the checks

| Command | What it proves |
|---|---|
| `npm run typecheck` | The core compiles without Node's types; the Postgres entry, tests and scripts compile with them |
| `npm test` | Every `test/**/*.test.ts` passes. A new file needs no registration |
| `DOGWOOD_REPO=../dogwood npm run conformance` | Every reference corpus replays with 0 wrong verdicts |
| `npm run build && npm run pack:check` | The npm tarball holds only the allowed files, installs without scripts or dependencies, runs, and type-checks for a consumer |
| `npm run lint:workflows` | The workflows, the lockfile and the release scripts obey [CI security](#ci-security) |
| `npm run repro:check` | Two clean clones of the committed HEAD build identical tarballs |

The Postgres tests need a server. `scripts/pg-test-cluster.sh` makes a
throwaway one from installed PostgreSQL 14+ binaries, on a unix socket:

    export "$(scripts/pg-test-cluster.sh start | tail -1)"            # sets DOGWOOD_PG_URL
    npm run test:postgres                                             # test/postgres/*.pgtest.ts
    DOGWOOD_REPO=../dogwood node test/postgres/conformance-pg.ts      # every corpus through Postgres
    scripts/pg-test-cluster.sh stop

CI runs the type check, tests, conformance and tarball checks on Node 22, 24
and 26. Separate jobs run the Postgres tests, the reproducibility check, the
workflow lint and a benchmark check.

## Rules for every change

1. **The reference decides semantics.** Evaluation follows
   `dogwood-language/src/interpreter/eval.rs` in the reference repository.
   Check it before changing behavior. A deliberate difference must err toward
   denying and be recorded in README.md.
2. **Zero wrong verdicts**, and no fewer passing cases than `main`. Paste the
   conformance totals in the pull request.
3. **No silent skips.** A case that does not pass is listed by name with its
   reason. Do not delete, filter or special-case one.
4. **Fail closed.** What cannot be evaluated is a deny with a reason. Never
   weaken validation or an error path to make a case pass.
5. **Call out a changed decision**, in the pull request and in CHANGELOG.md.
6. **No runtime dependencies.** The core imports nothing, not even a Node
   built-in. Only `src/postgres.ts` and `src/postgres-store.ts` may use
   `node:crypto`, and nothing imports `pg`: the caller passes a pool. A new dev
   dependency needs a reason, and an exact version.
7. **Tests come with the change.** A bug fix has a test that fails without it.

### What else to run

| If you change | Also run |
|---|---|
| Evaluation: `src/engine.ts`, `cedar.ts`, `temporal.ts` | `npm run differential -- --seed 1 --cases 5000 --mode gen`, and again with `--mode mutate` |
| `src/incremental.ts`, `history-index.ts`, `policy-index.ts` | `DOGWOOD_REPO=../dogwood node test/incremental/equivalence.ts --corpora`, and the differential with both evaluators: `node --import ./test/assert-incremental.ts test/differential/run.ts --seed 1 --cases 5000 --mode gen` |
| Validation: `src/typecheck.ts`, `cedar-schema.ts`, `validate.ts`, `temporal-validity.ts` | `node test/validator-parity.ts` and `node test/validator-gen/run.ts --seed 1 --cases 3000`. A new rule gets cases in `test/validator-cases/`, recorded with `node test/validator-recorded.ts --record` |
| `src/request-conformance.ts`, or what the engine records | Add a case to `test/reference-differential.ts`, recorded from the reference |
| A parser: `src/lexer.ts`, `parser.ts`, `macros.ts`, `cedar-schema.ts`, `schema.ts`, `trace.ts` | `DOGWOOD_REPO=../dogwood npm run fuzz`. A finding becomes a fixture in `test/fuzz/regressions/` |
| The work a decision does | Charge it to the step budget, with a row in [docs/incremental.md](docs/incremental.md#the-step-budget) and a worst case in `bench/lib/budget-worst.ts` |
| What a stored event holds | `node --test test/heap-accounting.test.ts`: a size may be overestimated, never underestimated |
| Performance | `npm run bench:quick` |

The differential and validator commands need `DOGWOOD_REPO` and `DOGWOOD_BIN`.

### Source conventions

- Import source files with their `.ts` extension. Use only erasable TypeScript
  (no enums, namespaces or parameter properties), and `import type` for types.
- No read may be answered by a prototype: read what a caller hands in with
  `own`, or copy it with `ownCopy`. The rules are at the top of `src/own.ts`.
- Mark an export that is not public API `/** @internal */`; the build leaves it
  out of the published declarations.
- `dist/` is build output and is not committed.

## Pull requests

- Every change reaches `main` by pull request, squash-merged, once its required
  checks pass. History is linear and force-pushes are blocked.
- A maintainer approves each workflow run of a pull request from a fork.
- Add an entry under **Unreleased** in CHANGELOG.md for anything a user would
  notice.
- Contributions are licensed under Apache-2.0, the license of this repository.

Changes to `.github/`, `scripts/`, `package.json`, the lockfile or
`tsconfig*.json` get a closer review. `release.yml`, `release-shape.json` and
`CODEOWNERS` are the release path: change them in a pull request of their own,
which is merged only on a maintainer's explicit go-ahead
([docs/repo-settings.md](docs/repo-settings.md#the-release-path-is-owned)).
Only a maintainer releases, following [docs/releasing.md](docs/releasing.md).

## CI security

CI assumes hostile pull requests, poisoned dependencies and compromised
third-party actions. No pull request may reach a secret or the publishing
identity. `scripts/check-workflows.mjs` enforces the rules below with
allowlists: every workflow, trigger, key, permission, runner, action, input,
expression and environment variable must be on a list in that file. Add
anything new to the list in the same pull request, where a reviewer sees it.

**Triggers and permissions**

- Pull request workflows use `pull_request`, with a read-only token and no
  secrets. The other triggers are `push` to `main`, a `v*` tag for the release,
  and a schedule where listed. Never `pull_request_target`, `workflow_run`,
  `issue_comment` or `workflow_dispatch`.
- `permissions: {}` at the top of every workflow, then the minimum for each
  job, each scope with a comment saying why. Only `publish` in `release.yml`
  has `id-token: write`.
- `runs-on: ubuntu-24.04`, literally. No self-hosted runners.

**Actions and tools**

- Pin every action to a full commit SHA, with its version in a comment. The
  commit must be the one in `ACTION_COMMITS`, because GitHub also resolves SHAs
  from forks. To move an action, ask its own repository, update the table, and
  paste the command and its output in the pull request:

      git ls-remote https://github.com/actions/checkout refs/tags/v7.0.1 'refs/tags/v7.0.1^{}'

  Use the SHA on the line ending in `^{}` if there is one. A Dependabot pull
  request fails until somebody has done this.
- Release jobs, and CI jobs pinned to an exact Node, download it from nodejs.org
  and compare its SHA-256 before unpacking or running it. `actions/setup-node`
  is only for the test matrix ([how to update the pin](docs/releasing.md#the-pinned-toolchain)).
- zizmor and actionlint are downloaded as release binaries and verified by
  SHA-256. Dependabot does not update them. Take the new digest from the
  project's release page, say so in the pull request, and wait until the
  release is 7 days old unless it fixes a vulnerability.

**Scripts and data**

- No `${{ }}` inside a `run:` script. Pass the value through `env:` and quote
  the shell variable. Expressions may read only the `github` properties on the
  checker's list, none of which a pull request's author writes.
- `actions/checkout` always has `persist-credentials: false`.
- Install with `npm ci --ignore-scripts` from the committed lockfile, which
  takes every package from the public registry with an integrity value.
- No caches, no `set -x`, no environment dumps, no secrets. An artifact path is
  a literal file inside the workspace, never `.npmrc` or the workspace root.
- Name a workflow's environment variables on the checker's list, or start them
  with `DOGWOOD_`. Nothing that a shell, Node, npm or the runner reads
  (`BASH_ENV`, `NODE_OPTIONS`, `PATH`) may be set.

**The release**

- It runs only from a protected `v*` tag on the tip of `main`, in an
  environment that requires approval. It builds from the tagged commit, with no
  cache and no artifact from another run, and stages by trusted publishing. No
  npm token or signing key is stored anywhere.

**The checks themselves**

- Nothing may switch a check off: no configuration file for zizmor,
  actionlint, shellcheck or CodeQL, and no comment that suppresses a finding.
  Fix the finding, or change the rule.
- `.github/` holds only the files on the checker's list. `dependabot.yml` and
  `.gitattributes` must equal the checker's description of them.
- Write workflows in plain block-style YAML and printable ASCII. The checker
  refuses anchors, flow mappings, folded and multi-line plain scalars, and tabs.
- A new rule in the checker needs a fixture in
  `scripts/check-workflows.test.mjs` that makes it fire. A workflow that breaks
  a rule here and still passes is a vulnerability: report it privately.

CI also runs CodeQL, a dependency review and OpenSSF Scorecard. The repository
settings that complete this are in
[docs/repo-settings.md](docs/repo-settings.md).

### Changing a pinned workflow

| What you changed | What to update in the same pull request |
|---|---|
| `release.yml`, or an action it uses | `node scripts/check-workflows.mjs --write-release-shape`. Read the diff of `scripts/release-shape.json` and say why it changed |
| A job in `PINNED_JOBS`: those that lint the workflows or upload to code scanning | Its digest, from `node scripts/check-workflows.mjs --job-digests` |

Run the linters as CI does:

    zizmor --pedantic --no-config --no-ignores --strict-collection --collect=all .github/
    actionlint -config-file /dev/null
