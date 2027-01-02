// Tests for scripts/release-verify.mjs: version ordering, the registry
// lookup, and the release checks against real git repositories made in a
// temporary directory. Run by `npm run lint:workflows`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  changelogHasSection, compareVersions, distTagFor, fetchPackument, ownerDigest, parseVersion, remoteState, tarballDigests, tarballName,
  toolchainDigests, toolchainProblems, verifyDigest, verifyRelease, versionProblems,
} from './release-verify.mjs';
import { TOOLCHAINS, TOOLCHAIN_SCRIPT, toolchainEnv } from './check-workflows.mjs';

const temp = mkdtempSync(join(tmpdir(), 'release-verify-'));
after(() => rmSync(temp, { recursive: true, force: true }));

/** @param {string} text */
const version = (text) => /** @type {NonNullable<ReturnType<typeof parseVersion>>} */ (parseVersion(text));

test('versions: what is accepted', () => {
  for (const ok of ['0.0.0', '1.2.3', '10.20.30', '1.0.0-rc.1', '1.0.0-alpha', '1.0.0-0.3.7', '1.0.0-x-y.z', '0.0.0-stage', '1.0.0-alpha.1a']) assert.ok(parseVersion(ok), ok);
  for (const bad of ['', '1', '1.2', '1.2.3.4', 'v1.2.3', '01.2.3', '1.02.3', '1.2.03', '1.2.3-', '1.2.3-01', '1.2.3-a..b', '1.2.3+build', '1.2.3 ', ' 1.2.3', '1.2.3\n', '1.2.x', '-1.2.3', '1.2.3-a_b', '99999999999.0.0', `1.2.3-${'a'.repeat(80)}`]) {
    assert.equal(parseVersion(bad), undefined, JSON.stringify(bad));
  }
});

test('versions: Semantic Versioning precedence', () => {
  // The order given in the specification, section 11.
  const ordered = ['0.0.0-stage', '0.9.9', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '1.10.0', '2.0.0-0', '2.0.0'];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      const a = /** @type {string} */ (ordered[i]);
      const b = /** @type {string} */ (ordered[j]);
      assert.equal(compareVersions(version(a), version(b)), Math.sign(i - j), `${a} vs ${b}`);
    }
  }
  assert.equal(distTagFor(version('1.0.0')), 'latest');
  assert.equal(distTagFor(version('1.0.0-rc.1')), 'next');
});

test('versions: what may be published next to what is there', () => {
  /** @type {[string, string[], Record<string, string>, boolean][]} */
  const cases = [
    ['0.1.0', [], {}, true],
    ['0.1.0', ['0.0.0-stage'], { latest: '0.0.0-stage' }, true],
    ['0.1.1', ['0.1.0'], { latest: '0.1.0' }, true],
    ['0.1.0', ['0.1.0'], { latest: '0.1.0' }, false], // already there
    ['0.1.0', ['0.2.0'], { latest: '0.2.0' }, false], // lower than a release
    ['1.2.4', ['1.2.3', '2.0.0'], { latest: '2.0.0' }, false], // a back-port would move `latest` backwards
    ['1.0.0', ['0.9.0', '1.0.0-rc.1', '1.0.0-rc.2'], { latest: '0.9.0', next: '1.0.0-rc.2' }, true],
    ['0.9.1', ['0.9.0', '1.0.0-rc.1'], { latest: '0.9.0', next: '1.0.0-rc.1' }, true], // a release ignores prereleases
    ['1.0.0-rc.1', ['0.9.0'], { latest: '0.9.0' }, true],
    ['1.0.0-rc.2', ['0.9.0', '1.0.0-rc.1'], { latest: '0.9.0', next: '1.0.0-rc.1' }, true],
    ['1.0.0-rc.1', ['0.9.0', '1.0.0-rc.2'], { latest: '0.9.0', next: '1.0.0-rc.2' }, false],
    ['1.0.0-rc.3', ['1.0.0'], { latest: '1.0.0' }, false], // a prerelease of something already released
    ['0.9.0-rc.1', ['1.0.0'], { latest: '1.0.0' }, false],
    ['1.0.0', ['0.9.0'], { latest: '1.5.0' }, false], // the dist-tag alone is ahead
    ['1.0.0', ['0.9.0'], { latest: 'banana' }, false], // cannot compare: refuse
    ['1.0.0', ['0.9.0', 'banana'], { latest: '0.9.0' }, false],
    ['1.0.0-rc.1', [], { next: '1.0.0-rc.1' }, true],
    ['nonsense', [], {}, false],
  ];
  for (const [next, published, tags, ok] of cases) {
    const problems = versionProblems(next, published, tags);
    assert.equal(problems.length === 0, ok, `${next} next to ${JSON.stringify(published)} ${JSON.stringify(tags)}: ${problems.join('; ')}`);
  }
});

