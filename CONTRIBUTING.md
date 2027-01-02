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
| `npm run lint:workflows` | The workflows obey the security invariants, `package-lock.json` takes every package from the public registry with an integrity value, and the tests of the checker and of the release scripts pass. Needs no install. |
| `npm run repro:check` | Two clean clones of the committed HEAD build byte-identical tarballs. Commit first: it builds what is committed. |
| `npm publish --dry-run --ignore-scripts` | What the tarball would contain. A dry run: it publishes nothing. A real release is only ever staged, by the release workflow. |

CI runs all of these on every supported Node line. It also runs
[zizmor](https://docs.zizmor.sh/) and
[actionlint](https://github.com/rhysd/actionlint); install them locally if
you change a workflow, and run them as CI does, so that no configuration file
and no comment can switch a finding off:

    zizmor --pedantic --no-config --no-ignores --strict-collection --collect=all .github/
    actionlint -config-file /dev/null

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
`tsconfig*.json` or `scripts/`, and to the security documents are read by the
repository owner, and only the owner can merge. Expect questions.

Three files are the release path: `.github/workflows/release.yml`,
`scripts/release-shape.json` and `.github/CODEOWNERS`. A pull request by
anyone but the owner's account that touches one needs the owner's approving
review, which GitHub requires. One authored by the owner's account, as agent
sessions' are today, GitHub does not hold back: it is merged only on the
owner's explicit go-ahead for that pull request, which is a procedure and
not something GitHub enforces (`docs/repo-settings.md`, "The release path is
owned"). `Repository invariants` prints a notice on such a pull request.
Keep those changes in a pull request of their own, and add its commit to the
baseline in that document.

The rules are in BRIEF.md ("CI security") and are enforced by
`scripts/check-workflows.mjs`. The checker is built from allowlists: a
workflow passes only if everything in it is on a list in that file. The
workflow file name, its triggers, every key, each job's permission scopes,
the runner, each action and each input, the contexts an expression reads and
each environment variable name must all be listed. Something new is a finding
until you add it to the list in the same pull request, where the owner sees
it. In short:

- `permissions: {}` at the top of every workflow, the minimum per job, each
  scope with a comment saying why. `id-token: write` exists only in the
  `publish` job of `release.yml`.
- Each workflow file has its own list of triggers (`WORKFLOWS` in the
  checker): `pull_request`, `push` to `main`, a `v*` tag for the release, and
  a daily or weekly `schedule` where listed. Never `pull_request_target`,
  `workflow_run`, `issue_comment`, `workflow_dispatch` or any other trigger
  that runs in the base repository on input an outsider controls.
- Every action is pinned to a full commit SHA with its version in a trailing
  comment, and comes from the allowlist. The commit must also be the one the
  checker's table (`ACTION_COMMITS`) holds for that action: GitHub resolves a
  SHA in the whole network of forks, so a SHA alone does not say whose code it
  is. To find the commit for a tag, ask the action's own repository:

      git ls-remote https://github.com/actions/checkout refs/tags/v7.0.1 'refs/tags/v7.0.1^{}'

  If a line ending in `^{}` is printed, the tag is annotated: use that
  line's SHA (the commit), not the tag object's. To move an action, change
  the table in the same pull request and paste the command and its output
  there. This includes Dependabot's pull requests: each fails `Repository
  invariants` until someone has made that comparison and pushed the table.
- No `${{ }}` inside a `run:` script, ever. Put the value in `env:` and use
  the quoted shell variable.
- `actions/checkout` always has `persist-credentials: false`.
- No caches, no self-hosted runners (`runs-on: ubuntu-24.04`, literally), no
  `set -x`, no environment dumps, no secrets, no artifact path that is not a
  literal file inside the workspace.
- Environment variables a workflow sets must be named on the checker's list
  (`ENV_NAMES`) or start with `DOGWOOD_`. Nothing a shell, Node, npm or the
  runner reads (`BASH_ENV`, `NODE_OPTIONS`, `PATH`, `ACTIONS_STEP_DEBUG`, ...)
  may be set.
- Jobs outside the test matrix install an exact Node version, and the next
  step compares the `node` binary and npm's files with committed digests
  (`TOOLCHAINS`) before anything runs on them. `docs/releasing.md` ("The
  pinned toolchain") says how to move it.
- An `if:` is one whole `${{ }}` expression, and an expression reads only the
  `github` properties on the checker's list (`GITHUB_PROPERTIES`): none that
  a pull request's author writes, such as its title, body or branch name.
- Nothing may switch a check off. No configuration file for zizmor,
  actionlint, shellcheck or CodeQL anywhere in the repository; no comment in
  `.github/` that addresses one of them (`zizmor: ignore[...]`,
  `shellcheck disable=...`), and none in `scripts/` that suppresses a CodeQL
  alert. Fix the finding, or change the rule where the owner sees it.
- `.github/` holds exactly the files on the checker's list (`GITHUB_FILES`):
  the workflows, `dependabot.yml` and `CODEOWNERS`. `dependabot.yml` must
  equal the checker's description of it (`DEPENDABOT`): the ecosystems,
  directories, schedules and cooldowns, and no registry, group or vendoring
  setting. `.gitattributes` is pinned the same way.
- The checker reads a strict subset of YAML and rejects anything else:
  anchors, flow mappings, folded (`>`) and multi-line plain scalars, tabs, and
  every character outside printable ASCII. Write workflows in the plain block
  style the existing ones use.

Three things are pinned more tightly, and a change to any of them needs a
second edit in the same pull request:

- **`release.yml`** must equal `scripts/release-shape.json`: every key and
  value, every action with its commit and version, and the SHA-256 of every
  script. After an intended edit, run
  `node scripts/check-workflows.mjs --write-release-shape`, read the diff of
  the JSON file, commit it with the workflow, and say why in the pull
  request. This includes Dependabot's pull requests: one that moves an action
  used in `release.yml` fails `Repository invariants` until someone pushes the
  regenerated file to its branch. That is deliberate. Nothing reaches the job
  that holds the publishing identity without a person regenerating that file.
- **A job that is handed `github.token`, that holds a write scope, or that
  is one of the checks** (`PINNED_JOBS` in the checker: the three jobs of
  `workflow-lint.yml` and the two jobs that upload to code scanning) must
  equal a committed digest of its whole definition, apart from names and the
  commits its actions are pinned to.
  `node scripts/check-workflows.mjs --job-digests` prints the current values.
  A pull request that changes the checker or `workflow-lint.yml` gets a
  notice from `Repository invariants`: its green checks say nothing about
  those two files, and the owner reads them.
- **zizmor and actionlint** are downloaded in `workflow-lint.yml` as release
  binaries and verified against SHA-256 digests written in that file.
  Dependabot does not update these two; the owner does, by hand. Change the
  version and the digest in the same commit (for zizmor, also its entry in
  `PINNED_JOBS`), taking the digest from the project's release page, and say
  in the pull request where you got it. Wait until a release has been public
  for 7 days, the same delay `.github/dependabot.yml` applies, unless it fixes
  a vulnerability.

If you add a rule to `scripts/check-workflows.mjs`, add a fixture to
`scripts/check-workflows.test.mjs` that makes it fire; a test fails
otherwise. If you find a workflow that breaks a rule in BRIEF.md and still
passes the checker, that is a vulnerability in the checker: report it as
SECURITY.md says, and it becomes a test case. The nineteen that an
independent review found, and the overlays from its second round (a linter
configuration, suppression comments, a Dependabot registry, a commit from a
fork), are in `scripts/workflow-fixtures/`.

`env-dump`, `npm-config` and `publish-job` are the three rules that are not
allowlists. They look for common spellings (shell tracing, printing the
environment, writing npm configuration, and in the `publish` job a repository
path or a command that could bring repository code there) and cannot be
complete. The first two fire on a comment that mentions one, too.

## Releasing

Only the repository owner can release. The procedure is in
[docs/releasing.md](docs/releasing.md).
