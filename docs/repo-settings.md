# Repository settings

The workflows in `.github/workflows/` are half of this project's protection.
The other half is GitHub configuration outside git, where a pull request
cannot change it. This file lists each setting the project depends on, why,
and a read-only command that shows it.

Three commands check them. None changes anything on GitHub.

| Command | What it compares | Who can run it |
|---|---|---|
| `npm run check:settings` | Every setting below with the live repository | An administrator, with the [GitHub CLI](https://cli.github.com/) (`gh`) signed in |
| `npm run check:release-path` | Prints the history and SHA-256 of the three release-path files on `origin/main`, to compare with the [baseline](#the-baseline) | Anyone with a clone |
| `npm run check:agent-credential` | Fails if the GitHub credential where it runs is the repository owner's or has the admin role | Run it where automated sessions run |

Run `check:settings` before each release, after changing a setting and after
adding a workflow. It cannot run in CI: no workflow holds a token that can
read these settings, and none should. To change a setting on purpose, change
this file and the expected values in `scripts/check-repo-settings.mjs` in one
pull request.

The commands below read one setting by hand, with:

    R=repos/Shelnutt2/dogwood-ts

## Actions

| Setting | Expected | Why |
|---|---|---|
| Default workflow token | Read-only; Actions cannot create or approve pull requests | The backstop for a workflow that omits `permissions: {}` |
| Allowed actions | GitHub's own and `ossf/scorecard-action@*`; not verified creators | Third-party code runs only where it was chosen |
| SHA pinning | Required | A tag can be moved |
| Fork pull requests | Approval for all external contributors | Nobody outside runs a workflow unread |
| Actions, environment and Dependabot secrets; Actions and environment variables | None | Nothing to steal. There must never be an npm token |
| Self-hosted runners | None | A runner that persists can be poisoned |

    gh api $R/actions/permissions/workflow
    gh api $R/actions/permissions
    gh api $R/actions/permissions/selected-actions
    gh api $R/actions/permissions/fork-pr-contributor-approval
    for s in actions/secrets actions/variables environments/npm-publish/secrets \
      environments/npm-publish/variables dependabot/secrets actions/runners; do
      gh api "$R/$s" --jq .total_count
    done

Expected:

    {"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}
    {"enabled":true,"allowed_actions":"selected",...,"sha_pinning_required":true}
    {"github_owned_allowed":true,"verified_allowed":false,"patterns_allowed":["ossf/scorecard-action@*"]}
    {"approval_policy":"all_external_contributors"}
    0 (six times)

Before approving a fork's workflow run, read its diff, including any change
under `.github/`, `scripts/`, `package.json` and `package-lock.json`.

### Pinned action commits

GitHub resolves the SHA in `owner/repo@<sha>` across the whole network of
forks, so a SHA alone does not prove whose code it is. `ACTION_COMMITS` in
`scripts/check-workflows.mjs` allows one commit for each action, read from the
action's own repository:

| Action | Tag | Commit |
|---|---|---|
| `actions/checkout` | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` |
| `actions/setup-node` | v7.2.0 | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` |
| `actions/upload-artifact` | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` |
| `actions/download-artifact` | v8.0.2 | `9000827ccba6bdab643e8b6fd33ac0654aef8333` |
| `actions/dependency-review-action` | v5.0.1 | `bbc44d14a204704ccc493733616cd1e93a0321ec` |
| `github/codeql-action` | v4.39.7 | `536ab0cf61cdc964bbc218ac93b5274e7c297b2c` |
| `ossf/scorecard-action` | v2.6.0 | `23f22cd43608bae7a1f1fa2603d7314dee9538a5` |

    git ls-remote https://github.com/actions/checkout refs/tags/v7.0.1 'refs/tags/v7.0.1^{}'

If a line ending in `^{}` is printed, the tag is annotated and that line has
the commit. [CONTRIBUTING.md](../CONTRIBUTING.md#ci-security) says how to move
an action.

**Limitation: the Scorecard action runs a container image named by a tag**
(`ghcr.io/ossf/scorecard-action:v2.6.0`), which the SHA pin does not freeze. It
therefore runs only on `main` and weekly, never on a pull request, in a job
with read scopes, no secret and no `id-token`. A second job, which runs only
GitHub's own actions, uploads its results. A replaced image could falsify
code-scanning findings and nothing more.

## Branch `main`

    gh api $R/rulesets --jq '.[] | {id, name, target, enforcement}'
    gh api $R/rulesets/31053633 --jq '{conditions, bypass_actors, rules}'
    gh api $R --jq '{allow_squash_merge, allow_merge_commit, allow_rebase_merge, allow_auto_merge, delete_branch_on_merge}'

There are exactly three rulesets, all active: one for `main` and
[two for release tags](#release-tags). The ruleset `main: pull requests only,
no force-push` targets the default branch and has no bypass, for
administrators either:

| Rule | Value |
|---|---|
| `deletion`, `non_fast_forward`, `required_linear_history` | On |
| `pull_request` | `allowed_merge_methods: ["squash"]`, `required_approving_review_count: 0`, `require_code_owner_review: true`, `dismiss_stale_reviews_on_push: true`, `require_last_push_approval: false`, `required_review_thread_resolution: false` |
| `required_status_checks` | `strict_required_status_checks_policy: false`, and seven checks, each bound to GitHub Actions (`integration_id` 15368): `CI passed`, `Repository invariants`, `zizmor`, `actionlint`, `Analyze (javascript-typescript)`, `Analyze (actions)`, `Review dependency changes` |

The repository allows squash merges only, no auto-merge, and deletes merged
branches.

`CI passed` is the last job of `ci.yml`. It fails unless every job in its
`needs` succeeded, so a job added to `ci.yml` must be added there to be
required.

What this ruleset does not do:

- **No approval is required to merge.** An author cannot approve their own
  pull request, so with one maintainer a required approval would block every
  change the maintainer makes.
- **A pull request need not be up to date with `main`.** One that was green
  against an older `main` can merge. A release builds and tests the tip of
  `main` again.
- **The checks run the pull request's own copy of themselves.** A green check
  says nothing about a pull request that edits `.github/` or `scripts/`: read
  those diffs. `Repository invariants` prints a notice when
  `scripts/check-workflows.mjs` or `workflow-lint.yml` changed.

## The release path is owned

The one job that can obtain an identity for npm is `publish` in `release.yml`.
It checks nothing out and runs no file of the repository, so three files
decide what it does:

- `.github/workflows/release.yml`, the workflow;
- `scripts/release-shape.json`, the reviewed copy that CI compares it with;
- `.github/CODEOWNERS`, which gives all three to `@Shelnutt2` and nobody else.

With `require_code_owner_review`, GitHub holds back a pull request that touches
one of them until the code owner approves it, **but only when somebody else
opened it**.

> **Required code-owner review does not bind pull requests opened by the code
> owner.** GitHub requests no review of one and lets it merge once its checks
> pass, whoever is acting through that account. GitHub's documentation does
> not mention this exception; it was observed on this repository.

No setting found for a public repository owned by a personal account closes
this: required reviewers for certain files need a team, push rulesets that
restrict paths need a private or internal repository, and a general approval
requirement would block every change. An administrator can also edit any
ruleset.

**The rule for release-path changes** is therefore a procedure, not something
GitHub enforces:

1. Put the change in a pull request of its own.
2. A maintainer reads the diff, and the pull request is merged only on that
   maintainer's explicit go-ahead for it. Automation never merges one on its
   own.
3. Once it is merged, its commit is added to the baseline below.
4. Before tagging, and again before approving a release, a maintainer compares
   the history of the three files on github.com with the baseline
   ([releasing.md](releasing.md#b2-check-before-tagging)).

`Repository invariants` prints a notice on a pull request that touches one of
the three. The notice is a reminder, and a pull request can remove it.

    gh api $R/rulesets/31053633 --jq '.rules[] | select(.type == "pull_request") | .parameters.require_code_owner_review'
    gh api $R/codeowners/errors --jq .errors            # on main; add "?ref=<branch>" for a branch

Expected: `true` and `[]`.

### The baseline

The commits on `main` that touched the release path, newest first. A newer
commit on github.com that is not listed here stops a release until a
maintainer has read its diff and found out how it was merged.

[`release.yml`](https://github.com/Shelnutt2/dogwood-ts/commits/main/.github/workflows/release.yml)
and [`CODEOWNERS`](https://github.com/Shelnutt2/dogwood-ts/commits/main/.github/CODEOWNERS):

    a61a18f 2027-01-02 Release path: compare the pinned Node before any of it runs, and say in CODEOWNERS what the rule does (#27)
    888b1e7 2027-01-01 Own the release path, check the toolchain by content, and close the linter and re-run gaps (#17)
    501904c 2027-01-01 Harden CI and the release path against the security review's findings (#9)
    f5af7e8 2027-01-01 Package build, pack check, hardened workflows and repo docs (#2)

[`release-shape.json`](https://github.com/Shelnutt2/dogwood-ts/commits/main/scripts/release-shape.json):

    a61a18f 2027-01-02 Release path: compare the pinned Node before any of it runs, and say in CODEOWNERS what the rule does (#27)
    888b1e7 2027-01-01 Own the release path, check the toolchain by content, and close the linter and re-run gaps (#17)
    501904c 2027-01-01 Harden CI and the release path against the security review's findings (#9)

`npm run check:release-path` prints the same from `origin/main`. It is
repository code reading a local clone, so the pages on github.com are the check
to trust.

### What the code-owner rule does not cover

- Pull requests opened by the code owner's account, as above.
- The checker and the lint workflow, which are not owned. Changing them can
  weaken what later pull requests are checked against.
- Another job that asks for the `npm-publish` environment and `id-token:
  write`. The checker refuses it, but the checker is in the pull request. npm
  refuses its token, because npm accepts only `release.yml`. Before approving
  a deployment, confirm that its workflow file is `release.yml`.
- A `v*` tag on a commit that is not on `main` and carries another
  `release.yml`. Only an administrator can create one. What remains then is
  approval of the environment and of the staged version on npm.

## Release tags

A `v*` tag starts a release. There are two rulesets, because a bypass applies
to every rule in its ruleset:

| Ruleset | Rules | Bypass |
|---|---|---|
| `release tags: only admins create` | `creation` | The admin role (`actor_id` 5) |
| `release tags: immutable, no bypass` | `update`, `deletion`, `non_fast_forward` | None: nobody moves or deletes a tag |

    gh api $R/rulesets/31053634 --jq '{conditions, bypass_actors, rules: [.rules[].type]}'
    gh api $R/rulesets/31055007 --jq '{conditions, bypass_actors, rules: [.rules[].type]}'

Both include `refs/tags/v*` and exclude nothing. GitHub cannot tie a tag to a
branch; that a tag is on the tip of `main` is checked inside the workflow,
which catches mistakes and not an attacker.

## The `npm-publish` environment

`publish` runs in this environment, and npm's trusted publisher names it.

| Setting | Expected | Why |
|---|---|---|
| Required reviewers | `Shelnutt2`, `prevent_self_review: false` | `publish` waits for approval. The same person tags and approves |
| Deployment policy | Tags `v*` only | No branch or pull request can enter, whatever its YAML says |
| Administrators can bypass | No | Every release goes through the approval |

    gh api $R/environments/npm-publish --jq '{can_admins_bypass, protection_rules: [.protection_rules[] | {type, prevent_self_review, reviewers: [(.reviewers // [])[] | .reviewer.login]}], deployment_branch_policy}'
    gh api $R/environments/npm-publish/deployment-branch-policies --jq '.branch_policies[] | {name, type}'

If the environment did not exist, GitHub would create an unprotected one when
a job named it, and the job would not wait.

**Limitation:** the approval can be given through GitHub's API by any
credential that acts as the reviewer, with no second factor. It is as strong
as every place such a credential is stored. The approval of the staged version
on npmjs.com is the one gate that no GitHub credential opens.

## Access

    gh api "$R/collaborators?affiliation=all" --jq '.[] | {login, role_name}'

Expected: `Shelnutt2` with the role `admin`, and the accounts in
`AGENT_ACCOUNTS` (`scripts/check-repo-settings.mjs`) with the role `write`.
`AGENT_ACCOUNTS` is empty: no such account is configured, and nobody else is
expected.

### A separate identity for agent sessions

Automated sessions, coding agents among them, belong on a GitHub account of
their own with the `write` role and nothing more. Whoever holds an
administrator's credential can create a release tag, approve the environment,
edit the rulesets, and open pull requests that code-owner review does not bind.

`npm run check:agent-credential`, run where those sessions run, says whether
that holds there. A release does not start while it fails. It asks `gh`, so it
cannot see whose SSH key a push would use; it notes when the remote is SSH.

To set such an account up:

1. Create a machine account with two-factor authentication and invite it as a
   collaborator. GitHub allows one free machine account per person.
2. Give it a classic token with the scope `repo`; fine-grained tokens do not
   work for a collaborator on a personal repository. Without the scope
   `workflow`, GitHub also refuses its pushes that change a file under
   `.github/workflows/`.
3. Where the sessions run, set `GH_TOKEN` to that token, use an HTTPS remote
   with `git config credential.helper '!gh auth git-credential'`, and remove
   the administrator's credentials: `gh auth logout`, and `ssh-add -D` with a
   hardware-backed or passphrase-protected key.
4. Add the account to `AGENT_ACCOUNTS`, and run both checks.
5. Confirm that a pull request it opens against `.github/CODEOWNERS` is held
   back: `gh pr view <number> --json reviewDecision,mergeStateStatus` must say
   `REVIEW_REQUIRED` and `BLOCKED`.

With a second account in use, `require_last_push_approval` can also be turned
on in the `main` ruleset. A fine-grained token on the administrator's own
account is no substitute: rulesets apply to the account, not to the token.

## Scanning and reporting

| Setting | Expected | Command |
|---|---|---|
| Secret scanning, push protection, Dependabot security updates | `enabled` | `gh api $R --jq .security_and_analysis` |
| Dependabot alerts | `HTTP/2.0 204 No Content` | `gh api -i $R/vulnerability-alerts` |
| Automated security fixes | `{"enabled":true,"paused":false}` | `gh api $R/automated-security-fixes` |
| Private vulnerability reporting | `{"enabled":true}` | `gh api $R/private-vulnerability-reporting` |
| CodeQL default setup | `not-configured`: `codeql.yml` does it, and the two would conflict | `gh api $R/code-scanning/default-setup --jq .state` |

Secret scanning for non-provider patterns and validity checks are off, and
`check:settings` does not look at them. The repository holds no secret.

## What these checks cannot see

- The npm side: the trusted publisher and "disallow tokens" are read on
  npmjs.com ([releasing.md](releasing.md#one-time-npm-setup)).
- Whether the maintainer's GitHub and npm accounts use phishing-resistant
  two-factor authentication. This design assumes they do.
- Where an administrator's GitHub token and SSH key are stored.
- Who read a change to the release path. GitHub records the author and the
  merge, not the reading.
