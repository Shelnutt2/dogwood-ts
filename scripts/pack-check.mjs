// Verifies the npm tarball before anything is published. Zero dependencies
// (it borrows the repository's pinned `typescript` for the consumer check).
//
//   node scripts/pack-check.mjs [--out <dir>]
//
// 1. Set the mode of every file that will be packed to 0644, then
//    `npm pack --ignore-scripts` into a temporary directory. npm copies file
//    modes into the tarball, so without this the digest would depend on the
//    umask of whoever checked out and built; with it, two clean builds of one
//    commit give the same bytes (scripts/repro-check.mjs, and the release
//    workflow, which refuses to publish unless two jobs agree).
// 2. Read the tarball itself (not npm's summary of it) and require that every
//    entry is a regular file on the allowlist, that each module in src/ has a
//    `.js` and a `.d.ts` in dist/ and nothing else is there, that no file
//    refers to a source map or to a module that is not shipped, and that the
//    two test-only modules are, byte for byte, the inert stubs of
//    scripts/dist-stubs.mjs.
// 3. Check the packed package.json: no runtime dependencies, no install
//    scripts, every `exports` target present, publish settings intact.
//    Parse every shipped `.js` file and require that it imports nothing but
//    its own siblings: no package at all (so never `pg`, which the Postgres
//    entry point takes from the caller), and only the Node built-ins listed
//    in BUILTINS, in the files listed there.
// 4. Install the tarball into an empty project with `--ignore-scripts
//    --offline` (a package with a dependency cannot install offline), then
//    (a) import it and make decisions from the compiled JavaScript,
//    (b) import `dogwood-ts/postgres` there too, where `pg` is not installed,
//        run a whole transaction against a stand-in pool, and confirm that
//        the package's internals cannot be imported through `exports`,
//    (c) import every shipped file by its path (which `exports` does not
//        prevent) and prove that the published package has no way to skip
//        validation and no test hooks,
//    (d) type-check consumer files for both entry points against the shipped
//        declarations with `tsc --strict`, and
//    (e) confirm `dogwood-ts` is the only package that was installed.
//
// With `--out <dir>` the verified tarball is copied to <dir>; the release
// workflow publishes exactly that file.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import ts from 'typescript';
import { REPOSITORY_ONLY, STUBS, STUB_EXPORTS } from './dist-stubs.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtures = join(root, 'scripts', 'pack-fixtures');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const ROOT_FILES = ['package.json', 'README.md', 'LICENSE', 'NOTICE', 'CHANGELOG.md'];
/** The one mode every packed file has, whatever the umask was at checkout and build time. */
const FILE_MODE = 0o644;
const DIST_FILE = /^dist\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.d\.ts|\.js)$/;
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
const REPOSITORY_URL = 'git+https://github.com/Shelnutt2/dogwood-ts.git';
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]*)\2/g;
/**
 * Every import of something outside the package, by shipped file. The core
 * has none. The Postgres store hashes with SHA-256 from `node:crypto`; it
 * does not import `pg` (the caller hands in a pool).
 * @type {Record<string, string[]>}
 */
const BUILTINS = { 'dist/postgres-store.js': ['node:crypto'] };

/** @type {string[]} */
const failures = [];
/** @param {string} message */
const fail = (message) => { failures.push(message); };
/** Progress is printed only while nothing has failed, so a later failure is never preceded by a claim of success. */
const step = (/** @type {string} */ message) => { if (failures.length === 0) console.log(`pack-check: ${message}`); };

/** Children must not inherit the `npm_*` variables `npm run` sets for this package. */
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));

/** @param {string} command @param {string[]} args @param {string} cwd */
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, env: childEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: false });
  if (result.error) throw result.error;
  return result;
}
/** @param {string[]} args @param {string} cwd */
function npm(args, cwd) {
  const cli = process.env['npm_execpath'];
  if (cli && /npm-cli\.js$/.test(cli)) return run(process.execPath, [cli, ...args], cwd);
  if (process.platform === 'win32') throw new Error('run this through `npm run pack:check` on Windows');
  return run('npm', args, cwd);
}
/** @param {ReturnType<typeof run>} result @param {string} what */
function must(result, what) {
  if (result.status !== 0) {
    throw new Error(`${what} failed (exit ${result.status})\n${result.stdout ?? ''}${result.stderr ?? ''}`);
  }
  return result;
}

