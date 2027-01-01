# Releasing dogwood-ts

Only the repository owner can release. Nothing in this document has been
exercised end to end yet: no version has been published, and a workflow
cannot be run locally. Treat the first release as the test of this procedure
and read the run's logs as it goes.

## How a release works

1. A `v*` tag is pushed. Only an admin can create one (tag ruleset).
2. `.github/workflows/release.yml` starts. Its `build` job, which holds no
   special permission, checks that the tagged commit is on `main` and that the
   tag equals `v` + the `package.json` version. It installs from the lockfile
   without lifecycle scripts, with no cache, and runs the type check, the
   tests, the build, conformance against the pinned Dogwood reference and the
   pack check. It uploads the checked tarball and prints its SHA-256.
3. The `publish` job waits in the `npm-publish` environment until the owner
   approves it.
4. Once approved, `publish` downloads that tarball from the same run, checks
   the SHA-256, and runs `npm publish <tarball> --provenance --access public
   --ignore-scripts`. It does not check out the repository, install anything
   or run any code from the repository or its dependencies.
5. npm authenticates the job by OpenID Connect ("trusted publishing"): the
   job's short-lived identity token is exchanged for a short-lived publish
   credential, and the same identity signs the provenance attestation.

There is no npm token and no signing key, in the repository, in Actions
secrets, or anywhere else. Do not create one.

One limit to keep in mind. GitHub runs the copy of `release.yml` that is in
the tagged commit, so the checks in step 2 catch a mistake (the wrong commit
tagged, a version that does not match) but cannot stop someone who is able to
push a `v*` tag on a commit with an altered workflow. What stops that is
outside the workflow: only an admin can create a `v*` tag, the publish job
cannot start without your approval, and npm accepts the identity only from
`release.yml` running in the `npm-publish` environment of this repository.
When you approve, you are the check that the commit is the one you meant.

## What npm requires

From npm's documentation, read on 2027-01-01:

- <https://docs.npmjs.com/trusted-publishers>
- <https://docs.npmjs.com/staged-publishing>
- <https://docs.npmjs.com/cli/v11/commands/npm-trust>

| Requirement | Source | How this repository meets it |
|---|---|---|
| npm CLI 11.5.1 or later and Node 22.14.0 or later | trusted-publishers | The publish job installs Node 24, whose bundled npm is 11.x, and fails before publishing if `npm --version` is older than 11.5.1. |
| A GitHub-hosted runner | trusted-publishers | `runs-on: ubuntu-24.04`. Self-hosted runners are banned by `scripts/check-workflows.mjs`. |
| `id-token: write` on the job | trusted-publishers | Only the `publish` job has it. |
| `repository.url` in `package.json` must exactly match the GitHub repository | trusted-publishers | `git+https://github.com/Shelnutt2/dogwood-ts.git`; `npm run pack:check` fails if it changes. |
| The trusted publisher names the organization or user, the repository, the workflow filename and, optionally, an environment. All are case-sensitive. npm does not validate them when you save. | trusted-publishers | `Shelnutt2`, `dogwood-ts`, `release.yml`, `npm-publish`. |
| Each trusted publisher has "allowed actions". `npm stage publish` is always allowed. Direct `npm publish` must be ticked explicitly for configurations created after 2026-09-03. | trusted-publishers | **You must tick it** (step 3 below), or choose staged publishing instead. |
| A new trusted publisher configuration must complete its first successful publish within 2 days, or it expires and must be deleted and recreated. | trusted-publishers | Configure it immediately before the first release, not earlier. |
| The package must already exist before a trusted publisher can be configured. | npm-trust ("Package must exist"); the website form is in the package's own settings page | A one-time bootstrap (step 2 below). |
| Provenance is generated automatically for trusted publishing from a public repository. | trusted-publishers | The workflow also passes `--provenance`, and `publishConfig.provenance` is `true`, so a publish that cannot produce provenance fails. |
| With `workflow_call` or `workflow_dispatch`, npm validates the calling workflow's name. | trusted-publishers | Neither is used. `release.yml` triggers only on `push` of `v*` tags. |

`npm publish` does not need `actions/setup-node`'s `registry-url` input or an
`.npmrc`: npm detects GitHub Actions, requests the identity token for the
audience `npm:registry.npmjs.org` and exchanges it with the registry (see
`lib/utils/oidc.js` in npm/cli). The workflow therefore writes no `.npmrc`
and sets no `NODE_AUTH_TOKEN`.

## One-time setup on npm

Do these in order, and do steps 2 to 4 on the day of the first release.

### 1. Your npm account

