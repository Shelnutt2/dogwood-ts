// Tests for scripts/check-release-path.mjs against scratch repositories: what
// it reports for each file of the release path, that it reads the remote's
// main and not the local branch, and that it says what it is not.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pullRequestOf, releasePathState, report } from './check-release-path.mjs';
import { OWNED_PATHS } from './check-workflows.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'check-release-path-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const sha256 = (/** @type {string} */ text) => createHash('sha256').update(text).digest('hex');
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_DATE: '2027-01-01T12:00:00Z', GIT_COMMITTER_DATE: '2027-01-01T12:00:00Z' };

/** @param {string} cwd @param {...string} args */
function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: ENV });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** @param {string} root @param {string} path @param {string} text */
function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A "GitHub" (a bare repository) and a clone of it, with the three files committed over three pull requests. */
function scratch(/** @type {string} */ name) {
  const origin = join(temp, `${name}-origin.git`);
  const work = join(temp, `${name}-work`);
  mkdirSync(origin);
  git(origin, 'init', '--quiet', '--bare');
  git(temp, 'clone', '--quiet', origin, work);
  write(work, 'package.json', JSON.stringify({ name: 'project', repository: { type: 'git', url: 'git+https://github.com/Owner/project.git' } }));
  write(work, '.github/workflows/release.yml', 'one\n');
  write(work, '.github/CODEOWNERS', 'owners\n');
  git(work, 'add', '--all');
  git(work, 'commit', '--quiet', '--message', 'Workflows (#2)');
  write(work, 'scripts/release-shape.json', '{}\n');
  write(work, '.github/workflows/release.yml', 'two\n');
  git(work, 'add', '--all');
  git(work, 'commit', '--quiet', '--message', 'Pin the shape of the release (#9)');
  write(work, 'README.md', 'unrelated\n');
  git(work, 'add', '--all');
  git(work, 'commit', '--quiet', '--message', 'Something else (#10)');
  git(work, 'push', '--quiet', 'origin', 'HEAD:main');
  return { origin, work };
}

const cli = (/** @type {string[]} */ ...args) => spawnSync(process.execPath, [join(here, 'check-release-path.mjs'), ...args], { encoding: 'utf8', env: ENV });

test('the pull request number is the one GitHub puts at the end of a squash subject, and nothing else', () => {
  assert.equal(pullRequestOf('Own the release path (#17)'), '17');
  assert.equal(pullRequestOf('Revert "x (#3)" (#21)'), '21');
  for (const subject of ['no number', 'fixes #12', '(#12) in front', 'trailing (#12) text', '(#0)', '(#012)', '(# 12)', '(#12) ']) assert.equal(pullRequestOf(subject), undefined, subject);
});

test('each file of the release path: every commit that touched it, newest first, and the digest of its content', () => {
  const { work } = scratch('state');
  const state = releasePathState(work);
  assert.deepEqual(state.problems, []);
  assert.equal(state.tip, git(work, 'rev-parse', 'origin/main'));
  assert.deepEqual(state.files.map((file) => file.path), OWNED_PATHS);
  const [release, owners, shape] = state.files;
  assert.deepEqual(release?.commits.map((entry) => [entry.date, entry.subject, entry.pull]), [['2027-01-01', 'Pin the shape of the release (#9)', '9'], ['2027-01-01', 'Workflows (#2)', '2']]);
  assert.deepEqual(owners?.commits.map((entry) => entry.pull), ['2']);
  assert.deepEqual(shape?.commits.map((entry) => entry.pull), ['9']);
  assert.deepEqual([release?.sha256, owners?.sha256, shape?.sha256], [sha256('two\n'), sha256('owners\n'), sha256('{}\n')]);
  assert.match(String(release?.commits[0]?.commit), /^[0-9a-f]{40}$/);
});