/**
 * Lists a .tgz: `{ path, type, mode, data }` per entry. Fails on anything it does not understand.
 * @param {string} file
 */
function readTarball(file) {
  const tar = gunzipSync(readFileSync(file));
  const entries = [];
  const text = (/** @type {number} */ start, /** @type {number} */ length) => {
    const slice = tar.subarray(start, start + length);
    const end = slice.indexOf(0);
    return slice.subarray(0, end === -1 ? length : end).toString('utf8');
  };
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = text(offset, 100);
    const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8);
    const mode = Number.parseInt(text(offset + 100, 8).trim() || '0', 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const prefix = text(offset + 345, 155);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`tar entry ${name}: unreadable size`);
    const path = prefix ? `${prefix}/${name}` : name;
    entries.push({ path, type, mode, data: tar.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

/**
 * The module specifiers a compiled file imports, read from its syntax tree
 * (so a specifier in a comment or a string is not one). `dynamic` lists
 * `import()` and `require()` calls whose argument is not a string literal:
 * those could load anything, so there must be none.
 * @param {string} path @param {string} text
 */
function importsOf(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  /** @type {string[]} */
  const specifiers = [];
  /** @type {string[]} */
  const dynamic = [];
  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text);
      else dynamic.push(node.getText(source));
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const arg = node.arguments[0];
      if (node.arguments.length === 1 && arg && ts.isStringLiteralLike(arg)) specifiers.push(arg.text);
      else dynamic.push(node.getText(source));
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'meta') {
      // `import.meta.resolve` and friends: nothing in the package has a reason to ask where it is.
      dynamic.push(node.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers, dynamic };
}

/** @param {unknown} value @param {string} where @param {Set<string>} paths */
function checkTargets(value, where, paths) {
  if (typeof value === 'string') {
    if (!value.startsWith('./')) fail(`package.json ${where}: ${JSON.stringify(value)} must start with ./`);
    else if (!paths.has(value.slice(2))) fail(`package.json ${where}: ${value} is not in the tarball`);
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, inner] of Object.entries(value)) checkTargets(inner, `${where}[${JSON.stringify(key)}]`, paths);
  } else {
    fail(`package.json ${where}: unexpected value ${JSON.stringify(value)}`);
  }
}

