// Builds the publishable package into dist/: compiled ESM plus declarations.
//
//   1. Delete dist/ so a module removed from src/ cannot linger in a release.
//   2. Run tsc with tsconfig.build.json. Source files import each other with
//      `.ts` extensions (Node runs them directly in development); tsc rewrites
//      those to `.js` in the emitted JavaScript.
//   3. tsc leaves the `.ts` specifiers alone in the emitted `.d.ts` files, so
//      rewrite them here. Published declarations then use the same `.js`
//      specifiers as the JavaScript next to them.
//   4. Replace the two test-only modules (src/internal/) with the inert
//      stubs in scripts/dist-stubs.mjs: the published package has no way to
//      skip validation and no test hooks, by any import path. Fail if a
//      compiled file imports a name the stubs do not have.
//   5. Fail if any relative specifier in dist/ does not end in `.js` or does
//      not point at a file that was emitted.
//
// No dependencies beyond the pinned `typescript` dev dependency.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, ftruncateSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPOSITORY_ONLY, STUBS, STUB_EXPORTS } from './dist-stubs.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

/** Relative module specifiers as tsc prints them: `from '…'`, `import '…'`, `import('…')`. */
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]*)\2/g;

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

if (!existsSync(tsc)) {
  console.error('build: node_modules/typescript is missing; run `npm ci --ignore-scripts` first');
  process.exit(1);
}

rmSync(dist, { recursive: true, force: true });

const compiled = spawnSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json')], { stdio: 'inherit' });
if (compiled.status !== 0) process.exit(compiled.status ?? 1);

/** @type {string[]} */
const problems = [];

// The test-only modules do not ship: what tsc emitted for them is replaced.
for (const [path, text] of Object.entries(STUBS)) {
  // Opened for update, so a file tsc did not emit is an error, never created,
  // and there is no check-then-write gap.
  let fd;
  try {
    fd = openSync(join(dist, path), 'r+');
  } catch {
    problems.push(`dist/${path}: tsc emitted no such file to replace with its stub (was src/${path.replace(/\.d\.ts$|\.js$/, '.ts')} moved?)`);
    continue;
  }
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0, 'utf8');
  } finally {
    closeSync(fd);
  }
}
/** `import { a, b as c } from "<specifier>"`, as tsc prints it. */
const NAMED_IMPORT = /\bimport\s*(?:type\s*)?\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\2/g;

let rewritten = 0;
const files = walk(dist);
for (const file of files) {
  if (!/\.(js|d\.ts)$/.test(file)) continue;
  let text = readFileSync(file, 'utf8');
  if (file.endsWith('.d.ts')) {
    const next = text.replace(SPECIFIER, (match, lead, quote, specifier) => {
      if (!specifier.endsWith('.ts') || specifier.endsWith('.d.ts')) return match;
      rewritten++;
      return `${lead}${quote}${specifier.slice(0, -3)}.js${quote}`;
    });
    if (next !== text) writeFileSync(file, next);
    text = next;
  }
  const where = relative(root, file);
  const stub = relative(dist, file).split('\\').join('/');
  if (!(stub in STUBS)) {
    for (const word of REPOSITORY_ONLY) if (text.includes(word)) problems.push(`${where}: contains ${JSON.stringify(word)}, which belongs to the test-only modules that do not ship`);
    // Whatever is imported from a stubbed module must be something the stub has, and it may only be imported by name.
    for (const [path, names] of Object.entries(STUB_EXPORTS)) {
      const target = join(dist, path);
      const mentions = [...text.matchAll(SPECIFIER)].filter((match) => join(dirname(file), match[3] ?? '') === target || join(dirname(file), (match[3] ?? '').replace(/\.ts$/, '.js')) === target);
      const named = [...text.matchAll(NAMED_IMPORT)].filter((match) => join(dirname(file), (match[3] ?? '').replace(/\.ts$/, '.js')) === target);
      if (mentions.length !== named.length) problems.push(`${where}: refers to ${path} other than by a plain named import`);
      for (const match of named) {
        for (const item of (match[1] ?? '').split(',').map((part) => part.trim()).filter(Boolean)) {
          const name = item.split(/\s+as\s+/)[0] ?? '';
          if (!names.includes(name)) problems.push(`${where}: imports ${name} from ${path}, which the published stub does not export`);
        }
      }
    }
  }
  for (const match of text.matchAll(SPECIFIER)) {
    const specifier = match[3] ?? '';
    if (!specifier.endsWith('.js')) problems.push(`${where}: specifier ${specifier} does not end in .js`);
    else if (!existsSync(join(dirname(file), specifier))) problems.push(`${where}: specifier ${specifier} points at a file that was not emitted`);
  }
}

if (problems.length > 0) {
  console.error(`build: ${problems.length} problem(s) in dist/`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`build: ${files.length} files in dist/ (${rewritten} declaration import specifiers rewritten to .js; ${Object.keys(STUBS).length} test-only files replaced by inert stubs)`);
