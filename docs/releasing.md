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
   tarball it downloaded has it. Then it checks again what may have changed
   while it waited: this is the first attempt of the run, the tag is still the
   tip of `main`, and the registry still has nothing the version does not
   exceed. Then it runs `npm stage publish`. It does not check out the
   repository, install anything or run any code from the repository or its
   dependencies. npm accepts the job by OpenID Connect (trusted publishing)
   and records provenance.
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
credential holds. So a stolen GitHub token can at worst leave a staged version
waiting, which you reject.

That holds only while no npm session of yours exists where other programs can
use it. A machine on which you have run `npm login` holds a session token
until `npm logout`, and npm's two-factor prompt offers to stop asking for five
minutes. An agent session or any other program on that machine could use
either. "Your npm session" below is the rule that keeps approval 2 yours.

## What the checks in the workflow do, and what they do not

`scripts/release-verify.mjs tag` runs first in both build jobs and requires:

- the toolchain is exactly the pinned Node and npm. The step before it, in
  every job of the release, has already compared what was installed by
  content: the SHA-256 of the `node` binary and a digest of every file of npm
  ("The pinned toolchain" below);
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

`publish` may start days after the build jobs, when you approve it, and
GitHub lets a run be started again for 30 days with the artifact and the job
outputs it had. So `publish` repeats three checks itself, just before it
stages, with a script written in `release.yml` (it runs nothing from the
repository):

- this is the first attempt of the run (`GITHUB_RUN_ATTEMPT` is 1). A release
  is never re-run: a second attempt would stage an old build against a `main`
  and a registry that have moved on. To release again, tag again;
- the tag is still an annotated tag on the commit this run was started for,
  and that commit is still the tip of `main`. It asks GitHub directly
  (`git ls-remote`, over HTTPS, with no credential);
- the registry, asked directly, still has no such version and nothing greater
  on its line, so `latest` and `next` do not move backwards.

If the tag message has a line `tarball-sha256: <digest>`, each build job also
fails unless its tarball has that digest. `release:preflight` (below) prints
the tag command with that line, so your own machine becomes a third builder
that must agree with the two runners.

**These checks catch mistakes, not an attacker.** GitHub runs the copy of
`release.yml` and of the scripts that is in the tagged commit. Someone who can
push a `v*` tag on a commit of their own can remove every check above, the
ones `publish` repeats included: they are in the same file. What the repeated
checks add is against things going stale, not against that person: an
approval given late, a run started again weeks later, a `main` that moved
while the job waited. What stops an attacker is outside the workflow:

| Control | Where | What it stops |
|---|---|---|
| Only a repository admin can create a `v*` tag; nobody can move or delete one | tag rulesets (`docs/repo-settings.md`) | anyone but the owner starting a release, or re-pointing a released tag |
| The `publish` job runs only in the `npm-publish` environment: the owner must approve, only `v*` tags may deploy, admins cannot bypass | environment (`docs/repo-settings.md`) | a job getting the OIDC token without approval 1 |
| npm accepts the identity only from `release.yml`, in this repository, in the `npm-publish` environment, and only to stage | the npm trusted publisher (step A4) | any other workflow, repository or environment staging; anything from GitHub publishing directly |
| A staged version becomes public only when the owner approves it on npm with a second factor | npm staged publishing (step B6) | a release by someone who holds only GitHub credentials |
| A pull request by another author (Dependabot; an agent identity once there is one) that touches `release.yml`, `release-shape.json` or CODEOWNERS needs the owner's approving review | CODEOWNERS and the ruleset on `main` (`docs/repo-settings.md`, "The release path is owned") | a change to the job that holds the token reaching `main` from another identity without the owner's approval. **It does not hold back a pull request authored by the owner's account**, which today is every pull request an agent session opens (measured on pull request #18) |
| Any edit to `release.yml` fails CI until `scripts/release-shape.json` changes in the same pull request | `scripts/check-workflows.mjs` | a quiet edit to that job. It is a review aid: a pull request can change both files |

The last two rows do not stop whoever holds the owner's GitHub credential
from changing `release.yml` on `main`: nothing on GitHub does today. What
stands in for a control is you: steps B2 and B5 have you look, in a browser,
at the history of the three files that decide what `publish` runs, and
confirm that their newest commits are ones you reviewed.

