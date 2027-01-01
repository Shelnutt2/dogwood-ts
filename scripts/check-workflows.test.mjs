// Self-test for scripts/check-workflows.mjs: every rule has at least one bad
// fixture that makes it fire, the good fixtures and the real workflows are
// clean, and near-misses that are fine stay fine. Run by `npm run lint:workflows`.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { YamlSubsetError, checkDirectory, checkWorkflow, parseYaml } from './check-workflows.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';

const CI = `# A workflow that satisfies every rule.
name: CI

on:
  pull_request:
  push:
    branches:
      - main

permissions: {}

concurrency:
  group: ci-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  test:
    name: Test (Node \${{ matrix.node }})
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    permissions:
      contents: read # check out
    strategy:
      matrix:
        node: ['22', '24']
    steps:
      - name: Check out
        uses: actions/checkout@${SHA} # v7.0.1
        with:
          persist-credentials: false
      - name: Set up Node
        uses: actions/setup-node@${SHA} # v7.2.0
        with:
          node-version: \${{ matrix.node }}
          package-manager-cache: false
      - name: Test
        env:
          TITLE: \${{ github.event.pull_request.title }}
          GH_TOKEN: \${{ github.token }}
        run: |
          set -euo pipefail
          env NODE_ENV=test npm test
          tar -xzf archive.tar.gz
          echo "$TITLE"
      - name: Upload
        uses: actions/upload-artifact@${SHA} # v7.0.2
        with:
          name: report
          path: reports/summary.txt
`;

const RELEASE = `name: Release

on:
  push:
    tags:
      - 'v*'

permissions: {}

jobs:
  build:
    name: Build
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    permissions:
      contents: read
    outputs:
      sha256: \${{ steps.pack.outputs.sha256 }}
    steps:
      - uses: actions/checkout@${SHA} # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - run: npm ci --ignore-scripts
      - id: pack
        run: npm run pack:check -- --out release-artifact
      - uses: actions/upload-artifact@${SHA} # v7.0.2
        with:
          name: npm-tarball
          path: release-artifact/dogwood-ts-*.tgz

  publish:
    name: Publish
    needs: build
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    environment:
      name: npm-publish
      url: https://www.npmjs.com/package/dogwood-ts
    permissions:
      id-token: write # trusted publishing
    steps:
      - uses: actions/setup-node@${SHA} # v7.2.0
        with:
          node-version: '24'
          package-manager-cache: false
      - uses: actions/download-artifact@${SHA} # v8.0.2
        with:
          name: npm-tarball
          path: release-artifact
      - env:
          EXPECTED_SHA256: \${{ needs.build.outputs.sha256 }}
        run: |
          set -euo pipefail
          # never npm ci here
          echo "$EXPECTED_SHA256  release-artifact/dogwood-ts.tgz" | sha256sum --check --strict -
          npm --version
          npm publish release-artifact/dogwood-ts.tgz --provenance --access public --ignore-scripts
`;

/** Replaces exactly one occurrence, so a fixture cannot silently stop changing anything. */
function swap(text, from, to) {
  const parts = text.split(from);
  assert.equal(parts.length, 2, `fixture anchor must occur exactly once: ${JSON.stringify(from)}`);
  return parts.join(to);
}
const ci = (from, to) => swap(CI, from, to);
const release = (from, to) => swap(RELEASE, from, to);
const rules = (file, text) => [...new Set(checkWorkflow(file, text).map((finding) => finding.rule))].sort();

const RUN = `          echo "$TITLE"\n`;
const CHECKOUT = `uses: actions/checkout@${SHA} # v7.0.1`;

