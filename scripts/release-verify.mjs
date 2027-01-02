// Decides whether a commit may be released. Zero dependencies; runs on the
// oldest supported Node. release.yml runs it in both build jobs, and the
// owner runs it before tagging.
//
//   node scripts/release-verify.mjs preflight [<dir with the packed tarball>]
//       Before tagging, on the owner's machine: the same checks as `tag`
//       against `origin`, then prints the `git tag` command to run.
//   node scripts/release-verify.mjs tag
//       In release.yml, for the pushed tag. Needs EXPECTED_NODE and EXPECTED_NPM.
//   node scripts/release-verify.mjs digest <dir with the packed tarball>
//       In release.yml, after packing: checks the tarball against the digest in
//       the tag message (when the owner put one there) and reports its digests.
//   node scripts/release-verify.mjs toolchain
//       Prints the content digests of the Node running this and of the npm
//       beside it, in the form TOOLCHAINS in check-workflows.mjs holds them.
//       For the toolchain bump in docs/releasing.md; `preflight` compares them
//       too when it runs on a pinned version.
//
// What `tag` requires (docs/releasing.md says what this does and does not
// protect; it runs from the tagged commit, so it catches mistakes, not an
// attacker who can push a tag on a commit of their own):
//
//   - the toolchain is exactly the pinned Node and npm;
//   - the ref is a tag `v<semver>`, annotated, and equal to `v` + the version
//     in package.json and package-lock.json;
//   - the tagged commit is the commit checked out and is the tip of `main` on
//     the remote right now (not merely an ancestor of it);
//   - CHANGELOG.md has a section for the version;
//   - no `.npmrc` is tracked;
//   - the public registry has no version of this package that the new one
//     does not exceed on its line: a release must be greater than every
//     release already published and than `latest`; a prerelease must be
//     greater than every version already published and than `next`. So
//     `latest` and `next` never move backwards, and nothing is published
//     twice.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TOOLCHAINS } from './check-workflows.mjs';

export const REGISTRY = 'https://registry.npmjs.org';
export const DEFAULT_BRANCH = 'main';
/** The line the owner may add to the tag message: the digest of the tarball packed on their own machine. */
const OWNER_DIGEST = /^tarball-sha256: ([0-9a-f]{64})$/gm;

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

const NUMBER = '(?:0|[1-9][0-9]{0,8})';
const IDENTIFIER = '(?:0|[1-9][0-9]{0,8}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(`^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?$`);

/**
 * @typedef {{ major: number, minor: number, patch: number, prerelease: string[] }} Version
 * @param {string} text @returns {Version | undefined} undefined when `text` is not `major.minor.patch[-prerelease]`.
 */
export function parseVersion(text) {
  if (typeof text !== 'string' || text.length > 64) return undefined;
  const m = SEMVER.exec(text);
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] === undefined ? [] : m[4].split('.') };
}

