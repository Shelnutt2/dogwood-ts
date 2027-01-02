/**
 * What the engine counts an event and a store at, against what they cost in
 * V8's heap (security review, G-28: the limits counted 2 to 14.8 times less
 * than the heap held, and default options ran a 1 GiB heap out of memory).
 *
 * The measuring is done by test/heap-accounting.ts in child processes (it
 * needs `--expose-gc`, and the last part a heap of a fixed size). The three
 * run side by side; each test below waits for its own.
 *
 * The bounds: nothing is counted at less than the heap it holds, but for the
 * noise of the measurement (`UNDER`); and nothing at more than a little over
 * twice that (`OVER`: text that V8 holds at one byte a character is counted at
 * two, see snapshot.ts). The same holds for an event as the Postgres store's
 * window cache holds it, decoded from its row and counted at the size stored
 * with the row.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_EVENTS, DEFAULT_MAX_WINDOW_BYTES, DEFAULT_HISTORY_LIMIT } from '../src/store.ts';

const here = dirname(fileURLToPath(import.meta.url));
const MiB = 1024 * 1024;

/** The most the heap may hold over what is counted: 5%. (Measured: 0.02%.) */
const UNDER = 1.05;
/**
 * The most that may be counted over what the heap holds. This is not the safety property (`UNDER` is): it keeps the
 * count from drifting into uselessness, and it depends on how a version of V8 lays objects out, so it is set wide of
 * what was measured. Measured on Node 22.19, 24.24 and 26.15: 2.000, 2.001 and 2.000 for one event (text kept at one
 * byte a character and counted at two); 2.247, 2.246 and 2.246 for an event decoded from its Postgres row, whose
 * strings are flat where the boundary's copies are slices; 1.53, 1.57 and 1.67 for a store, except that on 26.15 the
 * store that evicts under max_horizon measures either 1.40 or 1.95, from one run to the next (its heap is 14.0 MB or
 * 10.0 MB for the same 19.6 MB counted), and a bound of 1.75 fails the second.
 */
const OVER_EVENT = 2.25, OVER_STORE = 2.5, OVER_DECODED = 2.5;

