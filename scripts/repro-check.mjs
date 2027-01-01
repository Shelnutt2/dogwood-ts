// Proves that the npm tarball is reproducible: clean clones of one commit,
// built separately, give byte-identical tarballs. Zero dependencies.
//
//   node scripts/repro-check.mjs [--node <directory with node and npm>]... [--expect <sha256>] [--keep]
//
// Each build is a fresh `git clone` of this repository at HEAD (committed
// files only), then `npm ci --ignore-scripts`, `npm run build` and
// `npm run pack:check -- --out`, which is how the release packs. By default
// there are two builds with the Node on PATH. Give `--node` two or more times
// to build once with each of those toolchains instead, for example the two
// versions release.yml pins.
//
// With `--expect`, the builds must also give exactly that SHA-256: the digest
// of a published version (scripts/verify-published.mjs prints it), or the one
// a release run reported.
//
// The builds deliberately differ where a careless build would leak into the
// tarball: every second clone is made and built under umask 077 instead of
// 022, and each clone has its own path.
//
// CI makes the same comparison between two separate jobs on every pull
// request (`floor` and `tarball` in ci.yml), and release.yml refuses to
// publish unless its two build jobs agree. This script is the local form, and
// what a consumer runs to check a published version against its tag
// (docs/releasing.md, "Verifying a published version").
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** @type {string[]} */
const nodes = [];
let keep = false;
/** @type {string | undefined} */
let expect;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const next = args[i + 1];
  if (args[i] === '--node' && next) { nodes.push(resolve(next)); i++; }
  else if (args[i] === '--expect' && next && /^[0-9a-f]{64}$/.test(next)) { expect = next; i++; }
  else if (args[i] === '--keep') keep = true;
  else {
    console.error('usage: repro-check.mjs [--node <directory with node and npm>]... [--expect <sha256, 64 lower-case hex digits>] [--keep]');
    process.exit(2);
  }
}
const toolchains = nodes.length === 0 ? [undefined, undefined] : nodes;
if (toolchains.length < 2) {
  console.error('repro-check: one --node builds only once; give two or more, or none');
  process.exit(2);
}

/** Children must not inherit the `npm_*` variables `npm run` sets for this package. */
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));

/**
 * @param {string} command @param {string[]} commandArgs @param {string} cwd @param {string | undefined} toolchain
 * @returns {string} stdout
 */
function run(command, commandArgs, cwd, toolchain) {
  /** @type {Record<string, string | undefined>} */
  const env = { ...baseEnv, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' };
  if (toolchain) env['PATH'] = `${toolchain}${delimiter}${baseEnv['PATH'] ?? ''}`;
  const result = spawnSync(command, commandArgs, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} failed in ${cwd} (exit ${result.status})\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

const head = run('git', ['rev-parse', 'HEAD'], root, undefined).trim();
if (run('git', ['status', '--porcelain'], root, undefined).trim() !== '') {
  console.log('repro-check: note: the working tree has uncommitted changes; only the committed files at HEAD are built');
}

const temp = mkdtempSync(join(tmpdir(), 'dogwood-ts-repro-'));
const startingUmask = process.umask();
/** @type {{ label: string, file: string, sha256: string }[]} */
const builds = [];
let failed = false;
try {
  toolchains.forEach((toolchain, index) => {
    const umask = index % 2 === 0 ? 0o022 : 0o077;
    process.umask(umask);
    const clone = join(temp, `build-${index + 1}`);
    run('git', ['clone', '--quiet', '--no-local', '--no-hardlinks', root, clone], temp, undefined);
    run('git', ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', head], clone, undefined);
    const versions = `Node ${run('node', ['--version'], clone, toolchain).trim()}, npm ${run('npm', ['--version'], clone, toolchain).trim()}`;
    run('npm', ['ci', '--ignore-scripts'], clone, toolchain);
    run('npm', ['run', 'build'], clone, toolchain);
    run('npm', ['run', 'pack:check', '--', '--out', 'repro-out'], clone, toolchain);
    const files = readdirSync(join(clone, 'repro-out'));
    if (files.length !== 1) throw new Error(`expected one tarball in ${join(clone, 'repro-out')}, found: ${files.join(', ')}`);
    const file = /** @type {string} */ (files[0]);
    const sha256 = createHash('sha256').update(readFileSync(join(clone, 'repro-out', file))).digest('hex');
    const label = `build ${index + 1}: ${versions}, umask ${umask.toString(8).padStart(3, '0')}`;
    builds.push({ label, file, sha256 });
    console.log(`repro-check: ${label}: ${file} sha256=${sha256}`);
  });
  const first = /** @type {{ label: string, file: string, sha256: string }} */ (builds[0]);
  if (builds.some((build) => build.sha256 !== first.sha256 || build.file !== first.file)) {
    failed = true;
    console.error(`repro-check: FAILED. Clean builds of ${head} differ. The clones are kept in ${temp}; compare the tarballs with \`tar -tvzf\` and \`cmp\`.`);
  } else if (expect !== undefined && first.sha256 !== expect) {
    failed = true;
    console.error(`repro-check: FAILED. ${builds.length} clean builds of ${head} agree on sha256=${first.sha256}, but ${expect} was expected. This commit does not build the tarball you are comparing with. The clones are kept in ${temp}.`);
  } else {
    console.log(`repro-check: OK ${builds.length} clean builds of ${head} give ${first.file} sha256=${first.sha256}${expect === undefined ? '' : ', the expected digest'}`);
  }
} finally {
  process.umask(startingUmask);
  if (!keep && !failed) rmSync(temp, { recursive: true, force: true });
  else console.log(`repro-check: kept ${temp}`);
}
process.exit(failed ? 1 : 0);
