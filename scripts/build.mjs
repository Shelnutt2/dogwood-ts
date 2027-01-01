// Builds the publishable package into dist/: compiled ESM plus declarations.
//
//   1. Delete dist/ so a module removed from src/ cannot linger in a release.
//   2. Run tsc with tsconfig.build.json. Source files import each other with
//      `.ts` extensions (Node runs them directly in development); tsc rewrites
//      those to `.js` in the emitted JavaScript.
//   3. tsc leaves the `.ts` specifiers alone in the emitted `.d.ts` files, so
//      rewrite them here. Published declarations then use the same `.js`
//      specifiers as the JavaScript next to them.
//   4. Fail if any relative specifier in dist/ does not end in `.js` or does
//      not point at a file that was emitted.
//
// No dependencies beyond the pinned `typescript` dev dependency.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  for (const match of text.matchAll(SPECIFIER)) {
    const specifier = match[3] ?? '';
    const where = relative(root, file);
    if (!specifier.endsWith('.js')) problems.push(`${where}: specifier ${specifier} does not end in .js`);
    else if (!existsSync(join(dirname(file), specifier))) problems.push(`${where}: specifier ${specifier} points at a file that was not emitted`);
  }
}

if (problems.length > 0) {
  console.error(`build: ${problems.length} problem(s) in dist/`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`build: ${files.length} files in dist/ (${rewritten} declaration import specifiers rewritten to .js)`);
