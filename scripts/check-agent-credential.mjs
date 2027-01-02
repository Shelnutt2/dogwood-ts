// Is the GitHub credential in this environment one an agent session should
// hold? Read-only: two GET requests through the `gh` command line, and one
// question to git about the remote. It changes nothing. Zero dependencies.
//
//   node scripts/check-agent-credential.mjs     (npm run check:agent-credential)
//
// It passes only if the authenticated account is not the owner of the
// repository and does not have the admin role on it. Whoever holds the
// owner's credential can create a release tag, approve the `npm-publish`
// environment, and change the rulesets that protect `main`: everything the
// release path relies on a person for. An agent session should hold the
// credential of a separate account that is a collaborator and nothing more
// (docs/repo-settings.md, "A separate identity for agent sessions").
//
// Run it from the place agent sessions run. It prints what it found either
// way. It never reads or prints a token: `gh` uses GH_TOKEN, then
// GITHUB_TOKEN, then its stored login, and this script only says which of
// those is present.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repositoryOf } from './check-repo-settings.mjs';

/**
 * What the two answers say, and what is wrong with them.
 * @param {{ owner: string, repo: string }} repository
 * @param {(path: string) => unknown} read Answers a GET of an API path: the parsed body. Throws when the request fails.
 * @returns {{ facts: string[], problems: string[] }}
 */
export function credentialProblems({ owner, repo }, read) {
  /** @type {string[]} */
  const facts = [];
  /** @type {string[]} */
  const problems = [];
  const reason = (/** @type {unknown} */ error) => (error instanceof Error ? error.message.split('\n')[0] : String(error));
  const shown = (/** @type {unknown} */ value) => JSON.stringify(value) ?? 'nothing';

  /** @type {any} */
  let user;
  try {
    user = read('user');
  } catch (error) {
    problems.push(`could not read GET /user: ${reason(error)}. Without an answer this credential is not known to be an agent's`);
  }
  if (user !== undefined) {
    const login = user?.login;
    if (typeof login !== 'string' || login === '') {
      problems.push(`GET /user did not name an account (login is ${shown(login)})`);
    } else {
      facts.push(`authenticated as ${login} (${typeof user.type === 'string' ? user.type : 'type unknown'})`);
      if (login.toLowerCase() === owner.toLowerCase()) {
        problems.push(`the credential is the repository owner's own (${login}). Whoever holds it can create a release tag, approve the npm-publish environment and change the rulesets`);
      }
    }
  }

  /** @type {any} */
  let repository;
  try {
    repository = read(`repos/${owner}/${repo}`);
  } catch (error) {
    problems.push(`could not read GET /repos/${owner}/${repo}: ${reason(error)}`);
  }
  if (repository !== undefined) {
    const permissions = repository?.permissions;
    if (permissions === null || typeof permissions !== 'object' || typeof permissions.admin !== 'boolean') {
      problems.push(`GET /repos/${owner}/${repo} did not say what this credential may do (permissions is ${shown(permissions)}); an anonymous or unreadable answer does not pass`);
    } else {
      const held = ['admin', 'maintain', 'push', 'triage', 'pull'].filter((name) => permissions[name] === true);
      facts.push(`on ${owner}/${repo} it has: ${held.length > 0 ? held.join(', ') : 'nothing'}`);
      if (permissions.admin) problems.push(`the credential has the admin role on ${owner}/${repo}: it can change rulesets, environments and Actions settings, and create v* tags`);
    }
  }
  return { facts, problems };
}

/**
 * Where `gh` takes its credential from, by name only.
 * @param {Record<string, string | undefined>} env
 */
export function credentialSource(env) {
  if (env['GH_TOKEN']) return 'the variable GH_TOKEN';
  if (env['GITHUB_TOKEN']) return 'the variable GITHUB_TOKEN';
  return "gh's stored login (neither GH_TOKEN nor GITHUB_TOKEN is set)";
}

/**
 * What the push URL says about how pushes are authenticated. A note, not part of the verdict.
 * @param {string | undefined} url
 */
export function remoteNote(url) {
  if (!url) return undefined;
  if (/^(?:ssh:\/\/|[A-Za-z0-9._-]+@[^:/]+:)/.test(url)) {
    return 'pushes go over SSH, with whatever key the SSH agent offers. This check cannot see whose key that is: if it is the owner\'s, a push is the owner\'s whatever the token above says. Use an HTTPS remote for agent sessions';
  }
  if (/^https:\/\//.test(url)) return 'pushes go over HTTPS, with the credential above or a stored one';
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const { owner, repo } = repositoryOf(root);
  const read = (/** @type {string} */ path) => {
    // `gh api <path>` with no method and no fields is a GET.
    const result = spawnSync('gh', ['api', '-H', 'Accept: application/vnd.github+json', path], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw new Error(`could not run gh: ${result.error.message}`);
    if (result.status !== 0) throw new Error((result.stderr || result.stdout).trim());
    return JSON.parse(result.stdout);
  };
  console.log(`check-agent-credential: the GitHub credential comes from ${credentialSource(process.env)}`);
  const { facts, problems } = credentialProblems({ owner, repo }, read);
  for (const fact of facts) console.log(`  ${fact}`);
  const remote = spawnSync('git', ['-C', root, 'remote', 'get-url', '--push', 'origin'], { encoding: 'utf8' });
  const note = remoteNote(remote.status === 0 ? remote.stdout.trim() : undefined);
  if (note) console.log(`  note: ${note}`);
  if (problems.length > 0) {
    console.error(`check-agent-credential: this is not a credential for an agent session (${problems.length} problem(s)):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('docs/repo-settings.md, "A separate identity for agent sessions", is the owner\'s checklist for replacing it.');
    process.exit(1);
  }
  console.log(`check-agent-credential: not the owner of ${owner}/${repo} and not an admin of it (read-only check)`);
}