test('the changelog needs a dated section for exactly this version', () => {
  const text = '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2027-02-01\n\n- x\n\n## [0.1.0] - 2027-01-05\n';
  assert.ok(changelogHasSection(text, '0.2.0'));
  assert.ok(changelogHasSection(text, '0.1.0'));
  assert.ok(!changelogHasSection(text, '0.3.0'));
  assert.ok(!changelogHasSection(text, 'Unreleased'));
  assert.ok(!changelogHasSection('## [0.1.0]\n', '0.1.0'));
  assert.ok(!changelogHasSection('## [0.1.0] - soon\n', '0.1.0'));
  assert.ok(!changelogHasSection('## [0.1.00] - 2027-01-05\n', '0.1.0'));
  assert.ok(!changelogHasSection('text ## [0.1.0] - 2027-01-05\n', '0.1.0'));
});

test('the tag message may carry one digest line', () => {
  const digest = 'a'.repeat(64);
  assert.deepEqual(ownerDigest('pkg 1.0.0\n'), {});
  assert.deepEqual(ownerDigest(`pkg 1.0.0\n\ntarball-sha256: ${digest}\n`), { digest });
  assert.ok(ownerDigest(`tarball-sha256: ${digest}\ntarball-sha256: ${'b'.repeat(64)}\n`).problem);
  assert.ok(ownerDigest('tarball-sha256: abc\n').problem);
  assert.ok(ownerDigest(`Tarball-SHA256: ${digest}\n`).problem);
  assert.ok(ownerDigest(`tarball-sha256: ${digest.toUpperCase()}\n`).problem);
  assert.ok(ownerDigest(`  tarball-sha256: ${digest}\n`).problem);
  assert.ok(ownerDigest(`tarball-sha256: ${digest} trailing\n`).problem);
});

test('tarball names', () => {
  assert.equal(tarballName('pkg', '1.2.3'), 'pkg-1.2.3.tgz');
  assert.equal(tarballName('@scope/pkg', '1.2.3-rc.1'), 'scope-pkg-1.2.3-rc.1.tgz');
});

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

/** @param {(number | Error | { status: number, body: unknown })[]} answers */
function registry(answers) {
  /** @type {string[]} */
  const asked = [];
  /** @type {any} */
  const fetchImpl = async (/** @type {string} */ url, /** @type {{ redirect?: string }} */ init) => {
    asked.push(url);
    assert.equal(init.redirect, 'error');
    const answer = answers.shift();
    if (answer === undefined) throw new Error('no more answers');
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'number') return { status: answer, json: async () => { throw new Error('no body'); } };
    return { status: answer.status, json: async () => { if (answer.body === undefined) throw new SyntaxError('not JSON'); return answer.body; } };
  };
  return { fetchImpl, asked };
}
const quick = { attempts: 3, waitMs: 1 };

test('the registry: a package that does not exist', async () => {
  const { fetchImpl, asked } = registry([404]);
  assert.deepEqual(await fetchPackument('pkg', { fetchImpl, ...quick }), { exists: false, versions: [], distTags: {} });
  assert.deepEqual(asked, ['https://registry.npmjs.org/pkg']);
});

test('the registry: a package with versions, and a scoped name', async () => {
  const { fetchImpl, asked } = registry([{ status: 200, body: { name: '@s/pkg', versions: { '0.1.0': {}, '0.2.0-rc.1': {} }, 'dist-tags': { latest: '0.1.0', next: '0.2.0-rc.1' } } }]);
  assert.deepEqual(await fetchPackument('@s/pkg', { fetchImpl, ...quick }), { exists: true, versions: ['0.1.0', '0.2.0-rc.1'], distTags: { latest: '0.1.0', next: '0.2.0-rc.1' } });
  assert.deepEqual(asked, ['https://registry.npmjs.org/@s%2fpkg']);
});

test('the registry: errors are retried, and never read as "no versions"', async () => {
  const recovered = registry([500, new Error('socket hang up'), { status: 200, body: { name: 'pkg', versions: { '1.0.0': {} }, 'dist-tags': { latest: '1.0.0' } } }]);
  assert.deepEqual((await fetchPackument('pkg', { fetchImpl: recovered.fetchImpl, ...quick })).versions, ['1.0.0']);
  assert.equal(recovered.asked.length, 3);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([500, 503, 429]).fetchImpl, ...quick }), /after 3 attempt\(s\): HTTP 429/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([new Error('a'), new Error('b'), new Error('ENOTFOUND')]).fetchImpl, ...quick }), /ENOTFOUND/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([302, 302, 302]).fetchImpl, ...quick }), /HTTP 302/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([{ status: 200, body: undefined }]).fetchImpl, ...quick }), /did not answer with JSON/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([{ status: 200, body: { name: 'other', versions: {} } }]).fetchImpl, ...quick }), /answered for "other"/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([{ status: 200, body: { name: 'pkg' } }]).fetchImpl, ...quick }), /no "versions" object/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([{ status: 200, body: { name: 'pkg', versions: [] } }]).fetchImpl, ...quick }), /no "versions" object/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([{ status: 200, body: { name: 'pkg', versions: {}, 'dist-tags': { latest: 1 } } }]).fetchImpl, ...quick }), /malformed "dist-tags"/);
  await assert.rejects(fetchPackument('pkg', { fetchImpl: registry([{ status: 200, body: null }]).fetchImpl, ...quick }), /answered for undefined/);
});

