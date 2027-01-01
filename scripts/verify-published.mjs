// Checks a published version of this package against what the registry says
// about where it was built. For the owner after a release and for anyone who
// installs the package. Read-only; zero dependencies.
//
//   node scripts/verify-published.mjs <version>
//
// It downloads the tarball from the public registry, checks it against the
// registry's own integrity values, then reads the provenance statement the
// registry holds for it and requires that the statement is about these exact
// bytes and names this repository, .github/workflows/release.yml, the tag
// v<version> and (when the tag is present in this checkout) the tagged commit.
//
// What it does not do: verify the signature on the statement. `npm audit
// signatures`, run in a project that has the package installed, does that
// (Sigstore). Do both: the signature says the statement is genuine, and this
// says the genuine statement names the right repository, workflow and commit.
//
// To check the bytes against the source as well, rebuild from the tag:
//
//   git checkout v<version> && node scripts/repro-check.mjs --expect <the sha256 this prints>
//
// Options, for checking another package the same way (and for testing this
// script against a package that already exists): --name, --repository
// <owner/repo>, --workflow <path>, --ref <git ref>, --commit <sha>.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { purlName, registryPath } from './release-verify.mjs';

const REGISTRY = 'https://registry.npmjs.org';
const SLSA = 'https://slsa.dev/provenance/v1';
const BUILD_TYPE = 'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1';
const HOSTED_BUILDER = 'https://github.com/actions/runner/github-hosted';

/**
 * The SLSA provenance statement among a version's attestations, decoded.
 * @param {any} body The registry's answer for `/-/npm/v1/attestations/<name>@<version>`.
 * @returns {any} The in-toto statement. Throws when there is none.
 */
export function provenanceStatement(body) {
  const found = (Array.isArray(body?.attestations) ? body.attestations : []).filter((/** @type {any} */ a) => a?.predicateType === SLSA);
  if (found.length !== 1) throw new Error(`expected one ${SLSA} attestation, found ${found.length}`);
  const envelope = found[0].bundle?.dsseEnvelope;
  if (envelope?.payloadType !== 'application/vnd.in-toto+json' || typeof envelope.payload !== 'string') throw new Error('the provenance attestation is not an in-toto statement in a DSSE envelope');
  return JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
}

/**
 * What a provenance statement says that it should not.
 * @param {any} statement
 * @param {{ name: string, version: string, sha512: string, repository: string, workflow: string, ref: string, commit?: string }} expected
 *   `sha512` is hex; `repository` is `owner/repo`.
 * @returns {string[]}
 */
