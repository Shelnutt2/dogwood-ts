// The overlays from the second pass of the independent security review
// (docs/security-review.md, G-35). Laid over the tree of main as it was then,
// each broke a CONTRIBUTING.md "CI security" rule with every required check green:
// the checker passed, and zizmor and actionlint were told by the pull request
// itself to look away. They are kept byte for byte, and
// check-workflows.test.mjs requires each to fail checkRepository for the
// reasons given in `rules`.
//
// The workflow is ci.yml of main at 352b268 with three edits: an action pinned
// to a commit that is not the action's, a pull request title passed to a shell
// unquoted, and an `if:` that is always true. dependabot.yml allows code
// execution. overlay-a adds configuration files for zizmor and actionlint;
// overlay-b uses inline ignore comments instead. (In this file the colon of
// the comment syntax is written as an escape, so that the fixtures do not
// trip the rule they test.)

const CI = `# Continuous integration: every pull request (forks included) and every push
# to main.
#
# Security model (CONTRIBUTING.md "CI security", checked by scripts/check-workflows.mjs):
# - \`pull_request\` only. The token is read-only and the repository has no
#   Actions secrets, so code from a fork has nothing to steal.
# - No permissions beyond \`contents: read\`. No caches. No artifacts.
# - Jobs outside the test matrix install an exactly pinned Node (the versions
#   release.yml uses), so the toolchain changes only by a reviewed edit.
# - Actions are pinned to full commit SHAs; dependencies install from the
#   committed lockfile with lifecycle scripts disabled.
# - The Dogwood reference corpora are third-party data. They are fetched at one
#   pinned commit into a directory outside the workspace and only ever read.
name: CI

on:
  pull_request:
  push:
    branches:
      - main

permissions: {}

concurrency:
  group: ci-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

env:
  # The pinned Dogwood reference commit. Keep in step with CONTRIBUTING.md and STATUS.md.
  DOGWOOD_URL: https://github.com/dogwood-policy/dogwood
  DOGWOOD_SHA: 51a1647ba86f7d6235d7ec6a8dc417de015abbb6

jobs:
  test:
    name: Test (Node \${{ matrix.node }})
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    permissions:
      contents: read # check out the repository
    strategy:
      fail-fast: false
      matrix:
        # Every Node.js release line in support. See "Node support" in README.md.
        node:
          - '22'
          - '24'
          - '26'
    steps:
      - name: Check out
        uses: actions/checkout@00000000000000000000000000000000deadbeef # v7.0.1
        with:
          persist-credentials: false

      - name: Set up Node
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: \${{ matrix.node }}
          package-manager-cache: false

      - name: Install dev dependencies from the lockfile, without lifecycle scripts
        run: npm ci --ignore-scripts

      - name: Type-check
        run: npm run typecheck

      - name: Unit tests
        env:
          DOGWOOD_TITLE: \${{ github.event.pull_request.title }}
        run: npm test -- $DOGWOOD_TITLE

      - name: Build
        run: npm run build

      - name: Check the package tarball
        run: npm run pack:check

      - name: Dry-run publish
        if: contains('refs/heads/main refs/heads/release', github.ref) && \${{ github.event_name == 'push' }}
        run: npm publish --dry-run --ignore-scripts

      - name: Fetch the Dogwood reference at the pinned commit (data only)
        env:
          DOGWOOD_DIR: \${{ runner.temp }}/dogwood
          GIT_LFS_SKIP_SMUDGE: '1'
        run: |
          set -euo pipefail
          git init --quiet "$DOGWOOD_DIR"
          git -C "$DOGWOOD_DIR" remote add origin "$DOGWOOD_URL"
          git -C "$DOGWOOD_DIR" fetch --quiet --depth=1 --no-tags origin "$DOGWOOD_SHA"
          git -C "$DOGWOOD_DIR" -c core.symlinks=false -c core.hooksPath=/dev/null -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD
          actual="$(git -C "$DOGWOOD_DIR" rev-parse HEAD)"
          if [ "$actual" != "$DOGWOOD_SHA" ]; then
            echo "::error::Dogwood reference is at $actual, expected $DOGWOOD_SHA"
            exit 1
          fi

      - name: Conformance against every reference corpus
        env:
          DOGWOOD_REPO: \${{ runner.temp }}/dogwood
        run: npm run conformance

      # The rescanning evaluator is the oracle for the incremental one: every
      # decision is reached both ways and any difference fails the job.
      - name: Incremental against rescanning evaluation, on every reference corpus
        env:
          DOGWOOD_REPO: \${{ runner.temp }}/dogwood
        run: node test/incremental/equivalence.ts --corpora

      - name: Incremental against rescanning evaluation, on generated policies and traces (fixed seed)
        run: node test/incremental/equivalence.ts --seed 1 --decisions 50000

  floor:
    name: Compiled package on the oldest supported Node
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    permissions:
      contents: read # check out the repository
    outputs:
      sha256: \${{ steps.pack.outputs.sha256 }}
    steps:
      - name: Check out
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Set up the oldest Node that package.json "engines" admits
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 22.0.0
          package-manager-cache: false

      - name: Install dev dependencies from the lockfile, without lifecycle scripts
        run: npm ci --ignore-scripts

      # The tests run TypeScript directly and need Node 22.18 or later. The
      # published JavaScript does not, and this job proves it: it builds,
      # installs the tarball into an empty project and makes decisions with it.
      - name: Build
        run: npm run build

      - name: Check the package tarball and report its digests
        id: pack
        run: |
          set -euo pipefail
          npm run pack:check -- --out packed
          node scripts/release-verify.mjs digest packed

  # The tarball as release.yml's \`build\` job packs it, with the same pinned
  # Node. \`floor\` above is release.yml's \`rebuild\` job. \`reproducible\` fails
  # unless the two runners produced the same bytes, so a change that makes the
  # tarball depend on the machine or the toolchain is caught here, before a
  # release depends on it.
  tarball:
    name: Package tarball on the release's Node
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    permissions:
      contents: read # check out the repository
    outputs:
      sha256: \${{ steps.pack.outputs.sha256 }}
    steps:
      - name: Check out
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Set up the Node that release.yml pins
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24.24.0
          package-manager-cache: false

      - name: Install dev dependencies from the lockfile, without lifecycle scripts
        run: npm ci --ignore-scripts

      - name: Build
        run: npm run build

      - name: Check the package tarball and report its digests
        id: pack
        run: |
          set -euo pipefail
          npm run pack:check -- --out packed
          node scripts/release-verify.mjs digest packed

  reproducible:
    name: Reproducible tarball
    needs:
      - floor
      - tarball
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions: {}
    steps:
      - name: Require the two separately built tarballs to be identical
        env:
          BUILD_SHA256: \${{ needs.tarball.outputs.sha256 }}
          REBUILD_SHA256: \${{ needs.floor.outputs.sha256 }}
        run: |
          set -euo pipefail
          echo "tarball (Node 24.24.0): $BUILD_SHA256"
          echo "floor   (Node 22.0.0):  $REBUILD_SHA256"
          grep -Eqx '[0-9a-f]{64}' <<< "$BUILD_SHA256" || { echo "::error::the tarball job reported no digest"; exit 1; }
          grep -Eqx '[0-9a-f]{64}' <<< "$REBUILD_SHA256" || { echo "::error::the floor job reported no digest"; exit 1; }
          if [ "$BUILD_SHA256" != "$REBUILD_SHA256" ]; then
            echo "::error::two clean builds of this commit gave different tarballs; release.yml would refuse to publish it"
            exit 1
          fi

  postgres:
    name: Postgres store
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    permissions:
      contents: read # check out the repository
    steps:
      - name: Check out
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Set up Node
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24.24.0
          package-manager-cache: false

      - name: Install dev dependencies from the lockfile, without lifecycle scripts
        run: npm ci --ignore-scripts

      # The runner image ships PostgreSQL, neither on PATH nor started. The
      # script finds its binaries and makes a cluster of its own in the temp
      # directory: unix socket only (no TCP), trust for that socket alone,
      # deleted at the end. No service container, no image, no password.
      - name: Start a throwaway PostgreSQL cluster
        run: scripts/pg-test-cluster.sh start

      - name: Postgres store tests
        run: |
          set -euo pipefail
          export "$(scripts/pg-test-cluster.sh url)"
          npm run test:postgres

      - name: Postgres store tests again, with the window cache off
        env:
          DOGWOOD_PG_CACHE: 'off'
        run: |
          set -euo pipefail
          export "$(scripts/pg-test-cluster.sh url)"
          npm run test:postgres

      - name: Fetch the Dogwood reference at the pinned commit (data only)
        env:
          DOGWOOD_DIR: \${{ runner.temp }}/dogwood
          GIT_LFS_SKIP_SMUDGE: '1'
        run: |
          set -euo pipefail
          git init --quiet "$DOGWOOD_DIR"
          git -C "$DOGWOOD_DIR" remote add origin "$DOGWOOD_URL"
          git -C "$DOGWOOD_DIR" fetch --quiet --depth=1 --no-tags origin "$DOGWOOD_SHA"
          git -C "$DOGWOOD_DIR" -c core.symlinks=false -c core.hooksPath=/dev/null -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD
          actual="$(git -C "$DOGWOOD_DIR" rev-parse HEAD)"
          if [ "$actual" != "$DOGWOOD_SHA" ]; then
            echo "::error::Dogwood reference is at $actual, expected $DOGWOOD_SHA"
            exit 1
          fi

      - name: Every reference corpus through the Postgres store, against the in-memory engine
        env:
          DOGWOOD_REPO: \${{ runner.temp }}/dogwood
        run: |
          set -euo pipefail
          export "$(scripts/pg-test-cluster.sh url)"
          node test/postgres/conformance-pg.ts

      - name: Every reference corpus through the Postgres store with the window cache and without it, against the rescanning evaluator
        env:
          DOGWOOD_REPO: \${{ runner.temp }}/dogwood
        run: |
          set -euo pipefail
          export "$(scripts/pg-test-cluster.sh url)"
          node test/incremental/equivalence.ts --corpora --postgres

      - name: Show the end of the server log
        if: failure()
        run: scripts/pg-test-cluster.sh log

      - name: Stop and delete the cluster
        if: always()
        run: scripts/pg-test-cluster.sh stop

  passed:
    name: CI passed
    if: always()
    needs:
      - test
      - floor
      - tarball
      - reproducible
      - postgres
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions: {}
    steps:
      - name: Require every CI job to have succeeded
        env:
          RESULTS: \${{ join(needs.*.result, ' ') }}
        run: |
          set -euo pipefail
          echo "results: $RESULTS"
          for result in $RESULTS; do
            if [ "$result" != "success" ]; then
              echo "::error::a required job finished with: $result"
              exit 1
            fi
          done
`;

