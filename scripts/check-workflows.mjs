// Enforces this repository's GitHub Actions security invariants. Zero
// dependencies. Run by `npm run lint:workflows` and by workflow-lint.yml.
//
//   node scripts/check-workflows.mjs [--dir] [directory]
//   node scripts/check-workflows.mjs --job-digests            print the digest of every job, for PINNED_JOBS
//   node scripts/check-workflows.mjs --write-release-shape    rewrite scripts/release-shape.json from release.yml
//   node scripts/check-workflows.mjs --changed-since <rev>    say, loudly, which owned files and which checks changed since <rev>
//
// The directory is a repository root that has `.github/workflows` (the
// default is this repository's), or a bare directory of workflow files. For a
// repository the whole tree is checked, not only the workflows: see "The
// repository around the workflows" below.
//
// It complements zizmor and actionlint; it does not replace them. Those tools
// find unsafe patterns in general. This one pins down the specific rules in
// CONTRIBUTING.md ("CI security") so that a later edit cannot quietly drop one.
//
// How it is built: every rule that protects something is an allowlist. A
// workflow is accepted only if each thing in it is on a list in this file:
// the workflow file name, its triggers, every key at every level, each job's
// permission scopes, the runner label, each action, the commit it is pinned
// to and each of its inputs, the contexts and functions an expression uses,
// and each environment variable name. The same holds around the workflows:
// every file under `.github/` is listed by exact path, `dependabot.yml` must
// equal the configuration written here, and the tree may hold no file that
// configures zizmor, actionlint, shellcheck or CodeQL and no comment that
// tells one of them to look away, because those tools run on the pull
// request's own tree. Something new is a finding until it is added here, in the same diff,
// where a reviewer sees it. Names that GitHub compares without regard to case
// (actions, inputs, contexts, functions) must be written in the one spelling
// listed here, so a different case is a finding too.
//
// release.yml is stricter still: the whole file must equal the shape committed
// in scripts/release-shape.json (every key and value, every action with its
// commit SHA, version and inputs, and the SHA-256 of every run: script). Any
// edit to a job that can mint the OIDC token fails until that file is updated
// in the same diff. See CONTRIBUTING.md.
//
// Three rules are deny-lists and are only lints: `env-dump` looks for common
// spellings of shell tracing and environment dumps in scripts, `npm-config`
// for scripts that write or redirect npm configuration, and `publish-job` for
// ways of bringing repository content into the job that holds `id-token:
// write`. They cannot be complete (any program can print its environment).
// What protects a token is
// structural instead: a job that is handed a token, that holds any write
// scope, or that runs one of the checks guarding the others must match a
// committed digest of its whole definition (PINNED_JOBS, or the release
// shape), so nobody can add or change a script, an input or a variable in it
// without changing this file in the same diff.
//
// None of this is a control against someone who can merge: the checker that
// runs on a pull request is the pull request's own copy. What it does is put
// every security-relevant change into this file or scripts/release-shape.json,
// where the owner reads it. `.github/CODEOWNERS` gives release.yml,
// release-shape.json and itself to the owner (the `codeowners` rule keeps it
// so), and the ruleset on `main` requires a code owner's review. GitHub
// applies that only to a pull request whose author is not the code owner, and
// today every pull request is authored by the owner's account: for those it
// holds nothing back (docs/repo-settings.md, "The release path is owned").
// `--changed-since` prints a notice when a pull request touches an owned
// file, and a reminder when it touches this checker or workflow-lint.yml,
// which are not owned. Neither line is a gate.
//
// The checker has no YAML library, so it parses a strict subset of YAML and
// rejects everything else (anchors, aliases, tags, flow mappings, folded and
// multi-line plain scalars, quoted keys, and every character other than
// printable ASCII and the line feed). A workflow the checker cannot read is a
// finding, never a pass. Each rule has a fixture in check-workflows.test.mjs
// proving that it fires.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Repository policy
// ---------------------------------------------------------------------------

/** The only place `id-token: write` may appear. */
export const OIDC_WORKFLOW = 'release.yml';
export const OIDC_JOB = 'publish';
export const OIDC_ENVIRONMENT = 'npm-publish';
/** The jobs the publish job must wait for: two independent builds of the tarball. */
export const OIDC_NEEDS = ['build', 'rebuild'];
/** The only actions the publish job may use. Not `actions/setup-node`: TOOLCHAIN_SCRIPT says why. */
export const OIDC_ACTIONS = ['actions/download-artifact'];

/** Runner labels, exactly. A label that only looks GitHub-hosted (`ubuntu-internal`) could be self-hosted. */
export const RUNNERS = ['ubuntu-24.04'];

/**
 * The exact Node versions a job may install, each with the npm it bundles and
 * its content on linux-x64. `archiveSha256` is the SHA-256 of nodejs.org's
 * `node-v<version>-linux-x64.tar.xz`: the one the workflows compare, before
 * they unpack or run anything (TOOLCHAIN_SCRIPT). `nodeSha256` (the `node`
 * binary) and `npmSha256` (the SHA-256 of `sha256sum`'s output for every file
 * of npm's directory, sorted by path) describe the same archive unpacked;
 * scripts/release-verify.mjs compares a Node already installed with them.
 * The first version is the release toolchain (its npm stages the package);
 * the second is the oldest Node that package.json "engines" admits.
 * docs/releasing.md records where these digests came from and how to move them.
 * @type {Record<string, { npm: string, archiveSha256: string, nodeSha256: string, npmSha256: string }>}
 */
export const TOOLCHAINS = {
  '24.24.0': {
    npm: '11.21.3',
    archiveSha256: 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17',
    nodeSha256: '33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f',
    npmSha256: '3ec2d2acf726751b19376ffa725ff434bd72e073feeb35e51969b76c25014c27',
  },
  '22.0.0': {
    npm: '10.5.1',
    archiveSha256: '9122e50f2642afd5f6078cafd1f52ede60fc464284384f05c18a04d13d07ae5a',
    nodeSha256: '0570891fc6e07540b25f18b753445fc16d4428b8a894cca5cf9805c2feee230f',
    npmSha256: 'e0a237fd3e2e9d35b5f58fcdc811c1f4d06e1dadaf4c7520ddee8496cdd6bcff',
  },
};
export const NODE_PINS = Object.keys(TOOLCHAINS);

/**
 * The one way a job gets a pinned Node: a step that is exactly this script,
 * with exactly the variables toolchainEnv gives. It compares nodejs.org's
 * archive with the committed SHA-256 before it unpacks it, so every file of
 * the toolchain is covered and nothing of it has run by then; the tools that
 * do the comparing are the runner's own, because the toolchain is not on the
 * PATH yet.
 *
 * `actions/setup-node` cannot give that. It runs `node --version`, `npm
 * --version` and `yarn --version` from what it installed before it returns,
 * so a check in the next step comes after the code it checks has run, in the
 * `publish` job beside the OIDC token. It is allowed only for the release
 * lines of the test matrix (rule `node-version`).
 *
 * The script writes GITHUB_PATH and, in the `publish` job, fetches from
 * nodejs.org and unpacks. The rules against those (`env-file`,
 * `publish-job`) make an exception for this text, character for character.
 */
export const TOOLCHAIN_SCRIPT = [
  'set -euo pipefail',
  'fail() { echo "::error::$1"; exit 1; }',
  'name="node-$EXPECTED_NODE-linux-x64"',
  'dir="$(mktemp -d "$RUNNER_TEMP/toolchain.XXXXXXXX")"',
  'curl --disable --fail --silent --show-error --proto "=https" --tlsv1.2 --retry 3 --max-time 120 --output "$dir/$name.tar.xz" "https://nodejs.org/dist/$EXPECTED_NODE/$name.tar.xz"',
  'found="$(sha256sum "$dir/$name.tar.xz" | cut -d " " -f 1)"',
  'echo "$name.tar.xz: sha256 $found"',
  '[ "$found" = "$NODE_ARCHIVE_SHA256" ] || fail "the archive is not the one pinned for Node $EXPECTED_NODE (sha256 $NODE_ARCHIVE_SHA256). Nothing in it was unpacked or run"',
  'tar -xJf "$dir/$name.tar.xz" --no-same-owner -C "$dir"',
  'bin="$dir/$name/bin"',
  'node_version="$("$bin/node" --version)"',
  '[ "$node_version" = "$EXPECTED_NODE" ] || fail "Node is $node_version, and this job is pinned to $EXPECTED_NODE"',
  'npm_version="$(PATH="$bin:$PATH" npm --version)"',
  '[ "$npm_version" = "$EXPECTED_NPM" ] || fail "npm is $npm_version, and this job is pinned to $EXPECTED_NPM"',
  'echo "$bin" >> "$GITHUB_PATH"',
].join('\n');

/** The `env:` of the toolchain step for one pinned Node. @param {string} version @returns {Record<string, string>} */
export function toolchainEnv(version) {
  const pinned = /** @type {{ npm: string, archiveSha256: string }} */ (TOOLCHAINS[version]);
  return { EXPECTED_NODE: `v${version}`, EXPECTED_NPM: pinned.npm, NODE_ARCHIVE_SHA256: pinned.archiveSha256 };
}
/** Release lines the test matrix may float on (`node-version: ${{ matrix.node }}`). */
export const NODE_MATRIX = ['22', '24', '26'];

const PUSH_MAIN = { branches: ['main'] };
const CRON = Symbol('one weekly or daily cron schedule');
const READ = { contents: 'read' };

/**
 * Every workflow file that may exist, the triggers it may have (with their
 * exact filters), and the permission scopes each job may hold. `*` is the
 * list for any job not named. A scope or level not listed is a finding.
 * @type {Record<string, { on: Record<string, unknown>, permissions: Record<string, Record<string, string>> }>}
 */
export const WORKFLOWS = {
  'ci.yml': { on: { pull_request: null, push: PUSH_MAIN }, permissions: { '*': READ } },
  'codeql.yml': {
    on: { pull_request: null, push: PUSH_MAIN, schedule: CRON },
    permissions: { analyze: { contents: 'read', 'security-events': 'write' } },
  },
  'dependency-review.yml': { on: { pull_request: null }, permissions: { review: READ } },
  'release.yml': {
    on: { push: { tags: ['v*'] } },
    permissions: { build: READ, rebuild: READ, publish: { 'id-token': 'write' } },
  },
  'scorecard.yml': {
    on: { push: PUSH_MAIN, schedule: CRON },
    permissions: {
      analyze: { contents: 'read', actions: 'read', checks: 'read', issues: 'read', 'pull-requests': 'read' },
      upload: { contents: 'read', 'security-events': 'write' },
    },
  },
  'workflow-lint.yml': { on: { pull_request: null, push: PUSH_MAIN }, permissions: { '*': READ } },
};

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const RELATIVE_FILE = /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*(?:\.[a-z0-9]+)?$/;
const ARTIFACT_PATH = Symbol('a literal path inside the workspace');
const NODE_VERSION = Symbol('a release line of the test matrix');

/**
 * Every action that may be used, and every input each may be given. The
 * repository's Actions settings allow GitHub-owned actions and
 * `ossf/scorecard-action` (docs/repo-settings.md); this list is narrower. An
 * action that caches on its own (actions/setup-go, say) or an input that
 * turns a cache on (`cache`, `dependency-caching`) is simply not here.
 * `required` inputs must be present with exactly that value; `mandatory`
 * inputs must be present.
 * @type {Record<string, { inputs: Record<string, readonly string[] | RegExp | symbol>, required?: Record<string, string>, mandatory?: string[] }>}
 */
export const ACTIONS = {
  'actions/checkout': {
    // No `ref` and no `repository`: a job checks out the commit that triggered it and nothing else.
    inputs: { 'persist-credentials': ['false'], 'fetch-depth': ['0', '1', '2'] },
    required: { 'persist-credentials': 'false' },
  },
  'actions/setup-node': {
    // No `cache`, no `registry-url` (it writes an .npmrc that expects a token).
    inputs: { 'node-version': NODE_VERSION, 'package-manager-cache': ['false'] },
    required: { 'package-manager-cache': 'false' },
  },
  'actions/upload-artifact': {
    // No `include-hidden-files`, no `overwrite`.
    inputs: { name: NAME, path: ARTIFACT_PATH, 'if-no-files-found': ['error'], 'retention-days': /^[1-9][0-9]?$/ },
    mandatory: ['name', 'path'],
  },
  'actions/download-artifact': {
    // No `run-id`, `repository`, `github-token`, `pattern` or `artifact-ids`: only an artifact of this same run, by name.
    inputs: { name: NAME, path: RELATIVE_FILE },
    mandatory: ['name', 'path'],
  },
  'actions/dependency-review-action': {
    inputs: { 'fail-on-severity': ['low', 'moderate', 'high', 'critical'], 'comment-summary-in-pr': ['never'] },
  },
  'github/codeql-action/init': {
    // No `config`, no `packs`, no `registries`, no `tools`. Both of its caches are switched off by name: one is on by default.
    inputs: { languages: /^\$\{\{ matrix\.language \}\}$/, 'build-mode': ['none'], queries: ['security-extended'], 'trap-caching': ['false'], 'dependency-caching': ['false'] },
    required: { 'trap-caching': 'false', 'dependency-caching': 'false' },
  },
  'github/codeql-action/analyze': { inputs: { category: /^\/language:\$\{\{ matrix\.language \}\}$/ } },
  'github/codeql-action/upload-sarif': { inputs: { sarif_file: RELATIVE_FILE, category: NAME } },
  'ossf/scorecard-action': {
    // `publish_results: true` would need `id-token: write`.
    inputs: { results_file: RELATIVE_FILE, results_format: ['sarif'], publish_results: ['false'] },
    required: { publish_results: 'false' },
  },
};

