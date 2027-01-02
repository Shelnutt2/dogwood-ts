// Compares the live GitHub repository settings with the ones
// docs/repo-settings.md describes. Read-only: it makes GET requests through
// the `gh` command line and changes nothing. Zero dependencies.
//
//   node scripts/check-repo-settings.mjs        (npm run check:settings)
//
// Run it before each release (docs/releasing.md) and after changing a
// setting. It needs `gh` signed in as someone who can read the repository's
// Actions settings, rulesets and environments, so it cannot run in CI: no
// workflow here holds such a token, and none should. The repository is the
// one package.json "repository" names.
//
// EXPECTED below is the single written copy of the settings this project
// relies on. When the owner changes one on purpose, change it here and in
// docs/repo-settings.md in the same pull request.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** GitHub Actions, the app that reports the required checks. */
const ACTIONS_APP = 15368;
/** The repository role `admin`, in a ruleset's bypass list. */
const ADMIN_ROLE = 5;
/**
 * The logins of the accounts agent sessions work as: collaborators with the
 * write role and nothing more. None exists yet. When the owner has created one
 * (docs/repo-settings.md, "A separate identity for agent sessions"), name it
 * here in the same pull request, so that the check below knows it.
 * @type {string[]}
 */
export const AGENT_ACCOUNTS = [];

/**
 * What each read-only endpoint must answer, reduced to the fields that matter.
 * `path` is relative to `repos/<owner>/<repo>`.
 * @param {string} owner
 * @returns {{ path: string, what: string, pick: (body: any) => unknown, expected: unknown }[]}
 */
