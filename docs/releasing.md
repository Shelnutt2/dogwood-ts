# Releasing

Only the repository owner can release. This document is the owner's
checklist, in order, with what to type and what to click.

**No version has been published yet.** The scripts behind each step have been
run locally, including their failure cases, but a workflow cannot be run
locally and the npm side needs the owner's account. "What has not been
exercised" at the end lists exactly what the first release will test. Read the
run's logs as it goes.

Commands below use two shell variables, so that nothing here depends on what
the package is called:

    PKG=$(node -p "require('./package.json').name")      # the npm package name
    V=$(node -p "require('./package.json').version")     # the version being released

## How a release works

1. You push an annotated tag `v<version>` on the tip of `main`.
2. `.github/workflows/release.yml` starts. Two jobs with no special permission,
   `build` and `rebuild`, each check out the tagged commit on their own runner
   and refuse to go on unless `scripts/release-verify.mjs` accepts the tag (see
   the next section). Each installs from the lockfile without lifecycle
   scripts, builds and packs the tarball. They share no cache and no artifact,
   and they use different Node and npm versions. `build` also runs the type
   check, the tests and conformance. Each reports the tarball's SHA-256.
3. The `publish` job waits in the `npm-publish` environment until you approve
   it on GitHub. **Approval 1.**
4. `publish` checks that both jobs reported the same SHA-256 and that the
   tarball it downloaded has it, then runs `npm stage publish`. It does not
   check out the repository, install anything or run any code from the
   repository or its dependencies. npm accepts the job by OpenID Connect
   (trusted publishing) and records provenance.
5. The version is now **staged** on npm. Nobody can install it.
6. You review the staged version on npmjs.com and approve it with your second
   factor. **Approval 2.** Only then is it public.

There is no npm token and no signing key, in the repository, in Actions
secrets or anywhere else. Do not create one. There is also no way to publish
directly: the workflow only stages, and the npm trusted publisher is allowed
only to stage.

Why two approvals. Approval 1 can be given with a GitHub credential, and the
owner's GitHub token is present on any machine where the `gh` command line is
signed in. Approval 2 needs the owner's npm second factor, which no GitHub
credential and no program on a development machine holds. So a stolen GitHub
token can at worst leave a staged version waiting, which you reject.

## What the checks in the workflow do, and what they do not

`scripts/release-verify.mjs tag` runs first in both build jobs and requires:

- the toolchain is exactly the pinned Node and npm;
- the tag is annotated, is `v` + the version in `package.json`, and
  `package-lock.json` agrees;
- the tagged commit is the tip of `main` on GitHub at that moment. Not an
  ancestor of it: the only commit that can be released is the one `main` is at.
  Tag straight after the release pull request merges, before merging anything
  else;
- `CHANGELOG.md` has a section `## [<version>] - <date>`;
- no `.npmrc` is tracked;
- the public registry has nothing this version does not exceed. A release must
  be greater than every release already published and than the `latest`
  dist-tag. A prerelease (a version with a hyphen) must be greater than every
  version already published and than `next`. So `latest` and `next` never move
  backwards, a version is never published twice, and a maintenance release for
  an older line is refused (that would need its own dist-tag and a change to
  the script). The script reads the registry directly, not through `npm view`,
  so no npm configuration can point the question elsewhere. Anything but a
  clean answer fails the release; a 404 means the package does not exist yet.

If the tag message has a line `tarball-sha256: <digest>`, each build job also
fails unless its tarball has that digest. `release:preflight` (below) prints
the tag command with that line, so your own machine becomes a third builder
that must agree with the two runners.

**These checks catch mistakes, not an attacker.** GitHub runs the copy of
`release.yml` and of the scripts that is in the tagged commit. Someone who can
push a `v*` tag on a commit of their own can remove every check above. What
stops that is outside the workflow:

| Control | Where | What it stops |
|---|---|---|
| Only a repository admin can create a `v*` tag; nobody can move or delete one | tag rulesets (`docs/repo-settings.md`) | anyone but the owner starting a release, or re-pointing a released tag |
| The `publish` job runs only in the `npm-publish` environment: the owner must approve, only `v*` tags may deploy, admins cannot bypass | environment (`docs/repo-settings.md`) | a job getting the OIDC token without approval 1 |
| npm accepts the identity only from `release.yml`, in this repository, in the `npm-publish` environment, and only to stage | the npm trusted publisher (step A4) | any other workflow, repository or environment staging; anything from GitHub publishing directly |
| A staged version becomes public only when the owner approves it on npm with a second factor | npm staged publishing (step B6) | a release by someone who holds only GitHub credentials |
| Any edit to `release.yml` fails CI until `scripts/release-shape.json` changes in the same pull request | `scripts/check-workflows.mjs` | a quiet edit to the job that holds the token. It is a review aid: a pull request can change the checker too, and the owner reads every diff under `.github/` and `scripts/` |

What is left: someone with the owner's GitHub token can push a tag on an
altered commit, approve the environment and stage a tarball of their choosing
under the package's name. It stays staged. Step B6 is where you catch it, so
do not skip the comparisons there.

## What npm requires

From npm's documentation, read on 2027-01-01:

- <https://docs.npmjs.com/staged-publishing>
- <https://docs.npmjs.com/trusted-publishers>
- <https://docs.npmjs.com/cli/v11/commands/npm-trust>
- <https://docs.npmjs.com/cli/v11/commands/npm-stage>

| Requirement | Source | How this repository meets it |
|---|---|---|
| Staged publishing needs npm 11.15.0 or later and Node 22.14.0 or later | staged-publishing | The `publish` job pins Node 24.24.0, whose bundled npm is 11.21.3, and fails if either differs. |
| A GitHub-hosted runner, and `id-token: write` on the job | trusted-publishers | `runs-on: ubuntu-24.04`; only the `publish` job has `id-token: write`. Both are enforced by `scripts/check-workflows.mjs`. |
| `repository.url` in `package.json` must match the GitHub repository | trusted-publishers | `git+https://github.com/Shelnutt2/dogwood-ts.git`; `npm run pack:check` fails if it changes. |
| The trusted publisher names the organization or user, the repository, the workflow filename and, optionally, an environment. npm does not verify them when you save | trusted-publishers | `Shelnutt2`, `dogwood-ts`, `release.yml`, `npm-publish` (step A4, with what a typo looks like). |
| "Allowed actions": `npm stage publish` is always allowed; direct `npm publish` and `npm dist-tag` are separate options. A configuration created after 2026-09-03 allows only `npm stage publish` unless you add the others | trusted-publishers | Stage only. Leave the other two off. |
| A new trusted publisher must be used for a first successful publish within 2 days, or it expires | trusted-publishers | Create it no more than 2 days before the first tag (step A4). |
| The package must exist before a trusted publisher can be configured | npm-trust | The bootstrap (step A2). |
| Staging a package that does not exist creates it, public, with a placeholder version `0.0.0-stage` | staged-publishing | This is how step A2 reserves the name without publishing code. |
| `npm stage publish` needs no second factor; approving does, on the website or with `npm stage approve` | staged-publishing | The job stages; you approve. |
| A trusted publisher's token can stage (or publish, if allowed). It cannot list, view, approve, reject or download staged versions | npm-stage | The workflow cannot approve its own work. |
| The dist-tag of a staged version cannot be changed, and a prerelease must be staged with an explicit tag | npm-stage | The job passes `--tag latest`, or `--tag next` when the version has a hyphen. |
| "Require two-factor authentication and disallow tokens" does not affect trusted publishing | trusted-publishers | Step A3 turns it on. |
| Provenance is generated automatically for trusted publishing of a public package from a public repository | trusted-publishers | The job also passes `--provenance`, and `publishConfig.provenance` is `true`. |

Two things the documentation does not settle. The trusted-publishers page
says a package can have up to 10 trusted publishers, and the `npm trust` page
says the registry supports one configuration per package: keep exactly one.
And neither page says whether staging a version counts as the "first
successful publish" that stops a new configuration expiring, or whether it has
to be approved as well: do steps A4 and B1 to B6 within the same two days.

`npm stage publish` needs no `.npmrc` and no `registry-url`: npm detects
GitHub Actions, asks for an identity token for `npm:registry.npmjs.org` and
exchanges it with the registry. The workflow writes no `.npmrc` and sets no
`NODE_AUTH_TOKEN`.

## Checklist A: once