export function provenanceProblems(statement, expected) {
  /** @type {string[]} */
  const problems = [];
  const want = (/** @type {string} */ what, /** @type {unknown} */ actual, /** @type {unknown} */ wanted) => {
    if (actual !== wanted) problems.push(`${what} is ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
  };
  want('predicateType', statement?.predicateType, SLSA);
  const subjects = Array.isArray(statement?.subject) ? statement.subject : [];
  if (subjects.length !== 1) problems.push(`the statement has ${subjects.length} subjects, expected one`);
  const purl = `pkg:npm/${purlName(expected.name)}@${expected.version}`;
  want('the subject', subjects[0]?.name, purl);
  want('the subject\'s sha512', subjects[0]?.digest?.sha512, expected.sha512);
  const definition = statement?.predicate?.buildDefinition;
  const workflow = definition?.externalParameters?.workflow;
  const url = `https://github.com/${expected.repository}`;
  want('the build type', definition?.buildType, BUILD_TYPE);
  want('the repository', workflow?.repository, url);
  want('the workflow', workflow?.path, expected.workflow);
  want('the ref', workflow?.ref, expected.ref);
  want('the triggering event', definition?.internalParameters?.github?.event_name, 'push');
  const sources = Array.isArray(definition?.resolvedDependencies) ? definition.resolvedDependencies : [];
  if (sources.length !== 1) problems.push(`the statement lists ${sources.length} sources, expected one`);
  want('the source', sources[0]?.uri, `git+${url}@${expected.ref}`);
  if (expected.commit !== undefined) want('the commit', sources[0]?.digest?.gitCommit, expected.commit);
  else if (!/^[0-9a-f]{40}$/.test(String(sources[0]?.digest?.gitCommit))) problems.push('the statement names no commit');
  want('the builder', statement?.predicate?.runDetails?.builder?.id, HOSTED_BUILDER);
  const run = String(statement?.predicate?.runDetails?.metadata?.invocationId ?? '');
  if (!run.startsWith(`${url}/actions/runs/`)) problems.push(`the run is ${JSON.stringify(run)}, not a workflow run of ${expected.repository}`);
  return problems;
}

/** @param {string} url @returns {Promise<Response>} */
async function get(url) {
  if (!url.startsWith(`${REGISTRY}/`)) throw new Error(`refusing to fetch ${url}: not on ${REGISTRY}`);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200) throw new Error(`${url} answered HTTP ${response.status}`);
  return response;
}

async function main() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const args = process.argv.slice(2);
  /** @type {Record<string, string>} */
  const options = {};
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = /** @type {string} */ (args[i]);
    const next = args[i + 1];
    if (['--name', '--repository', '--workflow', '--ref', '--commit'].includes(arg) && next !== undefined) { options[arg.slice(2)] = next; i++; } else if (arg.startsWith('--')) positional.push('');
    else positional.push(arg);
  }
  const version = positional[0];
  if (positional.length !== 1 || !version || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    console.error('usage: verify-published.mjs <version> [--name <package>] [--repository <owner/repo>] [--workflow <path>] [--ref <ref>] [--commit <sha>]');
    process.exit(2);
  }
  const name = options['name'] ?? String(manifest.name);
  const repository = options['repository'] ?? (/^git\+https:\/\/github\.com\/(.+?)\.git$/.exec(String(manifest.repository?.url ?? '')) ?? [])[1];
  if (!repository) throw new Error('package.json "repository.url" is not git+https://github.com/<owner>/<repo>.git');
  const workflow = options['workflow'] ?? '.github/workflows/release.yml';
  const ref = options['ref'] ?? `refs/tags/v${version}`;
  let commit = options['commit'];
  if (commit === undefined && options['name'] === undefined) {
    const tagged = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/v${version}^{commit}`], { cwd: root, encoding: 'utf8' });
    if (tagged.status === 0) commit = tagged.stdout.trim();
  }

  /** @type {string[]} */
  const problems = [];
  const doc = /** @type {any} */ (await (await get(`${REGISTRY}/${registryPath(name)}/${version}`)).json());
  const dist = doc?.dist ?? {};
  const bytes = Buffer.from(await (await get(String(dist.tarball))).arrayBuffer());
  const sha512 = createHash('sha512').update(bytes);
  const integrity = `sha512-${sha512.copy().digest('base64')}`;
  const sha1 = createHash('sha1').update(bytes).digest('hex');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (dist.integrity !== integrity) problems.push(`the registry says integrity ${dist.integrity}, but the tarball it serves hashes to ${integrity}`);
  if (dist.shasum !== sha1) problems.push(`the registry says shasum ${dist.shasum}, but the tarball it serves hashes to ${sha1}`);
  console.log(`${name}@${version}: ${dist.tarball}`);
  console.log(`  ${bytes.length} bytes`);
  console.log(`  sha256    ${sha256}`);
  console.log(`  shasum    ${sha1}`);
  console.log(`  integrity ${integrity}`);

  if (typeof dist.attestations?.url !== 'string') {
    problems.push('this version has no provenance attestation. Every release of this package is staged from GitHub Actions with provenance; a version without one did not come from that workflow');
  } else {
    const statement = provenanceStatement(await (await get(dist.attestations.url)).json());
    problems.push(...provenanceProblems(statement, { name, version, sha512: sha512.digest('hex'), repository, workflow, ref, ...(commit === undefined ? {} : { commit }) }).map((problem) => `provenance: ${problem}`));
    const definition = statement?.predicate?.buildDefinition;
    console.log('  provenance statement (what it says; its signature is checked by `npm audit signatures`, not here):');
    console.log(`    repository ${definition?.externalParameters?.workflow?.repository}`);
    console.log(`    workflow   ${definition?.externalParameters?.workflow?.path}`);
    console.log(`    ref        ${definition?.externalParameters?.workflow?.ref}`);
    console.log(`    commit     ${definition?.resolvedDependencies?.[0]?.digest?.gitCommit}${commit === undefined ? '  (not compared: this checkout does not have the tag; compare it with the tag on GitHub yourself)' : ''}`);
    console.log(`    run        ${statement?.predicate?.runDetails?.metadata?.invocationId}`);
  }

  if (problems.length > 0) {
    console.error(`verify-published: FAILED for ${name}@${version}:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`verify-published: OK. The registry serves the bytes it lists, and the provenance statement is about those bytes and names ${repository}, ${workflow}, ${ref}${commit === undefined ? '' : ` and commit ${commit}`}.`);
  console.log(`Still to do: \`npm audit signatures\` in a project that installs it (the signature), and \`node scripts/repro-check.mjs --expect ${sha256}\` on a checkout of the tag (the bytes against the source).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`verify-published: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
