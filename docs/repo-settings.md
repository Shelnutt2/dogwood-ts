# Repository settings this design relies on

The workflows in `.github/workflows/` are only half of the protection. The
other half is repository configuration that lives outside git, where a pull
request cannot change it. This file lists every such setting, why it matters,
and a read-only command that shows its current value.

Every value below is what GitHub returned on 2027-01-01, with one exception
that is marked where it occurs: `require_code_owner_review` on `main` is
described as `true`, and is switched on when the pull request that narrowed
`.github/CODEOWNERS` to the release path has merged. One command compares all
of them with the live settings and changes nothing:

    npm run check:settings

It runs `scripts/check-repo-settings.mjs`, which makes only GET requests
through the [GitHub CLI](https://cli.github.com/) and needs it signed in as
someone with admin access. Run it before each release (`docs/releasing.md`,
step B2), after changing any setting, and whenever a workflow is added. It
cannot run in CI: no workflow here holds a token that can read these
settings, and none should. When a setting is changed on purpose, change this
file and the expected values in that script in the same pull request.

A second read-only command says whose GitHub credential the place it runs in
holds. Run it where agent sessions run. It fails while that credential is the
owner's, which it is today ("A separate identity for agent sessions" below):

    npm run check:agent-credential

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

#### A pinned commit must belong to the action it names

A commit SHA after `owner/repo@` is looked up in the whole network of forks
of that repository, so a workflow can name a trusted action and run a commit
that only ever existed in someone's fork of it. The version comment proves
nothing. `scripts/check-workflows.mjs` therefore holds a table,
`ACTION_COMMITS`, of each action repository, the version in use and the one
commit allowed for it, and refuses any other commit in any workflow (rule
`action-commit`). Each pair in the table was read from the action's own
repository, where a tag can only be pushed by its maintainers. On 2027-01-01:

    $ git ls-remote https://github.com/actions/checkout refs/tags/v7.0.1 'refs/tags/v7.0.1^{}'
    3d3c42e5aac5ba805825da76410c181273ba90b1	refs/tags/v7.0.1
    $ git ls-remote https://github.com/actions/setup-node refs/tags/v7.2.0 'refs/tags/v7.2.0^{}'
    8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce	refs/tags/v7.2.0
    $ git ls-remote https://github.com/actions/upload-artifact refs/tags/v7.0.2 'refs/tags/v7.0.2^{}'
    cf430e030ddbb5b0abf93d22962f4752f3646cd9	refs/tags/v7.0.2
    $ git ls-remote https://github.com/actions/download-artifact refs/tags/v8.0.2 'refs/tags/v8.0.2^{}'
    9000827ccba6bdab643e8b6fd33ac0654aef8333	refs/tags/v8.0.2
    $ git ls-remote https://github.com/actions/dependency-review-action refs/tags/v5.0.1 'refs/tags/v5.0.1^{}'
    bbc44d14a204704ccc493733616cd1e93a0321ec	refs/tags/v5.0.1
    $ git ls-remote https://github.com/github/codeql-action refs/tags/v4.39.7 'refs/tags/v4.39.7^{}'
    faf3e3d1797bc5b1e86869552ce4a683cbc8d678	refs/tags/v4.39.7
    536ab0cf61cdc964bbc218ac93b5274e7c297b2c	refs/tags/v4.39.7^{}
    $ git ls-remote https://github.com/ossf/scorecard-action refs/tags/v2.6.0 'refs/tags/v2.6.0^{}'
    56eaeac26fc540dfface1f07f79b9426f1956b4d	refs/tags/v2.6.0
    23f22cd43608bae7a1f1fa2603d7314dee9538a5	refs/tags/v2.6.0^{}

A tag with a second line is annotated: the line ending in `^{}` is the commit,
and that is the one in the table. To move an action (a Dependabot pull request
does it), run the same command for the new tag, compare the commit with the
one in the pull request, and add the pair to `ACTION_COMMITS` in that pull
request; CI fails until then. The table is as trustworthy as that one
comparison. A tag can also be moved by an action's maintainers after the
comparison; the table then still holds the commit that was compared.

The `zizmor` job also has the read-only workflow token, so zizmor's own
online audits (commits that belong to no branch or tag of the named
repository, actions with known vulnerabilities) run on every pull request as
a second opinion. They need GitHub's API to answer; the table does not.

#### What the Scorecard action runs is named by a tag

`ossf/scorecard-action` is a Docker action. At the pinned commit
(`23f22cd43608bae7a1f1fa2603d7314dee9538a5`, v2.6.0) its `action.yaml` says
`image: "docker://ghcr.io/ossf/scorecard-action:v2.6.0"`: an image named by a
tag in a registry, which whoever controls that registry namespace can
replace. The SHA pin freezes the `action.yaml`, not the image. This is a
residual of using the action, and the workflow is built around it:

- the image runs in the `analysis` job of `scorecard.yml`, on pushes to `main`
  and weekly, never on a pull request;
- that job holds read scopes only (`contents`, `actions`, `checks`, `issues`,
  `pull-requests`: all of it public information for a public repository), no
  secret, no `id-token`, and the workflow token it can see expires with the
  job;
- it hands one file to a second job, which holds `security-events: write` and
  runs only GitHub's upload action. So a replaced image can put findings of
  its choosing into code scanning, or hide real ones, and nothing more. It
  cannot write to the repository, reach the release, or obtain an identity.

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
  `required_approving_review_count: 0`, `require_code_owner_review: true`
  (on 2027-01-01 it was still `false`; see "The release path is owned"
  below), `dismiss_stale_reviews_on_push: true`,
  `require_last_push_approval: false`;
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

**The checks run the pull request's own copy of themselves.** That is what
the trigger `pull_request` means, and the alternative (`pull_request_target`)
is worse. What is done about it:

- zizmor and actionlint are run with everything a pull request could use to
  quieten them switched off: `zizmor --no-config --no-ignores
  --strict-collection --collect=all`, `actionlint -config-file /dev/null`,
  and a step that fails on any `shellcheck` directive in `.github/`. The
  checker refuses a configuration file for either linter, for shellcheck or
  for CodeQL anywhere in the repository, any comment in `.github/` addressed
  to one of them, any file under `.github/` that is not on its list, and a
  `dependabot.yml` that differs from its description of it;
- the three jobs of `workflow-lint.yml` are pinned by digest in the checker
  (`PINNED_JOBS`), so an edit to how a linter is run fails `Repository
  invariants` until the digest changes in the same pull request, and
  `Repository invariants` calls the checker by path before anything from
  `package.json` runs;
- a pull request that changes the checker or `workflow-lint.yml` gets a
  notice saying that its green checks say nothing about those files.

None of that stops a pull request that rewrites the checker and the workflow
together: that one is stopped by being read. `ci.yml`'s `CI passed` job is
not pinned either: a pull request can remove a job from its `needs`. For the
release path the control is the one in the next section, which is not in the
pull request.

The release depends on this ruleset: it releases only the commit at the tip
of `main`, and everything on `main` arrived by a squashed pull request that
passed these checks.

Two things this ruleset does not do, each the owner's decision:

- **No approval is required in general** (`required_approving_review_count`
  is 0). With one maintainer, requiring one would block the maintainer's own
  pull requests, because an author cannot approve their own. Outside the
  release path, whoever can act as the owner on GitHub, an agent session with
  the owner's token included, can therefore change a workflow and the checks
  that guard it in one pull request and merge it. The required checks run the
  pull request's own copy of the workflows and scripts, so a green check says
  nothing about a pull request that edits `.github/` or `scripts/`: read
  those diffs.
- **A pull request need not be up to date with `main`**
  (`strict_required_status_checks_policy: false`). One that was green against
  an older `main` can merge. The release builds and tests the tip of `main`
  again before anything is staged.

### The release path is owned: a change to it needs the owner's approving review

The one job that can obtain an identity for npm is `publish` in
`release.yml`. A pull request could once edit that job and the file that pins
its shape together and pass every check, because the checks a pull request
runs are its own copies. What stops that now is not in the pull request:

- `.github/CODEOWNERS` gives three files to `@Shelnutt2` and to nobody else:
  `/.github/workflows/release.yml`, `/.github/CODEOWNERS` and
  `/scripts/release-shape.json`;
- the ruleset on `main` has `require_code_owner_review: true`, so GitHub will
  not merge a pull request that touches one of them without an approving
  review by the owner. GitHub reads CODEOWNERS from the base branch of the
  pull request, so a pull request cannot change who must approve it, and it
  does not count an author's approval of their own pull request;
- `dismiss_stale_reviews_on_push: true`: a push after the approval removes it.

To read it back, and the one change that switches it on (the owner's to make,
or to approve; nothing in the repository does it):

    gh api $R/rulesets/31053633 --jq '.rules[] | select(.type == "pull_request") | .parameters.require_code_owner_review'

    gh api $R/rulesets/31053633 \
      | jq '{name, target, enforcement, conditions, bypass_actors, rules: [.rules[] | if .type == "pull_request" then .parameters.require_code_owner_review = true else . end]}' \
      | gh api --method PUT $R/rulesets/31053633 --input -

The second command sends the ruleset back as it is with that one value
changed. `npm run check:settings` fails on exactly this setting until it has
been run. Whether CODEOWNERS parses as GitHub parses it is also read-only:

    gh api $R/codeowners/errors --jq .errors            # on main; add "?ref=<branch>" for a branch

Expected: `[]`.

**Why these three files are all of it.** `publish` checks nothing out and
runs no file of the repository. It uses two actions pinned to commits
(`actions/setup-node`, `actions/download-artifact`) and otherwise runs scripts
written in `release.yml` itself, including its own copies of the checks it
repeats at staging time. So `release.yml` alone decides what the job that
holds `id-token: write` executes. `release-shape.json` is the reviewed copy
the checker compares it with, and CODEOWNERS is the list. The checker keeps
this true in three ways: the `publish` job may use only those two actions and
no checkout (in any workflow, a local action, a reusable workflow and a
`docker://` reference are refused); rule `publish-job` refuses, in that job's
scripts, the ways repository content could arrive or be named there (a
repository path, the workspace, `git` other than `ls-remote`, any address
other than the npm registry and this repository's own URL, `npm ci`, `npx`,
unpacking the tarball, running a file the job did not write); and rule
`codeowners` requires the three lines and refuses any other line that could
match one of the three files, because in CODEOWNERS the last matching line
decides. `publish-job` reads words and can be written around; it is there to
catch a careless edit. The owner's review of `release.yml` is the control.

What is in the tarball is another matter: the two build jobs run the
repository's code, as they must, and whatever is merged to `main` is what a
release publishes. That is reviewed as every change is, and the owner sees the
staged package on npmjs.com before he approves it (`docs/releasing.md`).

**Today this is a freeze.** Every pull request, including every one an agent
session opens, is authored by the owner's account, and the owner is the only
code owner. A pull request that touches one of the three files therefore
cannot merge at all, the owner's own included, until agent pull requests have
an author of their own (next section) or the owner switches the rule off for
a change he makes himself (Settings → Rules → Rulesets → `main: pull requests
only, no force-push` → Require a pull request before merging → Require review
from Code Owners). A Dependabot pull request that moves an action used in
`release.yml` is authored by Dependabot, so the owner can approve it; pushing
the regenerated `release-shape.json` to it dismisses the approval, and he
approves again. That is why the owned set is this narrow: `/.github/`,
`/scripts/`, `package.json`, `package-lock.json`, `tsconfig*.json`,
`SECURITY.md` and the two documents here were owned before and come back when
agent pull requests have their own author.

`workflow-lint.yml` prints a notice on every pull request that touches an
owned file ("owned files changed: this pull request cannot merge without the
owner's approving review"), in the log, as an annotation and in the job
summary, and a second one when the checker or `workflow-lint.yml` changed.
Both are reminders that a pull request can remove. The ruleset is the control.

#### What the freeze does not cover

It covers one thing: what reaches `main` in those three files. It does not
cover these, and each is stated with what does stop it.

1. **The checker and the lint workflow are not owned.** A pull request can
   change `scripts/check-workflows.mjs` or `workflow-lint.yml` and so weaken
   what every later pull request is checked against, with all checks green.
   It cannot thereby change `release.yml`: that still needs the owner's
   review. It can loosen the rules for `ci.yml` and the other workflows, none
   of which can obtain the npm identity (see 2). The second notice above is
   the only signal. Read those diffs.
2. **Another workflow, or a job in `ci.yml`, that declares `environment:
   npm-publish` and `id-token: write` for a tag push.** The checker refuses
   both outside `release.yml`, but the checker is in the pull request. Such a
   job can ask for the owner's approval of the environment, and once approved
   it gets an OIDC token. It cannot stage or publish with it: npm's trusted
   publisher accepts only a token whose workflow file is `release.yml` in the
   `npm-publish` environment, and the token says which file it came from. The
   token is of no use elsewhere unless something else trusts this repository,
   and nothing does. **Before approving a deployment, look at the run: the
   workflow must be named `Release`, its file must be
   `.github/workflows/release.yml` (shown under the run's title), it must be
   for the tag you pushed, and it must be the first attempt.** Reject
   anything else.
3. **A `v*` tag on a commit that is not on `main` and carries another
   `release.yml`.** GitHub runs the workflow file of the tagged commit, which
   never went through a pull request. Creating such a tag is restricted to
   the admin role, which today every agent session has, because it holds the
   owner's credential. npm's binding does not help here: the file is named
   `release.yml`. What remains is the environment approval (see 4) and the
   owner's approval of the staged package on npmjs.com, where the provenance
   names the commit.
4. **The environment approval can be given through GitHub's API** by the
   credential agent sessions hold today (`repo` and `workflow` scopes on the
   owner's account; pushes use the owner's SSH key). So can the change that
   switches `require_code_owner_review` off again: a ruleset is edited by an
   admin, and that credential is one. The freeze stops an agent that works
   through pull requests. It does not stop one that uses the owner's
   credential as the owner.

3 and 4 are closed only by giving agent sessions an identity of their own.
Until then, the last gate that no GitHub credential can open is the owner's
approval on npmjs.com with his second factor.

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

### How strong this approval is

The approval can be given through GitHub's API by any credential that acts
as the owner with enough scope. The `gh` command line on the owner's machine
holds such a token (scopes `repo` and `workflow`): anything that can read it
(an agent session, a dev dependency run by a local `npm test`, code on a
branch being checked out) can push a `v*` tag, approve the waiting job and
change every setting in this file, with no second factor. **The approval is
only as strong as every place that token is stored.**

Two things limit the damage. The release only stages: making a version public
needs the owner's second factor on npmjs.com, which no GitHub credential
holds (`docs/releasing.md`). And agent sessions can be given an identity of
their own, which is the next section.

## A separate identity for agent sessions

Done once, by the owner. It is what turns the rules above from "the owner is
trusted, and so is everything that holds his credential" into rules GitHub
applies to agent sessions whatever they try.

1. **Create a machine account.** A second GitHub account, with its own email
   address, used for nothing else. GitHub's terms allow it: "You may maintain
   no more than one free machine account in addition to your free Personal
   Account" (<https://docs.github.com/en/site-policy/github-terms/github-terms-of-service>,
   section B.3, read 2027-01-01).
2. **Turn on two-factor authentication for it** (its own authenticator or
   security key, kept by the owner), and store its password where agent
   sessions cannot read it.
3. **Invite it as a collaborator**: Settings → Collaborators → Add people,
   then accept the invitation as the machine account. On a repository owned
   by a personal account a collaborator can push and open, review and merge
   pull requests; changing settings, rulesets and environments stays with the
   owner
   (<https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-user-account-settings/permission-levels-for-a-personal-account-repository>).
   There is no admin collaborator on a personal repository.
4. **Create its token, signed in as the machine account**: Settings →
   Developer settings → Personal access tokens → Tokens (classic) → Generate
   new token, with the scopes `repo` and `workflow` and an expiration. It has
   to be a classic token: GitHub lists "contribute to repositories where the
   user is an outside or repository collaborator" among the things a
   fine-grained token cannot do yet
   (<https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens>,
   read 2027-01-01). The scopes do not matter much: what the account may do is
   decided by its role, which is the point.
5. **Give agent sessions that token and nothing else.** In the environment
   agent sessions start from:

       export GH_TOKEN=<the machine account's token>
       git remote set-url origin https://github.com/Shelnutt2/dogwood-ts.git
       git config credential.helper '!gh auth git-credential'

6. **Take the owner's own credentials out of their reach.** Agent sessions run
   as the same operating-system user, so anything that user can use without
   the owner, they can use.

       gh auth logout --hostname github.com     # removes the owner's token from the keyring
       gh auth status                           # must show only the GH_TOKEN account
       ssh-add -D                               # empties the SSH agent

   Then make the owner's SSH key unusable without him: a hardware-backed key
   (`ssh-keygen -t ed25519-sk`), or a passphrase that no agent or keychain
   caches. The owner then does his own GitHub work from a browser, or from a
   shell where he signs in for the occasion and signs out again.
7. **List the account** in `AGENT_ACCOUNTS` in
   `scripts/check-repo-settings.mjs` (a pull request), so that
   `check:settings` expects it under "Who has access", and bring back the
   broad CODEOWNERS (the list is in the comment at the top of that file).
8. **Check.** From an agent session:

       npm run check:agent-credential

   It passes only if the authenticated account is not the owner and does not
   have the admin role. Today it fails on both counts.

**What GitHub then enforces for that account**, each with a command that must
fail or show nothing, run from an agent session. None of these has been run
yet: there is no such account.

| It cannot | Because | Shows it |
|---|---|---|
| create a `v*` tag | the tag ruleset lets only the admin role create one | `git push origin HEAD:refs/tags/v0.0.0-probe` is rejected with a ruleset violation (nothing is created) |
| approve the `npm-publish` environment | it is not a required reviewer | `gh api $R/environments/npm-publish --jq '.protection_rules[0].reviewers[].reviewer.login'` shows only the owner; an approval call for a waiting run answers 403 or 422 |
| read or change rulesets, environments or Actions settings | those need the owner | `gh api $R/actions/permissions/workflow` answers 403 or 404; so does any `--method PUT` or `PATCH` on a ruleset, which changes nothing when refused |
| merge a pull request that touches an owned file | the ruleset requires the owner's approving review | `gh pr merge <number> --squash` on such a pull request is refused until the owner approves |
| keep an approval across a later push | `dismiss_stale_reviews_on_push` is on | after a push, `gh pr view <number> --json reviewDecision` no longer says `APPROVED` |
| see the owner's credential | it is not on the machine | `gh auth status` shows one account, the machine account |

Also turn on `require_last_push_approval` in the `main` ruleset at that
point: the last push to a pull request must then be approved by someone other
than whoever pushed it, which closes pushing after approval by another route.
With one human it cannot be on earlier, for the reason the freeze exists.

**The lighter alternative** is a fine-grained token on the owner's own
account without the Workflows, Administration and Deployments permissions:
GitHub then refuses workflow-file pushes from agent sessions, and the owner
applies every workflow change by hand. But GitHub applies rulesets by the
account's role, not by the token, so that token can still create a `v*` tag
and its pull requests are still the owner's, which keeps the freeze. The
machine account is preferred because it is the role that changes.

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

Expected: `{"login":"Shelnutt2","role_name":"admin"}` and nobody else. When
the machine account for agent sessions exists, it appears here with
`"role_name":"write"`, and `AGENT_ACCOUNTS` in
`scripts/check-repo-settings.mjs` names it.

## What cannot be checked from here

- The npm side: the trusted publisher (stage only, bound to `release.yml` and
  the `npm-publish` environment) and "Require two-factor authentication and
  disallow tokens" are set on npmjs.com. `docs/releasing.md` says how to read
  them back (`npm trust list`).
- Whether the owner's GitHub and npm accounts use phishing-resistant
  two-factor authentication (a security key or passkey). Everything above
  assumes they do: the owner's approval on npm is the last gate.
- Where the owner's GitHub token and SSH key are stored, and what can read
  them (see "How strong this approval is"). `npm run check:agent-credential`
  says whose token `gh` uses where it runs; it cannot see the SSH key.
- Whether the pull request's checks were weakened by the pull request itself
  (see "What the freeze does not cover").