function measure(flags: string[], args: string[]): Promise<Record<string, unknown>[]> {
  return new Promise((done, failed) => {
    // What is measured is the heap a store holds. Assert mode (test/assert-incremental.ts, loaded through NODE_OPTIONS, which a child
    // inherits) would have every decision of the fill made twice, once by rescanning a key of tens of thousands of events: it is not passed on.
    const env = { ...process.env };
    delete env['NODE_OPTIONS'];
    const child = spawn(process.execPath, [...flags, resolve(here, 'heap-accounting.ts'), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let text = '', errors = '';
    child.stdout.on('data', (d: Buffer) => { text += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { errors += d.toString(); });
    child.on('error', failed);
    child.on('close', (code, signal) => {
      if (code !== 0) return failed(new Error(`heap-accounting.ts ${args.join(' ')} ended with ${signal ?? code}: ${errors.slice(-2000)}`));
      try { done(text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)); } catch (e) { failed(e as Error); }
    });
  });
}
const events = measure(['--expose-gc'], ['events']);
const stores = measure(['--expose-gc'], ['stores']);
// One after another: each holds half a gibibyte.
const FILLS = ['records', 'small', 'indexed', 'keys', 'gaps'];
const fills = (async () => {
  const out: Record<string, unknown>[] = [];
  for (const shape of FILLS) out.push(...await measure(['--expose-gc', '--max-old-space-size=1024'], ['fill', shape]));
  return out;
})();
for (const p of [events, stores, fills]) p.catch(() => { /* reported by the test that awaits it */ });

test('G-28: an event is counted at no less than the heap its copy holds, and at no more than twice that', async () => {
  const rows = await events;
  assert.ok(rows.length >= 81, `${rows.length} measurements`);
  let least = Infinity, most = 0, where = ['', ''];
  for (const r of rows) {
    const ratio = r.ratio as number, name = `${r.name as string} (${r.via as string})`;
    assert.ok(ratio >= 1 / UNDER, `${name}: counted at ${r.counted as number} bytes and the heap holds ${r.heap as number}: undercounted by a factor of ${(1 / ratio).toFixed(2)}`);
    assert.ok(ratio <= (r.via === 'decoded' ? OVER_DECODED : OVER_EVENT), `${name}: counted at ${r.counted as number} bytes and the heap holds ${r.heap as number}: ${ratio.toFixed(2)} times over`);
    if (ratio < least) { least = ratio; where[0] = name; }
    if (ratio > most) { most = ratio; where[1] = name; }
  }
  console.log(`    ${rows.length} measurements of ${rows.length / 3} shapes (as the boundary copies them, as the store copies them, as decoded from a Postgres row): counted bytes over heap bytes runs from ${least.toFixed(3)} (${where[0]}) to ${most.toFixed(3)} (${where[1]})`);
});

test('G-28: a store counts everything it holds (events, keys, gaps, indexes) at no less than its heap', async () => {
  const rows = await stores;
  assert.ok(rows.length >= 19, `${rows.length} measurements`);
  let least = Infinity, most = 0, where = ['', ''];
  for (const r of rows) {
    const ratio = r.ratio as number, name = r.name as string;
    assert.ok(ratio >= 1 / UNDER, `${name}: the store counts ${r.counted as number} bytes and the heap grew by ${r.heap as number}: undercounted by a factor of ${(1 / ratio).toFixed(2)}`);
    assert.ok(ratio <= OVER_STORE, `${name}: the store counts ${r.counted as number} bytes and the heap grew by ${r.heap as number}: ${ratio.toFixed(2)} times over`);
    if (ratio < least) { least = ratio; where[0] = name; }
    if (ratio > most) { most = ratio; where[1] = name; }
  }
  // The shapes did what they say: gaps without events, a key an event, eviction.
  const by = (name: string) => rows.find((r) => (r.name as string).startsWith(name))!;
  assert.deepEqual([by('a gap and nothing else').events, by('a gap and nothing else').gaps], [0, 20_000]);
  assert.equal(by('a principal each: one event').keys, 20_000);
  assert.ok((by('payments under max_horizon').events as number) < 8000);
  console.log(`    ${rows.length} stores: counted bytes over heap bytes runs from ${least.toFixed(3)} (${where[0]}) to ${most.toFixed(3)} (${where[1]})`);
});

test('G-28: a store filled to its default limits fits a 1 GiB heap, with room', async () => {
  assert.deepEqual(
    [DEFAULT_MAX_BYTES, DEFAULT_MAX_EVENTS, DEFAULT_MAX_WINDOW_BYTES, DEFAULT_MAX_EVENT_BYTES, DEFAULT_HISTORY_LIMIT],
    [512 * MiB, 1_000_000, 64 * MiB, 4 * MiB, 100_000]);
  const rows = await fills;
  assert.deepEqual(rows.map((r) => r.shape), FILLS);
  const lines: string[] = [];
  for (const r of rows) {
    const used = r.heapUsed as number, peak = r.peakHeapTotal as number, limit = r.heapLimit as number, counted = r.counted as number;
    assert.match(r.reason as string, /the history store is full \(maxBytes: 536870912 bytes over all keys\)|the store-wide gap opened/, `${r.shape as string}: it filled`);
    // That the run was limited at all. Not the claim: `heap_size_limit` is the 1024 MiB of old space and whatever this version of
    // V8 adds for its young generation (1072 MiB on Node 22.19, 1216 on 24.24, 1120 on 26.15).
    assert.ok(limit >= 1024 * MiB && limit <= 1536 * MiB, `the heap was limited to ${limit} bytes`);
    assert.ok(counted <= DEFAULT_MAX_BYTES && counted > 0.98 * DEFAULT_MAX_BYTES, `${r.shape as string}: the store counts ${counted} bytes`);
    // The whole process, not the store alone: the engine, the test and Node are in it too.
    assert.ok(used <= 600 * MiB, `${r.shape as string}: ${(used / MiB).toFixed(0)} MiB of heap in use with the store full`);
    // The claim: it never had a gibibyte of heap, garbage and young generation included, while it filled. (That it did not run out
    // is the child having ended with 0, which `measure` requires.)
    assert.ok(peak >= used * 0.9 && peak < 1024 * MiB, `${r.shape as string}: the heap reached ${(peak / MiB).toFixed(0)} MiB while the store filled`);
    lines.push(`${r.shape as string} ${(used / MiB).toFixed(0)} MiB in use, ${(peak / MiB).toFixed(0)} MiB at most`);
  }
  console.log(`    heap with the default store full (512 MiB counted), under --max-old-space-size=1024 (heap_size_limit ${((rows[0]!.heapLimit as number) / MiB).toFixed(0)} MiB on ${process.version}): ${lines.join(', ')}`);
});
