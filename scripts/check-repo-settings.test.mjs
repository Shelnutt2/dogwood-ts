// Tests for scripts/check-repo-settings.mjs with canned API answers: the
// documented settings pass, and each weakened setting is reported. The live
// comparison needs the owner's `gh` and is not run here.
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expectedSettings, repositoryOf, settingsProblems } from './check-repo-settings.mjs';

const check = (/** @type {string} */ context) => ({ context, integration_id: 15368 });
/**
 * The answers GitHub gave for this repository on 2027-01-01, reduced to the fields read, with one difference:
 * `require_code_owner_review` is true here and was false then. It is switched on when the pull request that
 * narrowed CODEOWNERS to the release path has merged, and the check expects it from then on.
 */
const live = () => /** @type {Record<string, any>} */ ({
  '': {
    private: false, default_branch: 'main', archived: false, allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false, allow_auto_merge: false, delete_branch_on_merge: true,
    security_and_analysis: { secret_scanning: { status: 'enabled' }, secret_scanning_push_protection: { status: 'enabled' }, dependabot_security_updates: { status: 'enabled' }, secret_scanning_validity_checks: { status: 'disabled' } },
  },
  'actions/permissions': { enabled: true, allowed_actions: 'selected', selected_actions_url: 'https://example.invalid', sha_pinning_required: true },
  'actions/permissions/selected-actions': { github_owned_allowed: true, patterns_allowed: ['ossf/scorecard-action@*'], verified_allowed: false },
  'actions/permissions/workflow': { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
  'actions/permissions/fork-pr-contributor-approval': { approval_policy: 'all_external_contributors' },
  'rulesets?includes_parents=false': [
    { id: 1, name: 'main: pull requests only, no force-push', target: 'branch', enforcement: 'active' },
    { id: 3, name: 'release tags: immutable, no bypass', target: 'tag', enforcement: 'active' },
    { id: 2, name: 'release tags: only admins create', target: 'tag', enforcement: 'active' },
  ],
  'rulesets/1': {
    target: 'branch', enforcement: 'active', conditions: { ref_name: { exclude: [], include: ['~DEFAULT_BRANCH'] } }, bypass_actors: [], current_user_can_bypass: 'never',
    rules: [
      { type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_linear_history' },
      { type: 'pull_request', parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, required_reviewers: [], require_code_owner_review: true, require_last_push_approval: false, required_review_thread_resolution: false, allowed_merge_methods: ['squash'] } },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: ['CI passed', 'Repository invariants', 'zizmor', 'actionlint', 'Analyze (javascript-typescript)', 'Analyze (actions)', 'Review dependency changes'].map(check) } },
    ],
  },
  'rulesets/2': { target: 'tag', enforcement: 'active', conditions: { ref_name: { exclude: [], include: ['refs/tags/v*'] } }, rules: [{ type: 'creation' }], bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] },
  'rulesets/3': { target: 'tag', enforcement: 'active', conditions: { ref_name: { exclude: [], include: ['refs/tags/v*'] } }, rules: [{ type: 'update' }, { type: 'deletion' }, { type: 'non_fast_forward' }], bypass_actors: [] },
  'environments/npm-publish': {
    can_admins_bypass: false, deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    protection_rules: [{ type: 'required_reviewers', prevent_self_review: false, reviewers: [{ type: 'User', reviewer: { login: 'owner' } }] }, { type: 'branch_policy' }],
  },
  'environments/npm-publish/deployment-branch-policies': { total_count: 1, branch_policies: [{ name: 'v*', type: 'tag' }] },
  'actions/secrets': { total_count: 0, secrets: [] },
  'actions/variables': { total_count: 0, variables: [] },
  'environments/npm-publish/secrets': { total_count: 0, secrets: [] },
  'environments/npm-publish/variables': { total_count: 0, variables: [] },
  'dependabot/secrets': { total_count: 0, secrets: [] },
  'actions/runners': { total_count: 0, runners: [] },
  'vulnerability-alerts': null,
  'automated-security-fixes': { enabled: true, paused: false },
  'private-vulnerability-reporting': { enabled: true },
  'code-scanning/default-setup': { state: 'not-configured' },
  'collaborators?affiliation=all': [{ login: 'owner', role_name: 'admin' }],
});

