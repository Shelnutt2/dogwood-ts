# Repository settings this design relies on

The workflows in `.github/workflows/` are only half of the protection. The
other half is repository configuration that lives outside git, where a pull
request cannot change it. This file lists every such setting, why it matters,
and a read-only command that shows its current value.

All commands need the [GitHub CLI](https://cli.github.com/), authenticated as
someone with admin access, and change nothing.

    R=repos/Shelnutt2/dogwood-ts

The "expected" values below are what these commands returned on 2027-01-01,
except where a line is marked **to do**.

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

**To do:** `patterns_allowed` was empty on 2027-01-01. `scorecard.yml` uses
one action that GitHub does not own, and it will be refused until this
pattern is added (Settings → Actions → General → Actions permissions → Allow
specified actions):

    ossf/scorecard-action@*

The workflow pins it to commit `23f22cd43608bae7a1f1fa2603d7314dee9538a5`
(v2.6.0). Dependabot will propose new SHAs, so the pattern uses `@*`; the SHA
pinning requirement and `scripts/check-workflows.mjs` still refuse a tag or
branch reference. The allowlist in `scripts/check-workflows.mjs`
(`ALLOWED_ACTIONS`) must say the same thing as this setting.

`ossf/scorecard-action` runs a container image that its own `action.yaml`
names by tag, which a SHA pin on the action does not freeze. That is why the
Scorecard job holds only read scopes and a separate job uploads its results.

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

### `main`: pull requests only, squash only, linear history, no force-push, no deletion

    gh api $R/rulesets --jq '.[] | {id, name, target, enforcement}'
    gh api $R/rules/branches/main --jq '.[].type'
    gh api $R --jq '{allow_squash_merge, allow_merge_commit, allow_rebase_merge, allow_auto_merge}'

Expected: an active branch ruleset targeting `~DEFAULT_BRANCH` with no bypass
actors, and the rule types `deletion`, `non_fast_forward`,
`required_linear_history` and `pull_request` (allowed merge method: squash
only). Repository merge settings:

    {"allow_auto_merge":false,"allow_merge_commit":false,"allow_rebase_merge":false,"allow_squash_merge":true}

The release workflow depends on this: it refuses to publish a tagged commit
that is not an ancestor of `main`, and everything on `main` arrived by pull
request.

**To do, once CI has run on `main` at least once:** add a
`required_status_checks` rule to this ruleset so a pull request cannot merge
with failing checks. The job names are:

    CI passed
    Repository invariants
    zizmor
    actionlint
    Analyze (javascript-typescript)
    Analyze (actions)
    Review dependency changes

**A decision for the owner:** the ruleset has `require_code_owner_review:
false` and 0 required approvals. `.github/CODEOWNERS` therefore requests the
owner's review but does not block a merge. With a single maintainer, turning
code owner review on would block the maintainer's own pull requests (an
author cannot approve their own). What actually stops an outsider's workflow
change is that only the owner has write access and can merge. If a second
person ever gets write access, turn on `require_code_owner_review` first.

### `v*` tags: only an admin creates them; nobody moves or deletes them

A `v*` tag is what starts a release.

    gh api $R/rulesets --jq '.[] | select(.target == "tag") | .id'
    gh api $R/rulesets/<id> --jq '{conditions, bypass_actors, rules: [.rules[].type]}'

On 2027-01-01 this returned one ruleset on `refs/tags/v*` with the rules
`creation`, `update`, `deletion` and `non_fast_forward`, and one bypass actor:
the repository admin role, mode `always`.

**To do:** a bypass applies to every rule in its ruleset, so as configured an
admin can also move or delete a release tag. To make tags immutable for
everyone, split it in two:

1. A ruleset on `refs/tags/v*` with only `creation`, bypass: repository
   admin. (Only an admin can create a release tag.)
2. A ruleset on `refs/tags/v*` with `update`, `deletion` and
   `non_fast_forward`, and **no** bypass actors. (Nobody can move or delete
   one.)

## The `npm-publish` environment

The `publish` job of `release.yml` is the only job that can obtain an OIDC
token, and it runs in this environment.

    gh api $R/environments/npm-publish --jq '{can_admins_bypass, protection_rules: [.protection_rules[] | {type, prevent_self_review, reviewers: [(.reviewers // [])[] | .reviewer.login]}], deployment_branch_policy}'
    gh api $R/environments/npm-publish/deployment-branch-policies --jq '.branch_policies[] | {name, type}'

Expected:

    {"can_admins_bypass":false,"deployment_branch_policy":{"custom_branch_policies":true,"protected_branches":false},"protection_rules":[{"prevent_self_review":false,"reviewers":["Shelnutt2"],"type":"required_reviewers"},{"prevent_self_review":null,"reviewers":[],"type":"branch_policy"}]}
    {"name":"v*","type":"tag"}

- **Required reviewer `Shelnutt2`.** The publish job waits until the owner
  approves it in the Actions UI. `prevent_self_review` is false because the
  owner both pushes the tag and approves.
- **Deployment restricted to `v*` tags.** A workflow run from a branch or a
  pull request cannot enter the environment, whatever its YAML says.
- **To do:** `can_admins_bypass` was `true` on 2027-01-01. Set it to `false`
  (Settings → Environments → npm-publish → untick "Allow administrators to
  bypass configured protection rules") so that every publish goes through the
  approval, with no way to skip it.

The same environment name is entered on npmjs.com as part of the trusted
publisher (see `docs/releasing.md`). npm then refuses an OIDC token from any
job that is not running in `npm-publish`, so a new workflow file cannot
publish even if it is named `release.yml`.

## Scanning

### Secret scanning with push protection, Dependabot alerts and security updates

    gh api $R --jq .security_and_analysis
    gh api -i $R/vulnerability-alerts | head -n 1
    gh api $R/automated-security-fixes

Expected: `secret_scanning`, `secret_scanning_push_protection` and
`dependabot_security_updates` all `"status":"enabled"`; `HTTP/2.0 204 No
Content` (Dependabot alerts are on); `{"enabled":true,"paused":false}`.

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

## What cannot be checked from here

- The npm side: the trusted publisher and "disallow tokens" are set on
  npmjs.com. See `docs/releasing.md`.
- Who has admin or write access. Keep it to the owner:

      gh api $R/collaborators --jq '.[] | {login, role_name}'

- Whether the owner's GitHub and npm accounts use phishing-resistant
  two-factor authentication (a security key or passkey). Everything above
  assumes they do: the owner's approval is the last gate.

## Re-check

Run the commands above after any change to repository settings, before each
release, and whenever a workflow is added. `npm run lint:workflows` checks
the workflow files; nothing automated checks these settings.
