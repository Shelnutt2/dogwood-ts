// Tests for scripts/check-lockfile.mjs: the committed lockfile passes, and
// each way a dependency could come from somewhere else is refused. Run by
// `npm run lint:workflows`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lockfileProblems, trackedNpmrc } from './check-lockfile.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (/** @type {string} */ file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const INTEGRITY = `sha512-${'A'.repeat(86)}==`;

const manifest = () => ({ name: 'pkg', version: '1.0.0', devDependencies: { dep: '2.0.0', '@scope/tool': '3.1.0' } });
const lock = () => ({
  name: 'pkg',
  version: '1.0.0',
  lockfileVersion: 3,
  packages: {
    '': { name: 'pkg', version: '1.0.0', devDependencies: { dep: '2.0.0', '@scope/tool': '3.1.0' } },
    'node_modules/dep': { version: '2.0.0', resolved: 'https://registry.npmjs.org/dep/-/dep-2.0.0.tgz', integrity: INTEGRITY, dev: true },
    'node_modules/@scope/tool': { version: '3.1.0', resolved: 'https://registry.npmjs.org/@scope/tool/-/tool-3.1.0.tgz', integrity: INTEGRITY, dev: true },
    'node_modules/dep/node_modules/inner': { version: '0.0.1-rc.1', resolved: 'https://registry.npmjs.org/inner/-/inner-0.0.1-rc.1.tgz', integrity: INTEGRITY, dev: true },
  },
});

test("this repository's lockfile passes, and no .npmrc is tracked", () => {
  assert.deepEqual(lockfileProblems(read('package.json'), read('package-lock.json')), []);
  assert.deepEqual(trackedNpmrc(root), []);
});

test('the good fixture passes', () => {
  assert.deepEqual(lockfileProblems(manifest(), lock()), []);
});

/** @type {[string, RegExp, (m: any, l: any) => void][]} */
const BAD = [
  ['a runtime dependency', /"dependencies" must be empty/, (m) => { m.dependencies = { left: '1.0.0' }; }],
  ['an optional dependency', /"optionalDependencies" must be empty/, (m) => { m.optionalDependencies = { left: '1.0.0' }; }],
  ['a bundled dependency', /"bundleDependencies" must be empty/, (m) => { m.bundleDependencies = ['left']; }],
  ['overrides', /"overrides" must be empty/, (m) => { m.overrides = { dep: '9.9.9' }; }],
  ['a caret range', /pin one exact version/, (m) => { m.devDependencies.dep = '^2.0.0'; }],
  ['a dist-tag', /pin one exact version/, (m) => { m.devDependencies.dep = 'latest'; }],
  ['a git dependency', /pin one exact version/, (m) => { m.devDependencies.dep = 'github:evil/dep'; }],
  ['a file dependency', /pin one exact version/, (m) => { m.devDependencies.dep = 'file:../dep'; }],
  ['a tarball URL', /pin one exact version/, (m) => { m.devDependencies.dep = 'https://example.com/dep.tgz'; }],
  ['an npm alias', /pin one exact version/, (m) => { m.devDependencies.dep = 'npm:other@2.0.0'; }],
  ['an old lockfile format', /lockfileVersion is 2/, (_, l) => { l.lockfileVersion = 2; }],
  ['a legacy dependencies section', /legacy "dependencies" section/, (_, l) => { l.dependencies = {}; }],
  ['a lockfile for another version', /name and version differ/, (_, l) => { l.packages[''].version = '0.9.0'; }],
  ['a lockfile for another name', /name and version differ/, (_, l) => { l.name = 'other'; }],
  ['a lockfile out of step with package.json', /devDependencies differ/, (m) => { m.devDependencies.dep = '2.0.1'; }],
  ['a root package with runtime dependencies', /declares runtime dependencies/, (_, l) => { l.packages[''].dependencies = { left: '1.0.0' }; }],
  ['another registry', /expected https:\/\/registry\.npmjs\.org\/dep\/-\/dep-2\.0\.0\.tgz/, (_, l) => { l.packages['node_modules/dep'].resolved = 'https://registry.example.com/dep/-/dep-2.0.0.tgz'; }],
  ['a look-alike registry host', /expected https:\/\/registry\.npmjs\.org\//, (_, l) => { l.packages['node_modules/dep'].resolved = 'https://registry.npmjs.org.example.com/dep/-/dep-2.0.0.tgz'; }],
  ['plain http', /expected https:\/\/registry\.npmjs\.org\//, (_, l) => { l.packages['node_modules/dep'].resolved = 'http://registry.npmjs.org/dep/-/dep-2.0.0.tgz'; }],
  ['the tarball of another package', /expected https:\/\/registry\.npmjs\.org\/dep\/-\/dep-2\.0\.0\.tgz/, (_, l) => { l.packages['node_modules/dep'].resolved = 'https://registry.npmjs.org/evil/-/evil-2.0.0.tgz'; }],
  ['the tarball of another version', /expected https:\/\/registry\.npmjs\.org\/dep\/-\/dep-2\.0\.0\.tgz/, (_, l) => { l.packages['node_modules/dep'].resolved = 'https://registry.npmjs.org/dep/-/dep-2.0.1.tgz'; }],
  ['a git resolution', /expected https:\/\/registry\.npmjs\.org\//, (_, l) => { l.packages['node_modules/dep'].resolved = 'git+ssh://git@github.com/evil/dep.git#0123456789abcdef0123456789abcdef01234567'; }],
  ['a file resolution', /expected https:\/\/registry\.npmjs\.org\//, (_, l) => { l.packages['node_modules/dep'].resolved = 'file:../dep'; }],
  ['no resolved URL', /resolved is undefined/, (_, l) => { delete l.packages['node_modules/dep'].resolved; }],
  ['no integrity', /integrity must be one sha512 value/, (_, l) => { delete l.packages['node_modules/dep'].integrity; }],
  ['a sha1 integrity', /integrity must be one sha512 value/, (_, l) => { l.packages['node_modules/dep'].integrity = 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk='; }],
  ['two integrity values', /integrity must be one sha512 value/, (_, l) => { l.packages['node_modules/dep'].integrity = `${INTEGRITY} ${INTEGRITY}`; }],
  ['a link', /unexpected "link"/, (_, l) => { l.packages['node_modules/dep'].link = true; }],
  ['an install script', /unexpected "hasInstallScript"/, (_, l) => { l.packages['node_modules/dep'].hasInstallScript = true; }],
  ['a bundled package', /unexpected "inBundle"/, (_, l) => { l.packages['node_modules/dep'].inBundle = true; }],
  ['a version range', /is not an exact version/, (_, l) => { l.packages['node_modules/dep'].version = '^2.0.0'; }],
  ['a workspace package', /is not a package under node_modules/, (_, l) => { l.packages['packages/other'] = { version: '1.0.0' }; }],
  ['a path that climbs out', /is not a package under node_modules/, (_, l) => { l.packages['node_modules/../evil'] = { version: '1.0.0' }; }],
  ['no root entry', /no root package entry/, (_, l) => { delete l.packages['']; }],
];

for (const [what, message, change] of BAD) {
  test(`refused: ${what}`, () => {
    const m = manifest();
    const l = lock();
    change(m, l);
    const problems = lockfileProblems(m, l);
    assert.ok(problems.some((problem) => message.test(problem)), `expected ${message}, got: ${problems.join(' | ') || 'no problems'}`);
  });
}