/** [what the fixture does wrong, rule that must fire, file name, workflow text] */
const BAD = [
  // The checker must be able to read the file.
  ['an anchor', 'yaml-subset', 'ci.yml', ci('    permissions:\n      contents: read # check out', '    permissions: &perms\n      contents: read')],
  ['an alias', 'yaml-subset', 'ci.yml', ci('      contents: read # check out', '      contents: *level')],
  ['a flow mapping', 'yaml-subset', 'ci.yml', ci('permissions: {}', 'permissions: { contents: read }')],
  ['a tab in indentation', 'yaml-subset', 'ci.yml', ci('    timeout-minutes: 10', '\ttimeout-minutes: 10')],
  ['a multi-line plain scalar', 'yaml-subset', 'ci.yml', ci('name: CI\n', 'name: CI\n  and more\n')],
  ['a duplicate key', 'yaml-subset', 'ci.yml', ci('permissions: {}', 'permissions: {}\npermissions: write-all')],
  ['a quoted key', 'yaml-subset', 'ci.yml', ci('permissions: {}', '"permissions": {}')],
  ['a merge key', 'yaml-subset', 'ci.yml', ci('    timeout-minutes: 10', '    <<: *defaults\n    timeout-minutes: 10')],
  ['a second document', 'yaml-subset', 'ci.yml', `${CI}---\nname: other\n`],
  ['a tagged value', 'yaml-subset', 'ci.yml', ci('    timeout-minutes: 10', '    timeout-minutes: !!int 10')],
  ['no jobs', 'structure', 'ci.yml', 'name: x\non: push\npermissions: {}\n'],
  ['a job without steps', 'structure', 'ci.yml', 'name: x\non: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n'],

  // permissions: {} at the top, minimum per job.
  ['no top-level permissions', 'top-level-permissions', 'ci.yml', ci('permissions: {}\n', '')],
  ['top-level read-all', 'top-level-permissions', 'ci.yml', ci('permissions: {}', 'permissions: read-all')],
  ['top-level scopes', 'top-level-permissions', 'ci.yml', ci('permissions: {}', 'permissions:\n  contents: read')],
  ['job write-all', 'job-permissions', 'ci.yml', ci('    permissions:\n      contents: read # check out', '    permissions: write-all')],
  ['an invalid permission level', 'job-permissions', 'ci.yml', ci('      contents: read # check out', '      contents: admin')],

  // Triggers.
  ['pull_request_target as a key', 'forbidden-trigger', 'ci.yml', ci('  pull_request:\n', '  pull_request_target:\n')],
  ['workflow_run as a key', 'forbidden-trigger', 'ci.yml', ci('  pull_request:\n', '  workflow_run:\n    workflows:\n      - CI\n')],
  ['pull_request_target in a list', 'forbidden-trigger', 'ci.yml', ci('on:\n  pull_request:\n  push:\n    branches:\n      - main\n', 'on: [push, pull_request_target]\n')],
  ['workflow_run as the only trigger', 'forbidden-trigger', 'ci.yml', ci('on:\n  pull_request:\n  push:\n    branches:\n      - main\n', 'on: workflow_run\n')],

  // Pinned, allowlisted actions.
  ['a tag reference', 'pinned-uses', 'ci.yml', ci(CHECKOUT, 'uses: actions/checkout@v7')],
  ['a branch reference', 'pinned-uses', 'ci.yml', ci(CHECKOUT, 'uses: actions/checkout@main')],
  ['a short SHA', 'pinned-uses', 'ci.yml', ci(CHECKOUT, 'uses: actions/checkout@0123456 # v7.0.1')],
  ['an upper-case SHA', 'pinned-uses', 'ci.yml', ci(CHECKOUT, `uses: actions/checkout@${SHA.toUpperCase()} # v7.0.1`)],
  ['a SHA without a version comment', 'pinned-uses', 'ci.yml', ci(CHECKOUT, `uses: actions/checkout@${SHA}`)],
  ['a version comment that is not a version', 'pinned-uses', 'ci.yml', ci(CHECKOUT, `uses: actions/checkout@${SHA} # latest`)],
  ['a quoted reference that hides the comment', 'pinned-uses', 'ci.yml', ci(CHECKOUT, `uses: "actions/checkout@${SHA} # v7.0.1"`)],
  ['a local action', 'pinned-uses', 'ci.yml', ci(CHECKOUT, 'uses: ./.github/actions/setup')],
  ['a docker reference', 'pinned-uses', 'ci.yml', ci(CHECKOUT, 'uses: docker://alpine:3.20')],
  ['an action that is not on the allowlist', 'action-allowlist', 'ci.yml', ci(CHECKOUT, `uses: evil-corp/checkout@${SHA} # v7.0.1`)],
  ['a reusable workflow', 'reusable-workflow', 'ci.yml', `${CI}  other:\n    uses: actions/reusable/.github/workflows/x.yml@${SHA} # v1.0.0\n`],
  ['a job container', 'container', 'ci.yml', ci('    timeout-minutes: 10', '    timeout-minutes: 10\n    container: node:24')],
  ['service containers', 'container', 'ci.yml', ci('    timeout-minutes: 10', '    timeout-minutes: 10\n    services:\n      db:\n        image: postgres:17')],

  // No injection.
  ['an expression in a run script', 'expression-in-run', 'ci.yml', ci(RUN, '          echo "${{ github.event.pull_request.title }}"\n')],
  ['an expression in a one-line run', 'expression-in-run', 'ci.yml', `${CI}      - run: echo \${{ github.head_ref }}\n`],
  ['even a harmless expression in a run script', 'expression-in-run', 'ci.yml', ci(RUN, '          echo ${{ matrix.node }}\n')],
  ['an expression in a github-script body', 'expression-in-run', 'ci.yml', `${CI}      - uses: actions/github-script@${SHA} # v8.0.0\n        with:\n          script: console.log("\${{ github.event.issue.title }}")\n`],

  // Checkout credentials.
  ['checkout with no inputs', 'checkout-credentials', 'ci.yml', ci(`${CHECKOUT}\n        with:\n          persist-credentials: false\n`, `${CHECKOUT}\n`)],
  ['checkout with persist-credentials: true', 'checkout-credentials', 'ci.yml', ci('persist-credentials: false', 'persist-credentials: true')],
  ['checkout with a quoted "false "', 'checkout-credentials', 'ci.yml', ci('persist-credentials: false', "persist-credentials: 'false '")],

  // id-token: write only in the publish job of release.yml.
  ['id-token: write in a CI job', 'id-token', 'ci.yml', ci('      contents: read # check out', '      contents: read\n      id-token: write')],
  ['id-token: write in the release build job', 'id-token', 'release.yml', release('    permissions:\n      contents: read\n', '    permissions:\n      contents: read\n      id-token: write\n')],
  ['a publish job with id-token in another workflow', 'id-token', 'ci.yml', release('name: Release', 'name: Not the release workflow')],
  ['a deployment environment outside the publish job', 'environment', 'ci.yml', ci('    timeout-minutes: 10', '    timeout-minutes: 10\n    environment: npm-publish')],
  ['the environment on the release build job', 'environment', 'release.yml', release('    timeout-minutes: 20', '    timeout-minutes: 20\n    environment: npm-publish')],

  // Runners.
  ['a self-hosted runner', 'runner', 'ci.yml', ci('runs-on: ubuntu-24.04', 'runs-on: self-hosted')],
  ['a self-hosted runner in a list', 'runner', 'ci.yml', ci('runs-on: ubuntu-24.04', 'runs-on: [self-hosted, linux]')],
  ['a runner chosen by an expression', 'runner', 'ci.yml', ci('runs-on: ubuntu-24.04', 'runs-on: ${{ matrix.os }}')],
  ['a runner group', 'runner', 'ci.yml', ci('    runs-on: ubuntu-24.04', '    runs-on:\n      group: big-runners')],
  ['no runner', 'runner', 'ci.yml', ci('    runs-on: ubuntu-24.04\n', '')],
  ['no timeout', 'timeout', 'ci.yml', ci('    timeout-minutes: 10\n', '')],

  // No tracing, no environment dumps.
  ['set -x', 'env-dump', 'ci.yml', ci(RUN, '          set -x\n')],
  ['set -euxo pipefail', 'env-dump', 'ci.yml', ci('          set -euo pipefail\n', '          set -euxo pipefail\n')],
  ['set -e -x', 'env-dump', 'ci.yml', ci(RUN, '          set -e -x\n')],
  ['set -o xtrace', 'env-dump', 'ci.yml', ci(RUN, '          set -o xtrace\n')],
  ['set -eu -o pipefail -x', 'env-dump', 'ci.yml', ci(RUN, '          set -eu -o pipefail -x\n')],
  ['bash -x', 'env-dump', 'ci.yml', ci(RUN, '          bash -x ./script.sh\n')],
  ['sh -ex after &&', 'env-dump', 'ci.yml', ci(RUN, '          cd x && sh -ex ./script.sh\n')],
  ['a tracing shell', 'env-dump', 'ci.yml', ci('        run: |\n          set -euo pipefail', '        shell: bash -x {0}\n        run: |\n          set -euo pipefail')],
  ['printenv', 'env-dump', 'ci.yml', ci(RUN, '          printenv\n')],
  ['printenv of one variable', 'env-dump', 'ci.yml', ci(RUN, '          printenv GH_TOKEN\n')],
  ['bare env', 'env-dump', 'ci.yml', ci(RUN, '          env\n')],
  ['env piped to sort', 'env-dump', 'ci.yml', ci(RUN, '          env | sort\n')],
  ['env after a semicolon', 'env-dump', 'ci.yml', ci(RUN, '          echo start; env > dump.txt\n')],
  ['env in a command substitution', 'env-dump', 'ci.yml', ci(RUN, '          echo "$(env)"\n')],
  ['a one-line run: env', 'env-dump', 'ci.yml', `${CI}      - run: env\n`],
  ['export -p', 'env-dump', 'ci.yml', ci(RUN, '          export -p\n')],
  ['declare -p', 'env-dump', 'ci.yml', ci(RUN, '          declare -p\n')],
  ['bare set', 'env-dump', 'ci.yml', ci(RUN, '          set | grep TOKEN\n')],
  ['/proc/self/environ', 'env-dump', 'ci.yml', ci(RUN, '          cat /proc/self/environ\n')],
  ['toJSON(secrets)', 'env-dump', 'ci.yml', ci('TITLE: ${{ github.event.pull_request.title }}', 'TITLE: ${{ toJSON(env) }}')],
  ['toJSON(github)', 'env-dump', 'ci.yml', ci('TITLE: ${{ github.event.pull_request.title }}', 'TITLE: ${{ toJSON(github) }}')],

  // No secrets, no npm token.
  ['a secret reference', 'secrets', 'ci.yml', ci('GH_TOKEN: ${{ github.token }}', 'GH_TOKEN: ${{ secrets.DEPLOY_KEY }}')],
  ['an indexed secret reference', 'secrets', 'ci.yml', ci('GH_TOKEN: ${{ github.token }}', "GH_TOKEN: ${{ secrets['DEPLOY_KEY'] }}")],
  ['secrets.GITHUB_TOKEN', 'secrets', 'ci.yml', ci('GH_TOKEN: ${{ github.token }}', 'GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}')],
  ['secrets: inherit', 'secrets', 'ci.yml', ci('    timeout-minutes: 10', '    timeout-minutes: 10\n    secrets: inherit')],
  ['NODE_AUTH_TOKEN', 'secrets', 'ci.yml', ci('GH_TOKEN: ${{ github.token }}', 'NODE_AUTH_TOKEN: ${{ github.token }}')],
  ['NPM_TOKEN in a script', 'secrets', 'ci.yml', ci(RUN, '          echo "//registry.npmjs.org/:_authToken=$NPM_TOKEN" > .npmrc\n')],

  // Artifacts.
  ['uploading .', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: .')],
  ['uploading ./', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: ./')],
  ['uploading the workspace by expression', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: ${{ github.workspace }}')],
  ['uploading **', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', "path: '**'")],
  ['uploading ./**/*', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', "path: './**/*'")],
  ['uploading .npmrc', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: .npmrc')],
  ['uploading .npmrc among other paths', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: |\n            reports/summary.txt\n            ~/.npmrc')],
  ['uploading from the home directory', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: /home/runner/work')],
  ['uploading a parent directory', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: ../')],
  ['uploading .git', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: .git/config')],
  ['uploading with no path', 'artifact-path', 'ci.yml', ci('          path: reports/summary.txt\n', '')],
  ['including hidden files', 'artifact-path', 'ci.yml', ci('path: reports/summary.txt', 'path: reports/summary.txt\n          include-hidden-files: true')],

  // Caches.
  ['actions/cache', 'cache', 'ci.yml', `${CI}      - uses: actions/cache@${SHA} # v5.0.0\n        with:\n          path: node_modules\n          key: x\n`],
  ['actions/cache/restore in the release', 'cache', 'release.yml', release('      - run: npm ci --ignore-scripts\n', `      - uses: actions/cache/restore@${SHA} # v5.0.0\n        with:\n          path: node_modules\n          key: x\n      - run: npm ci --ignore-scripts\n`)],
  ['setup-node cache: npm', 'cache', 'ci.yml', ci('          package-manager-cache: false', '          package-manager-cache: false\n          cache: npm')],
  ['setup-node cache in the release', 'cache', 'release.yml', release('          package-manager-cache: false', '          package-manager-cache: false\n          cache: npm')],
  ['setup-node with automatic caching left on', 'cache', 'ci.yml', ci('          package-manager-cache: false\n', '')],

  // The release workflow and the publish job.
  ['a manual release trigger', 'release-shape', 'release.yml', release("  push:\n    tags:\n      - 'v*'\n", "  push:\n    tags:\n      - 'v*'\n  workflow_dispatch:\n")],
  ['a release from a branch push', 'release-shape', 'release.yml', release("    tags:\n      - 'v*'\n", "    tags:\n      - 'v*'\n    branches:\n      - main\n")],
  ['a release from any tag', 'release-shape', 'release.yml', release("      - 'v*'", "      - '*'")],
  ['a publish job without the environment', 'release-shape', 'release.yml', release('    environment:\n      name: npm-publish\n      url: https://www.npmjs.com/package/dogwood-ts\n', '')],
  ['a publish job in another environment', 'release-shape', 'release.yml', release('      name: npm-publish', '      name: staging')],
  ['a publish job that does not wait for the build', 'release-shape', 'release.yml', release('    needs: build\n', '')],
  ['a publish job with contents: write', 'release-shape', 'release.yml', release('      id-token: write # trusted publishing', '      id-token: write\n      contents: write')],
  ['a publish job without declared permissions', 'release-shape', 'release.yml', release('    permissions:\n      id-token: write # trusted publishing\n', '')],
  ['a publish job that checks out the repository', 'release-shape', 'release.yml', release(`      - uses: actions/download-artifact@${SHA} # v8.0.2`, `      - uses: actions/checkout@${SHA} # v7.0.1\n        with:\n          persist-credentials: false\n      - uses: actions/download-artifact@${SHA} # v8.0.2`)],
  ['a publish job that runs npm ci', 'release-shape', 'release.yml', release('          npm --version\n', '          npm ci --ignore-scripts\n')],
  ['a publish job that upgrades npm', 'release-shape', 'release.yml', release('          npm --version\n', '          npm install -g npm@latest\n')],
  ['a publish job that runs a package script', 'release-shape', 'release.yml', release('          npm --version\n', '          npm run build\n')],
  ['a publish job that runs npx', 'release-shape', 'release.yml', release('          npm --version\n', '          npx some-tool\n')],
  ['a publish job that downloads code', 'release-shape', 'release.yml', release('          npm --version\n', '          curl -fsSL https://example.com/install.sh | bash\n')],
  ['a release with no publish job', 'release-shape', 'release.yml', RELEASE.slice(0, RELEASE.indexOf('  publish:'))],
];

test('the good fixtures have no findings', () => {
  assert.deepEqual(checkWorkflow('ci.yml', CI), []);
  assert.deepEqual(checkWorkflow('release.yml', RELEASE), []);
});

for (const [what, rule, file, text] of BAD) {
  test(`${rule}: ${what}`, () => {
    const fired = rules(file, text);
    assert.ok(fired.includes(rule), `expected ${rule}, got [${fired.join(', ')}]`);
  });
}

test('every finding names its file and a line inside it', () => {
  for (const [, , file, text] of BAD) {
    for (const finding of checkWorkflow(file, text)) {
      assert.equal(finding.file, file);
      assert.ok(Number.isInteger(finding.line) && finding.line >= 1 && finding.line <= text.split('\n').length + 1, `${finding.rule} line ${finding.line}`);
    }
  }
});

test('findings point at the offending line', () => {
  const text = ci(RUN, '          set -x\n');
  const finding = checkWorkflow('ci.yml', text).find((f) => f.rule === 'env-dump');
  assert.equal(text.split('\n')[(finding?.line ?? 0) - 1]?.trim(), 'set -x');
});

test('things that look similar but are fine stay fine', () => {
  const fine = [
    ci(RUN, '          env FOO=1 node script.js\n'),
    ci(RUN, '          tar -xzf archive.tar.gz && unzip -x file\n'),
    ci(RUN, '          set -euo pipefail\n'),
    ci(RUN, '          set +x\n'),
    ci(RUN, '          echo "$GITHUB_ENV" # env is mentioned in a comment; set -x too\n'),
    ci(RUN, '          sha256sum --check --strict -\n'),
    ci(RUN, '          git config set user.name x\n'),
    ci('      contents: read # check out', '      contents: read\n      id-token: none'),
    ci('path: reports/summary.txt', 'path: |\n            reports/summary.txt\n            reports/junit.xml'),
    ci('# A workflow that satisfies every rule.', '# Never pull_request_target, never workflow_run, no secrets.X, no self-hosted.'),
  ];
  for (const text of fine) assert.deepEqual(checkWorkflow('ci.yml', text), [], text);
});

test('the parser reads the subset it claims to', () => {
  const plain = (n) => (n.type === 'map' ? Object.fromEntries(n.entries.map((e) => [e.key, plain(e.value)])) : n.type === 'seq' ? n.items.map(plain) : n.value);
  const doc = plain(parseYaml([
    'a: 1 # one',
    "b: 'it''s'",
    'c: "x # not a comment\\n"',
    'd: [p, \'q, r\', "s"] # list',
    'e: {}',
    'f: []',
    'g:',
    'h:',
    '- 1',
    '- k: v',
    '  l:',
    '    - m',
    'i: |',
    '  line 1',
    '',
    '    line 3 # kept',
    'j: >-',
    '  folded',
    'k: ${{ a[0] == \'x\' && b || c }}',
    'l: [\'${{ x }}\', ${{ fromJSON(y)[0] }}, z]',
  ].join('\n')));
  assert.deepEqual(doc, {
    a: '1', b: "it's", c: 'x # not a comment\n', d: ['p', 'q, r', 's'], e: {}, f: [], g: null,
    h: ['1', { k: 'v', l: ['m'] }], i: 'line 1\n\n  line 3 # kept', j: 'folded',
    k: "${{ a[0] == 'x' && b || c }}", l: ['${{ x }}', '${{ fromJSON(y)[0] }}', 'z'],
  });
  const a = parseYaml('a: 1 # one');
  assert.equal(a.type === 'map' && a.entries[0]?.value.type === 'scalar' && a.entries[0].value.comment, 'one');
  for (const bad of ['a: &x 1', 'a: *x', 'a: !!str 1', 'a: {b: 1}', 'a: [1, [2]]', '? a\n: b', 'a: 1\n b: 2', 'a:\n\t- 1', 'a: "unterminated', 'a: b: c', '- a\nb: 1', 'a: |2\n  x', '']) {
    assert.throws(() => parseYaml(bad), YamlSubsetError, JSON.stringify(bad));
  }
});

test('every rule the checker can report has a bad fixture here', () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'check-workflows.mjs'), 'utf8');
  const defined = new Set([...source.matchAll(/\brule: '([a-z-]+)'|\breport\([^,]+, '([a-z-]+)'/g)].map((m) => m[1] ?? m[2]));
  const covered = new Set([...BAD.map(([, rule]) => rule), 'workflow-files']);
  assert.deepEqual([...defined].sort(), [...covered].sort());
});

test('the directory check refuses stray files, local actions and an empty directory', () => {
  const temp = mkdtempSync(join(tmpdir(), 'check-workflows-'));
  try {
    const workflows = join(temp, '.github', 'workflows');
    mkdirSync(workflows, { recursive: true });
    assert.deepEqual(checkDirectory(workflows).findings.map((f) => f.rule), ['workflow-files'], 'empty directory');
    assert.deepEqual(checkDirectory(join(temp, 'missing')).findings.map((f) => f.rule), ['workflow-files'], 'missing directory');
    writeFileSync(join(workflows, 'ci.yml'), CI);
    writeFileSync(join(workflows, 'release.yml'), RELEASE);
    assert.deepEqual(checkDirectory(workflows), { files: ['ci.yml', 'release.yml'], findings: [] });
    writeFileSync(join(workflows, 'sneaky.yaml'), CI.replace('permissions: {}', 'permissions: write-all'));
    assert.deepEqual(checkDirectory(workflows).findings.map((f) => f.rule), ['workflow-files'], 'a .yaml file is not silently skipped');
    rmSync(join(workflows, 'sneaky.yaml'));
    mkdirSync(join(temp, '.github', 'actions', 'setup'), { recursive: true });
    assert.deepEqual(checkDirectory(workflows).findings.map((f) => f.rule), ['workflow-files'], 'local actions');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("this repository's workflows have no findings", () => {
  const dir = join(dirname(dirname(fileURLToPath(import.meta.url))), '.github', 'workflows');
  const { files, findings } = checkDirectory(dir);
  assert.deepEqual(findings, []);
  for (const expected of ['ci.yml', 'codeql.yml', 'dependency-review.yml', 'release.yml', 'scorecard.yml', 'workflow-lint.yml']) {
    assert.ok(files.includes(expected), `${expected} is missing`);
  }
});

test("this repository's release workflow is the one place with id-token: write", () => {
  const dir = join(dirname(dirname(fileURLToPath(import.meta.url))), '.github', 'workflows');
  const holders = checkDirectory(dir).files.filter((file) => /^\s*id-token:\s*write\b/m.test(readFileSync(join(dir, file), 'utf8')));
  assert.deepEqual(holders, ['release.yml']);
});