/** @param {Record<string, any>} answers */
const run = (answers) => settingsProblems('owner', (path) => {
  if (!Object.hasOwn(answers, path)) throw new Error(`HTTP 404: Not Found (${path})`);
  return answers[path];
});

test('the documented settings pass, and every endpoint is read', () => {
  const answers = live();
  /** @type {string[]} */
  const asked = [];
  const result = settingsProblems('owner', (path) => { asked.push(path); return answers[path]; });
  assert.deepEqual(result.problems, []);
  assert.equal(result.checked.length, expectedSettings('owner').length);
  assert.deepEqual([...asked].sort(), Object.keys(answers).sort());
});

/** @type {[string, RegExp, (a: Record<string, any>) => void][]} */
const WEAKENED = [
  ['a private repository', /repository: public/, (a) => { a[''].private = true; }],
  ['merge commits allowed', /repository: public/, (a) => { a[''].allow_merge_commit = true; }],
  ['auto-merge on', /repository: public/, (a) => { a[''].allow_auto_merge = true; }],
  ['push protection off', /repository: public/, (a) => { a[''].security_and_analysis.secret_scanning_push_protection.status = 'disabled'; }],
  ['all actions allowed', /only selected actions/, (a) => { a['actions/permissions'].allowed_actions = 'all'; }],
  ['SHA pinning not required', /only selected actions/, (a) => { a['actions/permissions'].sha_pinning_required = false; }],
  ['another action allowlisted', /Actions allowlist/, (a) => { a['actions/permissions/selected-actions'].patterns_allowed.push('evil/action@*'); }],
  ['verified creators allowed', /Actions allowlist/, (a) => { a['actions/permissions/selected-actions'].verified_allowed = true; }],
  ['a write token by default', /workflow token/, (a) => { a['actions/permissions/workflow'].default_workflow_permissions = 'write'; }],
  ['Actions may approve pull requests', /workflow token/, (a) => { a['actions/permissions/workflow'].can_approve_pull_request_reviews = true; }],
  ['fork approval only for first-time contributors', /fork pull requests/, (a) => { a['actions/permissions/fork-pr-contributor-approval'].approval_policy = 'first_time_contributors'; }],
  ['a ruleset in evaluate mode', /rulesets: exactly three/, (a) => { a['rulesets?includes_parents=false'][0].enforcement = 'evaluate'; }],
  ['a fourth ruleset', /rulesets: exactly three/, (a) => { a['rulesets?includes_parents=false'].push({ id: 4, name: 'extra', target: 'branch', enforcement: 'active' }); }],
  ['a deleted tag ruleset', /there is no ruleset named "release tags: immutable, no bypass"/, (a) => { a['rulesets?includes_parents=false'].splice(1, 1); }],
  ['a bypass on main', /main: pull requests only/, (a) => { a['rulesets/1'].bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }); }],
  ['force-pushes to main allowed', /main: pull requests only/, (a) => { a['rulesets/1'].rules.splice(1, 1); }],
  ['code-owner review not required (the release path is then open to any pull request)', /a code owner must approve changes to the release path/, (a) => { a['rulesets/1'].rules[3].parameters.require_code_owner_review = false; }],
  ['stale approvals kept after a push', /main: pull requests only/, (a) => { a['rulesets/1'].rules[3].parameters.dismiss_stale_reviews_on_push = false; }],
  ['an agent account nobody listed, with the write role', /is the only collaborator/, (a) => { a['collaborators?affiliation=all'].push({ login: 'project-agent', role_name: 'write' }); }],
  ['a second admin', /is the only collaborator/, (a) => { a['collaborators?affiliation=all'].push({ login: 'other', role_name: 'admin' }); }],
  ['a required check removed', /main: pull requests only/, (a) => { a['rulesets/1'].rules[4].parameters.required_status_checks.pop(); }],
  ['a required check from another app', /main: pull requests only/, (a) => { a['rulesets/1'].rules[4].parameters.required_status_checks[0].integration_id = 1; }],
  ['merge commits allowed by the ruleset', /main: pull requests only/, (a) => { a['rulesets/1'].rules[3].parameters.allowed_merge_methods.push('merge'); }],
  ['the main ruleset on another branch', /main: pull requests only/, (a) => { a['rulesets/1'].conditions.ref_name.include = ['refs/heads/other']; }],
  ['anyone may create a release tag', /only a repository admin may create one/, (a) => { a['rulesets/2'].rules = []; }],
  ['writers may create a release tag', /only a repository admin may create one/, (a) => { a['rulesets/2'].bypass_actors[0].actor_id = 4; }],
  ['the tag rulesets on another pattern', /only a repository admin may create one/, (a) => { a['rulesets/2'].conditions.ref_name.include = ['refs/tags/release-*']; }],
  ['release tags may be deleted', /nobody may move or delete one/, (a) => { a['rulesets/3'].rules.splice(1, 1); }],
  ['a bypass on tag immutability', /nobody may move or delete one/, (a) => { a['rulesets/3'].bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }); }],
  ['admins may bypass the environment', /environment npm-publish: owner must approve/, (a) => { a['environments/npm-publish'].can_admins_bypass = true; }],
  ['no required reviewer', /environment npm-publish: owner must approve/, (a) => { a['environments/npm-publish'].protection_rules.shift(); }],
  ['another reviewer', /environment npm-publish: owner must approve/, (a) => { a['environments/npm-publish'].protection_rules[0].reviewers.push({ type: 'User', reviewer: { login: 'other' } }); }],
  ['any ref may deploy', /environment npm-publish: owner must approve/, (a) => { a['environments/npm-publish'].deployment_branch_policy = null; }],
  ['a branch may deploy', /only tags v\* may deploy/, (a) => { a['environments/npm-publish/deployment-branch-policies'].branch_policies.push({ name: 'main', type: 'branch' }); }],
  ['a branch named like a tag may deploy', /only tags v\* may deploy/, (a) => { a['environments/npm-publish/deployment-branch-policies'].branch_policies[0].type = 'branch'; }],
  ['an Actions secret', /no Actions secrets/, (a) => { a['actions/secrets'].total_count = 1; }],
  ['an Actions variable', /no Actions variables/, (a) => { a['actions/variables'].total_count = 1; }],
  ['an environment secret', /no secrets in the npm-publish environment/, (a) => { a['environments/npm-publish/secrets'].total_count = 1; }],
  ['a Dependabot secret', /no Dependabot secrets/, (a) => { a['dependabot/secrets'].total_count = 1; }],
  ['a self-hosted runner', /no self-hosted runners/, (a) => { a['actions/runners'].total_count = 1; }],
  ['Dependabot alerts off', /Dependabot alerts are on.*could not read/s, (a) => { delete a['vulnerability-alerts']; }],
  ['security updates paused', /Dependabot security updates are on/, (a) => { a['automated-security-fixes'].paused = true; }],
  ['private reporting off', /private vulnerability reporting is on/, (a) => { a['private-vulnerability-reporting'].enabled = false; }],
  ['CodeQL default setup on', /CodeQL default setup is off/, (a) => { a['code-scanning/default-setup'].state = 'configured'; }],
  ['a second collaborator', /is the only collaborator/, (a) => { a['collaborators?affiliation=all'].push({ login: 'other', role_name: 'write' }); }],
  ['an endpoint that cannot be read', /no Actions secrets: could not read actions\/secrets: HTTP 404/, (a) => { delete a['actions/secrets']; }],
];

for (const [what, message, change] of WEAKENED) {
  test(`reported: ${what}`, () => {
    const answers = live();
    change(answers);
    const { problems } = run(answers);
    assert.ok(problems.some((problem) => message.test(problem)), `expected ${message}, got: ${problems.join(' | ') || 'no problems'}`);
  });
}

test('the repository comes from package.json', () => {
  const { owner, repo } = repositoryOf(dirname(dirname(fileURLToPath(import.meta.url))));
  assert.match(owner, /^[A-Za-z0-9-]+$/);
  assert.match(repo, /^[A-Za-z0-9._-]+$/);
});
