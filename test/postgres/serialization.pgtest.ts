/**
 * Decisions on one partition key are serialized across connections, pools
 * and processes.
 *
 * The policy permits a payment unless it is more than the K-th payment
 * request on the key within the hour, and a denied request still counts. So
 * of N simultaneous requests on one key exactly K may be allowed: the first
 * K in the key's order. One stale read anywhere allows a K+1-th.
 *
 * DOGWOOD_PG_SERIAL_ITERATIONS sets the number of rounds (default 200).
 */
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PostgresEngine } from '../../src/postgres.ts';
import type { TestHooks } from '../../src/internal/test-hooks.ts';
import { pay, pinned, schema, threshold } from '../store-fixtures.ts';
import { attach, cleanup, fresh, newPool, newPrefix, url } from './helpers.ts';
import type { Fire, Fired, Setup } from './worker.ts';

const ITERATIONS = Number(process.env['DOGWOOD_PG_SERIAL_ITERATIONS'] ?? 200);
const K = 5;
const options = { policies: threshold(K), schema, eventSchema: pinned() };
const PER_ENGINE = 6, PER_WORKER = 6;

interface Result { allowed: boolean; seq: number | null; reason: string | null }

class Worker {
  private child: ChildProcess;
  private waiting = new Map<number, (r: Result[]) => void>();
  private next = 0;
  private constructor(child: ChildProcess) {
    this.child = child;
    child.on('message', (m: Fired) => { if (m.type === 'fired') { this.waiting.get(m.id)!(m.results); this.waiting.delete(m.id); } });
  }
  static async start(setup: Omit<Setup, 'type' | 'url'>): Promise<Worker> {
    const child = fork(fileURLToPath(new URL('./worker.ts', import.meta.url)), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const ready = new Promise<void>((resolve, reject) => {
      child.once('message', () => resolve());
      child.once('exit', (code) => reject(new Error(`worker exited with ${code}`)));
    });
    child.send({ type: 'setup', url, ...setup } satisfies Setup);
    await ready;
    return new Worker(child);
  }
  fire(agent: string, count: number, now: number | null): Promise<Result[]> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.child.send({ type: 'fire', id, agent, count, now } satisfies Fire);
    });
  }
  stop(): Promise<void> {
    return new Promise((resolve) => { this.child.once('exit', () => resolve()); this.child.send({ type: 'stop' }); });
  }
}

/** Several engines on several pools in this process, and several more in other processes, all on one store. */
class Fleet {
  engines: PostgresEngine[] = [];
  hooks: TestHooks[] = [];
  workers: Worker[] = [];
  prefix = '';
  static async start(flags: { skipKeyLock?: boolean; hash42?: boolean } = {}): Promise<Fleet> {
    const f = new Fleet();
    const shared: TestHooks = { ...(flags.skipKeyLock ? { skipKeyLock: true } : {}), ...(flags.hash42 ? { hash: () => 42n } : {}) };
    // The first engine queues calls per key inside the process, as it does by default; the others send every call straight to the database.
    const first = await fresh(options, { pool: newPool(8), prefix: newPrefix() }, { ...shared });
    f.prefix = first.prefix;
    f.engines.push(first.engine);
    f.hooks.push(first.hooks);
    for (let i = 0; i < 2; i++) {
      const hooks = { ...shared };
      f.engines.push(attach(options, f.prefix, hooks, { pool: newPool(8), queueLocally: false }));
      f.hooks.push(hooks);
    }
    const setup = { prefix: f.prefix, k: K, poolSize: 6, skipKeyLock: flags.skipKeyLock === true, hash42: flags.hash42 === true };
    f.workers = await Promise.all([Worker.start(setup), Worker.start(setup)]);
    return f;
  }
  get requests(): number { return this.engines.length * PER_ENGINE + this.workers.length * PER_WORKER; }
  /** Every engine and every worker fires at one key at once. */
  async round(agent: string, now: number | null): Promise<Result[]> {
    for (const h of this.hooks) { if (now === null) delete h.now; else h.now = () => now; }
    const local = this.engines.flatMap((e) => Array.from({ length: PER_ENGINE }, () =>
      e.process(pay(0, agent, 1)).then((o): Result => ({ allowed: o.decision?.allowed === true, seq: o.seq ?? null, reason: o.reason ?? null }))));
    const remote = this.workers.map((w) => w.fire(agent, PER_WORKER, now));
    return [...await Promise.all(local), ...(await Promise.all(remote)).flat()];
  }
  async stop(): Promise<void> { await Promise.all(this.workers.map((w) => w.stop())); }
}