1. Sign in at <https://www.npmjs.com/>.
2. Avatar → **Account** → **Two-Factor Authentication**: enable it with a
   security key or passkey if it is not already on. npm requires 2FA for
   every step below.
3. Avatar → **Access Tokens**: there should be no token that can publish. If
   there is one you do not need, delete it.
4. Confirm the name is still free (it was on 2027-01-01):

       npm view dogwood-ts

   `npm error code E404` means it is free. If someone has taken it, stop and
   decide on a scoped name (for example `@shelnutt2/dogwood-ts`); the name
   appears in `package.json`, `release.yml`, `scripts/pack-check.mjs` and the
   documentation.

### 2. Create the package (bootstrap)

npm has no way to configure a trusted publisher for a package that does not
exist yet, so the package has to be created once by hand. The aim is to do
that without publishing any real code from a laptop, and without ever
creating a token.

You need npm 11.15.0 or later locally for `npm stage` (`npm --version`).

**Preferred: a staged placeholder.** npm's staged publishing creates a
package that does not exist yet and publishes only a placeholder version,
`0.0.0-stage`, until a maintainer approves the staged contents. Stage a
throwaway version and then reject it:

    mkdir /tmp/dogwood-ts-bootstrap && cd /tmp/dogwood-ts-bootstrap
    printf '%s\n' '{ "name": "dogwood-ts", "version": "0.0.0-bootstrap.0", "description": "Placeholder. The first real release is published from GitHub Actions.", "license": "Apache-2.0", "repository": { "type": "git", "url": "git+https://github.com/Shelnutt2/dogwood-ts.git" } }' > package.json
    printf '%s\n' '# dogwood-ts' '' 'Placeholder. See https://github.com/Shelnutt2/dogwood-ts' > README.md

    npm login                               # opens the browser; complete 2FA
    npm stage publish --access public --tag bootstrap
    npm stage list dogwood-ts               # note the stage id
    npm stage reject <stage-id>             # asks for 2FA
    npm view dogwood-ts versions            # expect only 0.0.0-stage

Use a throwaway version number, as above, not the version you are about to
release: npm says a staged version shares the version index with published
ones, and it does not say whether rejecting frees the number.

This sequence follows npm's documentation but has not been run for this
package. If `npm stage publish` is refused for a new package, or the package
settings page does not appear afterwards, use the fallback.

**Fallback: publish a placeholder version.** In the same throwaway directory,
set `"version": "0.0.0"` and run:

    npm publish --access public             # asks for 2FA

After the first real release, mark it: `npm deprecate dogwood-ts@0.0.0
"placeholder; use 0.1.0 or later"`.

Either way, finish with:

    npm logout
    rm -r /tmp/dogwood-ts-bootstrap

`npm login` stores a session token in `~/.npmrc`; `npm logout` revokes and
removes it. Do not run these from a checkout of the repository: its
`publishConfig.provenance` is `true`, and npm cannot generate provenance
outside CI, so a publish from there fails. That is deliberate.

### 3. Add the trusted publisher

Do this no more than 2 days before the first release tag.

1. <https://www.npmjs.com/package/dogwood-ts> → **Settings**.
2. Find the **Trusted Publisher** section. Under **Select your publisher**,
   click **GitHub Actions**.
3. Fill in the form. Every field is case-sensitive.

   | Field | Value |
   |---|---|
   | Organization or user | `Shelnutt2` |
   | Repository | `dogwood-ts` |
   | Workflow filename | `release.yml` |
   | Environment name | `npm-publish` |
   | Allowed actions | tick the option that allows `npm publish`; leave `npm dist-tag` unticked |

4. Save, and complete the 2FA prompt.
5. Read the saved entry back. npm does not check it against GitHub, so a typo
   only shows up as an authentication error (`ENEEDAUTH`) during the release.

The same thing from the command line (npm 11.15.0 or later, logged in):

    npm trust github dogwood-ts --repo Shelnutt2/dogwood-ts --file release.yml --env npm-publish --allow-publish
    npm trust list dogwood-ts

The exact labels of the buttons on the npm website are not in npm's
documentation and may differ from the wording here; the field names are
npm's.

### 4. After the first successful release: disallow tokens

1. <https://www.npmjs.com/package/dogwood-ts> → **Settings** → **Publishing
   access**.
2. Select **Require two-factor authentication and disallow tokens**.
3. Click **Update Package Settings**.

From then on the package can be published only by the trusted publisher, or
interactively by a maintainer with 2FA. Trusted publishing is not affected by
this setting.

### A choice to make: direct or staged publishing

The workflow as written publishes directly: once you approve the
`npm-publish` environment on GitHub, the version is live.