### A1. Your npm account (once, now)

1. Sign in at <https://www.npmjs.com/>.
2. Avatar → **Account** → **Two-Factor Authentication**: turn it on with a
   security key or passkey. Every step below, and every release, depends on
   this factor.
3. Avatar → **Access Tokens**: there should be no token that can publish.
   Delete any you do not need.

### A2. Reserve the name and create the package (once, now)

**Do this now, not on release day.** Until the package exists, anyone can
register its name, and the README already tells people to install it: whoever
took the name would have their code behind that command. The name was free on
2027-01-01 (the registry answered 404). Nothing about this step expires.

The least-privilege way is a staged bootstrap: stage a throwaway version from
a throwaway directory, then reject it. Staging creates the package with npm's
placeholder version `0.0.0-stage`, no code of yours is published, and no
token outlives the step. You need npm 11.15.0 or later locally
(`npm --version`).

    PKG=$(node -p "require('./package.json').name")      # run this line in the repository
    npm view "$PKG"                                      # must fail with E404: the name is still free

    mkdir /tmp/npm-bootstrap && cd /tmp/npm-bootstrap
    node -e 'require("fs").writeFileSync("package.json", JSON.stringify({ name: process.argv[1], version: "0.0.0-bootstrap.0", description: "Placeholder. Releases are staged from GitHub Actions.", license: "Apache-2.0", repository: { type: "git", url: "git+https://github.com/Shelnutt2/dogwood-ts.git" } }, null, 2))' "$PKG"
    printf '%s\n' 'Placeholder. See https://github.com/Shelnutt2/dogwood-ts' > README.md

    npm login                                            # opens the browser; complete 2FA
    npm stage publish --access public --tag bootstrap
    npm stage list "$PKG"                                # note the stage id
    npm stage reject <stage-id>                          # asks for 2FA
    npm view "$PKG" versions dist-tags                   # expect only 0.0.0-stage
    npm logout
    cd / && rm -r /tmp/npm-bootstrap

If `npm view "$PKG"` does not fail with E404 at the start, stop: someone has
the name. Choose another (see "Renaming the package") before anything else.

Use the throwaway version number above, not the version you will release: a
staged version shares the version index with published ones, and npm does not
say whether rejecting frees the number.

`npm login` stores a session token in `~/.npmrc`. `npm logout` revokes and
removes it; check that `~/.npmrc` has no `_authToken` line afterwards. Run
these commands from the throwaway directory, never from a checkout of the
repository.

What was verified and what was not. From npm's documentation: staging a
package that does not exist creates it with the placeholder, rejecting removes
the staged version without publishing it, and a trusted publisher needs the
package to exist. Locally, with npm 11.21.3: `npm stage publish`, `list` and
`reject` exist, and `npm stage publish --dry-run` accepts these flags. **Not
executed, because it needs your account:** the staging itself; that the
package and its placeholder are still there after the rejection; that npm then
lets you add a trusted publisher to a package that has only the placeholder;
and which dist-tag the placeholder gets. If the package is gone after the
rejection, or step A4 is refused, repeat the commands and run
`npm stage approve <stage-id>` in place of `reject`: that publishes the empty
`0.0.0-bootstrap.0` under the dist-tag `bootstrap`. The release checks accept
either outcome: every real version is greater than both placeholders.

### A3. Lock the package (once, straight after A2)

1. <https://www.npmjs.com/> → your packages → the package → **Settings** →
   **Publishing access**.
2. Select **Require two-factor authentication and disallow tokens**.
3. Click **Update Package Settings** and complete the 2FA prompt.

From then on no token can publish the package, whoever creates one. Only the
trusted publisher can stage, and only a maintainer with a second factor can
approve. npm's documentation says this setting does not affect trusted
publishing, so it does not have to wait for the first release.

### A4. Add the trusted publisher (once, at most 2 days before the first tag)

A new configuration expires if it is not used within 2 days, so do this when
the release pull request is ready.

On the website: the package → **Settings** → **Trusted Publisher** → under
**Select your publisher** choose **GitHub Actions**, then fill in:

| Field | Value (case-sensitive) |
|---|---|
| Organization or user | `Shelnutt2` |
| Repository | `dogwood-ts` |
| Workflow filename | `release.yml` (the file name only, no path) |
| Environment name | `npm-publish` |
| Allowed actions | `npm stage publish` only. Leave `npm publish` and `npm dist-tag` off |