/** Semantic Versioning 2.0.0 precedence. @param {Version} a @param {Version} b @returns {number} */
export function compareVersions(a, b) {
  for (const key of /** @type {const} */ (['major', 'minor', 'patch'])) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = /^[0-9]+$/.test(x);
    const yn = /^[0-9]+$/.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** The npm dist-tag a version is published under. Must agree with the publish job of release.yml. @param {Version} version */
export const distTagFor = (version) => (version.prerelease.length === 0 ? 'latest' : 'next');

/**
 * Why `version` may not be published next to what the registry already has.
 * @param {string} version @param {string[]} published @param {Record<string, string>} distTags @returns {string[]}
 */
export function versionProblems(version, published, distTags) {
  const next = parseVersion(version);
  if (!next) return [`${version} is not a version this script accepts (major.minor.patch[-prerelease])`];
  /** @type {string[]} */
  const problems = [];
  if (published.includes(version)) problems.push(`${version} is already published`);
  const release = next.prerelease.length === 0;
  for (const other of published) {
    const parsed = parseVersion(other);
    if (!parsed) { problems.push(`the registry lists version ${JSON.stringify(other)}, which this script cannot compare; refusing to guess`); continue; }
    if (other === version) continue;
    if (release && parsed.prerelease.length > 0) continue;
    if (compareVersions(next, parsed) <= 0) problems.push(`${version} is not greater than ${other}, which is already published${release ? '' : ' (a prerelease must be greater than every published version)'}`);
  }
  const tag = distTagFor(next);
  const current = distTags[tag];
  if (current !== undefined && current !== version) {
    const parsed = parseVersion(current);
    if (!parsed) problems.push(`the registry's dist-tag ${tag} is ${JSON.stringify(current)}, which this script cannot compare`);
    else if (compareVersions(next, parsed) <= 0) problems.push(`publishing ${version} would move the dist-tag \`${tag}\` backwards from ${current}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

/** An npm package name, scoped or not: lower case, URL-safe characters, at most one `/`. */
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

/**
 * The name unchanged, or an error: nothing else is ever put into a URL, a
 * file name or a package URL.
 * @param {string} name
 * @returns {string}
 */
export function checkedName(name) {
  if (typeof name !== 'string' || name.length > 214 || !PACKAGE_NAME.test(name)) {
    throw new Error(`not a valid npm package name: ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * The name as the registry spells it in a URL path: the `/` of a scope is `%2f`.
 * @param {string} name
 * @returns {string}
 */
export const registryPath = (name) => checkedName(name).replaceAll('/', '%2f');

/**
 * The name as a package URL spells it: the `@` of a scope is `%40`.
 * @param {string} name
 * @returns {string}
 */
export const purlName = (name) => checkedName(name).replaceAll('@', '%40');

/**
 * What the public registry has for a package: the same data as
 * `npm view <name> versions dist-tags --json`, read straight from the
 * registry so that no npm configuration (an .npmrc, NPM_CONFIG_REGISTRY) can
 * point the question somewhere else. A 404 means the package does not exist
 * yet. Anything that is not a clean answer is an error: never "no versions".
 * @param {string} name
 * @param {{ fetchImpl?: typeof fetch, registry?: string, attempts?: number, waitMs?: number }} [options]
 * @returns {Promise<{ exists: boolean, versions: string[], distTags: Record<string, string> }>}
 */
export async function fetchPackument(name, options = {}) {
  const { fetchImpl = fetch, registry = REGISTRY, attempts = 3, waitMs = 2000 } = options;
  const url = `${registry}/${registryPath(name)}`;
  let last = 'no attempt made';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await new Promise((done) => { setTimeout(done, waitMs); });
    let response;
    try {
      response = await fetchImpl(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      last = `request failed: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }
    if (response.status === 404) return { exists: false, versions: [], distTags: {} };
    if (response.status !== 200) { last = `HTTP ${response.status}`; continue; }
    /** @type {unknown} */
    let body;
    try { body = await response.json(); } catch { throw new Error(`${url} did not answer with JSON`); }
    const doc = /** @type {{ name?: unknown, versions?: unknown, 'dist-tags'?: unknown }} */ (body && typeof body === 'object' ? body : {});
    if (doc.name !== name) throw new Error(`${url} answered for ${JSON.stringify(doc.name)}, not ${name}`);
    if (!doc.versions || typeof doc.versions !== 'object' || Array.isArray(doc.versions)) throw new Error(`${url} has no "versions" object`);
    const tags = doc['dist-tags'] ?? {};
    if (typeof tags !== 'object' || Array.isArray(tags) || Object.values(tags).some((value) => typeof value !== 'string')) throw new Error(`${url} has malformed "dist-tags"`);
    return { exists: true, versions: Object.keys(doc.versions), distTags: /** @type {Record<string, string>} */ ({ ...tags }) };
  }
  throw new Error(`could not read ${url} after ${attempts} attempt(s): ${last}`);
}

// ---------------------------------------------------------------------------
// The repository
// ---------------------------------------------------------------------------

/** The tarball `npm pack` writes for a package. @param {string} name @param {string} version */
export const tarballName = (name, version) => `${checkedName(name).replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`;

/** Whether CHANGELOG.md has `## [<version>] - <date>`. @param {string} changelog @param {string} version */
export function changelogHasSection(changelog, version) {
  return changelog.split('\n').some((line) => line.startsWith(`## [${version}] - `) && /^## \[[^\]]+\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(line));
}

/**
 * The `tarball-sha256: <hex>` line of a tag message.
 * @param {string} message @returns {{ digest?: string, problem?: string }}
 */
export function ownerDigest(message) {
  const found = [...message.matchAll(OWNER_DIGEST)].map((m) => /** @type {string} */ (m[1]));
  if (found.length > 1) return { problem: 'the tag message has more than one `tarball-sha256:` line' };
  if (found.length === 0 && /tarball-sha256/i.test(message)) return { problem: 'the tag message mentions tarball-sha256 but not as a line `tarball-sha256: <64 lower-case hex digits>`' };
  return found[0] === undefined ? {} : { digest: found[0] };
}

/** @param {string} cwd @param {string[]} args @returns {string} trimmed stdout; throws with git's message on failure. */
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

/**
 * What the remote has right now for the default branch and a tag.
 * @param {string} cwd @param {string} remote @param {string} tag
 * @returns {{ main?: string, tagObject?: string, tagCommit?: string }} `tagCommit` is set only for an annotated tag.
 */
export function remoteState(cwd, remote, tag) {
  const out = git(cwd, ['ls-remote', '--', remote, `refs/heads/${DEFAULT_BRANCH}`, `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  /** @type {{ main?: string, tagObject?: string, tagCommit?: string }} */
  const state = {};
  for (const line of out.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) continue;
    if (ref === `refs/heads/${DEFAULT_BRANCH}`) state.main = sha;
    else if (ref === `refs/tags/${tag}`) state.tagObject = sha;
    else if (ref === `refs/tags/${tag}^{}`) state.tagCommit = sha;
  }
  return state;
}

/** @param {string} cwd @param {string} file @returns {any} */
function readJson(cwd, file) {
  return JSON.parse(readFileSync(join(cwd, file), 'utf8'));
}

/**
 * The checks shared by `tag` and `preflight`.
 * @param {{
 *   mode: 'tag' | 'preflight',
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 *   remote?: string,
 *   packument?: (name: string) => Promise<{ exists: boolean, versions: string[], distTags: Record<string, string> }>,
 *   toolchain?: { node: string, npm: string },
 * }} options
 * @returns {Promise<{ problems: string[], notes: string[], name: string, version: string, tag: string, head: string }>}
 */
export async function verifyRelease(options) {
  const { mode, cwd, env } = options;
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const notes = [];

  const manifest = readJson(cwd, 'package.json');
  const name = String(manifest.name);
  const version = String(manifest.version);
  const tag = mode === 'tag' ? String(env['GITHUB_REF_NAME'] ?? '') : `v${version}`;
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) problems.push(`package.json name ${JSON.stringify(name)} is not a plain npm package name`);
  if (!parseVersion(version)) problems.push(`package.json version ${JSON.stringify(version)} is not major.minor.patch[-prerelease]`);

  if (mode === 'tag') {
    const toolchain = options.toolchain ?? { node: process.version, npm: npmVersion() };
    const wantNode = env['EXPECTED_NODE'];
    const wantNpm = env['EXPECTED_NPM'];
    if (!wantNode || !wantNpm) problems.push('EXPECTED_NODE and EXPECTED_NPM must be set: the release toolchain is pinned');
    else {
      if (toolchain.node !== wantNode) problems.push(`Node is ${toolchain.node}, and this job is pinned to ${wantNode}`);
      if (toolchain.npm !== wantNpm) problems.push(`npm is ${toolchain.npm}, and this job is pinned to ${wantNpm}`);
    }
    if (env['GITHUB_REF_TYPE'] !== 'tag') problems.push(`this run is for a ${env['GITHUB_REF_TYPE'] ?? 'missing ref type'}, not a tag`);
    if (tag !== `v${version}`) problems.push(`tag ${JSON.stringify(tag)} is not v + the package.json version (v${version})`);
  }

  const lock = readJson(cwd, 'package-lock.json');
  const lockRoot = lock?.packages?.[''] ?? {};
  if (lock.name !== name || lock.version !== version || lockRoot.name !== name || lockRoot.version !== version) {
    problems.push(`package-lock.json is for ${lock.name}@${lock.version} (root package ${lockRoot.name}@${lockRoot.version}), not ${name}@${version}; run npm install --package-lock-only --ignore-scripts`);
  }

  const changelog = existsSync(join(cwd, 'CHANGELOG.md')) ? readFileSync(join(cwd, 'CHANGELOG.md'), 'utf8') : '';
  if (!changelogHasSection(changelog, version)) problems.push(`CHANGELOG.md has no section \`## [${version}] - YYYY-MM-DD\``);

  const tracked = git(cwd, ['ls-files', '-z']).split('\0').filter((file) => /(?:^|\/)\.npmrc$/.test(file));
  if (tracked.length > 0) problems.push(`an .npmrc is tracked (${tracked.join(', ')}); npm configuration must not come from the repository`);

  const head = git(cwd, ['rev-parse', 'HEAD^{commit}']);
  const remote = options.remote ?? (mode === 'tag' ? `${env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${env['GITHUB_REPOSITORY'] ?? ''}.git` : git(cwd, ['remote', 'get-url', 'origin']));
  const state = remoteState(cwd, remote, tag);
  if (!state.main) problems.push(`the remote has no ${DEFAULT_BRANCH} branch (asked ${remote})`);
  else if (state.main !== head) problems.push(`the commit being released (${head}) is not the tip of ${DEFAULT_BRANCH} on the remote (${state.main}). Only the current tip of ${DEFAULT_BRANCH} is released`);
  if (mode === 'tag') {
    if (!state.tagObject) problems.push(`the remote has no tag ${tag}`);
    else if (!state.tagCommit) problems.push(`tag ${tag} is a lightweight tag; a release tag must be annotated (git tag -a)`);
    else {
      if (state.tagCommit !== head) problems.push(`tag ${tag} points at ${state.tagCommit}, but ${head} is checked out`);
      // The digest step reads the tag message from the local tag. If the checkout left something else under that
      // name (a lightweight copy, or nothing), take the tag object from the remote, then require that it is there.
      const localTag = () => {
        const local = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { cwd, encoding: 'utf8' });
        return local.status === 0 ? local.stdout.trim() : undefined;
      };
      if (localTag() !== state.tagObject) {
        spawnSync('git', ['fetch', '--quiet', '--no-tags', '--force', '--', remote, `refs/tags/${tag}:refs/tags/${tag}`], { cwd, encoding: 'utf8' });
        if (localTag() === state.tagObject) notes.push(`fetched the annotated tag ${tag} from the remote; the checkout had not kept it`);
        else problems.push(`the local tag ${tag} is not the tag object the remote has (${state.tagObject}), and it could not be fetched`);
      }
    }
  } else {
    if (state.tagObject) problems.push(`tag ${tag} already exists on the remote; a release tag is never moved or reused, so this version needs a new number`);
    const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch !== DEFAULT_BRANCH) problems.push(`you are on ${branch}, not ${DEFAULT_BRANCH}`);
    if (git(cwd, ['status', '--porcelain']) !== '') problems.push('the working tree has uncommitted changes');
  }

  try {
    const packument = await (options.packument ?? fetchPackument)(name);
    problems.push(...versionProblems(version, packument.versions, packument.distTags));
    notes.push(packument.exists
      ? `registry: ${name} has ${packument.versions.length} version(s); dist-tags ${JSON.stringify(packument.distTags)}`
      : `registry: ${name} does not exist yet (HTTP 404)`);
  } catch (error) {
    problems.push(`could not check the registry: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { problems, notes, name, version, tag, head };
}

/**
 * The content of a Node installation that is already unpacked (the workflows compare
 * the archive instead, before they unpack it: TOOLCHAIN_SCRIPT in
 * check-workflows.mjs): the SHA-256 of the `node` binary, and for the npm that
 * ships beside it the SHA-256 of the list `sha256sum` prints for every file,
 * sorted by path as bytes.
 * @param {string} [nodeBinary] Defaults to the Node running this.
 * `npmVersion` is what that npm's own package.json says, whatever `npm` is on the PATH.
 * @returns {{ node: string, npmDir: string, nodeSha256?: string, npmSha256?: string, npmVersion?: string, files: number, problems: string[] }}
 */
export function toolchainDigests(nodeBinary = process.execPath) {
  /** @type {string[]} */
  const problems = [];
  const node = realpathSync(nodeBinary);
  const npmDir = join(dirname(dirname(node)), 'lib', 'node_modules', 'npm');
  const sha256 = (/** @type {string | Buffer} */ data) => createHash('sha256').update(data).digest('hex');
  /** @type {string[]} */
  const paths = [];
  /** @param {string} relative */
  const visit = (relative) => {
    for (const entry of readdirSync(join(npmDir, relative), { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) paths.push(path);
      else problems.push(`${join(npmDir, path)} is neither a file nor a directory`);
      // sha256sum writes such names in an escaped form; no npm file has one.
      if (/[\\\n\r]/.test(entry.name)) problems.push(`${JSON.stringify(path)} has a backslash or a line break in its name`);
    }
  };
  if (!lstatSync(npmDir, { throwIfNoEntry: false })?.isDirectory()) {
    problems.push(`there is no npm at ${npmDir}: this Node does not carry the npm it shipped with`);
    return { node, npmDir, nodeSha256: sha256(readFileSync(node)), files: 0, problems };
  }
  visit('.');
  paths.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const listing = paths.map((path) => `${sha256(readFileSync(join(npmDir, path)))}  ${path}\n`).join('');
  /** @type {string | undefined} */
  let npmVersion;
  try {
    const manifest = JSON.parse(readFileSync(join(npmDir, 'package.json'), 'utf8'));
    if (typeof manifest?.version === 'string') npmVersion = manifest.version;
  } catch {
    // No readable package.json: there is then no version to report, and the digest will not be a pinned one.
  }
  return { node, npmDir, nodeSha256: sha256(readFileSync(node)), npmSha256: sha256(listing), npmVersion, files: paths.length, problems };
}

/**
 * Whether the Node running this is a pinned toolchain by content. Only a
 * linux-x64 build of a pinned version can be compared: the digests are of
 * those binaries. `npm` is the version of the npm in use (the one on the PATH, or
 * the one running this), which must be the pinned one too; `false` leaves that
 * out, for describing an installation that is not the one in use.
 * @param {{ version?: string, platform?: string, arch?: string, digests?: () => ReturnType<typeof toolchainDigests>, npm?: (() => string) | false }} [options]
 * @returns {{ problems: string[], note: string }}
 */
export function toolchainProblems(options = {}) {
  const version = (options.version ?? process.version).replace(/^v/, '');
  const where = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
  const pinned = Object.hasOwn(TOOLCHAINS, version) ? TOOLCHAINS[/** @type {keyof typeof TOOLCHAINS} */ (version)] : undefined;
  if (!pinned || where !== 'linux-x64') {
    return { problems: [], note: `toolchain: Node ${version} on ${where} is not one of the pinned toolchains (${Object.keys(TOOLCHAINS).join(', ')} on linux-x64), so its content is not compared here. Every release job compares its own before anything runs on it` };
  }
  const found = (options.digests ?? toolchainDigests)();
  const problems = [...found.problems];
  if (found.nodeSha256 !== pinned.nodeSha256) problems.push(`the node binary at ${found.node} is not the one pinned for ${version}: its SHA-256 is ${found.nodeSha256}, and ${pinned.nodeSha256} is expected (TOOLCHAINS in scripts/check-workflows.mjs)`);
  if (found.npmSha256 !== pinned.npmSha256) problems.push(`the npm at ${found.npmDir} is not the one pinned for Node ${version} (npm ${pinned.npm}): its digest is ${found.npmSha256}, and ${pinned.npmSha256} is expected`);
  if (options.npm !== false) {
    const npm = (options.npm ?? npmVersion)();
    if (npm !== pinned.npm) problems.push(`the npm in use is ${npm}, and Node ${version} is pinned with npm ${pinned.npm}`);
  }
  return { problems, note: `toolchain: Node ${version} and npm ${pinned.npm} are the pinned ones by content (node ${pinned.nodeSha256.slice(0, 12)}..., npm ${pinned.npmSha256.slice(0, 12)}..., ${found.files} files)` };
}

function npmVersion() {
  const cli = process.env['npm_execpath'];
  const result = cli && /npm-cli\.js$/.test(cli)
    ? spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' })
    : spawnSync('npm', ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : `unknown (${result.error?.message ?? result.stderr})`;
}

/**
 * Digests of the one tarball in `dir`, which must be the one `npm pack` names for this package.
 * @param {string} cwd @param {string} dir
 * @returns {{ problems: string[], file?: string, sha256?: string, sha1?: string, integrity?: string, bytes?: number }}
 */
export function tarballDigests(cwd, dir) {
  const manifest = readJson(cwd, 'package.json');
  const expected = tarballName(String(manifest.name), String(manifest.version));
  const found = existsSync(dir) ? readdirSync(dir) : [];
  if (found.length !== 1 || found[0] !== expected) return { problems: [`expected exactly one file, ${expected}, in ${dir}; found: ${found.join(', ') || 'nothing'}`] };
  const bytes = readFileSync(join(dir, expected));
  return {
    problems: [],
    file: expected,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sha1: createHash('sha1').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

/**
 * `digest`: the tarball's digests, checked against the tag message when it carries one.
 * @param {{ cwd: string, dir: string, env: Record<string, string | undefined> }} options
 * @returns {{ problems: string[], lines: string[], sha256?: string }}
 */
export function verifyDigest({ cwd, dir, env }) {
  const digests = tarballDigests(cwd, dir);
  if (digests.problems.length > 0) return { problems: digests.problems, lines: [] };
  /** @type {string[]} */
  const problems = [];
  let owner = 'The tag message carries no `tarball-sha256:` line, so nothing outside GitHub Actions vouches for these bytes.';
  if (env['GITHUB_REF_TYPE'] === 'tag') {
    const tag = String(env['GITHUB_REF_NAME'] ?? '');
    const object = spawnSync('git', ['cat-file', 'tag', `refs/tags/${tag}`], { cwd, encoding: 'utf8' });
    if (object.status !== 0) problems.push(`could not read the annotated tag ${tag}: ${object.stderr.trim()}`);
    else {
      const message = object.stdout.slice(object.stdout.indexOf('\n\n') + 2);
      const wanted = ownerDigest(message);
      if (wanted.problem) problems.push(wanted.problem);
      else if (wanted.digest && wanted.digest !== digests.sha256) problems.push(`the tag message says the tarball's SHA-256 is ${wanted.digest}, but this job built ${digests.sha256}. The owner's machine and this runner disagree about the package: do not release until that is explained`);
      else if (wanted.digest) owner = 'It equals the `tarball-sha256:` line of the tag message: the digest of the tarball the owner packed on their own machine.';
    }
  }
  const lines = [
    `### ${digests.file}, built by the \`${env['GITHUB_JOB'] ?? 'local'}\` job on Node ${process.version}`,
    '',
    '| | |',
    '|---|---|',
    `| SHA-256 | \`${digests.sha256}\` |`,
    `| SHA-1 (npm "shasum") | \`${digests.sha1}\` |`,
    `| SHA-512 (npm "integrity") | \`${digests.integrity}\` |`,
    `| Size | ${digests.bytes} bytes |`,
    '',
    owner,
    '',
    'The publish job refuses to stage anything unless both build jobs report this same SHA-256 and the tarball it downloads has it too.',
  ];
  return { problems, lines, sha256: digests.sha256 };
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/** @param {string[]} problems @param {boolean} actions */
function finish(problems, actions) {
  if (problems.length === 0) return;
  for (const problem of problems) console.error(actions ? `::error::${problem.replace(/\r?\n/g, ' ')}` : `  - ${problem}`);
  console.error(`release-verify: FAILED with ${problems.length} problem(s). Nothing may be released from this commit until they are fixed.`);
  process.exit(1);
}

async function main() {
  const cwd = dirname(dirname(fileURLToPath(import.meta.url)));
  const [command, argument, ...extra] = process.argv.slice(2);
  const env = process.env;
  if (extra.length > 0 || !['tag', 'digest', 'preflight', 'toolchain'].includes(command ?? '') || (command === 'digest' && !argument) || ((command === 'tag' || command === 'toolchain') && argument)) {
    console.error('usage: release-verify.mjs tag | digest <dir> | preflight [<dir>] | toolchain');
    process.exit(2);
  }
  if (command === 'toolchain') {
    const found = toolchainDigests();
    finish(found.problems, false);
    console.log(`node ${found.node}\nnpm  ${found.npmDir} (${found.files} files)\n`);
    // This describes the installation of the Node running it: its own npm, whatever `npm` the PATH has.
    console.log(`  '${process.version.replace(/^v/, '')}': {\n    npm: '${found.npmVersion ?? 'unknown'}',\n    archiveSha256: '<the signed SHASUMS256.txt has it>',\n    nodeSha256: '${found.nodeSha256}',\n    npmSha256: '${found.npmSha256}',\n  },`);
    const compared = toolchainProblems({ digests: () => found, npm: false });
    console.log(`\nrelease-verify: ${compared.note}`);
    finish(compared.problems, false);
    return;
  }
  if (command === 'digest') {
    const result = verifyDigest({ cwd, dir: resolve(/** @type {string} */ (argument)), env });
    finish(result.problems, env['GITHUB_ACTIONS'] === 'true');
    if (env['GITHUB_OUTPUT']) appendFileSync(env['GITHUB_OUTPUT'], `sha256=${result.sha256}\n`);
    if (env['GITHUB_STEP_SUMMARY']) appendFileSync(env['GITHUB_STEP_SUMMARY'], `${result.lines.join('\n')}\n`);
    console.log(result.lines.join('\n'));
    return;
  }
  const result = await verifyRelease({ mode: command === 'tag' ? 'tag' : 'preflight', cwd, env });
  if (command === 'preflight') {
    // In release.yml the step before this one has compared the content already; on the owner's machine nothing has.
    const toolchain = toolchainProblems();
    result.notes.push(toolchain.note);
    result.problems.push(...toolchain.problems);
  }
  for (const note of result.notes) console.log(`release-verify: ${note}`);
  finish(result.problems, env['GITHUB_ACTIONS'] === 'true');
  if (command === 'tag') {
    console.log(`release-verify: OK. ${result.name}@${result.version} from ${result.head}, the tip of ${DEFAULT_BRANCH}, tag ${result.tag} (annotated), Node ${process.version}`);
    return;
  }
  /** @type {string | undefined} */
  let digest;
  if (argument) {
    const digests = tarballDigests(cwd, resolve(argument));
    finish(digests.problems, false);
    digest = digests.sha256;
  }
  console.log(`release-verify: OK. ${result.name}@${result.version} at ${result.head} is the tip of ${DEFAULT_BRANCH} and may be tagged.`);
  console.log('');
  console.log(digest
    ? `Tag it, with the digest of the tarball you just packed (both build jobs must reproduce it):`
    : 'Tag it. Better: run `npm run build && npm run pack:check -- --out <dir>` and pass <dir> to this command, so the tag carries the digest of your own build:');
  console.log('');
  console.log(`    git tag -a ${result.tag} -m "${result.name} ${result.version}"${digest ? ` -m "tarball-sha256: ${digest}"` : ''}`);
  console.log(`    git push origin ${result.tag}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`release-verify: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exit(1);
  });
}