What is left: someone with the owner's GitHub token can push a tag on an
altered commit, approve the environment and stage a tarball of their choosing
under the package's name. It stays staged. Step B6 is where you catch it, so
do not skip the comparisons there. `docs/repo-settings.md` ("A separate
identity for agent sessions") is how to take that token away from agent
sessions. It is required before the first release (step A5).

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

## Your npm session

Approval 2 is worth what your npm second factor is worth, and a logged-in
npm command line is a way around it: `npm login` leaves a session token in a
file, and that token can do what you can do until `npm logout`. **Agent
sessions run on your development machine as you. Your npm session must never
exist there.** Three rules:

1. **Prefer the website.** Locking the package (A3), the trusted publisher
   (A4), reading it back (B2) and approving a staged version (B6) can all be
   done on <https://www.npmjs.com/> in a browser, with your second factor,
   and leave nothing on any disk. Only the bootstrap (A2) and the optional
   download in B6 need the command line.
2. **When the command line is needed, use it somewhere agent sessions are
   not**: another computer, or a virtual machine or cloud shell that nothing
   on your development machine can reach. In that place, give npm a home of
   its own, so that it reads no configuration of yours and leaves none:

       export HOME="$(mktemp -d)"
       export NPM_CONFIG_USERCONFIG="$HOME/npmrc"      # the session token goes here and nowhere else
       export NPM_CONFIG_CACHE="$HOME/npm-cache"
       cd "$HOME"
       npm --version                                   # 11.15.0 or later
       npm config get userconfig                       # must print the path above

       npm login                                       # prints a URL; open it and complete 2FA
       # ... the commands of the step ...
       npm logout

       grep -c _authToken "$NPM_CONFIG_USERCONFIG"     # must print 0, or "No such file or directory"
       cd / && rm -rf "$HOME"

   Then, in the browser: avatar → **Access Tokens**. Nothing created by that
   login may still be listed. Delete what is.

   A throwaway container on the development machine is the weakest form of
   this and is for when there is no other machine. It keeps the token out of
   your `~/.npmrc` and in memory only, but a program running as you on that
   machine can still enter a container you started. Stop agent sessions
   first, and do not leave the container open:

       docker run --rm -it --user node --tmpfs /home/node:exec,uid=1000,gid=1000,mode=0700 \
         --env HOME=/home/node --env NPM_CONFIG_USERCONFIG=/home/node/npmrc --env NPM_CONFIG_CACHE=/home/node/npm-cache \
         --workdir /home/node node:24 bash
       # inside: npm --version (11.15.0 or later), then the commands above from "npm login" on

   (Run here up to `npm config get userconfig`, with Docker and the `node:24`
   image, which had npm 11.21.3: the home is a memory file system that only
   the container's user can read, and it is gone when the container exits.
   No login was made.)
3. **When npm's two-factor prompt offers to skip further prompts for five
   minutes, decline.** For those minutes the session alone can approve a
   staged version, and so can anything that holds it.

What was checked here: with `HOME`, `NPM_CONFIG_USERCONFIG` and
`NPM_CONFIG_CACHE` set as above, npm 11.21.3 reports that path as its user
configuration and creates its cache inside it. Not checked, because it needs
your account: what `npm login` writes, and that `npm logout` removes it.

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
token outlives the step.

This is the one step that needs the npm command line. **Do it on another
machine, not on the one where agent sessions run**, set up as "Your npm
session" says (its first block of commands, up to `npm config get
userconfig`). It needs no checkout of the repository, only the package name:

    PKG=<the "name" in package.json>                    # type it; this machine has no checkout
    npm view "$PKG"                                      # must fail with E404: the name is still free

    mkdir "$HOME/bootstrap" && cd "$HOME/bootstrap"
    node -e 'require("fs").writeFileSync("package.json", JSON.stringify({ name: process.argv[1], version: "0.0.0-bootstrap.0", description: "Placeholder. Releases are staged from GitHub Actions.", license: "Apache-2.0", repository: { type: "git", url: "git+https://github.com/Shelnutt2/dogwood-ts.git" } }, null, 2))' "$PKG"
    printf '%s\n' 'Placeholder. See https://github.com/Shelnutt2/dogwood-ts' > README.md

    npm login                                            # prints a URL; open it and complete 2FA. Decline "do not ask again for 5 minutes"
    npm stage publish --access public --tag bootstrap
    npm stage list "$PKG"                                # note the stage id
    npm stage reject <stage-id>                          # asks for 2FA. Decline the 5 minutes again
    npm view "$PKG" versions dist-tags                   # expect only 0.0.0-stage
    npm logout

    grep -c _authToken "$NPM_CONFIG_USERCONFIG"          # must print 0, or "No such file or directory"
    cd / && rm -rf "$HOME"

Then, in the browser: avatar → **Access Tokens**. Nothing from this login may
still be listed.

If `npm view "$PKG"` does not fail with E404 at the start, stop: someone has
the name. Choose another (see "Renaming the package") before anything else.

Use the throwaway version number above, not the version you will release: a
staged version shares the version index with published ones, and npm does not
say whether rejecting frees the number.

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

Save and complete the 2FA prompt (decline "do not ask again for 5 minutes").
Then read it back on the same page: reload it and look at the entry.

The website is the way to do this. The command line can do the same, and only
from the separate place "Your npm session" describes, never from the machine
where agent sessions run:

    npm trust github "$PKG" --repo Shelnutt2/dogwood-ts --file release.yml --env npm-publish --allow-stage-publish
    npm trust list "$PKG"

It must show exactly one entry, with the repository, `release.yml`, the
environment `npm-publish`, and staging as the only allowed action. **npm does
not check any of these fields against GitHub when you save.** A wrong value
shows up only when a release fails, or, worse, does not show up at all:

| Mistake | What you will see | Why it matters |
|---|---|---|
| A typo or wrong case in the user, repository or workflow filename; or a path instead of the file name | The `publish` job fails at `npm stage publish` with `ENEEDAUTH` (or a 404 from the registry). Nothing is staged | Fix the entry, then release again under the next version: a release run is never re-run ("When something goes wrong") |
| A wrong environment name | The same failure | The same fix |
| **The environment name left empty** | Nothing. The release works | npm would then accept a job of `release.yml` outside the environment, so approval 1 is no longer part of what npm trusts. Only reading the entry back shows it |
| **`npm publish` also allowed** | Nothing. The release works | A job could then publish directly, without approval 2. Only reading the entry back shows it |
| The configuration expired (2 days unused) | `ENEEDAUTH`, as for a typo | Delete it (`npm trust revoke "$PKG" --id <id>`, or on the website) and create it again |
| A second configuration exists | Nothing | Whatever it names can stage too. There must be exactly one |

The labels of the buttons on the npm website are not all in npm's
documentation and may differ from the wording here; the field names are npm's.

### A5. Give agent sessions their own GitHub identity (once, before the first release)

Required, not optional. While agent sessions act on GitHub as you, nothing
GitHub enforces stops one from changing `release.yml` on `main`, pushing a
`v*` tag or approving the environment: the code-owner rule does not apply to
pull requests authored by your account. `docs/repo-settings.md`, "A separate
identity for agent sessions", is the checklist (a machine account, or a
GitHub App) and what to test when it is done. It is done when this passes in
the environment agent sessions start from:

    npm run check:agent-credential

It fails today. Step B2 runs it again and stops the release if it fails.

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

Merge it when CI is green. **Merge nothing else until the version is staged**
(the end of B5): the build jobs and then `publish` each release only the tip
of `main`, and `publish` looks again at the moment it stages.

Make the first release a release candidate (`0.1.0-rc.1`, which goes to the
dist-tag `next`). It is the first time the workflow, the environment, the
trusted publisher and the npm website meet, a failed run cannot be started
again, and a tag cannot be reused: a mistake then costs a prerelease number
and not `0.1.0`.

### B2. Check the agent credential, the release path, the merge commit and the settings

**First, in the environment agent sessions start from:**

    npm run check:agent-credential

If it fails, stop: there is no release while agent sessions hold your GitHub
credential (step A5). Do not work around it by running it somewhere else.

**Second, in a browser:** open the commit history on
`main` of each of the three files that decide what the `publish` job runs,
and confirm that the newest commit of each is one you reviewed yourself:

- <https://github.com/Shelnutt2/dogwood-ts/commits/main/.github/workflows/release.yml>
- <https://github.com/Shelnutt2/dogwood-ts/commits/main/.github/CODEOWNERS>
- <https://github.com/Shelnutt2/dogwood-ts/commits/main/scripts/release-shape.json>

`docs/repo-settings.md` ("What protects the release path today") lists the
commits you have been shown so far. A commit on one of these pages that you
do not remember reviewing stops the release: open it, read its diff, and
find out how it was merged. This check is yours because nothing on GitHub
makes it for you, and it is in the browser because a page on github.com is
GitHub's own record: no pull request can change what it shows, and it is
not read through a clone on your machine.

On your machine, `npm run check:release-path` prints the same three
histories from `origin/main`, with the SHA-256 of each file. It is a
convenience for comparing with the pages: it is repository code, which a
pull request can change. The browser is the check to trust.

**Then, on your machine:**

    git switch main && git pull --ff-only
    npm ci --ignore-scripts
    npm run typecheck && npm test && npm run build
    DOGWOOD_REPO=../dogwood npm run conformance          # must report 0 wrong verdicts
    npm run lint:workflows
    npm run check:settings                               # the GitHub settings still match docs/repo-settings.md
    npm run pack:check -- --out /tmp/release-tarball
    npm run release:preflight -- /tmp/release-tarball

`check:settings` only reads. It needs an admin's credential, which agent
sessions must no longer have: stop agent sessions, sign `gh` in as yourself
for this (`gh auth login`), and sign out again when B2 is done
(`gh auth logout`). If it reports a difference, stop and find out why before
going on. It also catches the one
GitHub mistake that would otherwise be silent: if the `npm-publish`
environment did not exist, GitHub would create an unprotected one when the
job runs, and the job would not wait for you.

`release:preflight` runs the same checks the build jobs will run, against
GitHub and the registry as they are now, and prints the tag command. If the
Node it runs on is one of the pinned versions, it also compares that Node and
its npm with the pinned content digests, and says so; otherwise it says that
it did not.

Then check the npm side, in the browser: the package → **Settings** →
**Trusted Publisher** shows the one entry from step A4, with the repository,
`release.yml`, the environment `npm-publish` and staging as the only allowed
action; on the first release, that it is less than 2 days old. Do not run
`npm login` on this machine to read it.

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

- **first, the release path, in the browser, again**: the three history
  pages of B2. The newest commit of `release.yml`, of `CODEOWNERS` and of
  `release-shape.json` is still the one you confirmed there. This is the
  last look before a job can obtain the npm identity;
- the workflow is **Release** and its file is
  `.github/workflows/release.yml` (the run's summary page names the workflow
  file). npm accepts an identity only from that file; a deployment that any
  other workflow asks for is not a release, and you reject it;
- the run is for the tag you pushed, and its commit is the merge commit from
  B2 (both are in the run's header);
- it is the first attempt (the run's page says when it is a later one;
  `publish` would refuse it anyway);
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
what npm actually holds and hash it yourself. It needs the npm command line,
so it is done in the separate place "Your npm session" describes, never on
the machine where agent sessions run:

    npm login                                            # decline "do not ask again for 5 minutes"
    npm stage list "$PKG"                                # the stage id
    npm stage download <stage-id>
    sha256sum ./*.tgz                                    # must equal the SHA-256 both jobs reported and the one in your tag
    npm logout
    grep -c _authToken "$NPM_CONFIG_USERCONFIG"          # must print 0, or "No such file or directory"

Only if everything matches: on the website, click **Approve** and complete the
2FA prompt. **Approve on the website, not with `npm stage approve`**: the
website asks your second factor for this one approval in a browser, and the
command line needs a session that could approve anything. When the prompt
offers not to ask again for five minutes, decline. The version is now public.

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

- **A run is never started again.** `publish` refuses every attempt but the
  first, so **Re-run jobs** and **Re-run failed jobs** cannot complete a
  release, whatever failed. A tag cannot be moved or reused either. To
  release again: fix what failed, by pull request if it is in the repository,
  and release the next version under a new tag (after `0.1.0-rc.1`,
  `0.1.0-rc.2`; after `0.1.1`, `0.1.2`). A version number that was never
  staged is simply skipped.
- **A build job fails.** Nothing was staged. Whether the cause was in the
  commit or outside it (the registry or GitHub unreachable), the way on is
  the next version.
- **"is not the tip of main"**, from a build job or from `publish` ("main is
  now at ..."). Something merged between the release pull request and that
  moment. Release the next version, and merge nothing until it is staged.
- **`publish` says a version "is already published" or "is not greater
  than".** The registry changed while the job waited, or this version was
  staged before. Look at the package on npmjs.com before doing anything else:
  if you did not put that version there, treat it as the unexpected staged
  version below.
- **`publish` fails with `ENEEDAUTH` or a 404.** npm did not accept the
  identity. Nothing was staged. Check the trusted publisher against the table
  in A4, fix it, and release the next version.
- **A job fails at an "Install … Node" step.** Either nodejs.org could not be
  reached (the log shows curl's error: wait, and release again under a new
  version), or the archive it served does not have the committed SHA-256. In
  the second case do not work around it. Nothing in the archive was unpacked
  or run. Compare with the signed checksums as "The pinned toolchain"
  describes, and find out what happened before anything else.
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

The version is pinned, and so is the content. A version string is only what a
binary says about itself, so each job above installs its Node with one script
that downloads `node-v<version>-linux-x64.tar.xz` from nodejs.org, compares
its SHA-256 with the committed one, and only then unpacks it, runs `node
--version` and `npm --version` from it, and puts it on the `PATH`. The digest
is of the whole archive, so it covers every file of the toolchain, and the
comparing is done by the runner's own tools: the toolchain is not on the
`PATH` yet.

**Why not `actions/setup-node`.** Until the third security pass these jobs
used it, and checked what it had installed in the next step. That is too late.
Before it returns, `setup-node` runs `node --version`, `npm --version` and
`yarn --version` from what it installed (`printEnvDetailsAndSetOutput` in
`src/util.ts` at the commit this repository pins), and in `publish` that code
runs beside the OIDC token. The check also looked only at the `node` binary
and npm's directory, with tools the toolchain itself could have replaced
(finding G-36). `setup-node` is still used for the test matrix, which floats
on the release lines 22, 24 and 26 and holds no identity. What this costs: a
release needs nodejs.org to be reachable.

The expected values are `TOOLCHAINS` in `scripts/check-workflows.mjs`. The
checker refuses `setup-node` with a pinned version (rule `node-version`),
requires the variables of one pinned version on a step with that script (rule
`toolchain`), and lets only that script, character for character, write
`GITHUB_PATH` or download in `publish`. In `release.yml` it is also part of
`scripts/release-shape.json`. CI runs the same step in `floor`, `tarball`,
`postgres`, `bench` and `Repository invariants`, so a mismatch shows up on a
pull request and not first in a release.

| Node | npm | SHA-256 of the archive |
|---|---|---|
| 24.24.0 | 11.21.3 | `e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17` |
| 22.0.0 | 10.5.1 | `9122e50f2642afd5f6078cafd1f52ede60fc464284384f05c18a04d13d07ae5a` |

`TOOLCHAINS` also holds the SHA-256 of `bin/node` and a digest of npm's
directory (the SHA-256 of the list that `sha256sum` prints for every file
under `lib/node_modules/npm`, sorted by path). `release-verify.mjs` compares
the Node it runs on with those, in the release jobs and on your machine:

| Node | SHA-256 of `bin/node` | digest of npm |
|---|---|---|
| 24.24.0 | `33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f` | `3ec2d2acf726751b19376ffa725ff434bd72e073feeb35e51969b76c25014c27` |
| 22.0.0 | `0570891fc6e07540b25f18b753445fc16d4428b8a894cca5cf9805c2feee230f` | `e0a237fd3e2e9d35b5f58fcdc811c1f4d06e1dadaf4c7520ddee8496cdd6bcff` |

**Where the digests come from** (2027-01-01). From nodejs.org's own release,
checked against the Node.js release team's signature:

    V=24.24.0
    curl -fsSLO "https://nodejs.org/dist/v$V/node-v$V-linux-x64.tar.xz"
    curl -fsSLO "https://nodejs.org/dist/v$V/SHASUMS256.txt"
    curl -fsSLO "https://nodejs.org/dist/v$V/SHASUMS256.txt.sig"
    git clone --depth 1 https://github.com/nodejs/release-keys
    gpgv --keyring ./release-keys/gpg/pubring.kbx SHASUMS256.txt.sig SHASUMS256.txt    # must say "Good signature"
    grep " node-v$V-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum --check -          # must say OK
    mkdir node-$V && tar -xJf "node-v$V-linux-x64.tar.xz" -C node-$V --strip-components=1
    node-$V/bin/node scripts/release-verify.mjs toolchain                              # prints the TOOLCHAINS entry

What that gave: `node-v24.24.0-linux-x64.tar.xz` is
`e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17`, signed by
key `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356` (Antoine du Hamel);
`node-v22.0.0-linux-x64.tar.xz` is
`9122e50f2642afd5f6078cafd1f52ede60fc464284384f05c18a04d13d07ae5a`, signed by
key `890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4` (RafaelGSS). `gpgv` reports a
good signature by a key in that keyring; that the keyring is the release
team's is what you trust when you clone it, so compare the key with the list
in the Node.js README (<https://github.com/nodejs/node#release-keys>) if you
have not before.

**Moving the pin.** Nothing updates it automatically (Dependabot does not
read it), so the owner moves it by pull request: when a Node 24 security
release comes out, and otherwise before a release if the pinned version is
more than a few months old. The part in `release.yml` is a change to the
release path: the owner reviews that diff himself, and the baseline in
`docs/repo-settings.md` ("What protects the release path today") gains its
commit.

1. Choose the version from <https://nodejs.org/dist/index.json>, which also
   gives its bundled npm. The Node that stages needs npm 11.15.0 or later.
   Prefer a version that has been out for a week, unless it fixes a
   vulnerability.
2. Get its digests with the commands above, signature included. The archive's
   is the line of `SHASUMS256.txt` that the signature covers.
3. Put the printed entry, with the archive's SHA-256, in `TOOLCHAINS` in
   `scripts/check-workflows.mjs`, in place of the old one. Change every
   `EXPECTED_NODE`, `EXPECTED_NPM` and `NODE_ARCHIVE_SHA256` of the jobs above
   (`npm run lint:workflows` names each install step that is still old), and
   the tables here.
4. `node scripts/check-workflows.mjs --write-release-shape`, then
   `node scripts/check-workflows.mjs --job-digests` for the new value of
   `workflow-lint.yml#invariants` in `PINNED_JOBS`, and commit all of it
   together.
5. `node scripts/repro-check.mjs --node <new Node>/bin --node <Node 22.0.0>/bin`
   must still report identical tarballs.
6. CI on that pull request runs the install step on real runners.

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

Also run locally: the install step, as it stands in `release.yml`, against
nodejs.org for both pinned versions, and against altered archives (a changed
binary, an added `etc/npmrc`, an added `bin/sha256sum`, a link); the
staging-time check with stand-ins for `git`
and `curl` (a second attempt, a `main` that moved, a lightweight or missing
tag, a version already published, a greater one published, a registry that
answers with an error or with nonsense) and against the live registry.

Not exercised, and so first tested on GitHub:

- the workflow on GitHub's runners: the artifact passing from `build` to
  `publish`, job outputs carrying the digests, and the environment pausing
  the job;
- what `GITHUB_SHA` is for a pushed annotated tag. The staging-time check
  accepts the tag object or the commit it points to, whichever it is;
- `git ls-remote` against this repository for a real release tag, from a
  runner;
- the OIDC exchange with npm, staging itself, and provenance on a staged
  version;
- everything on npmjs.com: the bootstrap in A2, the forms in A3 and A4, what
  the **Staged Packages** view shows, the approval, and the wording of the
  five-minute offer on the two-factor prompt;
- whether staging counts as the first publish for the 2-day rule;
- the code-owner rule on `main` holding back a pull request by another
  author: none has touched the release path yet. It does not hold back one
  authored by the owner's account (measured, pull request #18);
- everything in step A5: there is no second identity yet, so none of the
  refusals `docs/repo-settings.md` lists for it has been seen.