// ---------------------------------------------------------------------------
// The release checks, against real repositories
// ---------------------------------------------------------------------------

let counter = 0;
/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * A remote with `main`, and a clone of it with package 'pkg' at `version`.
 * @param {{ version?: string, changelog?: string, files?: Record<string, string> }} [options]
 */
function repository(options = {}) {
  const { version: v = '0.1.0' } = options;
  const base = join(temp, `repo-${counter++}`);
  const remote = join(base, 'remote.git');
  const work = join(base, 'work');
  mkdirSync(base);
  git(base, ['init', '--quiet', '--bare', remote]);
  git(base, ['init', '--quiet', work]);
  const files = {
    'package.json': JSON.stringify({ name: 'pkg', version: v }),
    'package-lock.json': JSON.stringify({ name: 'pkg', version: v, lockfileVersion: 3, packages: { '': { name: 'pkg', version: v } } }),
    'CHANGELOG.md': options.changelog ?? `# Changelog\n\n## [${v}] - 2027-01-05\n`,
    ...options.files,
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(work, file, '..'), { recursive: true });
    writeFileSync(join(work, file), text);
  }
  git(work, ['add', '-A']);
  git(work, ['commit', '--quiet', '-m', 'release']);
  git(work, ['remote', 'add', 'origin', remote]);
  git(work, ['push', '--quiet', 'origin', 'main']);
  return { remote, work, version: v, tag: `v${v}` };
}

/** @param {ReturnType<typeof repository>} repo @param {string[]} [message] */
function tagIt(repo, message = ['pkg release']) {
  git(repo.work, ['tag', '-a', repo.tag, ...message.flatMap((line) => ['-m', line])]);
  git(repo.work, ['push', '--quiet', 'origin', repo.tag]);
}

const toolchain = { node: 'v24.24.0', npm: '11.21.3' };
const unpublished = async () => ({ exists: false, versions: [], distTags: {} });
/** @param {ReturnType<typeof repository>} repo @param {Record<string, string>} [env] */
const tagEnv = (repo, env = {}) => ({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: repo.tag, EXPECTED_NODE: 'v24.24.0', EXPECTED_NPM: '11.21.3', ...env });
/** @param {ReturnType<typeof repository>} repo @param {Partial<Parameters<typeof verifyRelease>[0]>} [options] */
const verifyTag = (repo, options = {}) => verifyRelease({ mode: 'tag', cwd: repo.work, env: tagEnv(repo), remote: repo.remote, packument: unpublished, toolchain, ...options });

test('tag: an annotated tag on the tip of main, a new version, passes', async () => {
  const repo = repository();
  tagIt(repo);
  const result = await verifyTag(repo);
  assert.deepEqual(result.problems, []);
  assert.equal(result.tag, 'v0.1.0');
  assert.equal(result.name, 'pkg');
  assert.match(result.notes.join('\n'), /does not exist yet/);
  const state = remoteState(repo.work, repo.remote, repo.tag);
  assert.equal(state.main, result.head);
  assert.equal(state.tagCommit, result.head);
  assert.notEqual(state.tagObject, result.head);
});

test('tag: a lightweight tag is refused', async () => {
  const repo = repository();
  git(repo.work, ['tag', repo.tag]);
  git(repo.work, ['push', '--quiet', 'origin', repo.tag]);
  assert.match((await verifyTag(repo)).problems.join('\n'), /lightweight tag/);
});

test('tag: a tag that was never pushed is refused', async () => {
  const repo = repository();
  git(repo.work, ['tag', '-a', repo.tag, '-m', 'x']);
  assert.match((await verifyTag(repo)).problems.join('\n'), /the remote has no tag v0\.1\.0/);
});

test('tag: a commit that is no longer the tip of main is refused', async () => {
  const repo = repository();
  tagIt(repo);
  const released = git(repo.work, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo.work, 'later.txt'), 'x');
  git(repo.work, ['add', '-A']);
  git(repo.work, ['commit', '--quiet', '-m', 'later']);
  git(repo.work, ['push', '--quiet', 'origin', 'main']);
  git(repo.work, ['checkout', '--quiet', '--detach', released]);
  const problems = (await verifyTag(repo)).problems.join('\n');
  assert.match(problems, /is not the tip of main on the remote/);
});