Save and complete the 2FA prompt. Or from the command line (npm 11.15.0 or
later, after `npm login`; `npm logout` afterwards):

    npm trust github "$PKG" --repo Shelnutt2/dogwood-ts --file release.yml --env npm-publish --allow-stage-publish

Then read it back, whichever way you created it:

    npm trust list "$PKG"

It must show exactly one entry, with the repository, `release.yml`, the
environment `npm-publish`, and staging as the only allowed action. **npm does
not check any of these fields against GitHub when you save.** A wrong value
shows up only when a release fails, or, worse, does not show up at all:

| Mistake | What you will see | Why it matters |
|---|---|---|
| A typo or wrong case in the user, repository or workflow filename; or a path instead of the file name | The `publish` job fails at `npm stage publish` with `ENEEDAUTH` (or a 404 from the registry). Nothing is staged | Fix the entry and use **Re-run failed jobs** |
| A wrong environment name | The same failure | The same fix |
| **The environment name left empty** | Nothing. The release works | npm would then accept a job of `release.yml` outside the environment, so approval 1 is no longer part of what npm trusts. Only reading the entry back shows it |
| **`npm publish` also allowed** | Nothing. The release works | A job could then publish directly, without approval 2. Only reading the entry back shows it |
| The configuration expired (2 days unused) | `ENEEDAUTH`, as for a typo | Delete it (`npm trust revoke "$PKG" --id <id>`, or on the website) and create it again |
| A second configuration exists | Nothing | Whatever it names can stage too. There must be exactly one |

The labels of the buttons on the npm website are not all in npm's
documentation and may differ from the wording here; the field names are npm's.

## Checklist B: each release

### B1. The release pull request

A pull request that:

- sets the version in `package.json` and `package-lock.json`:
  `npm version <x.y.z> --no-git-tag-version --ignore-scripts`;
- moves the **Unreleased** entries of `CHANGELOG.md` under
  `## [<x.y.z>] - <YYYY-MM-DD>` and updates the links at the bottom. The
  release fails without this heading;
- updates the conformance and benchmark numbers in `README.md` and
  `STATUS.md` if they changed.

Merge it when CI is green. Merge nothing else until the tag is pushed and the
two build jobs have passed: they release only the tip of `main`.

### B2. Check the merge commit and the settings, on your machine

    git switch main && git pull --ff-only
    npm ci --ignore-scripts
    npm run typecheck && npm test && npm run build
    DOGWOOD_REPO=../dogwood npm run conformance          # must report 0 wrong verdicts
    npm run lint:workflows
    npm run check:settings                               # the GitHub settings still match docs/repo-settings.md
    npm run pack:check -- --out /tmp/release-tarball
    npm run release:preflight -- /tmp/release-tarball

`check:settings` only reads (it needs `gh` signed in as you). If it reports a
difference, stop and find out why before going on. It also catches the one
GitHub mistake that would otherwise be silent: if the `npm-publish`
environment did not exist, GitHub would create an unprotected one when the
job runs, and the job would not wait for you.

`release:preflight` runs the same checks the build jobs will run, against
GitHub and the registry as they are now, and prints the tag command. Then
check the npm side: `npm trust list "$PKG"` shows the one entry from step A4
(this needs `npm login`; `npm logout` afterwards), and on the first release
that it is less than 2 days old.

### B3. Tag and push

Run the two commands `release:preflight` printed. They look like this:

    git tag -a v<x.y.z> -m "<package> <x.y.z>" -m "tarball-sha256: <the digest of the tarball you just packed>"
    git push origin v<x.y.z>

The tag must be annotated (`-a`). A version with a hyphen, such as
`0.2.0-rc.1`, goes to the npm dist-tag `next`; any other version to `latest`.

A tag cannot be moved, deleted or reused. If the release fails for a reason
that needs a new commit, the version number is spent: fix it by pull request
and release the next patch version. That is why B2 comes first.

### B4. Watch the `Release` run

