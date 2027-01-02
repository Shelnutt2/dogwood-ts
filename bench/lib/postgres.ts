/**
 * The Postgres scenarios: `PostgresEngine` against a real server.
 *
 * - `latency`: one key holding N live events; decisions one at a time, then
 *   history-only appends one at a time. What a single caller waits for.
 * - `writers`: C calls in flight at once, each its own event, either spread
 *   over many keys (no two calls in flight share a key) or all on one hot key.
 *   One in four events is a decision request; the rest are history.
 *
 * Every call is one transaction (see docs/stores.md): the time measured is
 * the whole `await engine.process(event)`, as a caller sees it, including the
 * wait for a pooled connection and, on a hot key, the wait for the key.
 *
 * The server is whatever `DOGWOOD_PG_URL` points at. The cluster made by
 * `scripts/pg-test-cluster.sh` runs with `fsync = off` on a local socket, so
 * its commits cost no disk flush and no network: the figures are the engine's
 * and the driver's share of a call, plus the server's CPU. They are a floor
 * for a production database, not a prediction of one. The settings found on
 * the server are recorded with each result.
 *
 * The database stamps every event, so a freshly loaded history lies inside
 * every window; thresholds are scaled to the history size (`windowEvents`).
 * Without `DOGWOOD_PG_URL` the scenarios report `skipped` and say why.
 */
import { randomBytes } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Event } from '../../src/index.ts';
import { PostgresEngine, type PgClient, type PgPool, type PostgresOutcome } from '../../src/postgres.ts';
import { UNLIMITED_PER_KEY, sources } from './driver.ts';
import { peakRss } from './machine.ts';
import { Verdicts, baseResult, noteVerdicts, roundSummary, specParams } from './measure.ts';
import { Samples, summarize } from './stats.ts';
import { DEFAULT_LIMITS, type PostgresScenario, type Reporter, type ScenarioResult } from './types.ts';
import { historyEvent, requestEvent, streamEvent, type WorkloadSpec } from './workload.ts';

const now = () => performance.now();
const MB = 2 ** 20;
const round = (n: number, digits = 3) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);

/** The parts of `pg` used here. The module is loaded on demand so that nothing else under `bench/` needs it. */
interface Pool extends PgPool {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
  on(event: 'error', listener: (e: Error) => void): unknown;
}
async function openPool(url: string, max: number): Promise<Pool> {
  const pg = (await import('pg')).default;
  const pool = new pg.Pool({ connectionString: url, max, application_name: 'dogwood-ts-bench' }) as unknown as Pool;
  pool.on('error', () => { /* an idle connection died; the next checkout reconnects */ });
  return pool;
}

/** A pool that counts the statements sent through it. */
function counting(inner: PgPool): { pool: PgPool; statements: () => number } {
  let n = 0;
  const pool: PgPool = {
    async connect(): Promise<PgClient> {
      const client = await inner.connect();
      return {
        query: (text, values) => { n++; return client.query(text, values); },
        release: (destroy) => client.release(destroy),
        on: (event, listener) => client.on?.(event, listener),
        removeListener: (event, listener) => client.removeListener?.(event, listener),
      };
    },
  };
  return { pool, statements: () => n };
}

export interface EngineChoice { cache: boolean; raiseLimits: boolean }
/**
 * Cache on is the engine as it comes. Cache off is `cache: false`, with the step budget lifted so that rescanning a
 * large window finishes and can be timed (under the default budget it is denied).
 */
function engineFor(spec: WorkloadSpec, pool: PgPool, prefix: string, choice: EngineChoice): PostgresEngine {
  const options = { ...sources(spec), ...(choice.raiseLimits ? UNLIMITED_PER_KEY : {}), ...(choice.cache ? {} : { stepBudget: Number.MAX_SAFE_INTEGER }) };
  return new PostgresEngine(options, choice.cache ? { pool, prefix } : { pool, prefix, cache: false });
}

// ---------------------------------------------------------------- the measured clients

