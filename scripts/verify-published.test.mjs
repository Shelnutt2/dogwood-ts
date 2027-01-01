// Tests for scripts/verify-published.mjs with a statement shaped like the
// ones the npm registry serves (read from a real package on 2027-01-01). The
// live check needs a published version and is not run here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { provenanceProblems, provenanceStatement } from './verify-published.mjs';

const SHA512 = 'ab'.repeat(64);
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const expected = { name: 'pkg', version: '1.2.3', sha512: SHA512, repository: 'owner/repo', workflow: '.github/workflows/release.yml', ref: 'refs/tags/v1.2.3', commit: COMMIT };
const statement = () => ({
  _type: 'https://in-toto.io/Statement/v1',
  subject: [{ name: 'pkg:npm/pkg@1.2.3', digest: { sha512: SHA512 } }],
  predicateType: 'https://slsa.dev/provenance/v1',
  predicate: {
    buildDefinition: {
      buildType: 'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
      externalParameters: { workflow: { ref: 'refs/tags/v1.2.3', repository: 'https://github.com/owner/repo', path: '.github/workflows/release.yml' } },
      internalParameters: { github: { event_name: 'push', repository_id: '1', repository_owner_id: '2' } },
      resolvedDependencies: [{ uri: 'git+https://github.com/owner/repo@refs/tags/v1.2.3', digest: { gitCommit: COMMIT } }],
    },
    runDetails: { builder: { id: 'https://github.com/actions/runner/github-hosted' }, metadata: { invocationId: 'https://github.com/owner/repo/actions/runs/1/attempts/1' } },
  },
});
const wrap = (/** @type {unknown} */ s, predicateType = 'https://slsa.dev/provenance/v1') => ({ predicateType, bundle: { dsseEnvelope: { payloadType: 'application/vnd.in-toto+json', payload: Buffer.from(JSON.stringify(s)).toString('base64') } } });

test('a statement about these bytes, this repository, workflow, tag and commit passes', () => {
  assert.deepEqual(provenanceProblems(statement(), expected), []);
  const { commit: _, ...withoutCommit } = expected;
  assert.deepEqual(provenanceProblems(statement(), withoutCommit), []);
  const scoped = statement();
  /** @type {any} */ (scoped.subject[0]).name = 'pkg:npm/%40scope/pkg@1.2.3';
  assert.deepEqual(provenanceProblems(scoped, { ...expected, name: '@scope/pkg' }), []);
});

/** @type {[string, RegExp, (s: any) => void][]} */
const WRONG = [
  ['other bytes', /the subject's sha512/, (s) => { s.subject[0].digest.sha512 = 'cd'.repeat(64); }],
  ['another package', /the subject is "pkg:npm\/other@1\.2\.3"/, (s) => { s.subject[0].name = 'pkg:npm/other@1.2.3'; }],
  ['another version', /the subject is/, (s) => { s.subject[0].name = 'pkg:npm/pkg@1.2.4'; }],
  ['a second subject', /2 subjects/, (s) => { s.subject.push(s.subject[0]); }],
  ['a fork', /the repository is "https:\/\/github\.com\/evil\/repo"/, (s) => { s.predicate.buildDefinition.externalParameters.workflow.repository = 'https://github.com/evil/repo'; }],
  ['another workflow file', /the workflow is "\.github\/workflows\/other\.yml"/, (s) => { s.predicate.buildDefinition.externalParameters.workflow.path = '.github/workflows/other.yml'; }],
  ['a branch, not the tag', /the ref is "refs\/heads\/main"/, (s) => { s.predicate.buildDefinition.externalParameters.workflow.ref = 'refs/heads/main'; }],
  ['another tag', /the ref is "refs\/tags\/v1\.2\.4"/, (s) => { s.predicate.buildDefinition.externalParameters.workflow.ref = 'refs/tags/v1.2.4'; }],
  ['a manual run', /the triggering event is "workflow_dispatch"/, (s) => { s.predicate.buildDefinition.internalParameters.github.event_name = 'workflow_dispatch'; }],
  ['another commit', /the commit is/, (s) => { s.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = 'f'.repeat(40); }],
  ['another source', /the source is/, (s) => { s.predicate.buildDefinition.resolvedDependencies[0].uri = 'git+https://github.com/evil/repo@refs/tags/v1.2.3'; }],
  ['two sources', /2 sources/, (s) => { s.predicate.buildDefinition.resolvedDependencies.push({}); }],
  ['a self-hosted builder', /the builder is/, (s) => { s.predicate.runDetails.builder.id = 'https://github.com/actions/runner/self-hosted'; }],
  ['a run of another repository', /not a workflow run of owner\/repo/, (s) => { s.predicate.runDetails.metadata.invocationId = 'https://github.com/evil/repo/actions/runs/1/attempts/1'; }],
  ['another build type', /the build type is/, (s) => { s.predicate.buildDefinition.buildType = 'https://example.invalid/'; }],
  ['another predicate', /predicateType is/, (s) => { s.predicateType = 'https://slsa.dev/provenance/v0.2'; }],
  ['an empty statement', /the repository is undefined/, (s) => { for (const key of Object.keys(s)) delete s[key]; }],
];
for (const [what, message, change] of WRONG) {
  test(`refused: a statement naming ${what}`, () => {
    const s = statement();
    change(s);
    const problems = provenanceProblems(s, expected);
    assert.ok(problems.some((problem) => message.test(problem)), `expected ${message}, got: ${problems.join(' | ') || 'no problems'}`);
  });
}

test('a statement with no commit is refused even when no commit is expected', () => {
  const s = statement();
  /** @type {any} */ (s.predicate.buildDefinition.resolvedDependencies[0]).digest = {};
  const { commit: _, ...withoutCommit } = expected;
  assert.match(provenanceProblems(s, withoutCommit).join('\n'), /names no commit/);
});

test('the provenance statement is found among the attestations and decoded', () => {
  const publish = wrap({ predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1' }, 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1');
  assert.deepEqual(provenanceStatement({ attestations: [publish, wrap(statement())] }), statement());
  assert.throws(() => provenanceStatement({ attestations: [publish] }), /found 0/);
  assert.throws(() => provenanceStatement({ attestations: [wrap(statement()), wrap(statement())] }), /found 2/);
  assert.throws(() => provenanceStatement({}), /found 0/);
  assert.throws(() => provenanceStatement({ attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: {} }] }), /not an in-toto statement/);
});