/**
 * The commits an action may be pinned to: for each action repository, each
 * version in use and the commit its tag names in that repository. A `uses:`
 * must give exactly one of these pairs. Forty hex digits alone prove nothing:
 * GitHub serves a commit of any fork under the parent repository's name, so
 * `actions/checkout@<a commit someone pushed to a fork>` runs the fork's code.
 * Each pair here was read from the action's own repository with
 * `git ls-remote https://github.com/<repository> 'refs/tags/<version>*'`; the
 * output is recorded in docs/repo-settings.md. To move an action (Dependabot
 * proposes it), run that command for the new version, add the pair here, and
 * remove the old one when nothing uses it.
 * @type {Record<string, Record<string, string>>}
 */
export const ACTION_COMMITS = {
  'actions/checkout': { 'v7.0.1': '3d3c42e5aac5ba805825da76410c181273ba90b1' },
  'actions/setup-node': { 'v7.2.0': '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce' },
  'actions/upload-artifact': { 'v7.0.2': 'cf430e030ddbb5b0abf93d22962f4752f3646cd9' },
  'actions/download-artifact': { 'v8.0.2': '9000827ccba6bdab643e8b6fd33ac0654aef8333' },
  'actions/dependency-review-action': { 'v5.0.1': 'bbc44d14a204704ccc493733616cd1e93a0321ec' },
  'github/codeql-action': { 'v4.39.7': '536ab0cf61cdc964bbc218ac93b5274e7c297b2c' },
  'ossf/scorecard-action': { 'v2.6.0': '23f22cd43608bae7a1f1fa2603d7314dee9538a5' },
};

/**
 * Environment variable names a workflow may set, exactly, plus anything that
 * starts with `DOGWOOD_`. Nothing a shell, Node, npm, git or the runner reads
 * is here: no SHELLOPTS, BASH_ENV, PS4, NODE_OPTIONS, NPM_CONFIG_*, PATH,
 * ACTIONS_STEP_DEBUG or RUNNER_DEBUG, and no npm token name.
 */
export const ENV_NAMES = new Set([
  'GIT_LFS_SKIP_SMUDGE', // the reference fetch never downloads LFS objects
  'GH_TOKEN', // only for `${{ github.token }}`, only in a step of a job whose scripts are pinned
  'RESULTS',
  'ZIZMOR_VERSION', 'ZIZMOR_SHA256', 'ACTIONLINT_VERSION', 'ACTIONLINT_SHA256',
  'EXPECTED_NODE', 'EXPECTED_NPM', 'NODE_ARCHIVE_SHA256',
  'BUILD_SHA256', 'REBUILD_SHA256',
]);
const ENV_PREFIX = /^DOGWOOD_[A-Z0-9_]+$/;
/** The variables that may carry `${{ github.token }}`. */
const TOKEN_ENV = new Set(['GH_TOKEN']);

/**
 * Jobs outside release.yml that hold something worth stealing, or that guard
 * the rest: a step is handed `${{ github.token }}`, the job holds a write
 * scope, or it is one of GUARD_JOBS. Each must equal this digest of its whole
 * definition (jobDigest below): its keys, its permissions, every step in
 * order, each action and its inputs, each environment variable and its value,
 * and the SHA-256 of each script, together with the workflow-level `env`. Only
 * names and the commit an action is pinned to are left out: Dependabot moves
 * those commits, and ACTION_COMMITS says which commits are allowed.
 * `--job-digests` prints the current values. Change one only after reading
 * what the job does with what it holds.
 * @type {Record<string, string>}
 */
export const PINNED_JOBS = {
  // security-events: write, to upload code scanning results. Actions only, no script.
  'codeql.yml#analyze': 'a496e037055a949f3bfdb6a713f6580a61562608f2ac9bb55bc763898baf0936',
  // security-events: write, to upload the Scorecard results. Actions only, no script.
  'scorecard.yml#upload': 'fd8d20d59074c73a8532b4a4e089b331fdd953cbb04d6a8508a9ff8144cdf4b2',
  // Runs this checker. A guard job.
  'workflow-lint.yml#invariants': 'd7fcf2e34338c5cd2cbbc4ee9494bd2af797d7406a9ffd5644e129f292c68f17',
  // The read-only workflow token goes to zizmor, a binary this job downloads and verifies by SHA-256. Also a guard job.
  'workflow-lint.yml#zizmor': 'da4fd199e1c2f9f6d7b283139b81eb51b1c8edfe6fdee699933cfe9584b9150e',
  // A guard job: how actionlint is run decides what it can be told to overlook.
  'workflow-lint.yml#actionlint': 'e34e6558acf89ff2e7b05731eaf606fae8f0a9559cc091cdf522ef15071d8023',
};

/**
 * Jobs that hold no token worth stealing but decide what the other checks can
 * see: the three lint jobs. How each tool is invoked (its flags, and that it
 * is told to read no configuration from the tree) is part of the digest, so a
 * pull request cannot quietly run a linter with a rule switched off.
 */
export const GUARD_JOBS = new Set(['workflow-lint.yml#invariants', 'workflow-lint.yml#zizmor', 'workflow-lint.yml#actionlint']);

// --- The repository around the workflows -----------------------------------

/**
 * Every file that may exist under `.github/`, by exact path. Anything else
 * there is a finding: a linter's configuration, a local action, a CodeQL
 * configuration, an issue template that nobody reviewed.
 */
export const GITHUB_FILES = ['.github/CODEOWNERS', '.github/dependabot.yml', ...Object.keys(WORKFLOWS).map((name) => `.github/workflows/${name}`)];

/**
 * File names that configure a tool which checks this repository from inside a
 * pull request, wherever in the tree they are: zizmor, actionlint, shellcheck
 * (which actionlint runs), and CodeQL. A pull request that adds one decides
 * what its own checks report.
 */
export const LINTER_CONFIGS = new Set([
  'zizmor.yml', 'zizmor.yaml', '.zizmor.yml', '.zizmor.yaml',
  'actionlint.yml', 'actionlint.yaml', '.actionlint.yml', '.actionlint.yaml',
  '.shellcheckrc', 'shellcheckrc',
  'codeql-config.yml', 'codeql-config.yaml', 'lgtm.yml', '.lgtm.yml',
]);

/**
 * The one `.gitattributes`, at the root, and its only rule. GitHub runs the
 * workflow that is in the commit; the checker reads the file that a checkout
 * wrote. Attributes (`ident`, `eol`, `working-tree-encoding`, a filter) are
 * what can make the two differ, so they are fixed here.
 */
export const GIT_ATTRIBUTES = ['* text=auto eol=lf'];

/**
 * `.github/dependabot.yml`, exactly: two ecosystems, the root directory, a
 * weekly schedule, a cooldown, one group each. No `registries`, no
 * `insecure-external-code-execution`, no `vendor`, no other directory or
 * target branch. To change the file, change this in the same diff.
 */
export const DEPENDABOT = {
  version: '2',
  updates: [
    {
      'package-ecosystem': 'github-actions',
      directory: '/',
      schedule: { interval: 'weekly', day: 'monday' },
      cooldown: { 'default-days': '7' },
      groups: { actions: { patterns: ['*'] } },
      'commit-message': { prefix: 'ci' },
      'open-pull-requests-limit': '5',
    },
    {
      'package-ecosystem': 'npm',
      directory: '/',
      schedule: { interval: 'weekly', day: 'monday' },
      cooldown: { 'default-days': '7', 'semver-major-days': '30' },
      'versioning-strategy': 'increase',
      groups: { 'dev-dependencies': { 'dependency-type': 'development' } },
      ignore: [
        { 'dependency-name': 'typescript', 'update-types': ['version-update:semver-major'] },
        { 'dependency-name': '@types/node', 'update-types': ['version-update:semver-major'] },
      ],
      'commit-message': { prefix: 'build' },
      'open-pull-requests-limit': '5',
    },
  ],
};

/**
 * Comments that tell a tool to overlook something, as [pattern, what it is].
 * The first three are looked for under `.github/` and `scripts/`, the last in
 * source and tests as well. Each needs a comment marker before it, so a job
 * named after a tool, or prose about one, is not a finding.
 * @type {[RegExp, string][]}
 */