function main() {
  const args = process.argv.slice(2);
  let out;
  for (let i = 0; i < args.length; i++) {
    const next = args[i + 1];
    if (args[i] === '--out' && next) { out = resolve(next); i++; }
    else throw new Error(`unknown argument ${JSON.stringify(args[i])}; usage: pack-check.mjs [--out <dir>]`);
  }
  if (!existsSync(join(root, 'dist', 'index.js'))) throw new Error('dist/ is missing; run `npm run build` first');
  if (!existsSync(tsc)) throw new Error('node_modules/typescript is missing; run `npm ci --ignore-scripts` first');

  const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const temp = mkdtempSync(join(tmpdir(), 'dogwood-ts-pack-'));
  try {
    // 1. Pack.
    for (const file of [...ROOT_FILES.map((name) => join(root, name)), ...walk(join(root, 'dist'))]) {
      if (existsSync(file)) chmodSync(file, FILE_MODE);
    }
    const packDir = join(temp, 'pack');
    mkdirSync(packDir);
    const packed = must(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', packDir], root), 'npm pack');
    const summary = JSON.parse(packed.stdout)[0];
    const tarball = join(packDir, summary.filename);
    const bytes = readFileSync(tarball);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (summary.integrity !== integrity) fail(`npm reported integrity ${summary.integrity} but the tarball hashes to ${integrity}`);
    const expectedName = `${source.name.replace(/^@/, '').replace('/', '-')}-${source.version}.tgz`;
    if (summary.filename !== expectedName) fail(`tarball is named ${summary.filename}, expected ${expectedName}`);
    step(`packed ${summary.filename} (${bytes.length} bytes)`);

    // 2. Contents.
    const entries = readTarball(tarball);
    const files = new Map();
    for (const entry of entries) {
      if (entry.type !== '0' && entry.type !== '\0') { fail(`tarball entry ${entry.path} is not a regular file (type ${JSON.stringify(entry.type)})`); continue; }
      if (!entry.path.startsWith('package/') || entry.path.split('/').some((part) => part === '..' || part === '')) { fail(`tarball entry ${entry.path} is outside package/`); continue; }
      const path = entry.path.slice('package/'.length);
      if (files.has(path)) fail(`tarball lists ${path} twice`);
      if (entry.mode !== FILE_MODE) fail(`tarball entry ${path} has mode ${entry.mode.toString(8)}, expected ${FILE_MODE.toString(8)}: the digest would not be reproducible`);
      files.set(path, entry.data);
    }
    const paths = new Set(files.keys());
    for (const path of paths) {
      if (!ROOT_FILES.includes(path) && !DIST_FILE.test(path)) fail(`not on the allowlist: ${path}`);
    }
    for (const required of [...ROOT_FILES, 'dist/index.js', 'dist/index.d.ts', 'dist/postgres.js', 'dist/postgres.d.ts']) {
      if (!paths.has(required)) fail(`missing from the tarball: ${required}`);
    }
    const reported = new Set(summary.files.map((/** @type {{ path: string }} */ file) => file.path));
    for (const path of paths) if (!reported.has(path)) fail(`in the tarball but not in npm's file list: ${path}`);
    for (const path of reported) if (!paths.has(path)) fail(`in npm's file list but not in the tarball: ${path}`);

    const expectedDist = new Set();
    for (const file of walk(join(root, 'src'))) {
      const rel = relative(join(root, 'src'), file).split(sep).join('/');
      if (!rel.endsWith('.ts') || rel.endsWith('.d.ts')) { fail(`src/${rel}: only .ts modules are expected in src/`); continue; }
      expectedDist.add(`dist/${rel.slice(0, -3)}.js`);
      expectedDist.add(`dist/${rel.slice(0, -3)}.d.ts`);
    }
    for (const path of expectedDist) if (!paths.has(path)) fail(`src/ has a module with no ${path} in the tarball; rebuild`);
    for (const path of paths) if (path.startsWith('dist/') && !expectedDist.has(path)) fail(`${path} has no module in src/ (stale build output?)`);

    for (const [path, data] of files) {
      if (!path.startsWith('dist/')) continue;
      const text = data.toString('utf8');
      if (/sourceMappingURL/.test(text)) fail(`${path} refers to a source map, and none are shipped`);
      for (const match of text.matchAll(SPECIFIER)) {
        const specifier = match[3] ?? '';
        const target = posix.normalize(posix.join(posix.dirname(path), specifier));
        if (!specifier.endsWith('.js')) fail(`${path} imports ${specifier}; relative imports must end in .js`);
        else if (!paths.has(target)) fail(`${path} imports ${specifier}, which is not in the tarball`);
      }
    }
    step(`${paths.size} files, all allowlisted; dist/ matches src/ (${expectedDist.size} files)`);

    // The test-only modules: the tarball holds the stubs and nothing of the originals.
    for (const [path, text] of Object.entries(STUBS)) {
      const shipped = files.get(`dist/${path}`);
      if (shipped === undefined) fail(`dist/${path} is not in the tarball`);
      else if (shipped.toString('utf8') !== text) fail(`dist/${path} is not the inert stub of scripts/dist-stubs.mjs: the build did not replace the test-only module`);
    }
    for (const [path, data] of files) {
      if (!path.startsWith('dist/')) continue;
      const text = data.toString('utf8');
      for (const word of REPOSITORY_ONLY) if (text.includes(word)) fail(`${path} contains ${JSON.stringify(word)}, which belongs to the test-only modules that do not ship`);
    }
    for (const [path, names] of Object.entries(STUB_EXPORTS)) {
      const stub = ts.createSourceFile(path, STUBS[/** @type {keyof typeof STUBS} */ (path)], ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
      /** @type {string[]} */
      const exported = [];
      for (const statement of stub.statements) {
        const isExport = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
        if (ts.isFunctionDeclaration(statement) && isExport && statement.name) exported.push(statement.name.text);
        else if (ts.isVariableStatement(statement) && isExport) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) exported.push(declaration.name.text);
        else if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) fail(`the stub for ${path} has an export statement this check does not read`);
      }
      if (exported.join(',') !== names.join(',')) fail(`the stub for ${path} exports ${exported.join(', ') || 'nothing'}, expected ${names.join(', ')}`);
    }
    step(`the test-only modules are the inert stubs (${Object.keys(STUBS).length} files, byte for byte)`);

    let outside = 0;
    for (const [path, data] of files) {
      if (!path.startsWith('dist/') || !path.endsWith('.js')) continue;
      const { specifiers, dynamic } = importsOf(path, data.toString('utf8'));
      for (const call of dynamic) fail(`${path} has an import that cannot be checked: ${call.slice(0, 80)}`);
      const allowed = BUILTINS[path] ?? [];
      const external = [...new Set(specifiers.filter((specifier) => !specifier.startsWith('./') && !specifier.startsWith('../')))];
      for (const specifier of external) {
        if (!allowed.includes(specifier)) fail(`${path} imports ${JSON.stringify(specifier)}; the package may import only its own files${allowed.length ? ` and ${allowed.join(', ')} here` : ''}`);
      }
      for (const specifier of allowed) if (!external.includes(specifier)) fail(`${path} no longer imports ${specifier}; remove it from BUILTINS`);
      outside += external.length;
    }
    for (const path of Object.keys(BUILTINS)) if (!paths.has(path)) fail(`BUILTINS names ${path}, which is not in the tarball`);
    step(`no shipped file imports a package (so none imports pg); ${outside} import(s) of Node built-ins, all listed`);

    // 3. The packed manifest.
    const manifest = JSON.parse((files.get('package.json') ?? Buffer.from('{}')).toString('utf8'));
    if (manifest.name !== source.name || manifest.version !== source.version) fail('packed package.json name/version differ from the repository');
    for (const field of ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
      const value = manifest[field];
      if (value !== undefined && (typeof value !== 'object' || Object.keys(value).length > 0)) fail(`package.json ${field} must be empty: the core has zero runtime dependencies`);
    }
    for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
      if (manifest.peerDependenciesMeta?.[peer]?.optional !== true) fail(`peer dependency ${peer} must be marked optional in peerDependenciesMeta`);
    }
    for (const name of INSTALL_SCRIPTS) {
      if (manifest.scripts?.[name] !== undefined) fail(`package.json defines a "${name}" script; nothing may run at install time`);
    }
    if (manifest.type !== 'module') fail('package.json "type" must be "module"');
    if (manifest.sideEffects !== false) fail('package.json "sideEffects" must be false');
    if (manifest.license !== 'Apache-2.0') fail('package.json "license" must be Apache-2.0');
    if (manifest.private !== undefined) fail('package.json must not set "private"');
    if (manifest.repository?.url !== REPOSITORY_URL) fail(`package.json repository.url must be ${REPOSITORY_URL} (npm trusted publishing compares it with the publishing repository)`);
    if (manifest.publishConfig?.access !== 'public' || manifest.publishConfig?.provenance !== true) fail('package.json publishConfig must set access "public" and provenance true');
    if (typeof manifest.engines?.node !== 'string') fail('package.json must state engines.node');
    if (!Array.isArray(manifest.files)) fail('package.json must have a "files" allowlist');
    checkTargets(manifest.main, 'main', paths);
    checkTargets(manifest.types, 'types', paths);
    if (!manifest.exports || typeof manifest.exports !== 'object') fail('package.json must have an "exports" map');
    // Exactly the two entry points: anything else under dist/ is internal, and some of it is test-only.
    const subpaths = Object.keys(manifest.exports ?? {}).sort().join(' ');
    if (subpaths !== '. ./package.json ./postgres') fail(`package.json exports must be exactly ".", "./postgres" and "./package.json"; found: ${subpaths}`);
    if (manifest.exports?.['./postgres']?.default !== './dist/postgres.js') fail('package.json exports["./postgres"] must point at ./dist/postgres.js');
    if (JSON.stringify(Object.keys(manifest.peerDependencies ?? {})) !== '["pg"]') fail('package.json must have exactly one peer dependency, pg');
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      checkTargets(target, `exports[${JSON.stringify(subpath)}]`, paths);
      if (subpath === './package.json') continue;
      const keys = target && typeof target === 'object' ? Object.keys(target) : [];
      if (keys.join(',') !== 'types,default') fail(`package.json exports[${JSON.stringify(subpath)}] must have exactly "types" then "default"`);
    }
    step('package.json: zero runtime dependencies, no install scripts, every export target present');

    if (failures.length === 0) {
      // 4. Install into an empty project and use it.
      const consumer = join(temp, 'consumer');
      mkdirSync(consumer);
      writeFileSync(join(consumer, 'package.json'), `${JSON.stringify({ name: 'pack-check-consumer', version: '0.0.0', private: true, type: 'module' }, null, 2)}\n`);
      must(npm(['install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--save-exact', tarball], consumer), 'npm install <tarball> --ignore-scripts --offline');

      const installed = readdirSync(join(consumer, 'node_modules')).filter((name) => !name.startsWith('.'));
      if (installed.join(',') !== source.name.split('/')[0]) fail(`expected only ${source.name} in node_modules, found: ${installed.join(', ')}`);
      const lock = JSON.parse(readFileSync(join(consumer, 'package-lock.json'), 'utf8'));
      const locked = Object.keys(lock.packages ?? {}).filter((key) => key !== '').sort();
      if (locked.join(',') !== `node_modules/${source.name}`) fail(`expected one locked package, found: ${locked.join(', ')}`);
      const installedManifest = JSON.parse(readFileSync(join(consumer, 'node_modules', source.name, 'package.json'), 'utf8'));
      if (Object.keys(installedManifest.dependencies ?? {}).length > 0) fail('the installed package declares dependencies');
      step(`installed offline with --ignore-scripts; node_modules contains only ${source.name}`);

      const dynamic = run(process.execPath, ['--input-type=module', '-e',
        `const m = await import(${JSON.stringify(source.name)}); if (typeof m.Engine !== 'function') { console.error('Engine is not exported'); process.exit(1); }`], consumer);
      if (dynamic.status !== 0) fail(`import('${source.name}') failed:\n${dynamic.stdout}${dynamic.stderr}`);
      // The fixtures import the package as `dogwood-ts`. The name under test is package.json's, so a rename needs no edit here.
      const fixture = (/** @type {string} */ file) => writeFileSync(join(consumer, file), readFileSync(join(fixtures, file), 'utf8').replace(/(['"])dogwood-ts(?=['"/])/g, `$1${source.name}`));
      fixture('smoke.mjs');
      const smoke = run(process.execPath, ['smoke.mjs'], consumer);
      if (smoke.status !== 0) fail(`the smoke test failed against the installed package:\n${smoke.stdout}${smoke.stderr}`);
      else step(`import('${source.name}') loads on Node ${process.versions.node}; ${smoke.stdout.trim().replace(/^smoke: /, '')}`);

      fixture('smoke-postgres.mjs');
      const smokePostgres = run(process.execPath, ['smoke-postgres.mjs'], consumer);
      if (smokePostgres.status !== 0) fail(`the Postgres entry point's smoke test failed against the installed package:\n${smokePostgres.stdout}${smokePostgres.stderr}`);
      else step(smokePostgres.stdout.trim().replace(/^smoke-postgres: /, ''));

      fixture('smoke-internals.mjs');
      const smokeInternals = run(process.execPath, ['smoke-internals.mjs'], consumer);
      if (smokeInternals.status !== 0) fail(`the test-only switches are reachable in the installed package:\n${smokeInternals.stdout}${smokeInternals.stderr}`);
      else step(smokeInternals.stdout.trim().replace(/^smoke-internals: /, ''));

      fixture('consumer.ts');
      fixture('consumer-postgres.ts');
      writeFileSync(join(consumer, 'tsconfig.json'), `${JSON.stringify({
        compilerOptions: {
          target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true,
          skipLibCheck: false, types: [], exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
        },
        files: ['consumer.ts', 'consumer-postgres.ts'],
      }, null, 2)}\n`);
      const typed = run(process.execPath, [tsc, '--strict', '-p', consumer], consumer);
      if (typed.status !== 0) fail(`a consumer does not type-check against the shipped declarations:\n${typed.stdout}${typed.stderr}`);
      else step('consumer .ts files for both entry points type-check against the shipped declarations (tsc --strict, skipLibCheck off, no @types, no pg)');
    }

    if (failures.length === 0 && out) {
      mkdirSync(out, { recursive: true });
      copyFileSync(tarball, join(out, summary.filename));
      step(`wrote ${join(out, summary.filename)}`);
    }
    if (failures.length === 0) {
      console.log(`pack-check: OK ${summary.filename} sha256=${sha256}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
if (failures.length > 0) {
  console.error(`pack-check: FAILED with ${failures.length} problem(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
