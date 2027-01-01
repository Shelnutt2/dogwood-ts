// Checks where the dev dependencies come from. Zero dependencies. Run by
// `npm run lint:workflows`, so by the "Repository invariants" check on every
// pull request and by the release build.
//
//   node scripts/check-lockfile.mjs
//
// `npm ci` installs exactly what package-lock.json says, from wherever it
// says. So the lockfile is checked as an allowlist: every package must come
// from the public npm registry over HTTPS, at the URL that belongs to its own
// name and version, with a SHA-512 integrity value, and none may be a link, a
// git, file or http dependency, or have an install script. package.json must
// pin each dev dependency to one exact version and declare no runtime
// dependency. No `.npmrc` may be tracked, because npm would read its registry
// and authentication settings from it.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REGISTRY = 'https://registry.npmjs.org/';
const ENTRY_KEYS = new Set(['version', 'resolved', 'integrity', 'dev', 'license', 'engines', 'bin', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'optional', 'peer', 'funding', 'deprecated', 'cpu', 'os', 'libc']);

/**
 * @param {any} manifest package.json @param {any} lock package-lock.json
 * @returns {string[]} what is wrong; empty when nothing is.
 */
export function lockfileProblems(manifest, lock) {
  /** @type {string[]} */
  const problems = [];
  for (const field of ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies', 'overrides']) {
    if (manifest[field] !== undefined && Object.keys(manifest[field]).length > 0) problems.push(`package.json "${field}" must be empty: the package has zero runtime dependencies`);
  }
  for (const [name, spec] of Object.entries(manifest.devDependencies ?? {})) {
    if (typeof spec !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(spec)) problems.push(`package.json devDependencies.${name} is ${JSON.stringify(spec)}; pin one exact version (no range, tag, git, file or URL)`);
  }
  if (lock.lockfileVersion !== 3) problems.push(`package-lock.json lockfileVersion is ${JSON.stringify(lock.lockfileVersion)}, expected 3`);
  if (lock.dependencies !== undefined) problems.push('package-lock.json has a legacy "dependencies" section; regenerate it with a current npm');
  const packages = lock.packages && typeof lock.packages === 'object' ? lock.packages : {};
  const root = packages[''];
  if (!root) problems.push('package-lock.json has no root package entry');
  else {
    if (root.name !== manifest.name || root.version !== manifest.version || lock.name !== manifest.name || lock.version !== manifest.version) problems.push('package-lock.json name and version differ from package.json');
    if (JSON.stringify(root.devDependencies ?? {}) !== JSON.stringify(manifest.devDependencies ?? {})) problems.push('package-lock.json devDependencies differ from package.json; run npm install --package-lock-only --ignore-scripts');
    if (root.dependencies !== undefined || root.optionalDependencies !== undefined) problems.push('the root package in package-lock.json declares runtime dependencies');
  }
  for (const [key, value] of Object.entries(packages)) {
    if (key === '') continue;
    const entry = /** @type {Record<string, unknown>} */ (value);
    const m = /^(?:node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*\/)*node_modules\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)$/.exec(key);
    if (!m) { problems.push(`package-lock.json entry ${JSON.stringify(key)} is not a package under node_modules`); continue; }
    const name = /** @type {string} */ (m[1]);
    const version = entry['version'];
    for (const field of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(field)) problems.push(`${key}: unexpected "${field}" (a link, a bundled package, an install script and a nested lock are all refused)`);
    }
    if (typeof version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) { problems.push(`${key}: version ${JSON.stringify(version)} is not an exact version`); continue; }
    const expected = `${REGISTRY}${name}/-/${name.replace(/^.*\//, '')}-${version}.tgz`;
    if (entry['resolved'] !== expected) problems.push(`${key}: resolved is ${JSON.stringify(entry['resolved'])}, expected ${expected} (the public registry, this package, this version)`);
    if (typeof entry['integrity'] !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry['integrity'])) problems.push(`${key}: integrity must be one sha512 value`);
  }
  return problems;
}

/** Tracked `.npmrc` files. @param {string} root @returns {string[]} problems */
export function trackedNpmrc(root) {
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.error || listed.status !== 0) return [`could not list tracked files with git: ${listed.error?.message ?? listed.stderr.trim()}`];
  return listed.stdout.split('\0').filter((file) => /(?:^|\/)\.npmrc$/.test(file)).map((file) => `${file} is tracked; npm configuration (registry, tokens) must not come from the repository`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const problems = [...lockfileProblems(manifest, lock), ...trackedNpmrc(root)];
  if (problems.length > 0) {
    console.error(`check-lockfile: ${problems.length} problem(s)`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`check-lockfile: ${Object.keys(lock.packages).length - 1} locked packages, all from ${REGISTRY} with sha512 integrity; ${Object.keys(manifest.devDependencies ?? {}).length} dev dependencies pinned exactly; no runtime dependencies; no tracked .npmrc`);
}