/** What a correct round looks like: everything recorded, in one total order, and exactly the first K allowed. */
function check(results: Result[], firstSeq: number, label: string): void {
  const failed = results.filter((r) => r.seq === null);
  assert.deepEqual(failed.map((r) => r.reason), [], `${label}: every request was recorded`);
  const seqs = results.map((r) => r.seq!).sort((a, b) => a - b);
  assert.deepEqual(seqs, Array.from({ length: results.length }, (_, i) => firstSeq + i), `${label}: one total order, no gaps, no duplicates`);
  const allowed = results.filter((r) => r.allowed).map((r) => r.seq!).sort((a, b) => a - b);
  assert.deepEqual(allowed, Array.from({ length: K }, (_, i) => firstSeq + i), `${label}: exactly the first ${K} are allowed`);
}

let fleet: Fleet;
before(async () => { fleet = await Fleet.start(); });
after(async () => { await fleet?.stop(); await cleanup(); });

test(`a fresh key per round: exactly ${K} of the simultaneous requests are allowed, ${ITERATIONS} times`, async () => {
  let requests = 0, allowed = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const results = await fleet.round(`fresh-${i}`, null);
    check(results, 1, `round ${i}`);
    requests += results.length;
    allowed += results.filter((r) => r.allowed).length;
  }
  assert.equal(allowed, ITERATIONS * K);
  assert.equal(requests, ITERATIONS * fleet.requests);
  // What was stored agrees with what the callers were told.
  const stored = await fleet.engines[0]!.history(fleet.engines[0]!.keyOf(pay(0, `fresh-${ITERATIONS - 1}`, 1)));
  assert.equal(stored.length, fleet.requests);
  assert.deepEqual(stored.map((s) => s.decision!.allowed), Array.from({ length: fleet.requests }, (_, i) => i < K));
  console.log(`# fresh keys: ${ITERATIONS} rounds, ${requests} requests from ${fleet.engines.length} pools and ${fleet.workers.length} other processes, ${allowed} allowed (exactly ${K} per round)`);
});

test(`one busy key, its window expiring between rounds: exactly ${K} allowed per round, ${ITERATIONS} times`, async () => {
  // The test clock jumps past max_horizon (2h) each round, so each round also prunes the last one's events, concurrently.
  let requests = 0, allowed = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const results = await fleet.round('busy', 1_000_000 + i * 10_000);
    check(results, 1 + i * fleet.requests, `round ${i}`);
    requests += results.length;
    allowed += results.filter((r) => r.allowed).length;
  }
  assert.equal(allowed, ITERATIONS * K);
  const stored = await fleet.engines[0]!.history(fleet.engines[0]!.keyOf(pay(0, 'busy', 1)));
  assert.equal(stored.length, fleet.requests, 'only the last round is still stored');
  console.log(`# busy key: ${ITERATIONS} rounds, ${requests} requests, ${allowed} allowed (exactly ${K} per round)`);
});

test('colliding lock hashes over-serialize but never mix histories', async () => {
  const colliding = await Fleet.start({ hash42: true });
  try {
    const rounds = Math.max(10, Math.floor(ITERATIONS / 10));
    for (let i = 0; i < rounds; i++) {
      // Two keys with the same hash, hit at the same time: each still allows exactly K of its own.
      const [a, b] = await Promise.all([colliding.round(`x-${i}`, null), colliding.round(`y-${i}`, null)]);
      check(a!, 1, `round ${i}, first key`);
      check(b!, 1, `round ${i}, second key`);
    }
  } finally { await colliding.stop(); }
});

test('control: without the key lock the same test fails, so it does test the lock', async () => {
  const unlocked = await Fleet.start({ skipKeyLock: true });
  try {
    let violations = 0, wrongCount = 0, most = 0;
    for (let i = 0; i < 10; i++) {
      const results = await unlocked.round(`unlocked-${i}`, null);
      const allowed = results.filter((r) => r.allowed).length;
      most = Math.max(most, allowed);
      if (allowed !== K) wrongCount++;
      try { check(results, 1, `unlocked round ${i}`); } catch { violations++; }
    }
    console.log(`# control without the key lock: ${violations} of 10 rounds fail the check; ${wrongCount} allowed something other than ${K} (at most ${most} of ${unlocked.requests})`);
    assert.ok(violations > 0 && wrongCount > 0, 'without the lock, simultaneous requests on a new key must not all see each other');
  } finally { await unlocked.stop(); }
});