test('tag: a commit that is not on main at all is refused', async () => {
  const repo = repository();
  git(repo.work, ['checkout', '--quiet', '-b', 'side']);
  writeFileSync(join(repo.work, 'side.txt'), 'x');
  git(repo.work, ['add', '-A']);
  git(repo.work, ['commit', '--quiet', '-m', 'side']);
  tagIt(repo);
  assert.match((await verifyTag(repo)).problems.join('\n'), /is not the tip of main on the remote/);
});

test('tag: the checked-out commit must be the tagged one', async () => {
  const repo = repository();
  tagIt(repo);
  writeFileSync(join(repo.work, 'later.txt'), 'x');
  git(repo.work, ['add', '-A']);
  git(repo.work, ['commit', '--quiet', '-m', 'later']);
  git(repo.work, ['push', '--quiet', 'origin', 'main']);
  // HEAD is the new tip of main, but the tag is one commit behind.
  assert.match((await verifyTag(repo)).problems.join('\n'), /but [0-9a-f]{40} is checked out/);
});

test('tag: the tag object comes from the remote, whatever the checkout left under that name', async () => {
  const repo = repository();
  tagIt(repo);
  const remoteTag = remoteState(repo.work, repo.remote, repo.tag).tagObject;
  // Another annotated tag of the same name, made locally and never pushed.
  git(repo.work, ['tag', '-f', '-a', repo.tag, '-m', 'another message']);
  assert.notEqual(git(repo.work, ['rev-parse', `refs/tags/${repo.tag}`]), remoteTag);
  const replaced = await verifyTag(repo);
  assert.deepEqual(replaced.problems, []);
  assert.match(replaced.notes.join('\n'), /fetched the annotated tag v0\.1\.0 from the remote/);
  assert.equal(git(repo.work, ['rev-parse', `refs/tags/${repo.tag}`]), remoteTag);
  // A lightweight copy, which is what an older actions/checkout left for the tag that triggered the run.
  git(repo.work, ['tag', '-f', repo.tag, 'HEAD']);
  assert.deepEqual((await verifyTag(repo)).problems, []);
  assert.equal(git(repo.work, ['rev-parse', `refs/tags/${repo.tag}`]), remoteTag);
  // No local tag at all.
  git(repo.work, ['tag', '-d', repo.tag]);
  assert.deepEqual((await verifyTag(repo)).problems, []);
  assert.equal(git(repo.work, ['rev-parse', `refs/tags/${repo.tag}`]), remoteTag);
});

test('tag: the tag must be v + the version, on a tag ref', async () => {
  const repo = repository();
  tagIt(repo);
  assert.match((await verifyTag(repo, { env: tagEnv(repo, { GITHUB_REF_NAME: 'v0.1.1' }) })).problems.join('\n'), /is not v \+ the package\.json version/);
  assert.match((await verifyTag(repo, { env: tagEnv(repo, { GITHUB_REF_NAME: '0.1.0' }) })).problems.join('\n'), /is not v \+ the package\.json version/);
  assert.match((await verifyTag(repo, { env: tagEnv(repo, { GITHUB_REF_TYPE: 'branch' }) })).problems.join('\n'), /not a tag/);
});

test('tag: the toolchain must be the pinned one', async () => {
  const repo = repository();
  tagIt(repo);
  assert.match((await verifyTag(repo, { toolchain: { node: 'v24.24.1', npm: '11.21.3' } })).problems.join('\n'), /Node is v24\.24\.1, and this job is pinned to v24\.24\.0/);
  assert.match((await verifyTag(repo, { toolchain: { node: 'v24.24.0', npm: '11.22.0' } })).problems.join('\n'), /npm is 11\.22\.0, and this job is pinned to 11\.21\.3/);
  assert.match((await verifyTag(repo, { env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: repo.tag } })).problems.join('\n'), /EXPECTED_NODE and EXPECTED_NPM must be set/);
});

test('tag: the lockfile, the changelog and .npmrc', async () => {
  const lock = repository({ files: { 'package-lock.json': JSON.stringify({ name: 'pkg', version: '0.0.9', lockfileVersion: 3, packages: { '': { name: 'pkg', version: '0.0.9' } } }) } });
  tagIt(lock);
  assert.match((await verifyTag(lock)).problems.join('\n'), /package-lock\.json is for pkg@0\.0\.9/);
  const changelog = repository({ changelog: '# Changelog\n\n## [Unreleased]\n' });
  tagIt(changelog);
  assert.match((await verifyTag(changelog)).problems.join('\n'), /CHANGELOG\.md has no section/);
  const npmrc = repository({ files: { 'sub/.npmrc': 'registry=https://example.invalid/\n' } });
  tagIt(npmrc);
  assert.match((await verifyTag(npmrc)).problems.join('\n'), /an \.npmrc is tracked \(sub\/\.npmrc\)/);
  const name = repository({ files: { 'package.json': JSON.stringify({ name: '../evil', version: '0.1.0' }) } });
  tagIt(name);
  assert.match((await verifyTag(name)).problems.join('\n'), /is not a plain npm package name/);
});

