import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ours } from './reference-validator.ts';
import { generate } from './validator-gen/gen.ts';
import { RECORDED, digest, unpackBits, type Recorded } from './validator-gen/recorded.ts';

const recorded = JSON.parse(readFileSync(RECORDED, 'utf8')) as Recorded;
const cases = Array.from({ length: recorded.cases }, (_, i) => generate(recorded.seed, i));

test('the case generator is deterministic', () => {
  for (let i = 0; i < 50; i++) assert.deepEqual(generate(7, i), generate(7, i));
  assert.notDeepEqual(Array.from({ length: 20 }, (_, i) => generate(7, i).policies), Array.from({ length: 20 }, (_, i) => generate(8, i).policies));
});

test('generated policy sets get the verdict the reference recorded for them', () => {
  assert.equal(digest(cases), recorded.digest, 'the generator changed: run `node test/validator-gen/run.ts --seed <seed> --cases <n> --record` with DOGWOOD_BIN set');
  const reference = unpackBits(recorded.accepted);
  assert.equal(reference.length, cases.length);
  const wrong: string[] = [];
  cases.forEach((c, i) => {
    // `ours` throws when the engine crashes instead of refusing.
    const us = ours({ corpus: 'generated', ...c });
    if (us.accepted !== reference[i]) wrong.push(`${c.name}: the reference ${reference[i] ? 'accepts' : 'refuses'}, this package ${us.accepted ? 'accepts' : `refuses (${us.messages[0]})`}`);
  });
  assert.deepEqual(wrong, []);
  // The recording is only evidence if it has both verdicts in number.
  const accepted = reference.filter(Boolean).length;
  assert.ok(accepted > cases.length * 0.3 && accepted < cases.length * 0.8, `accept rate ${accepted}/${cases.length}`);
});
