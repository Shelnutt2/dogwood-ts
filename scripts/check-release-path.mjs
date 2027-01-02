// What is on `origin/main` for the three files of the release path? For each
// of them: every commit that touched it (newest first, with the pull request
// number from the subject) and the SHA-256 of its content there. Read-only:
// it fetches `main` from `origin` and asks git; it changes no file and
// nothing on GitHub. Zero dependencies.
//
//   node scripts/check-release-path.mjs              (npm run check:release-path)
//   node scripts/check-release-path.mjs --no-fetch   origin/main as of the last fetch
//
// Why: nothing GitHub enforces stops a pull request authored by the owner's
// account from changing these files (docs/repo-settings.md, "The release path
// is owned"), and agent sessions open pull requests as that account. So
// before tagging, and again before approving the environment, the owner
// confirms that the newest commit of each file is one he reviewed himself.
//
// THIS SCRIPT IS A CONVENIENCE AND NOT THAT CHECK. It is repository code: a
// pull request can change what it prints, and it reads a local clone that
// whoever uses this machine can change. The check to trust is the commit
// history of each file on github.com, in a browser; this prints the three
// addresses.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repositoryOf } from './check-repo-settings.mjs';
import { OWNED_PATHS } from './check-workflows.mjs';

/**
 * @typedef {{ commit: string, date: string, subject: string, pull: string | undefined }} PathCommit
 * @typedef {{ path: string, commits: PathCommit[], sha256: string | undefined }} PathState
 */

/** The pull request number GitHub puts at the end of a squash commit's subject. @param {string} subject */
export function pullRequestOf(subject) {
  return /\(#([1-9][0-9]*)\)$/.exec(subject)?.[1];
}

/**
 * The state of each file of the release path at `ref`.
 * @param {string} root A checkout.
 * @param {string} [ref]
 * @param {readonly string[]} [paths]
 * @returns {{ tip: string | undefined, files: PathState[], problems: string[] }}
 */
export function releasePathState(root, ref = 'origin/main', paths = OWNED_PATHS) {
  /** @type {string[]} */
  const problems = [];
  /** @param {string[]} args @returns {Buffer | undefined} */
  const git = (args) => {
    const result = spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', ...args], { maxBuffer: 64 * 1024 * 1024 });
    return result.status === 0 ? result.stdout : undefined;
  };
  const tip = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toString('utf8').trim();
  if (!tip) return { tip: undefined, files: [], problems: [`${ref} is not a commit in ${root}`] };
  /** @type {PathState[]} */
  const files = [];
  for (const path of paths) {
    // One record per commit, fields separated by NUL: nothing in a subject can forge a second record's fields.
    const log = git(['log', '--format=%H%x00%ad%x00%s%x00', '--date=short', tip, '--', path])?.toString('utf8');
    /** @type {PathCommit[]} */
    const commits = [];
    for (const record of (log ?? '').split('\0\n')) {
      const [commit, date, subject] = record.split('\0');
      if (commit && date !== undefined && subject !== undefined) commits.push({ commit, date, subject, pull: pullRequestOf(subject) });
    }
    const content = git(['show', `${tip}:${path}`]);
    if (!content) problems.push(`${path} does not exist at ${ref}`);
    else if (commits.length === 0) problems.push(`git shows no commit for ${path} at ${ref}`);
    files.push({ path, commits, sha256: content ? createHash('sha256').update(content).digest('hex') : undefined });
  }
  return { tip, files, problems };
}

/**
 * What the command prints.
 * @param {{ owner: string, repo: string }} repository
 * @param {string} ref
 * @param {ReturnType<typeof releasePathState>} state
 * @returns {string[]}
 */
export function report({ owner, repo }, ref, state) {
  /** @type {string[]} */
  const lines = [`check-release-path: ${ref} is ${state.tip ?? 'unknown'}`, ''];
  for (const file of state.files) {
    lines.push(file.path, `  sha256 at ${ref}: ${file.sha256 ?? 'the file is not there'}`);
    file.commits.forEach((entry, index) => {
      const pull = entry.pull ? `pull request #${entry.pull}` : 'NO PULL REQUEST NUMBER IN THE SUBJECT';
      lines.push(`  ${index === 0 ? 'newest' : '      '}  ${entry.commit.slice(0, 7)}  ${entry.date}  ${pull}  ${JSON.stringify(entry.subject)}`);
    });
    lines.push(`  in a browser: https://github.com/${owner}/${repo}/commits/main/${file.path}`, '');
  }
  lines.push(
    'Is the newest commit of each file one the owner reviewed himself? Compare with the list in docs/repo-settings.md',
    '("The release path is owned") and with the three pages above.',
    'This output is a convenience: it is repository code reading a local clone, and a pull request can change it.',
    'The pages on github.com, opened in a browser, are the check to trust.',
  );
  return lines;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const positional = args.filter((arg) => !arg.startsWith('--'));
  if (args.some((arg) => arg.startsWith('--') && arg !== '--no-fetch') || positional.length > 1) {
    console.error('usage: check-release-path.mjs [--no-fetch] [checkout]');
    process.exit(2);
  }
  const root = resolve(positional[0] ?? dirname(dirname(fileURLToPath(import.meta.url))));
  if (args.includes('--no-fetch')) {
    console.log('check-release-path: not fetching; origin/main is as of the last fetch');
  } else {
    // A fetch reads from the remote and moves only the local record of it (refs/remotes/origin/main).
    const fetched = spawnSync('git', ['-C', root, 'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], { encoding: 'utf8' });
    if (fetched.status !== 0) {
      console.error(`check-release-path: could not fetch main from origin: ${(fetched.stderr || fetched.error?.message || '').trim()}`);
      console.error('Nothing is reported from a stale copy. Use the browser, or --no-fetch if a stale answer is what you want.');
      process.exit(1);
    }
  }
  const state = releasePathState(root);
  console.log(report(repositoryOf(root), 'origin/main', state).join('\n'));
  if (state.problems.length > 0) {
    console.error(`check-release-path: ${state.problems.length} problem(s):`);
    for (const problem of state.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
}