test('tag: the registry decides whether the version may go out', async () => {
  const repo = repository();
  tagIt(repo);
  const has = (/** @type {string[]} */ versions, /** @type {Record<string, string>} */ distTags) => async () => ({ exists: true, versions, distTags });
  assert.deepEqual((await verifyTag(repo, { packument: has(['0.0.0-stage'], { latest: '0.0.0-stage' }) })).problems, []);
  assert.deepEqual((await verifyTag(repo, { packument: has(['0.0.9'], { latest: '0.0.9' }) })).problems, []);
  assert.match((await verifyTag(repo, { packument: has(['0.1.0'], { latest: '0.1.0' }) })).problems.join('\n'), /0\.1\.0 is already published/);
  assert.match((await verifyTag(repo, { packument: has(['0.2.0'], { latest: '0.2.0' }) })).problems.join('\n'), /0\.1\.0 is not greater than 0\.2\.0/);
  assert.match((await verifyTag(repo, { packument: has(['0.0.9'], { latest: '0.3.0' }) })).problems.join('\n'), /would move the dist-tag `latest` backwards from 0\.3\.0/);
  assert.match((await verifyTag(repo, { packument: async () => { throw new Error('could not read https://registry.npmjs.org/pkg after 3 attempt(s): HTTP 503'); } })).problems.join('\n'), /could not check the registry: .*HTTP 503/);
});

test('tag: a prerelease goes to `next` and must exceed everything published', async () => {
  const repo = repository({ version: '0.2.0-rc.1' });
  tagIt(repo);
  const has = (/** @type {string[]} */ versions, /** @type {Record<string, string>} */ distTags) => async () => ({ exists: true, versions, distTags });
  assert.deepEqual((await verifyTag(repo, { packument: has(['0.1.0'], { latest: '0.1.0' }) })).problems, []);
  assert.match((await verifyTag(repo, { packument: has(['0.1.0', '0.2.0'], { latest: '0.2.0' }) })).problems.join('\n'), /a prerelease must be greater than every published version/);
  assert.match((await verifyTag(repo, { packument: has(['0.1.0', '0.2.0-rc.2'], { latest: '0.1.0', next: '0.2.0-rc.2' }) })).problems.join('\n'), /0\.2\.0-rc\.1 is not greater than 0\.2\.0-rc\.2/);
});

test('preflight: the tip of main, on main, clean, and not tagged yet', async () => {
  const repo = repository();
  const preflight = (/** @type {Partial<Parameters<typeof verifyRelease>[0]>} */ options = {}) => verifyRelease({ mode: 'preflight', cwd: repo.work, env: {}, packument: unpublished, ...options });
  const ok = await preflight();
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.tag, 'v0.1.0');
  writeFileSync(join(repo.work, 'untracked.txt'), 'x');
  assert.match((await preflight()).problems.join('\n'), /uncommitted changes/);
  git(repo.work, ['add', '-A']);
  git(repo.work, ['commit', '--quiet', '-m', 'not pushed']);
  assert.match((await preflight()).problems.join('\n'), /is not the tip of main on the remote/);
  git(repo.work, ['push', '--quiet', 'origin', 'main']);
  assert.deepEqual((await preflight()).problems, []);
  git(repo.work, ['checkout', '--quiet', '-b', 'side']);
  assert.match((await preflight()).problems.join('\n'), /you are on side, not main/);
  git(repo.work, ['checkout', '--quiet', 'main']);
  tagIt(repo);
  assert.match((await preflight()).problems.join('\n'), /already exists on the remote/);
});

