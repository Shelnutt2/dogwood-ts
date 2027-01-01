/** Needs the reference checkout: run with DOGWOOD_REPO set (as `npm run conformance` is). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerRejects } from './provider-rejects.ts';

const repo = process.env['DOGWOOD_REPO'];

test("each provider must-reject case is rejected for the reference's reason", { skip: repo ? false : 'DOGWOOD_REPO is not set; needs a dogwood checkout' }, () => {
  const rows = providerRejects(repo!);
  assert.ok(rows.length >= 50, `found ${rows.length} provider must-reject cases`);
  for (const r of rows) assert.ok(r.same, `${r.name}: rejected with "${r.ours}", the reference says "${r.expected.join(' | ')}"`);
});