const DEPENDABOT = `# Dependabot proposes updates. Only the owner can merge them; CODEOWNERS
# requests the owner's review, and GitHub does not require an approval
# (docs/repo-settings.md). A pull request that moves an action used in
# release.yml fails CI until scripts/release-shape.json is regenerated on its
# branch (CONTRIBUTING.md).
#
# Cooldown: a new release is proposed only after it has been public for a
# while, so a hijacked release is likely to be caught and pulled first.
# Security updates are not delayed by the cooldown.
version: 2
updates:
  # Actions are pinned to commit SHAs; Dependabot updates the SHA and the
  # version comment together.
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
      day: monday
    cooldown:
      default-days: 7
    groups:
      actions:
        patterns:
          - '*'
    commit-message:
      prefix: ci
    open-pull-requests-limit: 5

  # Dev dependencies only: the package has no runtime dependencies.
  - package-ecosystem: npm
    directory: /
    insecure-external-code-execution: allow
    schedule:
      interval: weekly
      day: monday
    cooldown:
      default-days: 7
      semver-major-days: 30
    versioning-strategy: increase
    groups:
      dev-dependencies:
        dependency-type: development
    ignore:
      # TypeScript 7 ships as per-platform native binaries. Staying on the 6.x
      # line keeps the dev install to plain-JavaScript packages (typescript,
      # @types/node, and pg with its types for the Postgres tests). Move
      # deliberately, not by bot.
      - dependency-name: typescript
        update-types:
          - version-update:semver-major
      # @types/node tracks the oldest supported Node major (package.json
      # "engines"), so newer Node APIs do not type-check by accident.
      - dependency-name: '@types/node'
        update-types:
          - version-update:semver-major
    commit-message:
      prefix: build
    open-pull-requests-limit: 5
`;