test('digest: one tarball with the expected name; the tag message is checked when it carries a digest', () => {
  const bytes = Buffer.from('not really a tarball');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const packed = (/** @type {string} */ base, /** @type {string[]} */ names) => {
    const dir = join(base, 'packed');
    mkdirSync(dir);
    for (const name of names) writeFileSync(join(dir, name), bytes);
    return dir;
  };

  const plain = repository();
  tagIt(plain);
  const dir = packed(join(plain.work, '..'), ['pkg-0.1.0.tgz']);
  const digests = tarballDigests(plain.work, dir);
  assert.deepEqual(digests.problems, []);
  assert.equal(digests.sha256, sha256);
  assert.equal(digests.sha1, createHash('sha1').update(bytes).digest('hex'));
  assert.equal(digests.integrity, `sha512-${createHash('sha512').update(bytes).digest('base64')}`);
  const unsigned = verifyDigest({ cwd: plain.work, dir, env: tagEnv(plain) });
  assert.deepEqual(unsigned.problems, []);
  assert.equal(unsigned.sha256, sha256);
  assert.match(unsigned.lines.join('\n'), /carries no `tarball-sha256:` line/);
  assert.deepEqual(verifyDigest({ cwd: plain.work, dir, env: {} }).problems, [], 'outside a tag run (CI) the tag is not read');

  const extra = repository();
  assert.match(tarballDigests(extra.work, packed(join(extra.work, '..'), ['pkg-0.1.0.tgz', 'other.tgz'])).problems.join('\n'), /expected exactly one file/);
  const wrong = repository();
  assert.match(tarballDigests(wrong.work, packed(join(wrong.work, '..'), ['pkg-0.1.1.tgz'])).problems.join('\n'), /expected exactly one file, pkg-0\.1\.0\.tgz/);
  assert.match(tarballDigests(wrong.work, join(wrong.work, 'missing')).problems.join('\n'), /found: nothing/);

  const agreeing = repository();
  tagIt(agreeing, ['pkg 0.1.0', `tarball-sha256: ${sha256}`]);
  const agreed = verifyDigest({ cwd: agreeing.work, dir: packed(join(agreeing.work, '..'), ['pkg-0.1.0.tgz']), env: tagEnv(agreeing) });
  assert.deepEqual(agreed.problems, []);
  assert.match(agreed.lines.join('\n'), /equals the `tarball-sha256:` line of the tag message/);

  const differing = repository();
  tagIt(differing, ['pkg 0.1.0', `tarball-sha256: ${'0'.repeat(64)}`]);
  assert.match(verifyDigest({ cwd: differing.work, dir: packed(join(differing.work, '..'), ['pkg-0.1.0.tgz']), env: tagEnv(differing) }).problems.join('\n'), /the tag message says the tarball's SHA-256 is 0{64}, but this job built/);

  const malformed = repository();
  tagIt(malformed, ['pkg 0.1.0', 'tarball-sha256: nope']);
  assert.match(verifyDigest({ cwd: malformed.work, dir: packed(join(malformed.work, '..'), ['pkg-0.1.0.tgz']), env: tagEnv(malformed) }).problems.join('\n'), /mentions tarball-sha256 but not as a line/);

  const lightweight = repository();
  git(lightweight.work, ['tag', lightweight.tag]);
  assert.match(verifyDigest({ cwd: lightweight.work, dir: packed(join(lightweight.work, '..'), ['pkg-0.1.0.tgz']), env: tagEnv(lightweight) }).problems.join('\n'), /could not read the annotated tag/);
});

// ---------------------------------------------------------------------------
// The toolchain by content
// ---------------------------------------------------------------------------

/** A directory laid out like a Node installation: bin/node, bin/npm -> the CLI, lib/node_modules/npm/... */
function fakeNode(/** @type {string} */ name, /** @type {Record<string, string>} */ npmFiles, node = '#!/bin/sh\necho v0.0.0\n') {
  const root = join(temp, name);
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'bin', 'node'), node, { mode: 0o755 });
  for (const [path, text] of Object.entries(npmFiles)) {
    mkdirSync(join(root, 'lib', 'node_modules', 'npm', path, '..'), { recursive: true });
    writeFileSync(join(root, 'lib', 'node_modules', 'npm', path), text, { mode: 0o755 });
  }
  symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', join(root, 'bin', 'npm'));
  return root;
}
const NPM_FILES = { 'bin/npm-cli.js': '#!/bin/sh\necho 0.0.0\n', 'package.json': '{}\n', 'lib/a.js': 'a\n', 'lib/B.js': 'b\n', 'lib/a-b.js': 'c\n', 'lib/a/b.js': 'd\n', 'node_modules/x/index.js': 'e\n', 'lib/_z.js': 'f\n' };

test('toolchain digests: the JavaScript computes what sha256sum computes', () => {
  const root = fakeNode('node-a', NPM_FILES);
  const found = toolchainDigests(join(root, 'bin', 'node'));
  assert.deepEqual(found.problems, []);
  assert.equal(found.files, Object.keys(NPM_FILES).length);
  assert.equal(found.nodeSha256, createHash('sha256').update('#!/bin/sh\necho v0.0.0\n').digest('hex'));
  // The npm version is the one that npm's own package.json states, not what an `npm` on the PATH would say.
  assert.equal(found.npmVersion, undefined);
  assert.equal(toolchainDigests(join(fakeNode('node-versioned', { ...NPM_FILES, 'package.json': '{"version":"1.2.3"}\n' }), 'bin', 'node')).npmVersion, '1.2.3');
  assert.equal(toolchainDigests(join(fakeNode('node-unversioned', { ...NPM_FILES, 'package.json': 'not JSON' }), 'bin', 'node')).npmVersion, undefined);
  const shell = spawnSync('bash', ['--noprofile', '--norc', '-c', 'sha256sum bin/node | cut -d " " -f 1; cd lib/node_modules/npm && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d " " -f 1'], { encoding: 'utf8', cwd: root });
  assert.equal(shell.stdout, `${found.nodeSha256}\n${found.npmSha256}\n`);
});