const SUPPRESSIONS = [
  [/#.*\bzizmor\s*:/i, 'a comment addressed to zizmor (its ignore syntax)'],
  [/#.*\bactionlint\s*:/i, 'a comment addressed to actionlint'],
  [/#.*\bshellcheck\s+[a-z-]+=/i, 'a shellcheck directive (disable=, source=, shell=, ...)'],
];
/** @type {[RegExp, string][]} */
const CODE_SUPPRESSIONS = [
  [/(?:\/\/|\/\*|#|<!--)\s*(?:lgtm\b|codeql\s*\[)/i, 'a CodeQL alert suppression comment'],
];

/**
 * The release path: the files that decide what the one job with `id-token:
 * write` runs. `.github/CODEOWNERS` must give each of them to OWNER and to
 * nobody else, and the ruleset on `main` requires a code owner's review. That
 * binds a pull request by another author (Dependabot, and an agent account
 * when there is one). It does not bind a pull request authored by the owner's
 * account: GitHub asks no review of a pull request whose author is the code
 * owner (measured on pull request #18, 2027-01-01). So for those the notice
 * below is a request to the owner to read the diff, and nothing holds the
 * merge back.
 *
 * Why these three are all of it: the `publish` job checks nothing out, uses
 * one action pinned to a commit, and otherwise runs scripts written in
 * release.yml itself (the `publish-job` rule below keeps it so), so no other
 * file of the repository can change what it executes. release-shape.json is
 * the reviewed copy of release.yml that the checker compares against, and
 * CODEOWNERS is the list itself.
 */
export const OWNED_PATHS = ['.github/workflows/release.yml', '.github/CODEOWNERS', 'scripts/release-shape.json'];
export const OWNER = '@Shelnutt2';
export const OWNED_NOTICE = 'release path changed: the owner reads this diff himself before it merges; nothing on GitHub holds it back';

/**
 * Files that are not owned (see .github/CODEOWNERS for why the owned set is
 * narrow) and decide what the checks accept. A pull request that changes one
 * is checked by its own copy of it.
 */
export const GUARD_PATHS = ['scripts/check-workflows.mjs', '.github/workflows/workflow-lint.yml'];
export const GUARD_NOTICE = 'the checks themselves changed: green checks say nothing about these files';

/**
 * In the `publish` job nothing of the repository runs. These are the ways its
 * content could arrive there or be named there; each is refused in that job's
 * scripts (rule `publish-job`). A lint over the text, like the env-dump lint:
 * the exact pin is release-shape.json, and the control is the owner's review
 * of release.yml.
 */
export const REPOSITORY_ROOTS = ['.github', '.git', 'scripts', 'src', 'test', 'docs', 'dist', 'bench', 'node_modules'];
const PUBLISH_URLS = ['https://registry.npmjs.org/', 'https://github.com/${GITHUB_REPOSITORY}.git'];
const PUBLISH_NEVER = new Set(['npx', 'corepack', 'pnpm', 'yarn', 'bun', 'gh', 'wget', 'unzip', 'source', 'pip', 'python', 'python3', 'make', 'sh', 'bash', 'dash', 'zsh', 'ksh']);

/** Expression contexts and functions, in the lower-case spelling that must be used. */
const CONTEXTS = new Set(['github', 'matrix', 'needs', 'steps', 'runner']);
/**
 * The properties of `github` an expression may read, exactly. None of them is
 * text an outsider writes: no title, body, branch name, label or commit
 * message reaches a job, so none can reach a shell unquoted.
 */
const GITHUB_PROPERTIES = new Set(['github.event_name', 'github.event.pull_request.number', 'github.ref', 'github.token']);
const RUNNER_PROPERTIES = new Set(['runner.temp', 'runner.os', 'runner.arch']);
const FUNCTIONS = new Set(['always', 'failure', 'success', 'cancelled', 'join', 'format', 'contains', 'startsWith', 'endsWith', 'fromJSON']);
const LITERALS = new Set(['true', 'false', 'null']);

const TOP_KEYS = new Set(['name', 'on', 'permissions', 'concurrency', 'env', 'jobs']);
const JOB_KEYS = new Set(['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'environment', 'permissions', 'strategy', 'outputs', 'env', 'steps']);
const STEP_KEYS = new Set(['name', 'id', 'if', 'uses', 'with', 'env', 'run']);
const ID = /^[a-z][a-z0-9_-]*$/;
const PERMISSION_LEVELS = new Set(['read', 'write', 'none']);

const RELEASE_SHAPE_FILE = join(dirname(fileURLToPath(import.meta.url)), 'release-shape.json');

// ---------------------------------------------------------------------------
// A strict YAML subset
// ---------------------------------------------------------------------------

/**
 * @typedef {{ type: 'scalar', line: number, value: string | null, style: 'plain' | 'single' | 'double' | 'block' | 'null', comment: string }} Scalar
 * @typedef {{ type: 'map', line: number, entries: { key: string, line: number, value: Node }[] }} MapNode
 * @typedef {{ type: 'seq', line: number, items: Node[] }} Seq
 * @typedef {Scalar | MapNode | Seq} Node
 */

export class YamlSubsetError extends Error {
  /** @param {number} line @param {string} message */
  constructor(line, message) {
    super(message);
    this.line = line;
  }
}

/**
 * Lines that hold anything but printable ASCII. YAML parsers disagree about
 * which other characters end a line (U+0085, U+2028, U+2029) or count as white
 * space (U+00A0, tab), so a workflow may not contain any of them.
 * @param {string} text @returns {{ line: number, code: number }[]}
 */
export function strangeCharacters(text) {
  /** @type {{ line: number, code: number }[]} */
  const found = [];
  text.split('\n').forEach((line, index) => {
    const m = /[^\x20-\x7e]/u.exec(line);
    if (m) found.push({ line: index + 1, code: /** @type {number} */ (m[0].codePointAt(0)) });
  });
  return found;
}
/** @param {number} code */
const codePoint = (code) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

const KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?: +(.*))?$/;

/** @param {string} text @returns {Node} */
export function parseYaml(text) {
  const strange = strangeCharacters(text)[0];
  if (strange) throw new YamlSubsetError(strange.line, `character ${codePoint(strange.code)} is not allowed; only printable ASCII and LF line endings are`);
  const lines = text.split('\n');
  let i = 0;

  /** @param {number} n @param {string} message @returns {never} */
  const bad = (n, message) => { throw new YamlSubsetError(n + 1, message); };
  /** @param {string} line */
  const indentOf = (line) => line.length - line.trimStart().length;

  /** Next significant line without consuming it. */
  const peek = () => {
    while (i < lines.length) {
      const raw = /** @type {string} */ (lines[i]);
      const content = raw.trim();
      if (content === '' || content.startsWith('#')) { i++; continue; }
      if (content === '---' || content === '...' || content.startsWith('%')) bad(i, 'document markers and directives are not supported');
      return { n: i, indent: indentOf(raw), content };
    }
    return null;
  };

  /** Splits a trailing ` # comment` off text that follows a closed scalar or flow collection. */
  const trailer = (/** @type {string} */ rest, /** @type {number} */ n) => {
    const t = rest.trim();
    if (t === '') return '';
    if (!t.startsWith('#') || !rest.startsWith(' ')) bad(n, `unexpected text after value: ${t}`);
    return t.slice(1).trim();
  };

  /** @param {string} s @param {number} n @param {boolean} inFlow @returns {{ node: Scalar, rest: string }} */
  const scalar = (s, n, inFlow) => {
    const first = s[0];
    if (first === "'") {
      let value = '';
      for (let p = 1; p < s.length; p++) {
        if (s[p] !== "'") { value += s[p]; continue; }
        if (s[p + 1] === "'") { value += "'"; p++; continue; }
        return { node: { type: 'scalar', line: n + 1, value, style: 'single', comment: '' }, rest: s.slice(p + 1) };
      }
      bad(n, 'unterminated single-quoted string (multi-line strings are not supported)');
    }
    if (first === '"') {
      let value = '';
      for (let p = 1; p < s.length; p++) {
        const c = s[p];
        if (c === '\\') {
          const e = s[++p];
          if (e === 'n') value += '\n';
          else if (e === '"' || e === '\\' || e === '/') value += e;
          else bad(n, `unsupported escape \\${e ?? ''} in double-quoted string`);
          continue;
        }
        if (c === '"') return { node: { type: 'scalar', line: n + 1, value, style: 'double', comment: '' }, rest: s.slice(p + 1) };
        value += c;
      }
      bad(n, 'unterminated double-quoted string (multi-line strings are not supported)');
    }
    if (first !== undefined && '&*!%@`|>{}[],#?'.includes(first)) bad(n, `unsupported YAML construct starting with ${first}`);
    if (first === '-' && (s.length === 1 || s[1] === ' ')) bad(n, 'nested inline sequences are not supported');
    // Plain scalar: ends at ` #`, or at `,` / `]` inside a flow sequence.
    let end = s.length;
    const hash = s.indexOf(' #');
    if (hash !== -1) end = hash;
    if (inFlow) {
      const stop = s.slice(0, end).search(/[,\]]/);
      if (stop !== -1) end = stop;
      // Flow indicators cannot be part of a plain scalar inside a flow sequence; quote the value instead.
      if (/[{}[]/.test(s.slice(0, end))) bad(n, 'a plain scalar inside [ ] may not contain { } or [; quote it');
    }
    const value = s.slice(0, end).trim();
    if (value === '') bad(n, 'empty plain scalar');
    if (value.includes(': ') || value.endsWith(':')) bad(n, `ambiguous plain scalar ${JSON.stringify(value)}; quote it`);
    return { node: { type: 'scalar', line: n + 1, value, style: 'plain', comment: '' }, rest: s.slice(end) };
  };

  /** A value written on one line after `key: ` or `- `. @param {string} s @param {number} n @returns {Node} */
  const inline = (s, n) => {
    if (s.startsWith('{')) {
      const m = /^\{ *\}(.*)$/.exec(s);
      if (!m) bad(n, 'flow mappings other than {} are not supported; use block style');
      trailer(/** @type {RegExpExecArray} */ (m)[1] ?? '', n);
      return { type: 'map', line: n + 1, entries: [] };
    }
    if (s.startsWith('[')) {
      /** @type {Node[]} */
      const items = [];
      let rest = s.slice(1).trimStart();
      if (rest.startsWith(']')) { trailer(rest.slice(1), n); return { type: 'seq', line: n + 1, items }; }
      for (;;) {
        const parsed = scalar(rest, n, true);
        items.push(parsed.node);
        rest = parsed.rest.trimStart();
        if (rest.startsWith(',')) { rest = rest.slice(1).trimStart(); continue; }
        if (rest.startsWith(']')) { trailer(rest.slice(1), n); return { type: 'seq', line: n + 1, items }; }
        bad(n, 'unterminated flow sequence (multi-line flow sequences are not supported)');
      }
    }
    const parsed = scalar(s, n, false);
    parsed.node.comment = trailer(parsed.rest, n);
    return parsed.node;
  };

  /** A literal block scalar whose header is on line n. @param {number} n @param {number} parentIndent @returns {Scalar} */
  const block = (n, parentIndent) => {
    /** @type {string[]} */
    const body = [];
    let contentIndent = -1;
    while (i < lines.length) {
      const raw = /** @type {string} */ (lines[i]);
      if (raw.trim() === '') { body.push(''); i++; continue; }
      const indent = indentOf(raw);
      if (indent <= parentIndent) break;
      if (contentIndent === -1) contentIndent = indent;
      if (indent < contentIndent) bad(i, 'block scalar line is indented less than its first line');
      body.push(raw.slice(contentIndent));
      i++;
    }
    while (body.length > 0 && body[body.length - 1] === '') body.pop();
    return { type: 'scalar', line: n + 1, value: body.join('\n'), style: 'block', comment: '' };
  };

  /** The value after `key:` or `-`. @param {string} rest @param {number} n @param {number} parentIndent @param {boolean} inMap @returns {Node} */
  const value = (rest, n, parentIndent, inMap) => {
    if (rest === '' || rest.startsWith('#')) {
      const next = peek();
      if (next && next.indent > parentIndent) return node(next.indent);
      // `key:` followed by `- item` at the same indentation is a sequence.
      if (next && inMap && next.indent === parentIndent && /^-( |$)/.test(next.content)) return seq(parentIndent);
      return { type: 'scalar', line: n + 1, value: null, style: 'null', comment: '' };
    }
    if (rest.startsWith('>')) bad(n, 'folded block scalars (>) are not supported: they join lines, which changes what a script means; use |');
    if (rest.startsWith('|')) {
      if (!/^\|[+-]?(?: +#.*)?$/.test(rest)) bad(n, `unsupported block scalar header ${JSON.stringify(rest)}`);
      return block(n, parentIndent);
    }
    const parsed = inline(rest, n);
    const next = peek();
    if (next && next.indent > parentIndent) bad(next.n, 'unexpected indentation (multi-line plain scalars are not supported)');
    return parsed;
  };

  /** @param {number} indent @returns {MapNode} */
  const map = (indent) => {
    /** @type {MapNode} */
    const result = { type: 'map', line: (peek()?.n ?? 0) + 1, entries: [] };
    for (;;) {
      const line = peek();
      if (!line || line.indent < indent) return result;
      if (line.indent > indent) bad(line.n, 'unexpected indentation');
      const m = KEY.exec(line.content);
      if (!m) bad(line.n, `expected "key: value" with a plain key, found ${JSON.stringify(line.content)}`);
      const [, key, rest] = /** @type {RegExpExecArray} */ (m);
      // GitHub compares many keys without regard to case, so two keys that differ only in case are one key twice.
      if (result.entries.some((entry) => entry.key.toLowerCase() === /** @type {string} */ (key).toLowerCase())) bad(line.n, `duplicate key ${key}`);
      i = line.n + 1;
      result.entries.push({ key: /** @type {string} */ (key), line: line.n + 1, value: value((rest ?? '').trim(), line.n, indent, true) });
    }
  };

  /** @param {number} indent @returns {Seq} */
  const seq = (indent) => {
    /** @type {Seq} */
    const result = { type: 'seq', line: (peek()?.n ?? 0) + 1, items: [] };
    for (;;) {
      const line = peek();
      if (!line || line.indent < indent) return result;
      if (line.indent > indent) bad(line.n, 'unexpected indentation');
      if (!/^-( |$)/.test(line.content)) return result;
      const rest = line.content.slice(1).trim();
      if (KEY.test(rest)) {
        // `- key: value` starts a mapping whose keys align with `key`. Blank out the dash and parse it as one.
        const raw = /** @type {string} */ (lines[line.n]);
        const dash = raw.indexOf('-');
        lines[line.n] = `${raw.slice(0, dash)} ${raw.slice(dash + 1)}`;
        result.items.push(map(indentOf(/** @type {string} */ (lines[line.n]))));
        continue;
      }
      i = line.n + 1;
      result.items.push(value(rest, line.n, indent, false));
    }
  };

  /** @param {number} indent @returns {Node} */
  const node = (indent) => (/^-( |$)/.test(peek()?.content ?? '') ? seq(indent) : map(indent));

  const first = peek();
  if (!first) throw new YamlSubsetError(1, 'empty document');
  if (first.indent !== 0) bad(first.n, 'the document must start at column 0');
  const root = node(0);
  const leftover = peek();
  if (leftover) bad(leftover.n, 'unexpected content');
  return root;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** @typedef {{ file: string, line: number, rule: string, message: string }} Finding */

/** @param {Node | undefined} n @param {string} key @returns {Node | undefined} */
const get = (n, key) => (n?.type === 'map' ? n.entries.find((entry) => entry.key === key)?.value : undefined);
/** @param {Node | undefined} n @returns {string | undefined} */
const str = (n) => (n?.type === 'scalar' && n.value !== null ? n.value : undefined);
/** @param {string} text */
export const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Visits every node with the path of keys and indexes leading to it.
 * @param {Node} n @param {(string | number)[]} path
 * @param {(node: Node, path: (string | number)[], entry?: { key: string, line: number }) => void} visit
 * @param {{ key: string, line: number }} [entry]
 */
function walk(n, path, visit, entry) {
  visit(n, path, entry);
  if (n.type === 'map') for (const child of n.entries) walk(child.value, [...path, child.key], visit, child);
  else if (n.type === 'seq') n.items.forEach((item, index) => walk(item, [...path, index], visit));
}

/**
 * Compares a parsed value with a policy value: null (no value), a string, an
 * array of strings, or an object of those.
 * @param {Node | undefined} n @param {unknown} expected @returns {boolean}
 */
function matches(n, expected) {
  if (expected === null) return n?.type === 'scalar' && n.value === null;
  if (typeof expected === 'string') return str(n) === expected;
  if (Array.isArray(expected)) return n?.type === 'seq' && n.items.length === expected.length && n.items.every((item, index) => matches(item, expected[index]));
  if (expected && typeof expected === 'object') {
    const keys = Object.keys(expected);
    return n?.type === 'map' && n.entries.length === keys.length
      && n.entries.every((entry) => keys.includes(entry.key) && matches(entry.value, /** @type {Record<string, unknown>} */ (expected)[entry.key]));
  }
  return false;
}

/**
 * What is wrong with one expression (the text between `${{` and `}}`, or a
 * whole `if:`). Also reports whether it reads `github.token`.
 * @param {string} source @returns {{ problems: string[], token: boolean }}
 */
export function inspectExpression(source) {
  /** @type {string[]} */
  const problems = [];
  let token = false;
  const s = source.replace(/'(?:[^']|'')*'/g, "''");
  if (s.replace(/''/g, '').includes("'")) problems.push('an unterminated string');
  if (/[^\x20-\x7e]/.test(s)) problems.push('a character outside printable ASCII');
  for (const m of s.matchAll(/[A-Za-z_][A-Za-z0-9_-]*/g)) {
    const word = m[0];
    const before = s.slice(0, m.index).trimEnd();
    if (before.endsWith('.')) continue; // a property of something already checked
    if (/[0-9]$/.test(s.slice(0, m.index))) { problems.push(`${word}: write numbers in plain decimal`); continue; }
    const after = s.slice(m.index + word.length);
    if (after.trimStart().startsWith('(')) {
      if (!FUNCTIONS.has(word)) problems.push(`the function ${word}() (allowed: ${[...FUNCTIONS].join(', ')})`);
      continue;
    }
    if (LITERALS.has(word)) continue;
    if (!CONTEXTS.has(word)) {
      problems.push(`the context \`${word}\` (allowed, in lower case: ${[...CONTEXTS].join(', ')})`);
      continue;
    }
    const chain = /** @type {RegExpExecArray} */ (/^(?: *\. *(?:[A-Za-z_][A-Za-z0-9_-]*|\*))*/.exec(after))[0];
    const reference = (word + chain).replace(/ /g, '');
    if (chain === '') problems.push(`the whole \`${word}\` context; name one property of it`);
    if (after.slice(chain.length).trimStart().startsWith('[')) problems.push(`\`${reference}[…]\`; write properties as dotted names`);
    if (word === 'github') {
      if (!/^github(?:\.[a-z_][a-z0-9_]*)+$/.test(reference)) problems.push(`\`${reference}\`; github properties are lower-case dotted names, with no \`*\``);
      else if (!GITHUB_PROPERTIES.has(reference)) problems.push(`\`${reference}\` (allowed: ${[...GITHUB_PROPERTIES].join(', ')}; GITHUB_PROPERTIES in scripts/check-workflows.mjs). Text an outsider controls, such as a title or a branch name, is not passed to jobs at all`);
      if (reference === 'github.token') token = true;
    }
    if (word === 'runner' && chain !== '' && !RUNNER_PROPERTIES.has(reference)) problems.push(`\`${reference}\` (allowed: ${[...RUNNER_PROPERTIES].join(', ')})`);
  }
  return { problems, token };
}

/**
 * The `${{ }}` expressions in a scalar. `unclosed` is set when a `${{` has no `}}`.
 * @param {string} value @returns {{ expressions: string[], unclosed: boolean }}
 */
function expressionsIn(value) {
  /** @type {string[]} */
  const expressions = [];
  let at = 0;
  for (;;) {
    const open = value.indexOf('${{', at);
    if (open === -1) return { expressions, unclosed: false };
    const close = value.indexOf('}}', open + 3);
    if (close === -1) return { expressions, unclosed: true };
    expressions.push(value.slice(open + 3, close));
    at = close + 2;
  }
}

/** Where a `${{ }}` may appear. @param {(string | number)[]} path */
function expressionAllowedAt(path) {
  const [a, , c, d, e] = path;
  if (a === 'concurrency' && path.length === 2) return true;
  if (a === 'env' && path.length === 2) return true;
  if (a !== 'jobs') return false;
  if (path.length === 3) return c === 'name' || c === 'if';
  if (path.length === 4) return c === 'outputs' || c === 'env';
  if (c !== 'steps' || typeof d !== 'number') return false;
  if (path.length === 5) return e === 'name' || e === 'if';
  return path.length === 6 && (e === 'env' || e === 'with');
}

/**
 * An artifact path must be literal and inside the workspace: named
 * directories, then a file name. `*` may stand in for part of the file name
 * only, inside a named directory, in front of a literal extension. No hidden
 * files, no `..`, no other glob characters, no variables.
 * @param {string} p @returns {string | undefined}
 */
export function artifactPathProblem(p) {
  const parts = p.split('/');
  const last = /** @type {string} */ (parts.pop());
  if (/npmrc|netrc/i.test(p)) return 'could upload credentials';
  for (const part of parts) if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part)) return 'must be a literal path inside the workspace: plain directory names, none hidden';
  if (last.includes('*')) {
    if (parts.length === 0) return 'may use `*` only inside a named directory, never at the top of the workspace';
    if (!/^[A-Za-z0-9_-]*(?:\*[A-Za-z0-9_-]*)?(?:\.[A-Za-z0-9]+)+$/.test(last)) return 'may use one `*` for part of a file name, in front of a literal extension';
    return undefined;
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(last)) return 'must be a literal path inside the workspace (no globs other than one `*` in a file name, no variables, no hidden files)';
  return undefined;
}

// --- The env-dump lint -----------------------------------------------------

const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const DECLARERS = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);
const COMMAND_PREFIXES = new Set(['do', 'then', 'else', 'if', 'while', 'until', 'command', 'builtin', 'exec', 'time', 'sudo']);
const TRACE_WORDS = /\b(?:xtrace|SHELLOPTS|BASHOPTS|BASH_XTRACEFD|BASH_ENV|PS4)\b/;
const DUMP_PATTERNS = [
  /\bprintenv\b/,
  /\/proc\//,
  /\bcompgen\b/,
  /\bprocess\s*\.\s*env\b(?!\s*(?:\.\s*[A-Za-z_]|\[\s*['"]))/, // process.env as a whole, not process.env.NAME
  /\bos\s*\.\s*environ\b(?!\s*(?:\[\s*['"]|\.\s*get\s*\())/,
  /\b(?:ENV\.to_h|getenv\s*\(\s*\)|\$ENV\b|%ENV\b)/,
];

/**
 * Common spellings of "trace the shell" and "print the environment" in a
 * script. A lint: it reads the text as words and does not understand shell
 * quoting, so it errs toward reporting (a comment that says `set -x` is
 * reported too) and it cannot see what a program does once it runs.
 * @param {string} script @returns {string | undefined}
 */
export function dumpProblem(script) {
  const text = script.replace(/\\\n/g, ' ');
  if (/^#!.*\s-[A-Za-z]*x/m.test(text)) return 'a tracing shebang';
  if (TRACE_WORDS.test(text)) return 'shell tracing or a variable that turns it on (xtrace, SHELLOPTS, BASH_ENV, BASH_XTRACEFD, PS4)';
  for (const re of DUMP_PATTERNS) if (re.test(text)) return 'a way to print the whole environment (printenv, /proc, compgen, process.env, os.environ)';
  // Commands: words between separators. Quotes are dropped, so a quoted command is read as a command.
  for (const command of text.split(/[\n;|&{}`]/)) {
    const raw = command.replace(/["']/g, ' ').trim().split(/ +/).filter((word) => word !== '');
    const words = raw.map((word) => word.replace(/^[$<(!]+/, '').replace(/\)+$/, ''));
    for (let index = 0; index < words.length; index++) {
      const word = /** @type {string} */ (words[index]);
      const base = word.replace(/^.*\//, '');
      // The words after this one, up to the end of a `$( )` that closes.
      const close = raw.findIndex((other, at) => at >= index && other.endsWith(')'));
      const rest = words.slice(index + 1, close === -1 ? undefined : close + 1).filter((other) => other !== '');
      const starts = index === 0 || /^[$<(]/.test(raw[index] ?? '') || COMMAND_PREFIXES.has(words[index - 1] ?? '');
      if (base === 'eval') return '`eval`, which hides what runs';
      if (base === 'env' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] ?? '')) return '`env` without a `NAME=value command` after it';
      if (base === 'set' || base === 'shopt' || SHELLS.has(base)) {
        for (const option of rest) {
          if (!/^[-+]/.test(option) && !/^[a-z]+$/.test(option)) break;
          if (/^-[A-Za-z]*x[A-Za-z]*$/.test(option)) return `\`${base} ${option}\` (tracing)`;
        }
        if (base === 'set' && starts && rest.length === 0) return 'a bare `set`, which prints every variable';
      }
      if (DECLARERS.has(base) && starts && rest.every((option) => /^-/.test(option))) return `\`${[base, ...rest].join(' ')}\`, which prints variables`;
    }
  }
  return undefined;
}

/**
 * What a script of the `publish` job does that could bring repository content
 * into the job or run it. A lint, like the one above: it reads words.
 * @param {string} script @returns {string[]}
 */
export function publishScriptProblems(script) {
  /** @type {string[]} */
  const problems = [];
  // Whole-line comments are dropped: what a comment names does not run.
  const text = script.replace(/\\\n/g, ' ').split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  if (/\bGITHUB_WORKSPACE\b|\bgithub\s*\.\s*workspace\b/i.test(text)) problems.push('it names the workspace (GITHUB_WORKSPACE)');
  for (const m of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`)]*/gi)) {
    if (!PUBLISH_URLS.some((allowed) => m[0] === allowed || (allowed.endsWith('/') && m[0].startsWith(allowed)))) problems.push(`it names ${m[0]}; the only addresses are ${PUBLISH_URLS.join(' and ')}`);
  }
  for (const m of text.matchAll(/[A-Za-z0-9_.@~\/-]+/g)) {
    const token = m[0].replace(/^(?:\.\/)+/, '');
    const first = token.split('/')[0] ?? '';
    if (token.includes('/') && REPOSITORY_ROOTS.includes(first)) problems.push(`it names ${m[0]}, a path in the repository`);
    if (/^\.\.(?:\/|$)/.test(token)) problems.push(`it names ${m[0]}, a path outside the job's own directory`);
  }
  // Commands: the first word of each part between separators, as in the env-dump lint.
  for (const command of text.split(/[\n;|&{}`]/)) {
    const raw = command.replace(/["']/g, ' ').trim().split(/ +/).filter((word) => word !== '');
    const words = raw.map((word) => word.replace(/^[$<(!]+/, '').replace(/[),]+$/, ''));
    for (let index = 0; index < words.length; index++) {
      const starts = index === 0 || /^[$<(]/.test(raw[index] ?? '') || COMMAND_PREFIXES.has(words[index - 1] ?? '') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index - 1] ?? '');
      if (!starts) continue;
      const base = /** @type {string} */ (words[index]).replace(/^.*\//, '');
      const rest = raw.slice(index + 1).map((word) => word.replace(/[),]+$/, ''));
      if (PUBLISH_NEVER.has(base)) problems.push(`it runs \`${base}\``);
      if (base === 'git' && rest[0] !== 'ls-remote') problems.push(`it runs \`git ${rest[0] ?? ''}\`; only \`git ls-remote\` is allowed, which fetches no content`);
      if (base === 'npm' && !(rest[0] === '--version' || (rest[0] === 'stage' && rest[1] === 'publish'))) problems.push(`it runs \`npm ${rest[0] ?? ''}\`; only \`npm --version\` and \`npm stage publish\` are allowed`);
      if (base === 'node' && !(rest[0] === '--version' || rest[0] === '-e' || /^\$work\//.test(rest[0] ?? ''))) problems.push(`it runs \`node ${rest[0] ?? ''}\`; only \`node --version\`, \`node -e\` and a file this job wrote under $work are allowed`);
      if (base === 'tar' && !/^-[A-Za-z]*O[A-Za-z]*$/.test(rest[0] ?? '')) problems.push('it runs `tar` without -O: the tarball is read to standard output, never unpacked');
    }
  }
  return [...new Set(problems)];
}

/** npm configuration a script might write or redirect. A lint, like the one above. */
const NPM_CONFIG = /npmrc|\bnpm\s+(?:config|set|login|adduser|token|profile|owner|access|trust)\b|--(?:userconfig|globalconfig)\b|--registry(?![= ]https:\/\/registry\.npmjs\.org\/(?:\s|$))/i;

// --- The release shape -----------------------------------------------------

/**
 * A workflow as plain data, for comparing with scripts/release-shape.json:
 * mappings, sequences and strings as written; each `run:` script replaced by
 * `sha256:<digest of its text>`; each `uses:` with its version comment. The
 * `name` of the workflow, of a job and of a step is left out, so wording can
 * change; everything else counts.
 * @param {Node} n @param {(string | number)[]} [path] @returns {unknown}
 */
export function shapeOf(n, path = []) {
  if (n.type === 'scalar') {
    const key = path[path.length - 1];
    if (key === 'run' && path.length === 5) return `sha256:${sha256(n.value ?? '')}`;
    if (key === 'uses') return `${n.value ?? ''} # ${n.comment}`;
    return n.value;
  }
  if (n.type === 'seq') return n.items.map((item, index) => shapeOf(item, [...path, index]));
  const label = path.length === 0 || (path[0] === 'jobs' && (path.length === 2 || (path.length === 4 && path[2] === 'steps')));
  return Object.fromEntries(n.entries.filter((entry) => !(label && entry.key === 'name')).map((entry) => [entry.key, shapeOf(entry.value, [...path, entry.key])]));
}

/** @param {unknown} value @param {string} path @param {Map<string, string>} out */
function flatten(value, path, out) {
  if (Array.isArray(value)) {
    out.set(`${path}[]`, String(value.length));
    value.forEach((item, index) => flatten(item, `${path}[${index}]`, out));
  } else if (value && typeof value === 'object') {
    out.set(`${path}{}`, Object.keys(value).sort().join(' '));
    for (const [key, inner] of Object.entries(value)) flatten(inner, path === '' ? key : `${path}.${key}`, out);
  } else {
    out.set(path, value === null ? 'no value' : JSON.stringify(value));
  }
}

/**
 * The digest of one job for PINNED_JOBS: the workflow-level `env` and the job
 * as shapeOf gives it, without the commit and version of each action.
 * @param {Node} root @param {string} jobId @returns {string}
 */
export function jobDigest(root, jobId) {
  /** @param {unknown} value @returns {unknown} */
  const withoutCommits = (value) => {
    if (Array.isArray(value)) return value.map(withoutCommits);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === 'uses' && typeof inner === 'string' ? inner.replace(/@.*$/, '') : withoutCommits(inner)]));
    }
    return value;
  };
  const env = get(root, 'env');
  const job = get(get(root, 'jobs'), jobId);
  return sha256(JSON.stringify({ env: env ? shapeOf(env, ['env']) : null, job: job ? withoutCommits(shapeOf(job, ['jobs', jobId])) : null }));
}

/** @returns {unknown} */
function loadReleaseShape() {
  return JSON.parse(readFileSync(RELEASE_SHAPE_FILE, 'utf8'));
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/**
 * @param {string} file Workflow file name, for messages and for file-specific rules.
 * @param {string} text
 * @param {{ releaseShape?: unknown }} [options] `releaseShape` replaces scripts/release-shape.json (for tests).
 * @returns {Finding[]}
 */
export function checkWorkflow(file, text, options = {}) {
  const name = basename(file);
  /** @type {Finding[]} */
  const findings = [];
  /** @param {number} line @param {string} rule @param {string} message */
  const report = (line, rule, message) => { findings.push({ file, line, rule, message }); };

  const strange = strangeCharacters(text);
  for (const { line, code } of strange) {
    report(line, 'characters', `character ${codePoint(code)} is not allowed in a workflow: only printable ASCII and LF. YAML parsers disagree about what other characters mean, so what GitHub runs could differ from what was checked`);
  }
  if (strange.length > 0) return findings;

  /** @type {Node} */
  let root;
  try {
    root = parseYaml(text);
  } catch (error) {
    if (!(error instanceof YamlSubsetError)) throw error;
    report(error.line, 'yaml-subset', `${error.message}. The checker only reads a strict YAML subset, and a workflow it cannot read does not pass.`);
    return findings;
  }
  if (root.type !== 'map') {
    report(1, 'structure', 'a workflow must be a mapping');
    return findings;
  }

  const known = Object.hasOwn(WORKFLOWS, name) ? WORKFLOWS[name] : undefined;
  if (!known) report(1, 'workflow-files', `${name} is not a known workflow file. Add it to WORKFLOWS in scripts/check-workflows.mjs with its triggers and each job's permissions`);
  /** @type {{ on: Record<string, unknown>, permissions: Record<string, Record<string, string>> }} */
  const policy = known ?? { on: {}, permissions: { '*': READ } };

  /** @param {MapNode} n @param {Set<string>} allowed @param {string} where */
  const checkKeys = (n, allowed, where) => {
    for (const entry of n.entries) {
      if (allowed.has(entry.key)) continue;
      const lower = entry.key.toLowerCase();
      if (where === 'job' && lower === 'uses') report(entry.line, 'reusable-workflow', 'a job may not call a reusable workflow; write the steps here so the checks apply to them');
      else if (where === 'job' && (lower === 'container' || lower === 'services')) report(entry.line, 'container', 'a job may not use a container or service image, which nothing here pins or checks');
      else if (lower === 'secrets') continue; // reported for every level below
      else report(entry.line, 'structure', `\`${entry.key}\` is not a key a ${where} may have here (allowed, in exactly this spelling: ${[...allowed].join(', ')})`);
    }
  };
  checkKeys(root, TOP_KEYS, 'workflow');

  // permissions: {} at the top of every workflow.
  const top = get(root, 'permissions');
  if (!top) report(1, 'top-level-permissions', 'missing top-level `permissions: {}`');
  else if (top.type !== 'map' || top.entries.length > 0) report(top.line, 'top-level-permissions', 'top-level permissions must be exactly `{}`; grant the minimum per job');

  // Triggers: only the ones listed for this file, with exactly the listed filters.
  const on = get(root, 'on');
  if (!on) report(1, 'trigger', 'missing `on:`');
  else if (on.type !== 'map' || on.entries.length === 0) report(on.line, 'trigger', '`on:` must be a mapping of triggers, one per line');
  else {
    for (const trigger of on.entries) {
      const allowed = Object.hasOwn(policy.on, trigger.key) ? policy.on[trigger.key] : undefined;
      if (allowed === undefined) {
        report(trigger.line, 'trigger', `\`${trigger.key}\` is not a trigger ${name} may have (allowed: ${Object.keys(policy.on).join(', ') || 'none'}). Triggers such as pull_request_target, workflow_run, issue_comment, pull_request_review, issues, discussion, workflow_dispatch and repository_dispatch run in the base repository, with its token, on input an outsider controls`);
      } else if (allowed === CRON) {
        const cron = trigger.value.type === 'seq' && trigger.value.items.length === 1 ? trigger.value.items[0] : undefined;
        const ok = cron?.type === 'map' && cron.entries.length === 1 && /^[0-9]{1,2} [0-9]{1,2} \* \* [0-6*]$/.test(str(get(cron, 'cron')) ?? '');
        if (!ok) report(trigger.line, 'trigger', '`schedule` must be one `cron` entry that runs at most once a day');
      } else if (!matches(trigger.value, allowed)) {
        report(trigger.line, 'trigger', `\`${trigger.key}\` in ${name} must be configured exactly as ${JSON.stringify(allowed)}`);
      }
    }
  }

  const concurrency = get(root, 'concurrency');
  if (concurrency) {
    if (concurrency.type !== 'map') report(concurrency.line, 'structure', '`concurrency` must be a mapping with `group` and `cancel-in-progress`');
    else checkKeys(concurrency, new Set(['group', 'cancel-in-progress']), 'concurrency block');
  }

  /** Environment variable names, at any level. @param {Node | undefined} env @param {boolean} step */
  const checkEnv = (env, step) => {
    if (!env) return false;
    if (env.type !== 'map') { report(env.line, 'structure', '`env` must be a mapping'); return false; }
    let token = false;
    for (const variable of env.entries) {
      if (!ENV_NAMES.has(variable.key) && !ENV_PREFIX.test(variable.key)) {
        report(variable.line, 'env-name', `the environment variable ${variable.key} is not on the allowlist (ENV_NAMES in scripts/check-workflows.mjs, or a name starting with DOGWOOD_). Variables that a shell, Node, npm, git or the runner reads (SHELLOPTS, BASH_ENV, PS4, NODE_OPTIONS, NPM_CONFIG_*, PATH, ACTIONS_STEP_DEBUG, RUNNER_DEBUG, NODE_AUTH_TOKEN, ...) must never be set by a workflow`);
      }
      if (variable.value.type !== 'scalar') { report(variable.line, 'structure', `env.${variable.key} must be a string`); continue; }
      const value = variable.value.value ?? '';
      const { expressions } = expressionsIn(value);
      if (!expressions.some((expression) => inspectExpression(expression).token)) continue;
      if (!step || !TOKEN_ENV.has(variable.key) || value !== '${{ github.token }}') {
        report(variable.line, 'token', `\`github.token\` may be passed only as a step's \`env: ${[...TOKEN_ENV].join(' or ')}: \${{ github.token }}\`, never at workflow or job level and never inside a larger value`);
      }
      token = true;
    }
    return token;
  };
  checkEnv(get(root, 'env'), false);

  // Every scalar: expressions, secrets, and text that must not appear anywhere.
  walk(root, [], (n, path, entry) => {
    if (entry) {
      const lower = entry.key.toLowerCase();
      if (lower === 'secrets') report(entry.line, 'secrets', 'passing `secrets:` is not allowed; this repository has none');
      if (/^(?:node_auth_token|npm_token|npm_config__auth|npm_config_.*)$/.test(lower)) report(entry.line, 'secrets', 'no npm token or npm configuration variable is ever set; publishing is OIDC trusted publishing only');
      if (lower === 'id-token' && str(n) !== 'none') {
        const allowed = name === OIDC_WORKFLOW && path.length === 4 && path[0] === 'jobs' && path[1] === OIDC_JOB && path[2] === 'permissions' && entry.key === 'id-token';
        if (!allowed) report(entry.line, 'id-token', `\`id-token: write\` is allowed only in the \`${OIDC_JOB}\` job of ${OIDC_WORKFLOW}`);
      }
      if (lower === 'environment' && !(name === OIDC_WORKFLOW && path[1] === OIDC_JOB && path.length === 3 && entry.key === 'environment')) {
        report(entry.line, 'environment', `only the \`${OIDC_JOB}\` job of ${OIDC_WORKFLOW} may use a deployment environment`);
      }
    }
    if (n.type !== 'scalar') return;
    const v = n.value ?? '';
    const key = path[path.length - 1];
    if (/\bsecrets\s*[.[]/i.test(v)) report(n.line, 'secrets', 'this repository has no Actions secrets and must never need one; the `secrets` context is not allowed, in any spelling');
    if (/(?:NODE_AUTH_TOKEN|NPM_TOKEN|NPM_CONFIG__AUTH|_authToken)/i.test(v)) report(n.line, 'secrets', 'no npm token is ever used; publishing is OIDC trusted publishing only');
    if (/\bself-hosted\b/i.test(v)) report(n.line, 'runner', 'self-hosted runners are not allowed');
    if (key === 'run') {
      if (v.includes('${{')) report(n.line, 'expression-in-run', '`${{ }}` must not appear inside a script; pass the value through `env:` and quote the variable');
      return;
    }
    const { expressions, unclosed } = expressionsIn(v);
    if (unclosed) report(n.line, 'expression', 'a `${{` is never closed');
    const bare = key === 'if' && expressions.length === 0 && !unclosed ? [v] : [];
    if (key === 'if' && expressions.length > 0 && !(expressions.length === 1 && v.startsWith('${{') && v.endsWith('}}'))) {
      report(n.line, 'expression', 'an `if:` is one bare expression, or one `${{ }}` around all of it. With text outside the braces the condition is a non-empty string, which is always true');
    }
    if (expressions.length > 0 && !expressionAllowedAt(path)) {
      report(n.line, 'expression', '`${{ }}` is not allowed here. It may appear in a name, an `if:`, `concurrency`, job `outputs`, `env:` values and `with:` values');
    }
    for (const expression of [...expressions, ...bare]) {
      const { problems, token } = inspectExpression(expression);
      for (const problem of problems) report(n.line, 'expression', `this expression uses ${problem}`);
      const inStepEnv = path.length === 6 && path[0] === 'jobs' && path[2] === 'steps' && path[4] === 'env';
      if (token && !inStepEnv) report(n.line, 'token', '`github.token` may be passed only through a step\'s `env:`, to a script that is pinned by its SHA-256');
    }
  });

  // Jobs and steps.
  const jobs = get(root, 'jobs');
  if (jobs?.type !== 'map' || jobs.entries.length === 0) {
    report(1, 'structure', 'missing `jobs:`');
    return findings;
  }
  for (const job of jobs.entries) {
    if (!ID.test(job.key)) report(job.line, 'structure', `job id ${job.key} must be lower case (letters, digits, - and _)`);
    if (job.value.type !== 'map') { report(job.line, 'structure', `job ${job.key} must be a mapping`); continue; }
    checkKeys(job.value, JOB_KEYS, 'job');
    if (get(job.value, 'uses')) continue;
    for (const key of ['name', 'if', 'runs-on', 'timeout-minutes']) {
      const value = get(job.value, key);
      if (value && str(value) === undefined) report(value.line, 'structure', `\`${key}\` of job ${job.key} must be a string`);
    }

    const runsOn = get(job.value, 'runs-on');
    if (runsOn?.type !== 'scalar' || !RUNNERS.includes(runsOn.value ?? '')) {
      report(runsOn?.line ?? job.line, 'runner', `job ${job.key} must run on one of these GitHub-hosted runners, written literally: ${RUNNERS.join(', ')}. Any other label could belong to a self-hosted runner`);
    }
    if (!/^[1-9][0-9]*$/.test(str(get(job.value, 'timeout-minutes')) ?? '')) report(job.line, 'timeout', `job ${job.key} needs \`timeout-minutes\``);

    // Permissions: a mapping whose every scope and level is listed for this job.
    const allowedScopes = policy.permissions[job.key] ?? policy.permissions['*'] ?? {};
    const permissions = get(job.value, 'permissions');
    /** @type {Record<string, string>} */
    const held = {};
    if (permissions) {
      if (permissions.type !== 'map') report(permissions.line, 'job-permissions', 'job permissions must be a mapping of individual scopes, not `read-all` or `write-all`');
      else for (const scope of permissions.entries) {
        const level = str(scope.value) ?? '';
        held[scope.key] = level;
        if (!PERMISSION_LEVELS.has(level)) report(scope.line, 'job-permissions', `permission ${scope.key} must be read, write or none`);
        else if (level !== 'none' && allowedScopes[scope.key] !== level && !(level === 'read' && allowedScopes[scope.key] === 'write')) {
          report(scope.line, 'job-permissions', `job ${job.key} of ${name} may not hold \`${scope.key}: ${level}\` (allowed: ${Object.entries(allowedScopes).map(([key, value]) => `${key}: ${value}`).join(', ') || 'nothing'}). A new scope must be added to WORKFLOWS in scripts/check-workflows.mjs`);
        }
      }
    }

    const needs = get(job.value, 'needs');
    const needed = needs?.type === 'seq' ? needs.items.map((item) => str(item) ?? '') : needs ? [str(needs) ?? ''] : [];
    for (const id of needed) if (!jobs.entries.some((other) => other.key === id)) report(needs?.line ?? job.line, 'structure', `job ${job.key} needs ${JSON.stringify(id)}, which is not a job in this workflow`);

    const strategy = get(job.value, 'strategy');
    /** @type {Record<string, string[]>} */
    const matrix = {};
    if (strategy) {
      if (strategy.type !== 'map') report(strategy.line, 'structure', '`strategy` must be a mapping');
      else {
        checkKeys(strategy, new Set(['fail-fast', 'matrix']), 'strategy');
        const axes = get(strategy, 'matrix');
        if (axes && axes.type !== 'map') report(axes.line, 'structure', '`matrix` must be a mapping of lists');
        for (const axis of axes?.type === 'map' ? axes.entries : []) {
          const values = axis.value.type === 'seq' ? axis.value.items.map((item) => str(item) ?? '') : [];
          if (!ID.test(axis.key) || values.length === 0 || values.some((value) => !/^[A-Za-z0-9._-]+$/.test(value))) {
            report(axis.line, 'structure', `matrix.${axis.key} must be a lower-case name with a list of plain literal values (no include, no exclude, no expressions)`);
          }
          matrix[axis.key] = values;
        }
      }
    }
    const outputs = get(job.value, 'outputs');
    if (outputs && (outputs.type !== 'map' || outputs.entries.some((output) => !ID.test(output.key) || output.value.type !== 'scalar'))) {
      report(outputs.line, 'structure', 'job `outputs` must be a mapping of lower-case names to strings');
    }
    checkEnv(get(job.value, 'env'), false);

    const steps = get(job.value, 'steps');
    if (steps?.type !== 'seq' || steps.items.length === 0) { report(job.line, 'structure', `job ${job.key} has no steps`); continue; }
    const writes = Object.entries(held).filter(([, level]) => level !== 'read' && level !== 'none').map(([scope, level]) => `${scope}: ${level}`);
    /** Why this job must be pinned, if it must. */
    let sensitive = permissions && permissions.type !== 'map' ? 'has permissions that are not a list of scopes' : writes.length > 0 ? `holds ${writes.join(', ')}` : '';
    for (const [index, step] of steps.items.entries()) {
      if (step.type !== 'map') { report(step.line, 'structure', 'a step must be a mapping'); continue; }
      checkKeys(step, STEP_KEYS, 'step');
      // The step that installs a pinned Node has that script, one pinned version's variables, and no condition.
      const installs = str(get(step, 'run')) === TOOLCHAIN_SCRIPT;
      if (installs && (get(step, 'if') || !NODE_PINS.some((version) => matches(get(step, 'env'), toolchainEnv(version))))) {
        report(step.line, 'toolchain', `the step that installs the pinned Node must have no \`if:\`, and \`env:\` exactly one of ${NODE_PINS.map((version) => JSON.stringify(toolchainEnv(version))).join(' or ')} (TOOLCHAINS in scripts/check-workflows.mjs)`);
      }
      for (const key of ['name', 'id', 'if', 'uses']) {
        const value = get(step, key);
        if (value && str(value) === undefined) report(value.line, 'structure', `\`${key}\` of a step must be a string`);
      }
      const uses = get(step, 'uses');
      const run = get(step, 'run');
      const inputs = get(step, 'with');
      const id = get(step, 'id');
      if (id && !ID.test(str(id) ?? '')) report(id.line, 'structure', 'a step id must be lower case (letters, digits, - and _)');
      if ((uses ? 1 : 0) + (run ? 1 : 0) !== 1) report(step.line, 'structure', 'a step must have exactly one of `uses` and `run`');
      if (inputs && !uses) report(inputs.line, 'structure', '`with` belongs to a `uses` step');
      if (checkEnv(get(step, 'env'), true)) {
        sensitive ||= 'hands `github.token` to a script';
        if (!run) report(step.line, 'token', '`github.token` may be passed through `env:` only to a `run:` script');
      }
      if (run) {
        if (run.type !== 'scalar' || run.value === null) { report(run.line, 'structure', '`run` must be a script'); continue; }
        const problem = dumpProblem(run.value);
        if (problem) report(run.line, 'env-dump', `this script has ${problem}. No shell tracing and no environment dumps (CONTRIBUTING.md "CI security"); this check is a lint over common spellings, so it also fires on a comment that mentions one`);
        if (NPM_CONFIG.test(run.value)) report(run.line, 'npm-config', 'scripts do not write or redirect npm configuration (an .npmrc, `npm config`, `npm login`, `--userconfig`, or a registry other than https://registry.npmjs.org/). A lint over common spellings');
        if (name === OIDC_WORKFLOW && job.key === OIDC_JOB && !installs) {
          for (const problem of publishScriptProblems(run.value)) {
            report(run.line, 'publish-job', `in the ${OIDC_JOB} job, ${problem}. Nothing of the repository runs in the job that holds \`id-token: write\`: no checkout, no fetched content, no file from the tarball; what it needs is written in ${OIDC_WORKFLOW} itself`);
          }
        }
        if (!installs && /\bGITHUB_(?:ENV|PATH)\b/.test(run.value)) report(run.line, 'env-file', 'scripts do not write GITHUB_ENV or GITHUB_PATH: that changes the environment of every later step, including variables a shell reads');
      }
      if (uses) checkUses(uses, inputs, job.key, matrix);
    }

    // A job that holds a token or a write scope must equal its committed digest.
    const pin = `${name}#${job.key}`;
    const pinned = Object.hasOwn(PINNED_JOBS, pin) ? PINNED_JOBS[pin] : undefined;
    if (GUARD_JOBS.has(pin)) sensitive ||= 'runs a check that guards the other workflows';
    if (name !== OIDC_WORKFLOW) {
      const digest = jobDigest(root, job.key);
      if (sensitive && pinned !== digest) {
        report(job.line, 'pinned-job', `job ${job.key} ${sensitive}, so its whole definition (and the workflow-level \`env\`) must equal a committed digest. PINNED_JOBS['${pin}'] in scripts/check-workflows.mjs is ${pinned ?? 'not set'}; this job's digest is ${digest}. Update it in the same diff, only after reading what every step of the job does with what it holds`);
      } else if (!sensitive && pinned !== undefined) {
        report(job.line, 'pinned-job', `PINNED_JOBS['${pin}'] is set, but job ${job.key} holds no token and no write scope any more, and is not a guard job; remove the entry`);
      }
    }
  }

  /**
   * @param {Node} n @param {Node | undefined} inputs @param {string} jobId @param {Record<string, string[]>} matrix
   */
  function checkUses(n, inputs, jobId, matrix) {
    const v = str(n);
    const m = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+)@([0-9a-f]{40})$/.exec(v ?? '');
    if (!m) {
      report(n.line, 'pinned-uses', `\`uses: ${v ?? ''}\` must be owner/repo@<40-hex commit SHA>; tags, branches, local paths and docker:// references are not allowed`);
      return;
    }
    const written = /** @type {string} */ (m[1]);
    const comment = n.type === 'scalar' ? n.comment : '';
    if (!/^v\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?$/.test(comment)) report(n.line, 'pinned-uses', `\`uses: ${written}@…\` needs a trailing comment with the exact version, like \`# v1.2.3\``);
    const action = Object.hasOwn(ACTIONS, written) ? ACTIONS[written] : undefined;
    const repository = written.split('/').slice(0, 2).join('/');
    const commits = Object.hasOwn(ACTION_COMMITS, repository) ? /** @type {Record<string, string>} */ (ACTION_COMMITS[repository]) : {};
    if (action && !(Object.hasOwn(commits, comment) && commits[comment] === m[2])) {
      report(n.line, 'action-commit', `${written}@${m[2]} # ${comment} is not a commit this repository has checked (ACTION_COMMITS in scripts/check-workflows.mjs allows: ${Object.entries(commits).map(([version, sha]) => `${sha} # ${version}`).join(', ') || 'none'}). Any commit of any fork can be named under ${repository}; before adding one, confirm it is what \`git ls-remote https://github.com/${repository} 'refs/tags/${comment}*'\` prints`);
    }
    if (!action) {
      const lower = written.toLowerCase();
      report(n.line, 'action-allowlist', Object.hasOwn(ACTIONS, lower)
        ? `write \`${lower}\` in lower case: GitHub resolves \`${written}\` to the same action, and the rules for it are keyed by its name`
        : `${written} is not an action this repository uses. Add it to ACTIONS in scripts/check-workflows.mjs with the inputs it may be given (and to the repository's Actions settings if GitHub does not own it)`);
    }
    if (/^actions\/cache(?:\/|$)/i.test(written)) report(n.line, 'cache', 'actions/cache is not used: a cache written by one workflow can poison another, and the release must build from scratch');
    if (inputs && inputs.type !== 'map') { report(inputs.line, 'structure', '`with` must be a mapping'); return; }
    const given = inputs?.type === 'map' ? inputs.entries : [];
    for (const input of given) {
      if (input.key !== input.key.toLowerCase()) {
        report(input.line, 'action-inputs', `write the input \`${input.key}\` in lower case: the runner reads input names without regard to case, and the rules here are keyed by name`);
        continue;
      }
      if (input.value.type !== 'scalar' || input.value.value === null) { report(input.line, 'action-inputs', `the input \`${input.key}\` must be a string`); continue; }
      const value = input.value.value;
      if (input.key === 'cache' || /cach/.test(input.key) && value !== 'false') report(input.line, 'cache', 'dependency caches are not used: a cache written by one workflow can poison another, and the release must build from scratch');
      if (!action) continue;
      const rule = Object.hasOwn(action.inputs, input.key) ? action.inputs[input.key] : undefined;
      if (rule === undefined) {
        report(input.line, 'action-inputs', `${written} may not be given the input \`${input.key}\` (allowed: ${Object.keys(action.inputs).join(', ')}). Add it to ACTIONS in scripts/check-workflows.mjs if it is safe`);
      } else if (rule === ARTIFACT_PATH) {
        for (const raw of value.split('\n')) {
          const p = raw.trim();
          if (p === '') continue;
          const problem = artifactPathProblem(p);
          if (problem) report(input.line, 'artifact-path', `artifact path ${JSON.stringify(p)} ${problem}. Nothing may upload the workspace root, the environment or a credential file`);
        }
      } else if (rule === NODE_VERSION) {
        const floating = value === '${{ matrix.node }}' && (matrix['node'] ?? []).length > 0 && (matrix['node'] ?? []).every((line) => NODE_MATRIX.includes(line));
        if (!floating) {
          report(input.line, 'node-version', `actions/setup-node may only be given \`\${{ matrix.node }}\` over the release lines ${NODE_MATRIX.join(', ')} in a test matrix. A pinned version (${NODE_PINS.join(' or ')}) is installed by the step TOOLCHAIN_SCRIPT in scripts/check-workflows.mjs: setup-node runs what it installed before anything can check it`);
        }
      } else if (Array.isArray(rule) ? !rule.includes(value) : !(/** @type {RegExp} */ (rule)).test(value)) {
        report(input.line, 'action-inputs', `${written}: the input \`${input.key}\` may not be ${JSON.stringify(value)} (allowed: ${Array.isArray(rule) ? rule.join(', ') : String(rule)})`);
      }
    }
    for (const [key, value] of Object.entries(action?.required ?? {})) {
      if (str(given.find((input) => input.key === key)?.value) === value) continue;
      if (written === 'actions/checkout') report(n.line, 'checkout-credentials', 'actions/checkout must set `persist-credentials: false`');
      else if (/cach/.test(key)) report(n.line, 'cache', `${written} must set \`${key}: ${value}\` (it can use a cache on its own otherwise)`);
      else report(n.line, 'action-inputs', `${written} must set \`${key}: ${value}\``);
    }
    for (const key of action?.mandatory ?? []) {
      if (given.some((input) => input.key === key)) continue;
      if (written === 'actions/upload-artifact' && key === 'path') report(n.line, 'artifact-path', 'actions/upload-artifact needs an explicit `path`');
      else report(n.line, 'action-inputs', `${written} must be given \`${key}\`: an artifact is named, and goes to or comes from a named place`);
    }
    if (name === OIDC_WORKFLOW && jobId === OIDC_JOB && !OIDC_ACTIONS.includes(written)) {
      report(n.line, 'release-shape', `the ${OIDC_JOB} job may use only ${OIDC_ACTIONS.join(' and ')}. It must not check out the repository or run any other action: it stages the tarball the two build jobs agreed on`);
    }
  }

  for (const pin of Object.keys(PINNED_JOBS)) {
    const [pinnedFile, pinnedJob] = pin.split('#');
    if (pinnedFile === name && !jobs.entries.some((job) => job.key === pinnedJob)) report(jobs.line, 'pinned-job', `PINNED_JOBS['${pin}'] names a job that ${name} does not have; remove the entry`);
  }

  // The release workflow, and the job that can mint the OIDC token.
  if (name === OIDC_WORKFLOW) {
    const publish = get(jobs, OIDC_JOB);
    if (publish?.type !== 'map') {
      report(jobs.line, 'release-shape', `${OIDC_WORKFLOW} must have a \`${OIDC_JOB}\` job`);
    } else {
      if (str(get(publish, 'environment')) !== OIDC_ENVIRONMENT) report(publish.line, 'release-shape', `the ${OIDC_JOB} job must run in the \`${OIDC_ENVIRONMENT}\` environment, written as \`environment: ${OIDC_ENVIRONMENT}\``);
      if (!matches(get(publish, 'needs'), OIDC_NEEDS)) report(publish.line, 'release-shape', `the ${OIDC_JOB} job must \`needs:\` exactly ${OIDC_NEEDS.join(' and ')}, the two jobs that build the tarball independently`);
      if (!matches(get(publish, 'permissions'), { 'id-token': 'write' })) report(publish.line, 'release-shape', `the ${OIDC_JOB} job must hold exactly \`id-token: write\` and nothing else`);
      if (get(publish, 'if')) report(publish.line, 'release-shape', `the ${OIDC_JOB} job must not have an \`if:\``);
    }
    // The whole file must equal the committed shape.
    const expected = new Map();
    const actual = new Map();
    flatten(options.releaseShape ?? loadReleaseShape(), '', expected);
    flatten(shapeOf(root), '', actual);
    /** @type {Map<string, number>} */
    const lineOf = new Map();
    walk(root, [], (n, path) => {
      const joined = path.reduce((/** @type {string} */ out, part) => (typeof part === 'number' ? `${out}[${part}]` : out === '' ? part : `${out}.${part}`), '');
      lineOf.set(joined, n.line);
    });
    const where = (/** @type {string} */ path) => {
      for (let p = path.replace(/(?:\{\}|\[\])$/, ''); ; p = p.replace(/(?:\.[^.[\]]+|\[[0-9]+\])$/, '')) {
        const line = lineOf.get(p);
        if (line !== undefined) return line;
        if (p === '' || !/[.[]/.test(p)) return 1;
      }
    };
    const update = 'If the change is intended, update scripts/release-shape.json in the same diff (`node scripts/check-workflows.mjs --write-release-shape`) and say why in the pull request';
    for (const [path, value] of actual) {
      const want = expected.get(path);
      if (want === value) continue;
      const shown = path.endsWith('{}') ? `the keys of ${path.slice(0, -2) || 'the workflow'} are [${value}]` : path.endsWith('[]') ? `${path.slice(0, -2)} has ${value} item(s)` : `${path} is ${value}`;
      const wanted = want === undefined ? 'the committed shape has nothing there' : path.endsWith('{}') ? `the committed shape has [${want}]` : `the committed shape has ${want}`;
      report(where(path), 'release-shape', `${OIDC_WORKFLOW} differs from scripts/release-shape.json: ${shown}; ${wanted}. ${update}`);
    }
    for (const path of expected.keys()) {
      if (!actual.has(path)) report(where(path), 'release-shape', `${OIDC_WORKFLOW} differs from scripts/release-shape.json: ${path.replace(/(?:\{\}|\[\])$/, '')} is missing. ${update}`);
    }
  }
  return findings;
}

/**
 * Checks every workflow in a directory, and that nothing next to it escapes the checks.
 * @param {string} dir `.github/workflows`
 * @returns {{ files: string[], findings: Finding[] }}
 */
export function checkDirectory(dir) {
  /** @type {Finding[]} */
  const findings = [];
  const all = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
  const files = all.filter((entry) => entry.isFile() && entry.name.endsWith('.yml')).map((entry) => entry.name).sort();
  for (const entry of all) {
    if (!entry.isFile() || !entry.name.endsWith('.yml')) findings.push({ file: join(dir, entry.name), line: 1, rule: 'workflow-files', message: 'only plain .yml workflow files are expected in this directory' });
  }
  if (files.length === 0) findings.push({ file: dir, line: 1, rule: 'workflow-files', message: 'no workflows found; refusing to report success on nothing' });
  if (existsSync(join(dirname(dir), 'actions'))) findings.push({ file: join(dirname(dir), 'actions'), line: 1, rule: 'workflow-files', message: 'local actions are not allowed: their steps would escape these checks' });
  for (const file of files) findings.push(...checkWorkflow(join(dir, file), readFileSync(join(dir, file), 'utf8')));
  return { files, findings };
}

/**
 * The SHA-256 of every `run:` script in a workflow, with the job and step each belongs to.
 * @param {string} text @returns {{ job: string, step: string, line: number, sha256: string }[]}
 */
export function scriptHashes(text) {
  const root = parseYaml(text);
  /** @type {{ job: string, step: string, line: number, sha256: string }[]} */
  const out = [];
  const jobs = get(root, 'jobs');
  for (const job of jobs?.type === 'map' ? jobs.entries : []) {
    const steps = get(job.value, 'steps');
    for (const step of steps?.type === 'seq' ? steps.items : []) {
      const run = get(step, 'run');
      if (run?.type === 'scalar') out.push({ job: job.key, step: str(get(step, 'name')) ?? '(unnamed)', line: run.line, sha256: sha256(run.value ?? '') });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The repository around the workflows
// ---------------------------------------------------------------------------

/**
 * Every file in a repository, as paths relative to its root with `/` between
 * the parts. In a git work tree these are the files git tracks or would add
 * (so what a checkout holds, and not what `.gitignore` names); elsewhere,
 * every file but `.git` and `node_modules`.
 * @param {string} root @returns {string[]}
 */
export function listFiles(root) {
  if (existsSync(join(root, '.git'))) {
    const result = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.status === 0) return [...new Set(result.stdout.split('\0').filter((file) => file !== ''))].sort();
  }
  /** @type {string[]} */
  const out = [];
  /** @param {string} relative */
  const visit = (relative) => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (relative === '' && (entry.name === '.git' || entry.name === 'node_modules')) continue;
      if (entry.isDirectory()) visit(path);
      else out.push(path);
    }
  };
  if (existsSync(root)) visit('');
  return out.sort();
}

/**
 * Comments in a file that tell a linter or a scanner to overlook something.
 * @param {string} path Relative to the repository root. @param {string} text
 * @returns {{ line: number, what: string }[]}
 */
export function suppressionsIn(path, text) {
  const lower = path.toLowerCase();
  const patterns = [
    ...(/^(?:\.github|scripts)\//.test(lower) ? SUPPRESSIONS : []),
    ...(/^(?:\.github|scripts|src|test)\//.test(lower) ? CODE_SUPPRESSIONS : []),
  ];
  /** @type {{ line: number, what: string }[]} */
  const found = [];
  if (patterns.length === 0) return found;
  text.split('\n').forEach((line, index) => {
    for (const [pattern, what] of patterns) if (pattern.test(line)) found.push({ line: index + 1, what });
  });
  return found;
}

/**
 * `.github/dependabot.yml` against DEPENDABOT.
 * @param {string} file @param {string} text @returns {Finding[]}
 */
export function checkDependabot(file, text) {
  /** @type {Finding[]} */
  const findings = [];
  const strange = strangeCharacters(text)[0];
  if (strange) return [{ file, line: strange.line, rule: 'characters', message: `character ${codePoint(strange.code)} is not allowed: only printable ASCII and LF` }];
  /** @type {Node} */
  let root;
  try {
    root = parseYaml(text);
  } catch (error) {
    if (!(error instanceof YamlSubsetError)) throw error;
    return [{ file, line: error.line, rule: 'yaml-subset', message: `${error.message}. The checker only reads a strict YAML subset, and a file it cannot read does not pass.` }];
  }
  /** @param {Node} n @returns {unknown} */
  const plain = (n) => (n.type === 'map' ? Object.fromEntries(n.entries.map((entry) => [entry.key, plain(entry.value)])) : n.type === 'seq' ? n.items.map(plain) : n.value);
  const expected = new Map();
  const actual = new Map();
  flatten(DEPENDABOT, '', expected);
  flatten(plain(root), '', actual);
  const update = 'Dependabot may be configured only as DEPENDABOT in scripts/check-workflows.mjs says: two ecosystems at the root, weekly, with a cooldown, and no registries, no `insecure-external-code-execution`, no `vendor`. Change both in the same diff';
  for (const [path, value] of actual) {
    const want = expected.get(path);
    if (want !== value) findings.push({ file, line: 1, rule: 'dependabot', message: `${path} is ${value}; ${want === undefined ? 'nothing is expected there' : `${want} is expected`}. ${update}` });
  }
  for (const path of expected.keys()) if (!actual.has(path)) findings.push({ file, line: 1, rule: 'dependabot', message: `${path.replace(/(?:\{\}|\[\])$/, '')} is missing. ${update}` });
  return findings;
}

/**
 * The rules of a CODEOWNERS file, as GitHub reads one: a pattern, then owners,
 * with `#` starting a comment. A line the checker cannot read is a problem,
 * not a line to skip (GitHub skips it, and the paths it meant to own are then
 * owned by nobody).
 * @param {string} text @returns {{ rules: { line: number, pattern: string, owners: string[] }[], problems: { line: number, message: string }[] }}
 */
export function parseCodeowners(text) {
  /** @type {{ line: number, pattern: string, owners: string[] }[]} */
  const rules = [];
  /** @type {{ line: number, message: string }[]} */
  const problems = [];
  text.split('\n').forEach((raw, index) => {
    const line = index + 1;
    const content = raw.replace(/(?:^|\s)#.*$/, '').trim();
    if (content === '') return;
    const [pattern = '', ...owners] = content.split(/\s+/);
    if (/[\\[\]!]/.test(pattern) || !/^[A-Za-z0-9_.*?\/@+~-]+$/.test(pattern)) problems.push({ line, message: `the pattern ${pattern} uses something the checker does not read (an escape, a character range, a negation, or another character)` });
    for (const owner of owners) {
      if (!/^@[A-Za-z0-9-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(owner) && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(owner)) problems.push({ line, message: `${owner} is not an owner (@user, @org/team or an email address)` });
    }
    rules.push({ line, pattern, owners });
  });
  return { rules, problems };
}

/**
 * Whether a CODEOWNERS pattern may match a path. It errs toward yes: `/docs/*`
 * is taken to match files in subdirectories too, which GitHub does not do.
 * The rule built on it needs exactly that direction.
 * @param {string} pattern @param {string} path Relative to the root, with `/` between the parts.
 */
export function codeownersPatternMayMatch(pattern, path) {
  const directory = pattern.endsWith('/');
  const trimmed = pattern.replace(/\/+$/, '');
  const anchored = trimmed.includes('/');
  // `**` stands for any number of directories, none included.
  const body = trimmed.replace(/^\/+/, '').split('/').map((segment, index, all) => (segment === '**' ? (index === all.length - 1 ? '.*' : '(?:.*/)?')
    : `${segment.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*+/g, '[^/]*').replace(/\?/g, '[^/]')}${index === all.length - 1 ? '' : '/'}`)).join('');
  // Without regard to case, which is wider than GitHub again.
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${body}${directory ? '/.*' : '(?:/.*)?'}$`, 'i').test(path);
}

/**
 * `.github/CODEOWNERS` against OWNED_PATHS: each owned path has a line of its
 * own, written as the path itself, with OWNER as the only owner; and every
 * line that may match an owned path has OWNER as the only owner too, because
 * the last matching line decides.
 * @param {string} file @param {string} text @returns {Finding[]}
 */
export function checkCodeowners(file, text) {
  /** @type {Finding[]} */
  const findings = [];
  const strange = strangeCharacters(text)[0];
  if (strange) return [{ file, line: strange.line, rule: 'characters', message: `character ${codePoint(strange.code)} is not allowed: only printable ASCII and LF` }];
  // GitHub does not read a CODEOWNERS file over 3 MB at all.
  if (text.length > 1024 * 1024) return [{ file, line: 1, rule: 'codeowners', message: 'CODEOWNERS is larger than 1 MiB; GitHub ignores the whole file past 3 MB, and then nothing is owned' }];
  const { rules, problems } = parseCodeowners(text);
  for (const problem of problems) findings.push({ file, line: problem.line, rule: 'codeowners', message: `${problem.message}. GitHub skips a line it cannot read, and what the line owned is then owned by nobody` });
  const sole = (/** @type {string[]} */ owners) => owners.length === 1 && owners[0] === OWNER;
  for (const path of OWNED_PATHS) {
    const own = rules.filter((rule) => rule.pattern === `/${path}`);
    if (own.length !== 1 || !sole(own[0]?.owners ?? [])) {
      findings.push({ file, line: own[0]?.line ?? 1, rule: 'codeowners', message: `CODEOWNERS must have exactly one line \`/${path} ${OWNER}\`: the file is part of the release path (OWNED_PATHS in scripts/check-workflows.mjs), and the ruleset on main requires its owner's review` });
    }
    for (const rule of rules) {
      if (rule.pattern !== `/${path}` && codeownersPatternMayMatch(rule.pattern, path) && !sole(rule.owners)) {
        findings.push({ file, line: rule.line, rule: 'codeowners', message: `the pattern ${rule.pattern} may match ${path} and names ${rule.owners.length === 0 ? 'no owner' : rule.owners.join(' ')}. In CODEOWNERS the last matching line decides, so every line that can match a file of the release path must name ${OWNER} and nobody else` });
      }
    }
  }
  return findings;
}

/**
 * Checks a repository: its workflows, and everything around them that decides
 * what the workflows and the other checks do.
 * @param {string} root @param {{ files?: string[] }} [options] `files` replaces the listing (for tests).
 * @returns {{ files: string[], findings: Finding[] }}
 */
export function checkRepository(root, options = {}) {
  const listed = options.files ?? listFiles(root);
  const workflowDir = join(root, '.github', 'workflows');
  const { files, findings } = checkDirectory(workflowDir);
  /** @param {string} path @param {number} line @param {string} rule @param {string} message */
  const report = (path, line, rule, message) => { findings.push({ file: join(root, path), line, rule, message }); };

  for (const path of listed) {
    const lower = path.toLowerCase();
    const base = /** @type {string} */ (lower.split('/').pop());
    if (LINTER_CONFIGS.has(base)) {
      report(path, 1, 'linter-config', 'a configuration file for zizmor, actionlint, shellcheck or CodeQL may not exist anywhere in the tree: those tools check a pull request from inside it, so the file would let a pull request choose what its own checks report. Their settings are the command lines in workflow-lint.yml');
    } else if (lower.startsWith('.github/') && !GITHUB_FILES.includes(path)) {
      // A stray file in the workflow directory is already reported by the directory check.
      if (dirname(path) !== '.github/workflows') report(path, 1, 'github-files', `this file is not one of the files that may exist under .github/ (GITHUB_FILES in scripts/check-workflows.mjs: ${GITHUB_FILES.join(', ')}). Add it there, with the reason, if it is needed`);
    } else if (base === 'action.yml' || base === 'action.yaml') {
      report(path, 1, 'github-files', 'this repository defines no action of its own: the steps of a local or composite action would escape the workflow checks');
    }
    if (GITHUB_FILES.includes(path) && !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()) {
      report(path, 1, 'github-files', 'this must be a regular file, not a link or a directory');
    }
  }
  for (const path of GITHUB_FILES) {
    if (!listed.includes(path)) report(path, 1, 'github-files', 'this file is missing. Every file in GITHUB_FILES must exist: the workflows, CODEOWNERS and the Dependabot configuration');
  }

  for (const path of listed) {
    if (!/^(?:\.github|scripts|src|test)\//i.test(path)) continue;
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    if (stat.size > 4 * 1024 * 1024) {
      report(path, 1, 'suppression', 'this file is too large to be read for comments that tell a tool to overlook something (more than 4 MiB); a file that is not read does not pass');
      continue;
    }
    for (const { line, what } of suppressionsIn(path, readFileSync(join(root, path), 'utf8'))) {
      report(path, line, 'suppression', `${what}. A pull request may not tell the tools that check it what to overlook; fix what the tool reports, or change how it is run in workflow-lint.yml, where that is reviewed`);
    }
  }

  for (const path of listed) {
    if (/** @type {string} */ (path.toLowerCase().split('/').pop()) !== '.gitattributes') continue;
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    const rules = path === '.gitattributes' && stat?.isFile() && stat.size < 65536
      ? readFileSync(join(root, path), 'utf8').split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#')) : undefined;
    if (rules === undefined || rules.length !== GIT_ATTRIBUTES.length || rules.some((rule, index) => rule !== GIT_ATTRIBUTES[index])) {
      report(path, 1, 'git-attributes', `git attributes may be set only in .gitattributes at the root, and only as GIT_ATTRIBUTES in scripts/check-workflows.mjs says (${GIT_ATTRIBUTES.join('; ')}): an attribute can make the file a checkout writes differ from the file in the commit, which is the one GitHub runs`);
    }
  }

  // GitHub reads the first CODEOWNERS it finds: .github/, then the root, then docs/. Only the first may exist.
  for (const path of listed) {
    if (/** @type {string} */ (path.toLowerCase().split('/').pop()) === 'codeowners' && path !== '.github/CODEOWNERS' && !path.toLowerCase().startsWith('.github/')) {
      report(path, 1, 'codeowners', 'the one CODEOWNERS file is .github/CODEOWNERS; another one elsewhere is at best ignored and at worst read in its place');
    }
  }
  const codeowners = '.github/CODEOWNERS';
  if (listed.includes(codeowners) && lstatSync(join(root, codeowners), { throwIfNoEntry: false })?.isFile()) {
    findings.push(...checkCodeowners(join(root, codeowners), readFileSync(join(root, codeowners), 'utf8')));
  }

  const dependabot = '.github/dependabot.yml';
  if (listed.includes(dependabot) && lstatSync(join(root, dependabot), { throwIfNoEntry: false })?.isFile()) {
    findings.push(...checkDependabot(join(root, dependabot), readFileSync(join(root, dependabot), 'utf8')));
  }
  return { files, findings };
}

/**
 * What a pull request changed that the owner should know about: the files
 * CODEOWNERS gives to the owner (by the CODEOWNERS of the revision compared
 * with, which is the one GitHub applies to a pull request, and by the one in
 * HEAD), and the files that decide what the checks accept.
 * @param {string} root @param {string} revision
 * @returns {{ owned: string[], guards: string[], error?: string }}
 */
export function releasePathChanges(root, revision) {
  const git = (/** @type {string[]} */ ...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const result = git('diff', '--name-only', '--no-renames', '-z', `${revision}`, 'HEAD', '--');
  if (result.status !== 0) return { owned: [], guards: [], error: (result.stderr || result.error?.message || 'git diff failed').trim() };
  const changed = result.stdout.split('\0').filter((path) => path !== '');
  const before = git('show', `${revision}:.github/CODEOWNERS`);
  const after = git('show', 'HEAD:.github/CODEOWNERS');
  const rules = [before, after].flatMap((shown) => (shown.status === 0 ? parseCodeowners(shown.stdout).rules : []));
  const owned = changed.filter((path) => OWNED_PATHS.includes(path) || rules.some((rule) => rule.owners.length > 0 && codeownersPatternMayMatch(rule.pattern, path)));
  return { owned: owned.sort(), guards: GUARD_PATHS.filter((path) => changed.includes(path)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const args = process.argv.slice(2).filter((arg) => arg !== '--dir');
  const since = args.indexOf('--changed-since');
  const revision = since === -1 ? undefined : args.splice(since, 2)[1];
  const flags = args.filter((arg) => arg.startsWith('--'));
  const unknown = flags.filter((flag) => flag !== '--job-digests' && flag !== '--write-release-shape');
  const positional = args.filter((arg) => !arg.startsWith('--'));
  if (unknown.length > 0 || positional.length > 1 || (since !== -1 && (!revision || revision.startsWith('-') || flags.length > 0))) {
    console.error('usage: check-workflows.mjs [--dir] [repository root or workflow directory] [--job-digests | --write-release-shape | --changed-since <rev>]');
    process.exit(2);
  }
  const given = resolve(positional[0] ?? root);
  // A repository root, or its .github/workflows: check the repository. Anything else is a bare directory of workflows.
  const repository = existsSync(join(given, '.github', 'workflows')) ? given
    : basename(given) === 'workflows' && basename(dirname(given)) === '.github' ? dirname(dirname(given)) : undefined;
  const dir = repository ? join(repository, '.github', 'workflows') : given;
  if (revision !== undefined) {
    // A notice for the owner, not a check: see "The release path is owned" in docs/repo-settings.md.
    const { owned, guards, error } = releasePathChanges(repository ?? given, revision);
    if (error) {
      console.error(`check-workflows: could not compare with ${revision}: ${error}`);
      process.exit(1);
    }
    if (owned.length === 0 && guards.length === 0) {
      console.log(`check-workflows: no owned file and no check changed since ${revision} (owned: ${OWNED_PATHS.join(', ')}; checks: ${GUARD_PATHS.join(', ')})`);
      process.exit(0);
    }
    const capital = (/** @type {string} */ text) => `${text[0]?.toUpperCase()}${text.slice(1)}`;
    const OWNED_WHY = 'These files decide what the job that can obtain the npm identity runs. CODEOWNERS gives them to the owner and the ruleset on main requires a code owner\'s review, but GitHub asks none of a pull request whose author is the code owner, and agent sessions open pull requests as the owner\'s account. The procedure: this pull request is merged only on the owner\'s explicit go-ahead for it. This line is a notice and not a control.';
    const GUARD_WHY = 'These files decide what the checks accept and are not owned, so this pull request is checked by its own copy of them. This line is a reminder and not a control: nothing here blocks the merge.';
    const bar = '='.repeat(78);
    /** @type {string[]} */
    const log = [bar];
    /** @type {string[]} */
    const summary = [];
    for (const [files, notice, why, title] of /** @type {[string[], string, string, string][]} */ ([[owned, OWNED_NOTICE, OWNED_WHY, 'Release path changed'], [guards, GUARD_NOTICE, GUARD_WHY, 'Checks changed']])) {
      if (files.length === 0) continue;
      log.push(notice.toUpperCase(), ...files.map((path) => `  ${path}`), why, bar);
      if (process.env['GITHUB_ACTIONS'] === 'true') log.push(`::warning title=${title}::${notice} (${files.join(', ')})`);
      summary.push(`### ${capital(notice)}`, '', ...files.map((path) => `- \`${path}\``), '', why, '');
    }
    console.log(log.join('\n'));
    if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], summary.join('\n'));
    process.exit(0);
  }
  if (flags.includes('--job-digests')) {
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith('.yml') && entry !== OIDC_WORKFLOW).sort()) {
      const parsed = parseYaml(readFileSync(join(dir, file), 'utf8'));
      const jobs = get(parsed, 'jobs');
      for (const job of jobs?.type === 'map' ? jobs.entries : []) {
        const pin = `${file}#${job.key}`;
        console.log(`${jobDigest(parsed, job.key)}  ${pin}${Object.hasOwn(PINNED_JOBS, pin) ? '  (pinned)' : ''}`);
      }
    }
    process.exit(0);
  }
  if (flags.includes('--write-release-shape')) {
    const shape = shapeOf(parseYaml(readFileSync(join(dir, OIDC_WORKFLOW), 'utf8')));
    writeFileSync(RELEASE_SHAPE_FILE, `${JSON.stringify(shape, null, 2)}\n`);
    console.log(`check-workflows: wrote ${RELEASE_SHAPE_FILE} from ${join(dir, OIDC_WORKFLOW)}. Review the diff: it is what the release will run.`);
  }
  const { files, findings } = repository ? checkRepository(repository) : checkDirectory(dir);
  for (const finding of findings) console.error(`${finding.file}:${finding.line}: [${finding.rule}] ${finding.message}`);
  if (findings.length > 0) {
    console.error(`check-workflows: ${findings.length} finding(s); ${files.length} workflow(s) read`);
    process.exit(1);
  }
  console.log(`check-workflows: ${files.length} workflows (${files.join(', ')})${repository ? `, dependabot.yml, and the ${GITHUB_FILES.length} files allowed under .github/` : ' (a bare directory: nothing around them was checked)'}, 0 findings`);
}
