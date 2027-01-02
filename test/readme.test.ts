/** The example in README.md runs, and prints what its comments say. */
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');

test('the README example gives the answers its comments give', () => {
  const block = /```ts\n(import \{ Engine, entity[\s\S]*?)```/.exec(readFileSync(join(root, 'README.md'), 'utf8'))?.[1];
  assert.ok(block, 'README.md has the example');
  const expected = [...block.matchAll(/^console\.log\(.*?\/\/ (true|false)\b/gm)].map((m) => m[1]);
  assert.equal(expected.length, 4);
  const file = join(tmpdir(), `dogwood-ts-readme-${process.pid}.ts`);
  writeFileSync(file, block.replace("'@shelnutt2/dogwood-ts'", JSON.stringify(pathToFileURL(join(root, 'src/index.ts')).href)), { mode: 0o600 });
  try {
    const run = spawnSync(process.execPath, [file], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split('\n'), expected);
  } finally {
    rmSync(file, { force: true });
  }
});
