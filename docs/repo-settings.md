# Repository settings this design relies on

The workflows in `.github/workflows/` are only half of the protection. The
other half is repository configuration that lives outside git, where a pull
request cannot change it. This file lists every such setting, why it matters,
and a read-only command that shows its current value.

Every value below is what GitHub returned on 2027-01-01. One command compares
all of them with the live settings and changes nothing:

    npm run check:settings

It runs `scripts/check-repo-settings.mjs`, which makes only GET requests
through the [GitHub CLI](https://cli.github.com/) and needs it signed in as
someone with admin access. Run it before each release (`docs/releasing.md`,
step B2), after changing any setting, and whenever a workflow is added. It
cannot run in CI: no workflow here holds a token that can read these
settings, and none should. When a setting is changed on purpose, change this
file and the expected values in that script in the same pull request.

The individual commands, for reading one setting by hand:

    R=repos/Shelnutt2/dogwood-ts

## Actions

### The default workflow token is read-only, and Actions cannot approve pull requests

Every workflow also sets `permissions: {}` itself. This setting is the
backstop for a workflow that forgets.

    gh api $R/actions/permissions/workflow

Expected:

    {"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}

Settings → Actions → General → Workflow permissions.

### Only allowlisted actions run, and only when pinned to a full commit SHA

    gh api $R/actions/permissions
    gh api $R/actions/permissions/selected-actions

Expected:

    {"enabled":true,"allowed_actions":"selected",...,"sha_pinning_required":true}
    {"github_owned_allowed":true,"verified_allowed":false,"patterns_allowed":["ossf/scorecard-action@*"]}

Settings → Actions → General → Actions permissions → Allow specified actions.

`scorecard.yml` uses the one action GitHub does not own. The workflow pins it
to a commit; Dependabot proposes new commits, so the pattern ends in `@*`. The
SHA pinning requirement and `scripts/check-workflows.mjs` still refuse a tag
or branch reference. The checker's own list (`ACTIONS`) is narrower than this
setting: it names each action in use and every input each may be given.

`ossf/scorecard-action` runs a container image that its own `action.yaml`
names by tag, which a SHA pin on the action does not freeze. That is why the
Scorecard job holds only read scopes and a separate job uploads its results.
It is third-party code that runs on every push to `main` and weekly; it can
put results of its choosing into code scanning and nothing more.

### Fork pull requests need approval before any workflow runs

    gh api $R/actions/permissions/fork-pr-contributor-approval

Expected:

    {"approval_policy":"all_external_contributors"}

Settings → Actions → General → Approval for running fork pull request
workflows from contributors → Require approval for all external contributors.
Read the diff, including any change under `.github/`, `scripts/`,
`package.json` and `package-lock.json`, before approving a run.

### There are no secrets, no variables and no self-hosted runners

The design needs none. Each count must be 0.

    gh api $R/actions/secrets --jq .total_count
    gh api $R/actions/variables --jq .total_count
    gh api $R/environments/npm-publish/secrets --jq .total_count
    gh api $R/environments/npm-publish/variables --jq .total_count
    gh api $R/dependabot/secrets --jq .total_count
    gh api $R/actions/runners --jq .total_count

If any of these is ever not 0, find out why before the next release. In
particular there must never be an npm token anywhere.

## Branches and tags

There are exactly three rulesets, all active:

    gh api $R/rulesets --jq '.[] | {id, name, target, enforcement}'

    {"id":31053633,"name":"main: pull requests only, no force-push","target":"branch","enforcement":"active"}
    {"id":31055007,"name":"release tags: immutable, no bypass","target":"tag","enforcement":"active"}
    {"id":31053634,"name":"release tags: only admins create","target":"tag","enforcement":"active"}

### `main`: pull requests only, squash only, linear history, no force-push, no deletion, seven required checks

    gh api $R/rulesets/31053633 --jq '{conditions, bypass_actors, current_user_can_bypass, rules}'
    gh api $R --jq '{allow_squash_merge, allow_merge_commit, allow_rebase_merge, allow_auto_merge, delete_branch_on_merge}'

Expected: the ruleset targets `~DEFAULT_BRANCH`, has no bypass actors
(`current_user_can_bypass` is `never`, for the owner too), and has these
rules:

- `deletion`, `non_fast_forward`, `required_linear_history`;
- `pull_request`: `allowed_merge_methods: ["squash"]`,
  `required_approving_review_count: 0`, `require_code_owner_review: false`,
  `dismiss_stale_reviews_on_push: true`, `require_last_push_approval: false`;
- `required_status_checks`, `strict_required_status_checks_policy: false`, with
  seven checks, each bound to GitHub Actions (`integration_id` 15368):

      CI passed
      Repository invariants
      zizmor
      actionlint
      Analyze (javascript-typescript)
      Analyze (actions)
      Review dependency changes

Repository merge settings:

    {"allow_auto_merge":false,"allow_merge_commit":false,"allow_rebase_merge":false,"allow_squash_merge":true,"delete_branch_on_merge":true}

`CI passed` is one job at the end of `ci.yml` that fails unless every other
job in that file succeeded: the test matrix, the Node 22.0.0 floor, the
tarball on the release's Node, the comparison of those two tarballs
(`Reproducible tarball`), and the Postgres store tests. A job added to
`ci.yml` must be added to that job's `needs`, or it is not required.

The release depends on this ruleset: it releases only the commit at the tip
of `main`, and everything on `main` arrived by a squashed pull request that
passed these checks.

Three things this ruleset does not do, each the owner's decision:

- **No approval and no code-owner review is required.** `.github/CODEOWNERS`
  asks for the owner's review of workflow, script and release changes; it does
  not block a merge. With one maintainer, requiring it would block the
  maintainer's own pull requests, because an author cannot approve their own.
  Residual risk: whoever can act as the owner on GitHub, an agent session
  with the owner's token included, can change a workflow and the checks that
  guard it in one pull request and merge it. The required checks run the pull
  request's own copy of the workflows and scripts, so a green check says
  nothing about a pull request that edits `.github/` or `scripts/`: read
  those diffs. If a second person ever gets write access, turn on
  `require_code_owner_review` first.
- **A pull request need not be up to date with `main`**
  (`strict_required_status_checks_policy: false`). One that was green against
  an older `main` can merge. The release builds and tests the tip of `main`
  again before anything is staged.
- `required_approving_review_count` is 0, for the same single-maintainer
  reason.

### `v*` tags: only an admin creates them; nobody moves or deletes them

A `v*` tag is what starts a release. Two rulesets, because a bypass applies
to every rule in its ruleset:

    gh api $R/rulesets/31053634 --jq '{conditions, bypass_actors, rules: [.rules[].type]}'
    gh api $R/rulesets/31055007 --jq '{conditions, bypass_actors, rules: [.rules[].type]}'

Expected:

    {"conditions":{"ref_name":{"exclude":[],"include":["refs/tags/v*"]}},"bypass_actors":[{"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"always"}],"rules":["creation"]}
    {"conditions":{"ref_name":{"exclude":[],"include":["refs/tags/v*"]}},"bypass_actors":[],"rules":["update","deletion","non_fast_forward"]}

The first lets only the repository admin role (`actor_id` 5) create a release
tag. The second has no bypass, so nobody, the owner included, can move or
delete one. A failed release therefore spends its version number.

GitHub has no setting that ties a tag to a branch. That the tagged commit is
the tip of `main` is checked inside the workflow
(`scripts/release-verify.mjs`), which catches a mistake but not someone who
can push a tag on a commit with an altered workflow. `docs/releasing.md` says
what stops that.

## The `npm-publish` environment

The `publish` job of `release.yml` is the only job that can obtain an OIDC
token, and it runs in this environment.

    gh api $R/environments/npm-publish --jq '{can_admins_bypass, protection_rules: [.protection_rules[] | {type, prevent_self_review, reviewers: [(.reviewers // [])[] | .reviewer.login]}], deployment_branch_policy}'
    gh api $R/environments/npm-publish/deployment-branch-policies --jq '.branch_policies[] | {name, type}'

Expected:

    {"can_admins_bypass":false,"deployment_branch_policy":{"custom_branch_policies":true,"protected_branches":false},"protection_rules":[{"prevent_self_review":false,"reviewers":["Shelnutt2"],"type":"required_reviewers"},{"prevent_self_review":null,"reviewers":[],"type":"branch_policy"}]}
    {"name":"v*","type":"tag"}

- **Required reviewer `Shelnutt2`.** The publish job waits until the owner
  approves it. `prevent_self_review` is false because the owner both pushes
  the tag and approves.
- **Deployment restricted to `v*` tags.** A run from a branch or a pull
  request cannot enter the environment, whatever its YAML says. The policy is
  of type `tag`, so a branch named `v1.2.3` does not match.
- **Administrators cannot bypass** (`can_admins_bypass: false`): every run of
  the publish job goes through the approval.

If this environment did not exist, GitHub would create an empty, unprotected
one the first time a job named it, and the job would not wait. That is the
reason to run `npm run check:settings` before every release.

The same environment name is entered on npmjs.com as part of the trusted
publisher (`docs/releasing.md`, step A4). npm then refuses an OIDC token from
any job that is not running in `npm-publish`, so another job or workflow
cannot stage even if the file is named `release.yml`.

### How strong this approval is, and a narrower credential for agent sessions

The approval can be given through GitHub's API by any credential that acts
as the owner with enough scope. The `gh` command line on the owner's machine
holds such a token (scopes `repo` and `workflow`): anything that can read it
(an agent session, a dev dependency run by a local `npm test`, code on a
branch being checked out) can push a `v*` tag, approve the waiting job and
change every setting in this file, with no second factor. **The approval is
only as strong as every place that token is stored.**

Two things limit the damage. The release only stages: making a version public
needs the owner's second factor on npmjs.com, which no GitHub credential
holds (`docs/releasing.md`). And agent sessions can be given less. This is the
owner's choice; nothing in the repository depends on it.

**Option 1: a fine-grained token for agent sessions.**

1. GitHub → avatar → **Settings** → **Developer settings** → **Personal
   access tokens** → **Fine-grained tokens** → **Generate new token**.
2. **Resource owner** `Shelnutt2`. **Repository access**: *Only select
   repositories* → `dogwood-ts`. Set an expiration.
3. **Repository permissions**, and nothing else:

   | Permission | Level | Why |
   |---|---|---|
   | Contents | Read and write | push branches |
   | Pull requests | Read and write | open and update pull requests |
   | Metadata | Read | added automatically |
   | Actions | Read | read CI results and logs |
   | Workflows | Read and write, only if agent sessions should be able to push a branch that changes `.github/workflows/` | GitHub refuses such a push without it |

   Leave at *No access*: **Administration** (rulesets, environments, Actions
   settings), **Deployments** (approving the `npm-publish` job needs
   *Deployments: write*), **Environments**, **Secrets**, **Variables**, and
   everything under Account permissions.
4. Give the agent session that token only (for example `GH_TOKEN` in its
   environment), and make sure it cannot read the owner's own token:
   `gh auth status` inside the session must show the fine-grained token and
   no other account. A narrower token next to a readable full one protects
   nothing.

What this token can still do, because GitHub applies rulesets by the user's
role and not by the token: push a `v*` tag (it acts as the owner, who is an
admin), and merge a pull request (no approval is required). It cannot approve
the `npm-publish` job, so a release it started waits for the owner, who sees a
run they did not start and rejects it (`docs/releasing.md`, step B5). It
cannot change a ruleset, the environment or the Actions settings.

**Option 2: a separate GitHub account for agent sessions**, added as a
collaborator with the *Write* role. It cannot create a `v*` tag (not an
admin), cannot approve the environment (not a reviewer) and cannot change
settings, whatever its token's scopes. The cost is a second account to look
after. `scripts/check-repo-settings.mjs` expects the owner to be the only
collaborator, so add the account there and below in the same pull request.

## Scanning

### Secret scanning with push protection, Dependabot alerts and security updates

    gh api $R --jq .security_and_analysis
    gh api -i $R/vulnerability-alerts | head -n 1
    gh api $R/automated-security-fixes

Expected: `secret_scanning`, `secret_scanning_push_protection` and
`dependabot_security_updates` all `"status":"enabled"`; `HTTP/2.0 204 No
Content` (Dependabot alerts are on); `{"enabled":true,"paused":false}`.

`secret_scanning_non_provider_patterns` and `secret_scanning_validity_checks`
are `disabled`. They would add detection of generic secrets (private keys,
connection strings) and a check of whether a found secret still works. To
turn them on, if GitHub offers them for this repository: Settings → the
security page (named **Advanced Security** or **Code security**) → the secret
scanning section → enable scanning for non-provider patterns and validity
checks; the labels were not checked against the live page. The repository
holds no secret and needs none, so this is an extra net, not a control the
design relies on; `check:settings` does not look at it.

Version updates are configured in `.github/dependabot.yml`.

### Private vulnerability reporting

    gh api $R/private-vulnerability-reporting

Expected: `{"enabled":true}`. SECURITY.md sends reporters there.

### Code scanning comes from the workflows, not from default setup

`codeql.yml` (CodeQL for `javascript-typescript` and `actions`) and
`scorecard.yml` upload to code scanning. CodeQL default setup must stay off,
or its results and the workflow's will conflict.

    gh api $R/code-scanning/default-setup --jq .state

Expected: `not-configured`.

## Who has access

    gh api "$R/collaborators?affiliation=all" --jq '.[] | {login, role_name}'

Expected: `{"login":"Shelnutt2","role_name":"admin"}` and nobody else.

## What cannot be checked from here

- The npm side: the trusted publisher (stage only, bound to `release.yml` and
  the `npm-publish` environment) and "Require two-factor authentication and
  disallow tokens" are set on npmjs.com. `docs/releasing.md` says how to read
  them back (`npm trust list`).
- Whether the owner's GitHub and npm accounts use phishing-resistant
  two-factor authentication (a security key or passkey). Everything above
  assumes they do: the owner's approval on npm is the last gate.
- Where the owner's GitHub token is stored, and what can read it (see "How
  strong this approval is").
