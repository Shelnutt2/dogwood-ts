import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { auditProblems, renderAudit } from './validator-cases/audit.ts';
import { DIAGNOSTICS, HAND_WRITTEN } from './validator-cases/index.ts';
import { AUDIT, AUDIT_HEAD, REFERENCE_COMMIT, differences, readRecording } from './validator-recorded.ts';

const recording = readRecording();

test('every hand-written validator case gets the verdict the reference recorded for it', () => {
  assert.equal(recording.reference, REFERENCE_COMMIT);
  assert.equal(Object.keys(recording.cases).length, HAND_WRITTEN.length);
  assert.deepEqual(differences(recording), []);
});

test('the audit rows are sound: each reachable diagnostic has a case the reference refuses and a neighbour it accepts', () => {
  assert.ok(DIAGNOSTICS.length > 0);
  assert.deepEqual(auditProblems(recording), []);
});

test('docs/validator-audit.md is what the rows and the recording render to', () => {
  assert.equal(readFileSync(AUDIT, 'utf8'), renderAudit(recording, readFileSync(AUDIT_HEAD, 'utf8')) + '\n', 'run `node test/validator-recorded.ts --record` with DOGWOOD_BIN set');
});