export function expectedSettings(owner) {
  const count = (/** @type {any} */ body) => body?.total_count;
  return [
    {
      path: '',
      what: 'repository: public, squash merges only, branches deleted on merge, secret scanning with push protection',
      pick: (r) => ({
        private: r.private, default_branch: r.default_branch, archived: r.archived,
        allow_squash_merge: r.allow_squash_merge, allow_merge_commit: r.allow_merge_commit, allow_rebase_merge: r.allow_rebase_merge,
        allow_auto_merge: r.allow_auto_merge, delete_branch_on_merge: r.delete_branch_on_merge,
        secret_scanning: r.security_and_analysis?.secret_scanning?.status,
        secret_scanning_push_protection: r.security_and_analysis?.secret_scanning_push_protection?.status,
        dependabot_security_updates: r.security_and_analysis?.dependabot_security_updates?.status,
      }),
      expected: {
        private: false, default_branch: 'main', archived: false,
        allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false,
        allow_auto_merge: false, delete_branch_on_merge: true,
        secret_scanning: 'enabled', secret_scanning_push_protection: 'enabled', dependabot_security_updates: 'enabled',
      },
    },
    {
      path: 'actions/permissions',
      what: 'Actions: only selected actions, pinned to a full commit SHA',
      pick: (p) => ({ enabled: p.enabled, allowed_actions: p.allowed_actions, sha_pinning_required: p.sha_pinning_required }),
      expected: { enabled: true, allowed_actions: 'selected', sha_pinning_required: true },
    },
    {
      path: 'actions/permissions/selected-actions',
      what: 'Actions allowlist: GitHub-owned actions and ossf/scorecard-action',
      pick: (s) => ({ github_owned_allowed: s.github_owned_allowed, verified_allowed: s.verified_allowed, patterns_allowed: s.patterns_allowed }),
      expected: { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ['ossf/scorecard-action@*'] },
    },
    {
      path: 'actions/permissions/workflow',
      what: 'workflow token: read-only by default; Actions cannot create or approve pull requests',
      pick: (w) => ({ default_workflow_permissions: w.default_workflow_permissions, can_approve_pull_request_reviews: w.can_approve_pull_request_reviews }),
      expected: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
    },
    {
      path: 'actions/permissions/fork-pr-contributor-approval',
      what: 'fork pull requests: workflows wait for approval for every outside contributor',
      pick: (f) => f.approval_policy,
      expected: 'all_external_contributors',
    },
    {
      path: 'rulesets?includes_parents=false',
      what: 'rulesets: exactly three, all active (details below)',
      pick: (list) => list.map((/** @type {any} */ r) => `${r.name} [${r.target}, ${r.enforcement}]`).sort(),
      expected: ['main: pull requests only, no force-push [branch, active]', 'release tags: immutable, no bypass [tag, active]', 'release tags: only admins create [tag, active]'],
    },
    {
      path: 'ruleset:main: pull requests only, no force-push',
      what: 'main: pull requests only (squash), code-owner review required (it binds only a pull request whose author is not the code owner), no force-push, no deletion, linear history, seven required checks, no bypass',
      pick: pickRuleset,
      expected: {
        target: 'branch', enforcement: 'active', include: ['~DEFAULT_BRANCH'], exclude: [], bypass_actors: [],
        rules: {
          deletion: null,
          non_fast_forward: null,
          pull_request: {
            // No approval is required in general (with one maintainer it would block every change). A code owner's approving review is required
            // for the files .github/CODEOWNERS lists, the release path, and GitHub applies that only to a pull
            // request whose author is not the code owner (docs/repo-settings.md, "The release path is owned").
            required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_code_owner_review: true,
            require_last_push_approval: false, required_review_thread_resolution: false, allowed_merge_methods: ['squash'],
          },
          required_linear_history: null,
          required_status_checks: {
            strict_required_status_checks_policy: false,
            required_status_checks: ['Analyze (actions)', 'Analyze (javascript-typescript)', 'CI passed', 'Repository invariants', 'Review dependency changes', 'actionlint', 'zizmor'].map((context) => `${context} @${ACTIONS_APP}`),
          },
        },
      },
    },
    {
      path: 'ruleset:release tags: only admins create',
      what: 'tags v*: only a repository admin may create one',
      pick: pickRuleset,
      expected: { target: 'tag', enforcement: 'active', include: ['refs/tags/v*'], exclude: [], bypass_actors: [`RepositoryRole ${ADMIN_ROLE} always`], rules: { creation: null } },
    },
    {
      path: 'ruleset:release tags: immutable, no bypass',
      what: 'tags v*: nobody may move or delete one',
      pick: pickRuleset,
      expected: { target: 'tag', enforcement: 'active', include: ['refs/tags/v*'], exclude: [], bypass_actors: [], rules: { deletion: null, non_fast_forward: null, update: null } },
    },
    {
      path: 'environments/npm-publish',
      what: `environment npm-publish: ${owner} must approve, admins cannot bypass, only selected tags deploy`,
      pick: (e) => ({
        can_admins_bypass: e.can_admins_bypass,
        deployment_branch_policy: e.deployment_branch_policy,
        rules: (e.protection_rules ?? []).map((/** @type {any} */ rule) => (rule.type === 'required_reviewers'
          ? `required_reviewers ${rule.reviewers.map((/** @type {any} */ r) => `${r.type}:${r.reviewer.login}`).sort().join(',')} prevent_self_review=${rule.prevent_self_review}`
          : rule.type === 'wait_timer' ? `wait_timer ${rule.wait_timer}` : rule.type)).sort(),
      }),
      expected: {
        can_admins_bypass: false,
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        // prevent_self_review is false because the owner is the only maintainer: they tag and they approve.
        rules: ['branch_policy', `required_reviewers User:${owner} prevent_self_review=false`],
      },
    },
    {
      path: 'environments/npm-publish/deployment-branch-policies',
      what: 'environment npm-publish: only tags v* may deploy',
      pick: (p) => (p.branch_policies ?? []).map((/** @type {any} */ policy) => `${policy.type}:${policy.name}`).sort(),
      expected: ['tag:v*'],
    },
    { path: 'actions/secrets', what: 'no Actions secrets', pick: count, expected: 0 },
    { path: 'actions/variables', what: 'no Actions variables', pick: count, expected: 0 },
    { path: 'environments/npm-publish/secrets', what: 'no secrets in the npm-publish environment', pick: count, expected: 0 },
    { path: 'environments/npm-publish/variables', what: 'no variables in the npm-publish environment', pick: count, expected: 0 },
    { path: 'dependabot/secrets', what: 'no Dependabot secrets', pick: count, expected: 0 },
    { path: 'actions/runners', what: 'no self-hosted runners', pick: count, expected: 0 },
    { path: 'vulnerability-alerts', what: 'Dependabot alerts are on (the endpoint answers 204, with no body)', pick: (body) => body, expected: null },
    { path: 'automated-security-fixes', what: 'Dependabot security updates are on', pick: (a) => ({ enabled: a.enabled, paused: a.paused }), expected: { enabled: true, paused: false } },
    { path: 'private-vulnerability-reporting', what: 'private vulnerability reporting is on', pick: (p) => p.enabled, expected: true },
    { path: 'code-scanning/default-setup', what: 'CodeQL default setup is off (codeql.yml does it, pinned)', pick: (c) => c.state, expected: 'not-configured' },
    {
      path: 'collaborators?affiliation=all',
      what: AGENT_ACCOUNTS.length === 0 ? `${owner} is the only collaborator` : `${owner} is the only admin, and the only other collaborators are the agent accounts (${AGENT_ACCOUNTS.join(', ')}), with the write role`,
      pick: (list) => list.map((/** @type {any} */ c) => `${c.login}:${c.role_name}`).sort(),
      expected: [`${owner}:admin`, ...AGENT_ACCOUNTS.map((login) => `${login}:write`)].sort(),
    },
  ];
}