export interface PgJob {
  url: string;
  prefix: string;
  spec: WorkloadSpec;
  choice: EngineChoice;
  /** Indexes of the clients this process runs, out of `totalClients`. */
  clients: number[];
  totalClients: number;
  /** Keys in the store. Client c works on the keys k with k % totalClients == c, or all on key 0 when `hot`. */
  keys: number;
  hot: boolean;
  eventsPerKey: number;
  /** Events this thread sends, over its clients. */
  operations: number;
  requestShare: number;
  budgetMs: number;
}
export interface PgDone {
  decisionMs: Float64Array;
  appendMs: Float64Array;
  elapsedMs: number;
  allow: number; deny: number; forbidden: number; errors: number; firstError?: string;
  /** Events the store did not record. */
  refused: number;
  firstRefusal?: string;
}

/** Run this thread's clients: each sends its next event as soon as the previous one has been answered. */
async function runClients(job: PgJob, engine: PostgresEngine, ready: () => Promise<void>): Promise<PgDone> {
  const decisions = new Samples(), appends = new Samples();
  const tally = new Verdicts();
  let refused = 0, firstRefusal: string | undefined, sent = 0;
  /** Next position in the key's stream, per key (per thread: two threads on one hot key send the same positions). */
  const position = new Map<number, number>();
  await ready();
  const started = now();
  const stop = started + job.budgetMs;
  const client = async (c: number): Promise<void> => {
    const mine = job.hot ? [0] : Array.from({ length: job.keys }, (_, k) => k).filter((k) => k % job.totalClients === c);
    for (let turn = 0; sent < job.operations && now() < stop; turn++) {
      sent++;
      const key = mine[turn % mine.length]!;
      const at = position.get(key) ?? job.eventsPerKey;
      position.set(key, at + 1);
      const ev = streamEvent(job.spec, key, at, job.requestShare);
      const t = now();
      const out = await engine.process(ev);
      const ms = now() - t;
      if (!out.recorded) { refused++; firstRefusal ??= out.reason ?? 'no reason given'; }
      if (out.decision) { decisions.push(ms); tally.add(out); } else appends.push(ms);
    }
  };
  await Promise.all(job.clients.map(client));
  const done: PgDone = {
    decisionMs: decisions.values(), appendMs: appends.values(), elapsedMs: now() - started,
    allow: tally.allow, deny: tally.deny, forbidden: tally.forbidden, errors: tally.errors, refused,
  };
  if (tally.firstError !== undefined) done.firstError = tally.firstError;
  if (firstRefusal !== undefined) done.firstRefusal = firstRefusal;
  return done;
}