Under **Actions**. `build` and `rebuild` each end with a summary table:
SHA-256, SHA-1 ("shasum") and SHA-512 ("integrity") of the tarball. The two
SHA-256 values must be equal, and equal to the one in your tag message; the
jobs enforce both, and the summary says so. Keep the page open: you need the
digests in B6.

### B5. Approval 1: the GitHub environment

In the run, **Review deployments** → tick `npm-publish` → **Approve and
deploy**. Before approving, check:

- the run is for the tag you pushed, and its commit is the merge commit from
  B2 (both are in the run's header);
- `build` and `rebuild` are green, and you pushed this tag yourself. If you
  did not start this run, reject it and go to "When something goes wrong".

`publish` then takes a minute. Its summary says "Staged on npm, not
published".

### B6. Approval 2: review and approve the staged version on npm

On <https://www.npmjs.com/>: the package → **Staged Packages**. npm shows the
package name, the version, the dist-tag, who staged it, and the SHASUM.
Compare each with what you expect:

| What npm shows | Must be |
|---|---|
| Package and version | the package, and `<x.y.z>` from the tag |
| Dist-tag | `latest`, or `next` for a version with a hyphen. It cannot be changed later: if it is wrong, reject |
| Staged by | the trusted publisher (GitHub Actions, this repository), not a person |
| SHASUM | the **SHA-1 ("shasum")** row in the summaries of `build` and `rebuild` |
| Provenance, if the staged view shows it | this repository, `.github/workflows/release.yml`, the ref `refs/tags/v<x.y.z>`, and the commit you tagged. npm's documentation does not say whether it is shown before approval; B7 checks it either way |

The stronger check of the bytes, which also does not rely on SHA-1: download
what npm actually holds and hash it yourself.

    npm login
    npm stage list "$PKG"                                # the stage id
    npm stage download <stage-id>
    sha256sum ./*.tgz                                    # must equal the SHA-256 both jobs reported and the one in your tag
    npm logout

Only if everything matches: click **Approve** and complete the 2FA prompt (or
`npm stage approve <stage-id>` before logging out). The version is now public.

If anything does not match, or a staged version appears that you did not
expect: **Reject**, then "When something goes wrong".

### B7. Verify what was published

    npm run verify:published -- "$V"
    mkdir /tmp/verify && cd /tmp/verify && npm init -y > /dev/null
    npm install --ignore-scripts "$PKG@$V" && npm audit signatures

`verify:published` downloads the tarball from the registry and requires that
its digests are the registry's, and that the provenance statement is about
those bytes and names this repository, `release.yml`, the tag and the tagged
commit. Its SHA-256 must be the one from B4. `npm audit signatures` must
report a verified attestation: it checks the signature on that statement,
which `verify:published` does not.

The workflow does not create a GitHub Release. Create one from the tag by
hand if you want release notes on GitHub.

## When something goes wrong

- **A build job fails.** Nothing was staged. If the cause is outside the
  commit (the registry or GitHub was unreachable), use **Re-run failed jobs**
  while `main` has not moved. Otherwise fix it on `main` by pull request and
  release the next patch version.
- **"is not the tip of main".** Something merged between the release pull
  request and the run. The tag is spent; release the next patch version.
- **`publish` fails with `ENEEDAUTH` or a 404.** npm did not accept the
  identity. Check the trusted publisher against the table in A4, fix it, and
  **Re-run failed jobs**: the same tarball is used and approval 1 is asked for
  again.
- **`publish` fails on a digest check.** Do not re-run. Either the two builds
  disagreed or the tarball that reached `publish` is not the one `build` made.
  Treat it as an incident: keep the run, and find out why before tagging
  again.
- **A staged version you did not expect, or one that does not match.** Reject
  it on npm. Then assume your GitHub credentials are compromised: delete the
  trusted publisher (nothing can stage without it), revoke your GitHub tokens
  and sessions, and read the run that staged it.
- **A bad version was approved.** A version number can never be reused.
  Deprecate it on the package's page on npmjs.com (or
  `npm deprecate "$PKG@$V" "<reason>"`) and release a fixed version. For a
  vulnerability, follow SECURITY.md and publish an advisory.

## Verifying a published version

For anyone who installs the package. You need git, and Node 22 or later.

    git clone https://github.com/Shelnutt2/dogwood-ts && cd dogwood-ts
    git checkout v<x.y.z>
    node scripts/verify-published.mjs <x.y.z>
    node scripts/repro-check.mjs --expect <the sha256 the previous command printed>

1. `verify-published.mjs` checks that the registry serves the bytes it lists
   and that the provenance statement it holds for them names this repository,
   `.github/workflows/release.yml`, the ref `refs/tags/v<x.y.z>` and the
   commit your checkout has for that tag.
2. `repro-check.mjs` builds the tarball from that commit twice, in two fresh
   clones, and requires both to have exactly the published SHA-256. The
   tarball is reproducible: the same commit gave the same bytes on Node
   22.0.0, 22.19.0, 24.24.0 and 26.15.1 (npm 10.5.1, 10.9.3 and 11.21.3),
   under different umasks and paths, and CI and the release workflow compare
   two independent builds every time.
3. In a project that has the package installed, `npm audit signatures`
   verifies the signature on the provenance statement. It does not check what
   the statement says; step 1 does.

Read both scripts first if you do not trust the checkout: they are short and
have no dependencies. Each says in its header comment what it checks.

## The pinned toolchain, and how to move it

| Job | Node | npm (bundled) |
|---|---|---|
| `release.yml` `build` and `publish`; `ci.yml` `tarball` and `postgres`; `workflow-lint.yml` `invariants` | 24.24.0 | 11.21.3 |
| `release.yml` `rebuild`; `ci.yml` `floor` | 22.0.0, the oldest Node `package.json` "engines" admits | 10.5.1 |

The release jobs fail unless `node --version` and `npm --version` are exactly
these. Only the test matrix in `ci.yml` follows release lines (22, 24, 26).
Nothing updates these pins automatically (Dependabot does not read them), so
the owner moves them by pull request: when a Node 24 security release comes
out, and otherwise before a release if the pinned version is more than a few
months old.

1. Choose the version from <https://nodejs.org/dist/index.json>, which also
   gives its bundled npm. The Node that stages needs npm 11.15.0 or later.
   Prefer a version that has been out for a week, unless it fixes a
   vulnerability.
2. Change it in `NODE_PINS` in `scripts/check-workflows.mjs`, in every
   `node-version`, `EXPECTED_NODE` and `EXPECTED_NPM` of the jobs above, and in
   the table here.
3. `node scripts/check-workflows.mjs --write-release-shape`, and commit
   `scripts/release-shape.json` with the rest.
4. `node scripts/repro-check.mjs --node <new Node>/bin --node <Node 22.0.0>/bin`
   must still report identical tarballs.

The Node binary itself is downloaded by `actions/setup-node`; nothing in this
repository checks its digest.

## Renaming the package

The name is in one place: `"name"` in `package.json`. Change that line, run
`npm install --package-lock-only --ignore-scripts` to update
`package-lock.json`, and every script and workflow follows: nothing in
`release.yml`, `scripts/release-verify.mjs`, `scripts/pack-check.mjs`,
`scripts/repro-check.mjs` or `scripts/verify-published.mjs` names the package.
A scoped name (`@scope/name`) works too. This was checked by renaming a
scratch copy both ways and running the type check, the tests, the build,
`pack:check` and `lint:workflows`.

What does not follow by itself: the install command and import examples in
`README.md` and the other documents, and the npm side. A name is reserved, and
a trusted publisher configured, per package: do steps A2 to A4 for the new
name.

## What has not been exercised

Run locally, with realistic inputs and with each failure case: every script
the workflow runs (`release-verify.mjs` on both pinned toolchains against a
scratch repository and the live registry, the `publish` job's two scripts,
`pack:check`, `repro-check`), `npm stage publish --dry-run` with the exact
flags on npm 11.21.3, and `verify-published.mjs` against other packages that
have provenance.

Not exercised, and so first tested by the first release:

- the workflow on GitHub's runners: `actions/setup-node` installing exactly
  24.24.0 and 22.0.0, the artifact passing from `build` to `publish`, job
  outputs carrying the digests, and the environment pausing the job;
- the OIDC exchange with npm, staging itself, and provenance on a staged
  version;
- everything on npmjs.com: the bootstrap in A2, the forms in A3 and A4, what
  the **Staged Packages** view shows, and the approval;
- whether staging counts as the first publish for the 2-day rule.