/** A ruleset reduced to what it enforces. @param {any} r */
function pickRuleset(r) {
  /** @type {Record<string, unknown>} */
  const rules = {};
  for (const rule of [...(r.rules ?? [])].sort((a, b) => String(a.type).localeCompare(String(b.type)))) {
    const p = rule.parameters;
    if (rule.type === 'pull_request') {
      rules[rule.type] = {
        required_approving_review_count: p.required_approving_review_count, dismiss_stale_reviews_on_push: p.dismiss_stale_reviews_on_push,
        require_code_owner_review: p.require_code_owner_review, require_last_push_approval: p.require_last_push_approval,
        required_review_thread_resolution: p.required_review_thread_resolution, allowed_merge_methods: p.allowed_merge_methods,
      };
    } else if (rule.type === 'required_status_checks') {
      rules[rule.type] = {
        strict_required_status_checks_policy: p.strict_required_status_checks_policy,
        required_status_checks: p.required_status_checks.map((/** @type {any} */ check) => `${check.context} @${check.integration_id}`).sort(),
      };
    } else {
      rules[rule.type] = p ?? null;
    }
  }
  return {
    target: r.target, enforcement: r.enforcement,
    include: r.conditions?.ref_name?.include, exclude: r.conditions?.ref_name?.exclude,
    bypass_actors: (r.bypass_actors ?? []).map((/** @type {any} */ a) => `${a.actor_type} ${a.actor_id} ${a.bypass_mode}`).sort(),
    rules,
  };
}

/**
 * Differences between the live settings and the expected ones.
 * @param {string} owner
 * @param {(path: string) => unknown} read Answers a GET of `repos/<owner>/<repo>/<path>`: the parsed body, or null when there is none. Throws when the request fails.
 * @returns {{ problems: string[], checked: string[] }}
 */
export function settingsProblems(owner, read) {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const checked = [];
  /** @type {Map<string, number>} */
  const rulesetIds = new Map();
  for (const check of expectedSettings(owner)) {
    let actual;
    try {
      let path = check.path;
      if (path.startsWith('ruleset:')) {
        const id = rulesetIds.get(path.slice('ruleset:'.length));
        if (id === undefined) { problems.push(`${check.what}: there is no ruleset named ${JSON.stringify(path.slice('ruleset:'.length))}`); continue; }
        path = `rulesets/${id}`;
      }
      const body = read(path);
      if (check.path.startsWith('rulesets?')) for (const ruleset of /** @type {any[]} */ (body)) rulesetIds.set(ruleset.name, ruleset.id);
      actual = check.pick(body);
    } catch (error) {
      problems.push(`${check.what}: could not read ${check.path || 'the repository'}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      continue;
    }
    if (JSON.stringify(actual) === JSON.stringify(check.expected)) checked.push(check.what);
    else problems.push(`${check.what}\n      expected ${JSON.stringify(check.expected)}\n      live     ${JSON.stringify(actual)}`);
  }
  return { problems, checked };
}

/** `owner/repo` from package.json "repository". @param {string} root */
export function repositoryOf(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const m = /^git\+https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)\.git$/.exec(String(manifest.repository?.url ?? ''));
  if (!m) throw new Error('package.json "repository.url" is not git+https://github.com/<owner>/<repo>.git');
  return { owner: /** @type {string} */ (m[1]), repo: /** @type {string} */ (m[2]) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { owner, repo } = repositoryOf(dirname(dirname(fileURLToPath(import.meta.url))));
  const read = (/** @type {string} */ path) => {
    // `gh api <path>` with no method and no fields is a GET.
    const result = spawnSync('gh', ['api', '-H', 'Accept: application/vnd.github+json', `repos/${owner}/${repo}${path === '' ? '' : `/${path}`}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw new Error(`could not run gh: ${result.error.message}`);
    if (result.status !== 0) throw new Error((result.stderr || result.stdout).trim());
    return result.stdout.trim() === '' ? null : JSON.parse(result.stdout);
  };
  const { problems, checked } = settingsProblems(owner, read);
  for (const what of checked) console.log(`  ok  ${what}`);
  if (problems.length > 0) {
    console.error(`check-repo-settings: ${problems.length} setting(s) of ${owner}/${repo} differ from docs/repo-settings.md:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('Do not release until each difference is explained: either restore the setting, or change docs/repo-settings.md and scripts/check-repo-settings.mjs in a reviewed pull request.');
    process.exit(1);
  }
  console.log(`check-repo-settings: ${checked.length} groups of settings of ${owner}/${repo} match docs/repo-settings.md (read-only check)`);
}