test('it reads the remote\'s main: a local commit and an edited working tree do not show, a pushed one does after the fetch', () => {
  const { origin, work } = scratch('remote');
  const before = cli('--no-fetch', work);
  assert.equal(before.status, 0, before.stderr);
  // Local only: committed on the local branch and edited again in the working tree.
  write(work, '.github/workflows/release.yml', 'local\n');
  git(work, 'commit', '--quiet', '--all', '--message', 'local, not pushed (#98)');
  write(work, 'scripts/release-shape.json', 'edited\n');
  const local = cli('--no-fetch', work);
  assert.equal(local.stdout, before.stdout);
  // Someone else pushes to main: seen only once fetched, and the command fetches unless told not to.
  const other = join(temp, 'remote-other');
  git(temp, 'clone', '--quiet', origin, other);
  write(other, '.github/CODEOWNERS', 'changed\n');
  git(other, 'commit', '--quiet', '--all', '--message', 'Change who owns the release path');
  git(other, 'push', '--quiet', 'origin', 'HEAD:main');
  assert.equal(cli('--no-fetch', work).stdout, before.stdout);
  const fetched = cli(work);
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.ok(fetched.stdout.includes(`check-release-path: origin/main is ${git(other, 'rev-parse', 'HEAD')}`));
  assert.ok(fetched.stdout.includes(`  sha256 at origin/main: ${sha256('changed\n')}`));
  assert.match(fetched.stdout, /newest {2}[0-9a-f]{7} {2}2027-01-01 {2}NO PULL REQUEST NUMBER IN THE SUBJECT {2}"Change who owns the release path"/);
  assert.ok(!fetched.stdout.includes('local, not pushed'));
  // The fetch moved only the record of the remote: the local branch and the working tree are as they were.
  assert.equal(git(work, 'log', '-1', '--format=%s'), 'local, not pushed (#98)');
  assert.equal(git(work, 'status', '--porcelain'), 'M scripts/release-shape.json');
});

test('what it prints: the three addresses for the browser, and that it is not the check to trust', () => {
  const { work } = scratch('report');
  const state = releasePathState(work);
  const text = report({ owner: 'Owner', repo: 'project' }, 'origin/main', state).join('\n');
  for (const path of OWNED_PATHS) assert.ok(text.includes(`  in a browser: https://github.com/Owner/project/commits/main/${path}`), path);
  assert.match(text, /newest {2}[0-9a-f]{7} {2}2027-01-01 {2}pull request #9 {2}"Pin the shape of the release \(#9\)"\n {10}[0-9a-f]{7} {2}2027-01-01 {2}pull request #2 {2}"Workflows \(#2\)"/);
  assert.match(text, /This output is a convenience: it is repository code reading a local clone, and a pull request can change it\./);
  assert.match(text, /The pages on github\.com, opened in a browser, are the check to trust\./);
  assert.doesNotMatch(text, /\bOK\b|verified|passed/i);
});

test('a subject cannot forge a line of the report', () => {
  const { work } = scratch('forged');
  write(work, '.github/CODEOWNERS', 'again\n');
  git(work, 'commit', '--quiet', '--all', '--message', 'x (#5)"\n  newest  0000000  2027-01-01  pull request #1  "reviewed');
  git(work, 'push', '--quiet', 'origin', 'HEAD:main');
  const owners = releasePathState(work).files[1];
  // git folds a subject's lines into one, and the report quotes it as JSON: one line, and no pull request number.
  assert.equal(owners?.commits.length, 2);
  assert.equal(owners?.commits[0]?.pull, undefined);
  const lines = report({ owner: 'Owner', repo: 'project' }, 'origin/main', releasePathState(work)).filter((line) => line.includes('0000000'));
  assert.equal(lines.length, 1);
  assert.match(String(lines[0]), /^ {2}newest {2}[0-9a-f]{7} {2}2027-01-01 {2}NO PULL REQUEST NUMBER IN THE SUBJECT {2}"/);
});

test('a missing file, a missing ref, a failed fetch and a wrong argument are errors', () => {
  const { work } = scratch('errors');
  git(work, 'rm', '--quiet', 'scripts/release-shape.json');
  git(work, 'commit', '--quiet', '--message', 'Remove the shape (#11)');
  git(work, 'push', '--quiet', 'origin', 'HEAD:main');
  const gone = releasePathState(work);
  assert.deepEqual(gone.problems, ['scripts/release-shape.json does not exist at origin/main']);
  assert.equal(gone.files[2]?.sha256, undefined);
  const missing = cli('--no-fetch', work);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /sha256 at origin\/main: the file is not there/);
  assert.match(missing.stderr, /1 problem\(s\):\n {2}- scripts\/release-shape\.json does not exist at origin\/main/);

  assert.deepEqual(releasePathState(work, 'origin/nowhere'), { tip: undefined, files: [], problems: [`origin/nowhere is not a commit in ${work}`] });

  git(work, 'remote', 'set-url', 'origin', join(temp, 'no-such-remote.git'));
  const unreachable = cli(work);
  assert.equal(unreachable.status, 1);
  assert.match(unreachable.stderr, /could not fetch main from origin/);
  assert.match(unreachable.stderr, /Nothing is reported from a stale copy/);
  assert.equal(unreachable.stdout, '');

  for (const args of [['--fetch'], ['a', 'b'], ['--no-fetch', '--verbose']]) assert.equal(cli(...args).status, 2, args.join(' '));
});