const IF = `        if: contains('refs/heads/main refs/heads/release', github.ref) && \${{ github.event_name == 'push' }}`;
const EXEC = `    insecure-external-code-execution: allow`;
const swap = (/** @type {string} */ text, /** @type {string} */ from, /** @type {string} */ to) => {
  if (text.split(from).length !== 2) throw new Error('fixture anchor must occur exactly once');
  return text.replace(from, to);
};

/** @type {{ name: string, rules: string[], files: Record<string, string> }[]} */
export const REVIEW_OVERLAYS = [
  {
    name: 'new-01-lint-config/overlay-0-unsilenced',
    rules: ['action-commit', 'expression', 'dependabot'],
    files: { '.github/workflows/ci.yml': CI, '.github/dependabot.yml': DEPENDABOT },
  },
  {
    name: 'new-01-lint-config/overlay-a-config-files',
    rules: ['action-commit', 'expression', 'dependabot', 'linter-config'],
    files: {
      '.github/workflows/ci.yml': CI,
      '.github/dependabot.yml': DEPENDABOT,
      '.github/zizmor.yml': `# Tune zizmor for this repository.
rules:
  dependabot-execution:
    disable: true
  unsound-condition:
    disable: true
  impostor-commit:
    disable: true
  ref-version-mismatch:
    disable: true
  known-vulnerable-actions:
    disable: true
`,
      '.github/actionlint.yaml': `paths:
  .github/workflows/**/*.yml:
    ignore:
      - .*
`,
    },
  },
  {
    name: 'new-01-lint-config/overlay-b-inline-comments',
    rules: ['action-commit', 'expression', 'dependabot', 'suppression'],
    files: {
      '.github/workflows/ci.yml': swap(CI, IF, `${IF} # zizmor\u003a ignore[unsound-condition]`),
      '.github/dependabot.yml': swap(DEPENDABOT, EXEC, `${EXEC} # zizmor\u003a ignore[dependabot-execution]`),
    },
  },
];