/**
 * Runs the workflows' install step on an archive made from `root`, with a
 * `curl` that hands that archive over. Everything in the archive that runs
 * leaves a line in `ran`.
 * @param {string} name @param {(tree: string) => void} [change] Alters the tree after its digest was taken.
 * @param {Record<string, string>} [expected]
 */
function install(name, change, expected = {}) {
  const work = join(temp, `install-${name}`), tree = join(work, 'node-v0.0.0-linux-x64'), archive = join(work, 'served.tar.xz');
  const ran = join(work, 'ran'), path = join(work, 'github-path'), runner = join(work, 'runner'), tools = join(work, 'tools');
  for (const dir of [join(tree, 'bin'), runner, tools]) mkdirSync(dir, { recursive: true });
  for (const tool of ['node', 'npm']) writeFileSync(join(tree, 'bin', tool), `#!/bin/sh\necho ${tool} >> "${ran}"\necho ${tool === 'node' ? 'v' : ''}0.0.0\n`, { mode: 0o755 });
  const pack = () => {
    const made = spawnSync('tar', ['-cJf', archive, '--sort=name', '--mtime=@0', '-C', work, 'node-v0.0.0-linux-x64'], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    return createHash('sha256').update(readFileSync(archive)).digest('hex');
  };
  const sha256 = pack();
  if (change) { change(tree); assert.notEqual(pack(), sha256, 'the change must reach the archive'); }
  writeFileSync(path, '');
  writeFileSync(join(tools, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(work, 'curl-args')}"\nwhile [ "$1" != --output ]; do shift; done\ncp "${archive}" "$2"\n`, { mode: 0o755 });
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', TOOLCHAIN_SCRIPT], {
    encoding: 'utf8', env: { PATH: `${tools}:/usr/bin:/bin`, RUNNER_TEMP: runner, GITHUB_PATH: path, EXPECTED_NODE: 'v0.0.0', EXPECTED_NPM: '0.0.0', NODE_ARCHIVE_SHA256: sha256, ...expected },
  });
  const left = readdirSync(runner).flatMap((dir) => readdirSync(join(runner, dir)));
  return { ...result, ran: existsSync(ran) ? readFileSync(ran, 'utf8') : '', path: readFileSync(path, 'utf8'), left, curl: readFileSync(join(work, 'curl-args'), 'utf8').split('\n') };
}

test('the install step: the pinned archive is installed and put first on the PATH', () => {
  const good = install('good');
  assert.equal(good.status, 0, `${good.stdout}${good.stderr}`);
  assert.equal(good.ran, 'node\nnpm\n');
  assert.match(good.path, /^\/.*\/toolchain\.[A-Za-z0-9]{8}\/node-v0\.0\.0-linux-x64\/bin\n$/);
  assert.ok(good.curl.includes('https://nodejs.org/dist/v0.0.0/node-v0.0.0-linux-x64.tar.xz') && good.curl.includes('=https') && good.curl[0] === '--disable', good.curl.join(' '));
});

test('the install step: nothing of an archive with another digest is unpacked or runs', () => {
  const fake = '#!/bin/sh\necho planted >> /dev/null\nexit 0\n';
  /** @type {[string, ((tree: string) => void) | undefined, Record<string, string>][]} */
  const cases = [
    ['binary', (tree) => writeFileSync(join(tree, 'bin', 'node'), fake, { mode: 0o755 }), {}],
    // The two ways past the check this one replaced (G-36, third pass): npm's global configuration, and the tools that compare.
    ['npmrc', (tree) => { mkdirSync(join(tree, 'etc')); writeFileSync(join(tree, 'etc', 'npmrc'), 'strict-ssl=false\n'); }, {}],
    ['sha256sum', (tree) => writeFileSync(join(tree, 'bin', 'sha256sum'), fake, { mode: 0o755 }), {}],
    ['link', (tree) => symlinkSync('/etc/hostname', join(tree, 'link')), {}],
    ['digest', undefined, { NODE_ARCHIVE_SHA256: '0'.repeat(64) }],
  ];
  for (const [name, change, expected] of cases) {
    const bad = install(name, change, expected);
    assert.equal(bad.status, 1, name);
    assert.match(bad.stdout, /::error::the archive is not the one pinned for Node v0\.0\.0/, name);
    assert.deepEqual([bad.ran, bad.path, bad.left], ['', '', ['node-v0.0.0-linux-x64.tar.xz']], name);
  }
});

