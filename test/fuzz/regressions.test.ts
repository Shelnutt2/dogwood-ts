/**
 * Replays every fixture in test/fuzz/regressions/ (inputs that once crashed,
 * hung or parsed in super-linear time) and runs a short fixed-seed pass of the
 * fuzzer itself. Both run in a watchdogged child process (see supervise.ts), so
 * an input that hangs again fails its test instead of hanging the suite.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadFixtures, REGRESSIONS_DIR } from './fixtures.ts';
import { BUILTIN, TARGETS } from './seeds.ts';
import { runWorker, scratchDir } from './supervise.ts';
import { execute } from './targets.ts';
import type { FindingMsg, Stats } from './worker.ts';

// Generous: the largest fixture takes a second on an idle machine, and the suite runs its files side by side.
const STALL_MS = 20_000;
const scratch = scratchDir();
const idle = { seed: 1, seconds: 0, maxNesting: 0, maxLength: 0, probeCount: 0 };

const fixtures = loadFixtures();
const replayed = new Map<string, { ok: boolean; detail: string }>();
const LANES = 2;
async function replayLane(lane: number): Promise<void> {
  for (let start = 0; start < fixtures.length;) {
    const seg = await runWorker({ ...idle, mode: 'replay', start, fixturesDir: REGRESSIONS_DIR, lanes: LANES, lane }, scratch.dir, STALL_MS);
    for (const m of seg.messages) if (m.type === 'replay') replayed.set(m.name, m);
    if (!seg.stalled && !seg.died) break;
    // The worker stopped inside one fixture: fail that one and carry on with the next.
    const at = Math.max(start, seg.last?.iteration ?? start);
    replayed.set(fixtures[at]!.name, { ok: false, detail: seg.stalled ? `no progress for ${STALL_MS} ms (a hang)` : `the worker process died (exit ${seg.exitCode}, signal ${seg.signal})` });
    start = at + 1;
  }
}
await Promise.all(Array.from({ length: LANES }, (_, lane) => replayLane(lane)));

for (const { name, fixture } of fixtures) {
  test(`fuzz regression ${name}`, () => {
    const r = replayed.get(name);
    assert.ok(r, 'the fixture was not replayed');
    assert.ok(r?.ok, `recorded as: ${fixture.note}\nnow: ${r?.detail}`);
  });
}

test('every built-in seed is accepted by its target', { skip: false }, () => {
  for (const target of TARGETS) {
    BUILTIN[target].forEach((seed, i) => {
      const r = execute(target, seed);
      assert.equal(r.outcome, 'accept', `${target} seed ${i}: ${r.outcome} ${r.cls ?? ''} ${r.message ?? ''}`);
    });
  }
});

// A fixed set of inputs (same seed, same count, built-in seeds only), small and shallow enough to take about a second.
const SMOKE_INPUTS = 250;
for (const target of TARGETS) {
  test(`fuzz smoke: ${SMOKE_INPUTS} mutated ${target} inputs, only DogwoodError escapes`, async () => {
    const seg = await runWorker({ ...idle, mode: 'fuzz', target, start: 0, seconds: 60, iterations: SMOKE_INPUTS, maxNesting: 6, maxLength: 4000 }, scratch.dir, STALL_MS);
    assert.ok(!seg.stalled, `hung at iteration ${seg.last?.iteration} (node test/fuzz/run.ts reproduces it with --seed 1 --max-nesting 6 --max-length 4000)`);
    assert.ok(!seg.died, `the worker process died (exit ${seg.exitCode}, signal ${seg.signal})`);
    const findings = seg.messages.filter((m): m is FindingMsg => m.type === 'finding');
    assert.deepEqual(findings.map((f) => `${f.kind} ${f.cls}: ${f.message} [${f.sig}] ${JSON.stringify(f.input).slice(0, 300)}`), []);
    const stats = seg.messages.filter((m): m is Stats => m.type === 'stats').at(-1);
    assert.ok(stats, 'no statistics reported');
    assert.equal(stats?.inputs, SMOKE_INPUTS);
    assert.ok(stats && stats.accepted > 0 && stats.rejected > 0, `expected both accepted and rejected inputs, got ${stats?.accepted} and ${stats?.rejected}`);
  });
}

test('scratch files are removed', () => scratch.cleanup());
