# Releasing

The maintainer's checklist for publishing `@shelnutt2/dogwood-ts` to npm.

- [How a release works](#how-a-release-works)
- [Your npm session](#your-npm-session): keeping the second approval yours
- [One-time npm setup](#one-time-npm-setup)
- [Each release](#each-release)
- [When a step fails](#when-a-step-fails)
- [Verifying a published version](#verifying-a-published-version): for anyone
  who installs the package
- [How the workflow protects the publishing identity](#how-the-workflow-protects-the-publishing-identity),
  including [updating the pinned Node](#the-pinned-toolchain)

No version has been published yet. "[Not yet exercised](#not-yet-exercised)"
lists what the first release will be the first to test.

## How a release works

1. A maintainer pushes an annotated tag `v<version>` on the tip of `main`.
2. `.github/workflows/release.yml` starts. Two jobs without special
   permissions, `build` and `rebuild`, check the tag, then build and pack the
   tarball on separate runners with different Node and npm versions. They share
   no cache and no artifact. `build` also runs the type check, the tests and
   conformance.
3. `publish` waits in the `npm-publish` environment. **Approval 1**, on GitHub.
4. `publish` requires that both jobs reported the same SHA-256, repeats the
   checks that may have gone stale while it waited, and runs
   `npm stage publish`. npm accepts the job by OpenID Connect (trusted
   publishing) and records provenance.
5. The version is **staged**: npm holds it and nobody can install it.
6. A maintainer compares the staged version with the run and approves it on
   npmjs.com with a second factor. **Approval 2.** Only then is it public.

There is no npm token and no signing key, in the repository, in Actions
secrets or anywhere else. Do not create one.

Approval 1 can be given with a GitHub credential alone. Approval 2 needs the
maintainer's npm second factor, which no GitHub credential holds, so a stolen
GitHub token can at worst leave a staged version waiting to be rejected.

## Your npm session

`npm login` leaves a session token in a file, and until `npm logout` anything
that can read that file can act as you. Approval 2 is worth no more than that
file's protection.

1. **Prefer the website.** Everything except reserving the package (A2) and the
   optional download in B6 can be done on <https://www.npmjs.com/>, which
   leaves nothing on disk.
2. **Where the command line is needed, use a separate machine**: another
   computer, a virtual machine or a cloud shell, never one where automation or
   coding agents run as your user. Give npm a home of its own there:

       export HOME="$(mktemp -d)"
       export NPM_CONFIG_USERCONFIG="$HOME/npmrc"      # the session token goes here and nowhere else
       export NPM_CONFIG_CACHE="$HOME/npm-cache"
       cd "$HOME"
       npm --version                                   # 11.15.0 or later
       npm config get userconfig                       # must print the path above

   and end every session with:

       npm logout
       grep -c _authToken "$NPM_CONFIG_USERCONFIG"     # must print 0, or "No such file or directory"
       cd / && rm -rf "$HOME"

   Then open avatar → **Access Tokens** in the browser. Nothing that login
   created may still be listed; delete what is.
3. **Decline npm's offer to skip two-factor prompts for five minutes.** For
   that time the session alone could approve a staged version.

## One-time npm setup

### A1. The npm account

1. Sign in at <https://www.npmjs.com/> with the account that controls the
   scope `@shelnutt2`. No other account can create a package in it.
2. Avatar → **Account** → **Two-Factor Authentication**: turn it on with a
   security key or passkey.
3. Avatar → **Access Tokens**: delete every token that can publish.

### A2. Reserve the package

npm configures a trusted publisher only for a package that exists. Staging a
throwaway version creates the package with npm's public placeholder version
`0.0.0-stage`; rejecting it then publishes nothing of yours. A scoped package
can be restricted to its owner, and this one is public, so pass
`--access public` the first time.

On a separate machine, set up as "[Your npm session](#your-npm-session)" says:

    PKG=@shelnutt2/dogwood-ts
    npm view "$PKG"                                      # must fail with E404: the package does not exist yet

    mkdir "$HOME/bootstrap" && cd "$HOME/bootstrap"
    node -e 'require("fs").writeFileSync("package.json", JSON.stringify({ name: process.argv[1], version: "0.0.0-bootstrap.0", description: "Placeholder. Releases are staged from GitHub Actions.", license: "Apache-2.0", repository: { type: "git", url: "git+https://github.com/Shelnutt2/dogwood-ts.git" } }, null, 2))' "$PKG"
    printf '%s\n' 'Placeholder. See https://github.com/Shelnutt2/dogwood-ts' > README.md

    npm login                                            # prints a URL; open it and complete 2FA
    npm stage publish --access public --tag bootstrap
    npm stage list "$PKG"                                # note the stage id
    npm stage reject <stage-id>                          # asks for 2FA
    npm view "$PKG" versions dist-tags                   # expect only 0.0.0-stage

Then end the session as described above. Use the throwaway version number, not
the one you will release: npm does not say whether rejecting a version frees
its number.

If the package is gone after the rejection, or A4 is refused, repeat the
commands with `npm stage approve <stage-id>` in place of `reject`. That
publishes the empty `0.0.0-bootstrap.0` under the dist-tag `bootstrap`. The
release checks accept either outcome.

### A3. Disallow tokens

Do this straight after A2. The package → **Settings** → **Publishing access** →
**Require two-factor authentication and disallow tokens** → **Update Package
Settings**. No token can publish the package from then on. Trusted publishing
is not affected.

### A4. Add the trusted publisher

A new configuration expires if it is not used within 2 days, so do this when
the release pull request is ready. npm does not say whether staging alone
counts as use: complete A4 and B1 to B6 within the same two days.

The package → **Settings** → **Trusted Publisher** → **GitHub Actions**:

| Field | Value (case-sensitive) |
|---|---|
| Organization or user | `Shelnutt2` |
| Repository | `dogwood-ts` |
| Workflow filename | `release.yml` (the file name only, no path) |
| Environment name | `npm-publish` |
| Allowed actions | `npm stage publish` only. Leave `npm publish` and `npm dist-tag` off |

Save, reload the page and read the entry back. **npm does not check these
fields against GitHub**, and two mistakes never show up as an error:

| Mistake | What you will see |
|---|---|
| A typo or wrong case in any field, a path instead of the file name, or an expired entry | `publish` fails with `ENEEDAUTH` or a 404. Nothing is staged |
| **The environment name left empty** | Nothing. npm then accepts a job outside the environment, so approval 1 no longer counts |
| **`npm publish` also allowed** | Nothing. A job could then publish without approval 2 |
| A second entry | Nothing. Whatever it names can stage too. Keep exactly one |

The same from the command line, only on a separate machine, with `PKG` set as
in A2:

    npm trust github "$PKG" --repo Shelnutt2/dogwood-ts --file release.yml --env npm-publish --allow-stage-publish
    npm trust list "$PKG"
    npm trust revoke "$PKG" --id <id>                    # to delete an entry

## Each release

### B1. Merge the release pull request

It sets the version, moves the changelog entries, and updates the conformance
and benchmark numbers in the documentation if they changed:

- `npm version <x.y.z> --no-git-tag-version --ignore-scripts` changes
  `package.json` and `package-lock.json`;
- the **Unreleased** entries of `CHANGELOG.md` move under
  `## [<x.y.z>] - <YYYY-MM-DD>`, and the links at the bottom are updated. The
  release fails without this heading.

**Merge nothing else until the version is staged** (the end of B5): only the
tip of `main` can be released.

Make the first release a release candidate (`0.1.0-rc.1`). A failed run cannot
be started again and a tag cannot be reused, so a mistake then costs a
prerelease number.

### B2. Check before tagging

1. **The release path, in a browser.** Open the history of the three files that
   decide what `publish` runs, and confirm that the newest commit of each is
   one a maintainer reviewed:

   - <https://github.com/Shelnutt2/dogwood-ts/commits/main/.github/workflows/release.yml>
   - <https://github.com/Shelnutt2/dogwood-ts/commits/main/.github/CODEOWNERS>
   - <https://github.com/Shelnutt2/dogwood-ts/commits/main/scripts/release-shape.json>

   [repo-settings.md](repo-settings.md#the-release-path-is-owned) has the
   baseline to compare with. `npm run check:release-path` prints the same
   histories, but it is repository code reading a local clone: trust the pages.
2. **Automation's credential.** Where automated sessions run:

       npm run check:agent-credential

   If it fails, stop. Automation then holds an administrator's credential, and
   could tag and give approval 1 itself.
3. **The commit and the settings.** On your machine:

       git switch main && git pull --ff-only
       npm ci --ignore-scripts
       npm run typecheck && npm test && npm run build
       DOGWOOD_REPO=../dogwood npm run conformance          # must report 0 wrong verdicts
       npm run lint:workflows
       npm run check:settings                               # the live GitHub settings match docs/repo-settings.md
       npm run pack:check -- --out /tmp/release-tarball
       npm run release:preflight -- /tmp/release-tarball    # prints the tag commands

   `check:settings` needs `gh` signed in as an administrator. Sign in for it
   (`gh auth login`) and out again afterwards (`gh auth logout`), with no
   automated session running. If it reports a difference, stop. In
   particular, GitHub creates a missing `npm-publish` environment without any
   protection, and `publish` would then not wait for approval 1.
4. **The npm side, in the browser.** The trusted publisher still reads as in
   A4.

### B3. Tag and push

Run the two commands that `release:preflight` printed:

    git tag -a v<x.y.z> -m "<package> <x.y.z>" -m "tarball-sha256: <digest of the tarball you packed>"
    git push origin v<x.y.z>

With the `tarball-sha256` line, each build job fails unless its tarball has
that digest, so your machine is a third builder that must agree. A version
with a hyphen goes to the dist-tag `next`, any other to `latest`.

### B4. Watch the `Release` run

`build` and `rebuild` each end with a summary of the tarball's SHA-256, SHA-1
("shasum") and SHA-512 ("integrity"). Keep the page open for B6.

### B5. Approval 1: the GitHub environment

Before approving, check that:

- the newest commit on each of the three history pages of B2 is unchanged;
- the workflow is **Release**, its file is `.github/workflows/release.yml`, and
  this is the first attempt of the run;
- the run is for the tag you pushed, at the commit you checked in B2;
- `build` and `rebuild` are green.

Then **Review deployments** → `npm-publish` → **Approve and deploy**. Reject
anything else, and a run you did not start. `publish` ends with the summary
"Staged on npm, not published".

### B6. Approval 2: the staged version on npm

On npmjs.com: the package → **Staged Packages**. Compare:

| What npm shows | Must be |
|---|---|
| Package and version | `@shelnutt2/dogwood-ts`, and `<x.y.z>` from the tag |
| Dist-tag | `latest`, or `next` for a version with a hyphen. It cannot be changed later: if it is wrong, reject |
| Staged by | The trusted publisher (GitHub Actions, this repository), not a person |
| SHASUM | The SHA-1 ("shasum") in the summaries of `build` and `rebuild` |
| Provenance, if shown | This repository, `release.yml`, `refs/tags/v<x.y.z>`, and the commit you tagged |

For a check of the bytes that does not rely on SHA-1, on a separate machine:

    npm login
    npm stage list @shelnutt2/dogwood-ts                 # the stage id
    npm stage download <stage-id>
    sha256sum ./*.tgz                                    # must equal the SHA-256 both jobs reported

If everything matches, click **Approve** and complete the 2FA prompt. Approve
on the website, not with `npm stage approve`: the command line needs a session
that could approve anything. If anything does not match, **Reject**.

### B7. Verify what was published

    npm run verify:published -- <x.y.z>
    mkdir /tmp/verify && cd /tmp/verify && npm init -y > /dev/null
    npm install --ignore-scripts "@shelnutt2/dogwood-ts@<x.y.z>" && npm audit signatures

The SHA-256 must be the one from B4, and `npm audit signatures` must report a
verified attestation. The workflow creates no GitHub Release; create one from
the tag by hand if you want release notes there.

## When a step fails

**A release run is never re-run.** `publish` refuses every attempt but the
first, and a tag cannot be moved, deleted or reused. Fix the cause, by pull
request if it is in the repository, and release the next version under a new
tag. A version number that was never staged is skipped.

| What happened | What to do |
|---|---|
| A build job fails | Nothing was staged. Release the next version |
| "is not the tip of main", or "main is now at ..." | Something merged after the release pull request. Release the next version, and merge nothing until it is staged |
| An "Install ... Node" step fails | If curl could not reach nodejs.org, wait and release the next version. If the SHA-256 differs, nothing in the archive was unpacked or run: compare it with the [signed checksums](#the-pinned-toolchain) and find out why before anything else |
| `publish` says the version "is already published" or "is not greater than" another | The registry changed. If you did not publish what is there, treat it as an unexpected staged version |
| `publish` fails with `ENEEDAUTH` or a 404 | npm refused the identity and nothing was staged. Check the trusted publisher against A4, then release the next version |
| `publish` fails on a digest check | The two builds disagree, or the tarball is not the one `build` made. Treat it as an incident: keep the run, and find out why before tagging again |
| A staged version is unexpected or does not match | Reject it. Assume the GitHub credentials are compromised: delete the trusted publisher, revoke GitHub tokens and sessions, and read the run that staged it |
| A bad version was approved | Deprecate it on npmjs.com or with `npm deprecate "@shelnutt2/dogwood-ts@<x.y.z>" "<reason>"`, and release a fixed version. For a vulnerability, publish an advisory |

## Verifying a published version

For anyone who installs the package. You need git, and Node 22 or later.

    git clone https://github.com/Shelnutt2/dogwood-ts && cd dogwood-ts
    git checkout v<x.y.z>
    node scripts/verify-published.mjs <x.y.z>
    node scripts/repro-check.mjs --expect <the sha256 the previous command printed>

and, in a project that has the package installed, `npm audit signatures`. None
of the three replaces another:

- `verify-published.mjs` requires that the registry serves the bytes it lists,
  and that the provenance statement is about those bytes and names this
  repository, `release.yml`, the tag and the commit your checkout has for it.
  It does not verify the statement's signature.
- `repro-check.mjs` builds the tarball from that commit in two fresh clones and
  requires the published SHA-256 from both. The same commit gives the same
  bytes on Node 22.0.0, 22.19.0, 24.24.0 and 26.15.1.
- `npm audit signatures` verifies the signatures. It does not say which
  repository the statement names.

The placeholders `0.0.0-stage` and `0.0.0-bootstrap.0` may be listed on the
registry. They hold no code of this project and have no provenance.

## How the workflow protects the publishing identity

Only `publish` has `id-token: write`. It checks out nothing, installs no
package and runs no file of the repository: it uses one action pinned to a
commit, a Node compared with a committed digest, and scripts written in
`release.yml`.

`scripts/release-verify.mjs tag`, in both build jobs, requires the pinned Node
and npm; an annotated tag equal to `v` plus the version in `package.json` and
`package-lock.json`, on the commit that is the tip of `main` at that moment; a
`CHANGELOG.md` section; no tracked `.npmrc`; and a version greater than
everything on its line in the registry, so that `latest` and `next` never move
backwards. A maintenance release for an older line is therefore refused.
`publish` repeats the tag, `main` and registry checks just before it stages.

**These checks catch mistakes, not an attacker.** GitHub runs the copy of the
workflow in the tagged commit, so whoever can tag a commit of their own can
remove them. What stops an attacker is outside the workflow:

| Control | What it stops |
|---|---|
| Tag rulesets: only an administrator creates a `v*` tag, and nobody moves or deletes one | Anyone else starting a release, or re-pointing a released tag |
| The `npm-publish` environment: a required reviewer, `v*` tags only, no administrator bypass | A job getting an identity npm accepts without approval 1 |
| The npm trusted publisher: `release.yml` in this repository and environment, stage only | Any other workflow staging, and anything on GitHub publishing directly |
| npm staged publishing | A release by someone who holds only GitHub credentials |

Someone with an administrator's GitHub credential can still tag an altered
commit, give approval 1 and stage a tarball of their choosing. The comparisons
in B6 are where that is caught. [repo-settings.md](repo-settings.md) describes
the GitHub side, and what it does not enforce.

### The pinned toolchain

| Node | npm | Used by | SHA-256 of `node-v<version>-linux-x64.tar.xz` |
|---|---|---|---|
| 24.24.0 | 11.21.3 | `release.yml` `build` and `publish`; `ci.yml` `tarball`, `postgres` and `bench`; `workflow-lint.yml` `invariants` | `e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17` |
| 22.0.0, the oldest that `engines` admits | 10.5.1 | `release.yml` `rebuild`; `ci.yml` `floor` | `9122e50f2642afd5f6078cafd1f52ede60fc464284384f05c18a04d13d07ae5a` |

These jobs download the archive from nodejs.org and compare its SHA-256 before
unpacking or running any of it. They do not use `actions/setup-node`, which
runs the `node` and `npm` it installed before a later step could check them; in
`publish` that would be beside the OIDC token. Only the test matrix, which
holds no identity, uses it. A release therefore needs nodejs.org to be
reachable.

The digests are `TOOLCHAINS` in `scripts/check-workflows.mjs`, which also holds
digests of `bin/node` and of npm's directory. `release-verify.mjs` compares an
installed Node with those.

**Updating the pinned Node.** Dependabot does not do this. Update when a
security release of that Node line comes out, and before a release if the pin
is more than a few months old.

1. Choose a version from <https://nodejs.org/dist/index.json>, which also names
   its bundled npm. The Node that stages needs npm 11.15.0 or later. Prefer
   one that has been out for a week, unless it fixes a vulnerability.
2. Get its digests from nodejs.org's signed release:

       V=<version>
       curl -fsSLO "https://nodejs.org/dist/v$V/node-v$V-linux-x64.tar.xz"
       curl -fsSLO "https://nodejs.org/dist/v$V/SHASUMS256.txt"
       curl -fsSLO "https://nodejs.org/dist/v$V/SHASUMS256.txt.sig"
       git clone --depth 1 https://github.com/nodejs/release-keys
       gpgv --keyring ./release-keys/gpg/pubring.kbx SHASUMS256.txt.sig SHASUMS256.txt    # must say "Good signature"
       grep " node-v$V-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum --check -          # must say OK
       mkdir node-$V && tar -xJf "node-v$V-linux-x64.tar.xz" -C node-$V --strip-components=1
       node-$V/bin/node scripts/release-verify.mjs toolchain                              # prints the TOOLCHAINS entry

   Compare the signing key with <https://github.com/nodejs/node#release-keys>.
3. Put the printed entry, with the archive's SHA-256, in `TOOLCHAINS`. Change
   `EXPECTED_NODE`, `EXPECTED_NPM` and `NODE_ARCHIVE_SHA256` in every job above
   (`npm run lint:workflows` names each step that is still old), and the table
   here.
4. Run `node scripts/check-workflows.mjs --write-release-shape`, then
   `node scripts/check-workflows.mjs --job-digests` for the new value of
   `workflow-lint.yml#invariants` in `PINNED_JOBS`. Commit it all together.
5. `node scripts/repro-check.mjs --node <new Node>/bin --node <Node 22.0.0>/bin`
   must still report identical tarballs.

This changes the release path, so the
[rule for release-path changes](repo-settings.md#the-release-path-is-owned)
applies.

## Not yet exercised

The release scripts have been run locally, failure cases included. These parts
need a real tag or the npm account, and the first release tests them:

- the `Release` workflow on GitHub's runners: passing the artifact and digests
  between jobs, and the pause at the environment;
- the identity exchange with npm, staging, and provenance on a staged version;
- everything on npmjs.com: whether the package survives the rejection in A2,
  whether npm then accepts a trusted publisher, and what the staged view shows.
  Button labels there may differ from the wording here.