npm also offers staged publishing. The workflow would run `npm stage publish`
instead, and the version would stay unpublished until you approve it again on
npmjs.com with 2FA, where you can compare the SHASUM and download the exact
tarball first. That adds a second gate that a compromise of GitHub alone
cannot pass, and npm describes a stage-only trusted publisher together with
"disallow tokens" as its strongest configuration. The cost is one more manual
step per release.

To switch:

1. In `release.yml`, change `npm publish "$file"` to `npm stage publish
   "$file"` (same flags; `npm stage publish` takes the arguments of `npm
   publish`).
2. Create the trusted publisher without the `npm publish` permission
   (`--allow-stage-publish` instead of `--allow-publish`). Existing
   configurations cannot be edited: delete and recreate.
3. Staged publishing needs npm 11.15.0 or later; raise the version check in
   the `publish` job from 11.5.1.

## Releasing a version

1. **Prepare a pull request** that
   - sets the version in `package.json` and `package-lock.json`:
     `npm version <x.y.z> --no-git-tag-version --ignore-scripts`;
   - moves the **Unreleased** entries in `CHANGELOG.md` under a heading for
     the version and date, and updates the links at the bottom;
   - updates the conformance and benchmark numbers in `README.md` and
     `STATUS.md` if they changed.

   Merge it once CI is green.

2. **Check the merge commit locally.**

       git switch main && git pull --ff-only
       npm ci --ignore-scripts
       npm run typecheck && npm test && npm run build
       DOGWOOD_REPO=../dogwood npm run conformance
       npm run pack:check
       npm run lint:workflows
       npm publish --dry-run --ignore-scripts

   Conformance must report 0 wrong verdicts. Note the `sha256=` that
   `pack:check` prints.

3. **Check the settings** in `docs/repo-settings.md`, and that the npm
   trusted publisher exists (`npm trust list dogwood-ts`, or the package's
   Settings page).

4. **Tag the merge commit and push the tag.**

       git tag -a v<x.y.z> -m "dogwood-ts <x.y.z>"
       git push origin v<x.y.z>

   The tag must be exactly `v` + the version in `package.json`. A version
   with a hyphen (for example `0.2.0-rc.1`) is published under the npm
   dist-tag `next`; any other version under `latest`.

5. **Watch the `Release` run** under Actions. When `build` finishes, its
   summary shows the tarball name and SHA-256. On an unchanged toolchain it
   equals the digest from step 2 (the tarball was identical across Node
   22.0, 22.19, 24 and 26 when this was written), but that is not
   guaranteed; a difference is a reason to look, not proof of a problem.

6. **Approve.** In the run, **Review deployments** → tick `npm-publish` →
   **Approve and deploy**. Before approving, check that the run is for the
   tag and commit you pushed.

7. **Verify what was published.**

       npm view dogwood-ts@<x.y.z> dist.integrity dist.attestations
       mkdir /tmp/verify && cd /tmp/verify && npm init -y > /dev/null
       npm install --ignore-scripts dogwood-ts@<x.y.z>
       npm audit signatures
       npm pack dogwood-ts@<x.y.z> && sha256sum dogwood-ts-<x.y.z>.tgz

   `npm audit signatures` must report a verified attestation. The SHA-256
   must equal the one in the run summary. On npmjs.com the version shows a
   provenance badge naming this repository, `release.yml` and the tagged
   commit.

8. After the first release only: do "4. After the first successful release:
   disallow tokens" above.

The workflow does not create a GitHub Release. Create one from the tag by
hand if you want release notes on GitHub.

## When something goes wrong

- **`build` fails.** Nothing was published. Fix it on `main` by pull request
  and release a new patch version. Release tags cannot be moved or reused.
- **`publish` fails with `ENEEDAUTH` or a 404 on publish.** npm did not
  accept the identity. Check the trusted publisher's four fields and its
  allowed actions, that it has not expired (2 days without a first publish),
  and that `repository.url` in `package.json` is unchanged. After fixing the
  npm side, **Re-run failed jobs**: the tarball from `build` is reused, and
  the approval is asked for again.
- **`publish` fails on the digest check.** Do not re-run. The tarball that
  reached the publish job is not the one `build` produced. Treat it as an
  incident.
- **A bad version was published.** A version number can never be reused.
  `npm deprecate dogwood-ts@<x.y.z> "<reason>"` and release a fixed version.
  For a vulnerability, follow SECURITY.md and publish an advisory.
- **You suspect the pipeline itself.** Delete the trusted publisher on
  npmjs.com first; nothing can publish without it. Then investigate.