/** Body of one client process (`bench/pg-worker.ts`): its own pool, engine and window cache on the shared store. */
export async function pgWorkerMain(job: PgJob, ready: () => Promise<void>): Promise<PgDone> {
  const pool = await openPool(job.url, job.clients.length);
  try {
    return await runClients(job, engineFor(job.spec, pool, job.prefix, job.choice), ready);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

function inProcesses(jobs: PgJob[]): { ready: Promise<void>; go: () => void; done: Promise<PgDone[]>; stop: () => void } {
  const children: ChildProcess[] = [];
  const readied: Promise<void>[] = [], finished: Promise<PgDone>[] = [];
  for (const job of jobs) {
    // `advanced` serialization carries the typed arrays of latencies back as they are.
    const child = fork(fileURLToPath(new URL('../pg-worker.ts', import.meta.url)), [], { serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    children.push(child);
    let markReady!: () => void, markDone!: (d: PgDone) => void, fail!: (e: unknown) => void, finishedOk = false;
    readied.push(new Promise<void>((ok) => { markReady = ok; }));
    finished.push(new Promise<PgDone>((ok, bad) => { markDone = ok; fail = bad; }));
    child.on('message', (m: { type: 'ready' } | { type: 'done'; done: PgDone }) => { if (m.type === 'ready') markReady(); else { finishedOk = true; markDone(m.done); } });
    child.on('error', fail);
    child.on('exit', (code, signal) => { if (!finishedOk) fail(new Error(`a client process ended with ${signal ? `signal ${signal}` : `exit code ${code}`} before reporting`)); });
    child.send(job);
  }
  const done = Promise.all(finished);
  return {
    ready: Promise.race([Promise.all(readied).then(() => undefined), done.then(() => undefined)]),
    go: () => { for (const c of children) c.send('go'); },
    done,
    stop: () => { for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); },
  };
}

// ---------------------------------------------------------------- the scenario

const SETTINGS = ['server_version', 'fsync', 'synchronous_commit', 'full_page_writes', 'shared_buffers', 'max_connections'] as const;

export async function runPostgres(sc: PostgresScenario, io: Reporter): Promise<ScenarioResult> {
  const started = now();
  const deadline = started + sc.budgetMs * 0.9;
  const spec: WorkloadSpec = { ...sc.spec, windowEvents: sc.eventsPerKey + (sc.test === 'writers' ? Math.ceil(sc.operations / (sc.hot ? 1 : sc.keys)) : 0) };
  const res = baseResult(sc, {
    ...specParams(spec, DEFAULT_LIMITS), test: sc.test, eventsPerKey: sc.eventsPerKey, keys: sc.keys, clients: sc.clients, processes: sc.processes, cache: sc.cache, evaluation: sc.cache ? 'indexed' : 'rescan',
    hotKey: sc.hot, operations: sc.operations, requestShare: sc.requestShare,
  });
  const finish = () => { res.wallMs = round(now() - started, 0); return res; };
  const url = process.env['DOGWOOD_PG_URL'];
  if (!url) {
    res.status = 'skipped';
    res.notes.push('DOGWOOD_PG_URL is not set: start a throwaway cluster with `scripts/pg-test-cluster.sh start` and export the URL it prints');
    return finish();
  }
  let pool: Pool;
  try {
    pool = await openPool(url, Math.max(16, sc.processes ? 4 : sc.clients));
  } catch (e) {
    res.status = 'skipped';
    res.notes.push(`the \`pg\` driver could not be loaded (${e instanceof Error ? e.message : String(e)}): run \`npm ci\``);
    return finish();
  }
  const prefix = `bench_${randomBytes(5).toString('hex')}_`;
  let migrated = false;
  try {
    io.phase('connecting');
    const settings = (await pool.query(`SELECT ${SETTINGS.map((s) => `current_setting('${s}') AS ${s}`).join(', ')}`)).rows[0]!;
    for (const s of SETTINGS) res.params[`pg_${s}`] = String(settings[s]);
    res.params['pg_transport'] = /[?&]host=(%2F|\/)/i.test(url) ? 'unix socket' : 'tcp';
    const durable = settings['fsync'] === 'on' && settings['synchronous_commit'] !== 'off';
    res.notes.push(`PostgreSQL ${String(settings['server_version'])} over a ${res.params['pg_transport']}, fsync ${String(settings['fsync'])}, synchronous_commit ${String(settings['synchronous_commit'])}, `
      + `full_page_writes ${String(settings['full_page_writes'])}, shared_buffers ${String(settings['shared_buffers'])}: `
      + (durable ? 'commits wait for the write-ahead log to reach disk' : 'test settings, a commit does not wait for the disk, so these figures leave out what a durable commit costs'));

    const counted = counting(pool);
    const choice: EngineChoice = { cache: sc.cache, raiseLimits: sc.raiseLimits === true };
    const engine = engineFor(spec, counted.pool, prefix, choice);
    await engine.migrate();
    migrated = true;

    // History, through the engine: one transaction per event, in order within a key, sixteen keys at a time.
    io.phase(`loading ${sc.eventsPerKey} events on each of ${sc.keys} key(s)`);
    const loadMs = new Samples();
    let loaded = 0, refusal: string | undefined;
    const loadStarted = now();
    const nextKey = (() => { let k = 0; return () => (k < sc.keys ? k++ : undefined); })();
    await Promise.all(Array.from({ length: Math.min(16, sc.keys) }, async () => {
      for (let key = nextKey(); key !== undefined && refusal === undefined; key = nextKey()) {
        for (let i = 0; i < sc.eventsPerKey && refusal === undefined && now() < deadline; i++) {
          const ev = historyEvent(spec, key, i);
          const t = now();
          const out = await engine.process(ev);
          loadMs.push(now() - t);
          if (out.recorded) loaded++; else refusal = out.reason ?? 'no reason given';
        }
      }
    }));
    const loadWallMs = now() - loadStarted;
    res.ingest = { events: loaded, recorded: loaded, rejected: 0, engineMs: round(loadWallMs, 1), eventsPerSec: Math.round(loaded / (loadWallMs / 1000)) };
    if (refusal !== undefined) {
      res.status = 'failed';
      res.notes.push(`the store refused a history event while loading: ${refusal}`);
      return finish();
    }
    if (loaded < sc.eventsPerKey * sc.keys) {
      res.status = 'did-not-finish';
      res.notes.push(`did not finish within ${sc.budgetMs / 1000}s: loaded ${loaded} of ${sc.eventsPerKey * sc.keys} history events`);
      return finish();
    }

    const tally = new Verdicts();
    let decisionMs: Float64Array, appendMs: Float64Array, wallMs: number, refused = 0, firstRefusal: string | undefined;
    const see = (out: PostgresOutcome) => { if (!out.recorded) { refused++; firstRefusal ??= out.reason ?? 'no reason given'; } };

    if (sc.test === 'latency') {
      io.phase('warm-up');
      for (let w = 0; w < 20; w++) see(await engine.process(requestEvent(spec, 0, sc.eventsPerKey, 1_000_000 + w)));
      io.phase('measuring decisions');
      const decisions = new Samples(sc.operations);
      const before = counted.statements();
      const t0 = now();
      for (let d = 0; d < sc.operations && now() < deadline; d++) {
        const ev: Event = requestEvent(spec, 0, sc.eventsPerKey, d);
        const t = now();
        const out = await engine.process(ev);
        decisions.push(now() - t);
        see(out);
        tally.add(out);
      }
      wallMs = now() - t0;
      const perDecision = decisions.length ? (counted.statements() - before) / decisions.length : 0;
      io.phase('measuring appends');
      const appends = new Samples(sc.appends);
      const beforeAppends = counted.statements();
      for (let a = 0; a < sc.appends && now() < deadline; a++) {
        const ev = historyEvent(spec, 0, sc.eventsPerKey + a);
        const t = now();
        const out = await engine.process(ev);
        appends.push(now() - t);
        see(out);
      }
      decisionMs = decisions.values();
      appendMs = appends.values();
      res.metrics = { statementsPerDecision: round(perDecision, 2), statementsPerAppend: round(appends.length ? (counted.statements() - beforeAppends) / appends.length : 0, 2) };
      if (sc.cache && now() < deadline) {
        // What a decision costs when another process has written to the key since this one last looked: the cached window is stale and is read again.
        io.phase('measuring the decision after another engine wrote to the key');
        const other = engineFor(spec, pool, prefix, { cache: false, raiseLimits: choice.raiseLimits });
        const stale: number[] = [];
        for (let k = 0; k < 3 && now() < deadline; k++) {
          see(await other.process(historyEvent(spec, 0, sc.eventsPerKey + sc.appends + k)));
          const t = now();
          see(await engine.process(requestEvent(spec, 0, sc.eventsPerKey, 2_000_000 + k)));
          stale.push(now() - t);
        }
        if (stale.length) res.metrics['staleCacheDecisionMs'] = round(stale.sort((x, y) => x - y)[stale.length >> 1]!);
      }
      if (decisions.length < sc.operations || appends.length < sc.appends) {
        res.status = 'partial';
        res.notes.push(`completed ${decisions.length} of ${sc.operations} decisions and ${appends.length} of ${sc.appends} appends within the ${sc.budgetMs / 1000}s budget`);
      }
    } else {
      const left = Math.max(1000, deadline - now());
      const processes = Math.max(1, sc.processes);
      const jobs: PgJob[] = Array.from({ length: processes }, (_, t) => ({
        url, prefix, spec, choice, totalClients: sc.clients, keys: sc.keys, hot: sc.hot, eventsPerKey: sc.eventsPerKey,
        clients: Array.from({ length: sc.clients }, (_, c) => c).filter((c) => c % processes === t),
        operations: Math.ceil(sc.operations / processes), requestShare: sc.requestShare, budgetMs: left,
      }));
      let done: PgDone[];
      io.phase(`measuring ${sc.clients} client(s)${sc.processes ? ` in ${sc.processes} processes` : ''}`);
      const t0 = now();
      if (sc.processes) {
        const run = inProcesses(jobs);
        try {
          await run.ready;
          const go = now();
          run.go();
          done = await run.done;
          wallMs = now() - go;
        } finally {
          run.stop();
        }
      } else {
        const clientPool = await openPool(url, sc.clients);
        try {
          done = [await runClients(jobs[0]!, engineFor(spec, clientPool, prefix, choice), () => Promise.resolve())];
          wallMs = now() - t0;
        } finally {
          await clientPool.end().catch(() => undefined);
        }
      }
      const decisions = new Samples(), appends = new Samples();
      for (const d of done) {
        for (const v of d.decisionMs) decisions.push(v);
        for (const v of d.appendMs) appends.push(v);
        tally.allow += d.allow; tally.deny += d.deny; tally.forbidden += d.forbidden; tally.errors += d.errors; tally.decisions += d.decisionMs.length;
        tally.firstError ??= d.firstError;
        refused += d.refused;
        firstRefusal ??= d.firstRefusal;
      }
      decisionMs = decisions.values();
      appendMs = appends.values();
      const sent = decisionMs.length + appendMs.length;
      if (sent < sc.operations) {
        res.status = 'partial';
        res.notes.push(`sent ${sent} of ${sc.operations} events within the ${sc.budgetMs / 1000}s budget`);
      }
    }

    const sent = decisionMs.length + appendMs.length;
    if (decisionMs.length) {
      res.latency = { ...roundSummary(summarize(decisionMs)), rounds: [] };
      res.verdicts = { decisions: tally.decisions, allow: tally.allow, deny: tally.deny, forbidden: tally.forbidden, errors: tally.errors, digest: {} };
      if (tally.firstError !== undefined) res.verdicts.firstError = tally.firstError;
      noteVerdicts(res);
    }
    res.throughput = { decisionsPerSec: round(decisionMs.length / (wallMs / 1000), 1) };
    if (sc.test === 'writers') res.throughput.eventsPerSec = Math.round(sent / (wallMs / 1000));
    const a = summarize(appendMs), l = loadMs.summary();
    res.metrics = {
      ...res.metrics,
      appendP50Ms: round(a.p50), appendP99Ms: round(a.p99), appendMaxMs: round(a.max), appends: a.n,
      loadAppendP50Ms: round(l.p50), loadAppendP99Ms: round(l.p99),
    };
    if (refused) {
      res.status = 'failed';
      res.notes.push(`${refused} of ${sent} events were not recorded: "${firstRefusal}"`);
    }
    const size = (await pool.query(`SELECT pg_total_relation_size('public."${prefix}events"')::text AS bytes, (SELECT count(*)::text FROM public."${prefix}events") AS events`)).rows[0]!;
    const stored = Number(size['events']);
    res.memory = { retainedEvents: stored, heapBytesPerEvent: 0, rssBytesPerEvent: 0, heapUsedMB: 0, rssMB: round(process.memoryUsage.rss() / MB, 1), peakRssMB: round(peakRss() / MB, 1) };
    if (stored) res.metrics['tableBytesPerEvent'] = Math.round(Number(size['bytes']) / stored);
    return finish();
  } catch (e) {
    res.status = 'failed';
    res.notes.push(`the scenario threw: ${e instanceof Error ? e.message : String(e)}`);
    return finish();
  } finally {
    if (migrated) for (const t of ['events', 'keys', 'meta']) await pool.query(`DROP TABLE IF EXISTS public."${prefix}${t}" CASCADE`).catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}
