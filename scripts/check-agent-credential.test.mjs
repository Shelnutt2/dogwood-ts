// Tests for scripts/check-agent-credential.mjs with canned API answers: a
// collaborator's credential passes; the owner's, an admin's, and any answer
// that does not settle the question fail. The command line is run against a
// stand-in for `gh`, to show what it prints and that it prints no token.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { credentialProblems, credentialSource, remoteNote } from './check-agent-credential.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = { owner: 'Owner', repo: 'project' };
const COLLABORATOR = { admin: false, maintain: false, push: true, triage: true, pull: true };
const OWNER = { admin: true, maintain: true, push: true, triage: true, pull: true };

/** @param {unknown} user @param {unknown} repository */
const answers = (user, repository) => (/** @type {string} */ path) => {
  const body = path === 'user' ? user : path === 'repos/Owner/project' ? repository : new Error(`unexpected request: ${path}`);
  if (body instanceof Error) throw body;
  return body;
};

test('a collaborator that is not the owner passes, and the facts say who it is', () => {
  const { facts, problems } = credentialProblems(REPOSITORY, answers({ login: 'project-agent', type: 'User' }, { permissions: COLLABORATOR }));
  assert.deepEqual(problems, []);
  assert.deepEqual(facts, ['authenticated as project-agent (User)', 'on Owner/project it has: push, triage, pull']);
});

test("the owner's credential fails, on both counts", () => {
  const { facts, problems } = credentialProblems(REPOSITORY, answers({ login: 'Owner', type: 'User' }, { permissions: OWNER }));
  assert.equal(problems.length, 2);
  assert.match(problems[0] ?? '', /the repository owner's own \(Owner\)/);
  assert.match(problems[1] ?? '', /has the admin role on Owner\/project/);
  assert.deepEqual(facts, ['authenticated as Owner (User)', 'on Owner/project it has: admin, maintain, push, triage, pull']);
});

test('the owner is recognised whatever the case of the login', () => {
  const { problems } = credentialProblems(REPOSITORY, answers({ login: 'owner', type: 'User' }, { permissions: COLLABORATOR }));
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /owner's own/);
});

test('another account with the admin role fails', () => {
  const { problems } = credentialProblems(REPOSITORY, answers({ login: 'project-agent', type: 'User' }, { permissions: OWNER }));
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /admin role/);
});

test('an answer that does not settle the question does not pass', () => {
  const user = { login: 'project-agent', type: 'User' };
  // No permissions at all: what an unauthenticated request for a public repository gets.
  for (const repository of [{}, { permissions: null }, { permissions: 'all' }, { permissions: {} }, { permissions: { admin: 'false' } }, { permissions: { push: true } }, null, 'text']) {
    assert.equal(credentialProblems(REPOSITORY, answers(user, repository)).problems.length, 1, JSON.stringify(repository));
  }
  for (const who of [{}, { login: '' }, { login: 7 }, null, 'text']) {
    assert.ok(credentialProblems(REPOSITORY, answers(who, { permissions: COLLABORATOR })).problems.length >= 1, JSON.stringify(who));
  }
});

test('a request that fails is a problem, and the other answer is still reported', () => {
  const failing = (/** @type {string} */ path) => {
    if (path === 'user') throw new Error('HTTP 401: Bad credentials (https://api.github.com/user)\nmore');
    return { permissions: COLLABORATOR };
  };
  const { facts, problems } = credentialProblems(REPOSITORY, failing);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /could not read GET \/user: HTTP 401: Bad credentials/);
  assert.ok(!(problems[0] ?? '').includes('more'));
  assert.deepEqual(facts, ['on Owner/project it has: push, triage, pull']);
  const both = credentialProblems(REPOSITORY, () => { throw new Error('could not run gh'); });
  assert.equal(both.problems.length, 2);
  assert.deepEqual(both.facts, []);
});

test('only these two paths are read', () => {
  /** @type {string[]} */
  const asked = [];
  credentialProblems(REPOSITORY, (path) => { asked.push(path); return path === 'user' ? { login: 'a' } : { permissions: COLLABORATOR }; });
  assert.deepEqual(asked, ['user', 'repos/Owner/project']);
});

test('the source of the credential is named, never shown', () => {
  assert.equal(credentialSource({ GH_TOKEN: 'ghp_secretsecret', GITHUB_TOKEN: 'other' }), 'the variable GH_TOKEN');
  assert.equal(credentialSource({ GITHUB_TOKEN: 'ghp_secretsecret' }), 'the variable GITHUB_TOKEN');
  assert.match(credentialSource({}), /gh's stored login/);
  assert.match(credentialSource({ GH_TOKEN: '' }), /gh's stored login/);
});

test('the note about the remote', () => {
  assert.match(remoteNote('git@github.com:Owner/project.git') ?? '', /over SSH/);
  assert.match(remoteNote('ssh://git@github.com/Owner/project.git') ?? '', /over SSH/);
  assert.match(remoteNote('https://github.com/Owner/project.git') ?? '', /over HTTPS/);
  assert.equal(remoteNote(undefined), undefined);
  assert.equal(remoteNote('/srv/git/project.git'), undefined);
});

test('the command line: what it prints for a collaborator and for the owner, and no token either way', () => {
  const temp = mkdtempSync(join(tmpdir(), 'check-agent-credential-'));
  const TOKEN = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
  // A stand-in for gh: it answers the two GETs from variables and refuses everything else.
  const gh = join(temp, 'gh');
  writeFileSync(gh, [
    '#!/bin/sh',
    '[ "$1" = "api" ] && [ "$2" = "-H" ] && [ "$#" = "4" ] || { echo "unexpected gh call: $*" >&2; exit 2; }',
    'case "$4" in',
    '  user) printf \'%s\' "$STUB_USER" ;;',
    '  repos/*/*) printf \'%s\' "$STUB_REPOSITORY" ;;',
    '  *) echo "unexpected path: $4" >&2; exit 2 ;;',
    'esac',
    '',
  ].join('\n'));
  chmodSync(gh, 0o755);
  const run = (/** @type {unknown} */ user, /** @type {unknown} */ repository) => spawnSync(process.execPath, [join(here, 'check-agent-credential.mjs')], {
    encoding: 'utf8',
    env: { PATH: `${temp}:${process.env['PATH'] ?? ''}`, GH_TOKEN: TOKEN, STUB_USER: JSON.stringify(user), STUB_REPOSITORY: JSON.stringify(repository) },
  });
  try {
    const agent = run({ login: 'project-agent', type: 'User' }, { permissions: COLLABORATOR });
    assert.equal(agent.status, 0, agent.stderr);
    assert.match(agent.stdout, /the GitHub credential comes from the variable GH_TOKEN/);
    assert.match(agent.stdout, /authenticated as project-agent \(User\)/);
    assert.match(agent.stdout, /not the owner of [^ ]+ and not an admin of it/);

    const owner = run({ login: 'Shelnutt2', type: 'User' }, { permissions: OWNER });
    assert.equal(owner.status, 1);
    assert.match(owner.stdout, /authenticated as Shelnutt2 \(User\)/);
    assert.match(owner.stderr, /this is not a credential for an agent session \(2 problem\(s\)\)/);
    assert.match(owner.stderr, /A separate identity for agent sessions/);

    const anonymous = run({ login: 'project-agent', type: 'User' }, {});
    assert.equal(anonymous.status, 1);
    for (const result of [agent, owner, anonymous]) assert.ok(!`${result.stdout}${result.stderr}`.includes(TOKEN) && !/ghp_/.test(`${result.stdout}${result.stderr}`));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