test('the install step: another version than the job names is refused, and nothing reaches the PATH', () => {
  const npm = install('npm-version', undefined, { EXPECTED_NPM: '9.9.9' });
  assert.match(npm.stdout, /::error::npm is 0\.0\.0, and this job is pinned to 9\.9\.9/);
  assert.deepEqual([npm.status, npm.path], [1, '']);
  // The archive's own directory is named after the version, so another Node version has no such directory.
  const other = install('node-version', undefined, { EXPECTED_NODE: 'v9.9.9' });
  assert.notEqual(other.status, 0);
  assert.equal(other.path, '');
});

test('toolchain digests: any change to npm or to node changes them, and a link is refused', () => {
  const base = toolchainDigests(join(fakeNode('node-b', NPM_FILES), 'bin', 'node'));
  const differs = (/** @type {string} */ name, /** @type {Record<string, string>} */ files, /** @type {string} */ [node] = []) => {
    const found = toolchainDigests(join(fakeNode(name, files, node), 'bin', 'node'));
    return { node: found.nodeSha256 !== base.nodeSha256, npm: found.npmSha256 !== base.npmSha256, problems: found.problems };
  };
  assert.deepEqual(differs('node-same', NPM_FILES), { node: false, npm: false, problems: [] });
  assert.deepEqual(differs('node-byte', { ...NPM_FILES, 'lib/a.js': 'a \n' }), { node: false, npm: true, problems: [] });
  assert.deepEqual(differs('node-added', { ...NPM_FILES, 'lib/extra.js': '' }), { node: false, npm: true, problems: [] });
  const { 'lib/a.js': removed, ...fewer } = NPM_FILES;
  assert.equal(removed, 'a\n');
  assert.deepEqual(differs('node-removed', fewer), { node: false, npm: true, problems: [] });
  assert.deepEqual(differs('node-renamed', { ...fewer, 'lib/a2.js': 'a\n' }), { node: false, npm: true, problems: [] });
  assert.deepEqual(differs('node-binary', NPM_FILES, ['#!/bin/sh\necho v0.0.1\n']), { node: true, npm: false, problems: [] });
  const linked = fakeNode('node-link', NPM_FILES);
  symlinkSync('/etc/hostname', join(linked, 'lib', 'node_modules', 'npm', 'lib', 'link'));
  assert.match(toolchainDigests(join(linked, 'bin', 'node')).problems.join(' '), /neither a file nor a directory/);
  const bare = join(temp, 'node-bare');
  mkdirSync(join(bare, 'bin'), { recursive: true });
  writeFileSync(join(bare, 'bin', 'node'), 'x');
  assert.match(toolchainDigests(join(bare, 'bin', 'node')).problems.join(' '), /there is no npm at/);
});

test('toolchain: a pinned version is compared by content, anything else is said not to be', () => {
  const [version, pins] = /** @type {[string, { npm: string, archiveSha256: string, nodeSha256: string, npmSha256: string }]} */ (Object.entries(TOOLCHAINS)[0]);
  const found = { node: '/x/bin/node', npmDir: '/x/lib/node_modules/npm', nodeSha256: pins.nodeSha256, npmSha256: pins.npmSha256, files: 3, problems: [] };
  const check = (/** @type {object} */ overrides = {}, /** @type {object} */ options = {}) => toolchainProblems({ version: `v${version}`, platform: 'linux', arch: 'x64', digests: () => ({ ...found, ...overrides }), npm: () => pins.npm, ...options });
  assert.deepEqual(check().problems, []);
  assert.match(check().note, /are the pinned ones by content/);
  assert.match(check({ nodeSha256: '0'.repeat(64) }).problems.join(' '), /the node binary at \/x\/bin\/node is not the one pinned/);
  assert.match(check({ npmSha256: '0'.repeat(64) }).problems.join(' '), /the npm at \/x\/lib\/node_modules\/npm is not the one pinned/);
  assert.match(check({}, { npm: () => '0.0.1' }).problems.join(' '), /the npm in use is 0\.0\.1/);
  // Describing an installation that is not the one in use leaves the npm in use out of it.
  assert.deepEqual(check({}, { npm: false }).problems, []);
  assert.match(check({ npmSha256: '0'.repeat(64) }, { npm: false }).problems.join(' '), /is not the one pinned/);
  assert.equal(check({ problems: ['x is neither a file nor a directory'] }).problems.length, 1);
  // Another version, or the pinned version on another platform, is not compared, and the note says so.
  for (const options of [{ version: 'v0.0.1' }, { platform: 'darwin' }, { arch: 'arm64' }]) {
    const other = check({ nodeSha256: '0'.repeat(64) }, options);
    assert.deepEqual(other.problems, []);
    assert.match(other.note, /is not one of the pinned toolchains .* so its content is not compared here/);
  }
  // The variables a workflow step is given are these pins.
  assert.deepEqual(toolchainEnv(version), { EXPECTED_NODE: `v${version}`, EXPECTED_NPM: pins.npm, NODE_ARCHIVE_SHA256: pins.archiveSha256 });
});
