/**
 * The Postgres side of `equivalence.ts --corpora --postgres`: for one trace,
 * two engines on stores of their own, one with the window cache (decisions
 * evaluated from the cached window's index) and one without it (every
 * decision reads its key's window and rescans it).
 *
 * Needs DOGWOOD_PG_URL (scripts/pg-test-cluster.sh). The stores take their
 * timestamps from the trace, through the store's test hook, so that verdicts
 * can be compared with the in-memory engine's.
 */
import pg from 'pg';
import type { Options } from '../../src/index.ts';
import { unsafeSetTestHooks } from '../../src/internal/test-hooks.ts';
import { unvalidated } from '../../src/internal/unvalidated.ts';
import { PostgresEngine, type PostgresOptions } from '../../src/postgres.ts';
import { cleanup, newPrefix, url } from '../postgres/helpers.ts';

const pool = new pg.Pool({ connectionString: url, max: 2 });
pool.on('error', () => undefined);

/** The test clock: the caller sets it to the timestamp of the trace event it is about to replay. */
export const clock = { ts: 0 };

/** One set of tables per store definition and cache setting, emptied between traces. */
const tables = new Map<string, string>();
async function engineFor(options: () => Options, postgres: Partial<PostgresOptions>, tag: string): Promise<PostgresEngine> {
  const make = (prefix: string): PostgresEngine => {
    try { return new PostgresEngine(options(), { ...postgres, pool, prefix }); } catch { return unvalidated(() => new PostgresEngine(options(), { ...postgres, pool, prefix })); }
  };
  const name = `${tag}:${make('probe_').store.fingerprint}`;
  let prefix = tables.get(name);
  const isNew = prefix === undefined;
  if (prefix === undefined) tables.set(name, (prefix = newPrefix()));
  // Emptied before the engine exists: its cache starts empty, so it never sees the tables change under it.
  if (!isNew) await pool.query(`TRUNCATE public."${prefix}events", public."${prefix}keys" RESTART IDENTITY`);
  const engine = make(prefix);
  unsafeSetTestHooks(engine.store, { now: () => clock.ts });
  if (isNew) await engine.migrate();
  return engine;
}

const totals = { traces: 0, hits: 0, misses: 0, stale: 0 };

export interface Pair {
  cached: PostgresEngine;
  plain: PostgresEngine;
  /** After the trace: the cache must have been what decisions were served from, and never found out of date. */
  checkCacheUsed(differ: string[], at: string): void;
}
export async function pair(options: () => Options): Promise<Pair> {
  const cached = await engineFor(options, {}, 'cached'), plain = await engineFor(options, { cache: false }, 'plain');
  return {
    cached, plain,
    checkCacheUsed(differ, at) {
      const s = cached.store.cacheStats();
      if (!s) { differ.push(`${at}: the cached engine has no cache`); return; }
      if (plain.store.cacheStats() !== undefined) differ.push(`${at}: the engine without a cache has one`);
      totals.traces++;
      totals.hits += s.hits; totals.misses += s.misses; totals.stale += s.stale;
      // Nothing else writes to these tables: a cached window is never out of date here.
      if (s.stale) differ.push(`${at}: ${s.stale} cached windows were found out of date with no other writer`);
    },
  };
}

/** Close up; returns a line for the report. Throws if the cache was never used. */
export async function done(): Promise<string> {
  await pool.end();
  await cleanup();
  if (totals.traces && totals.hits === 0) throw new Error('the window cache was never used');
  return `Postgres window cache over ${totals.traces} traces: ${totals.hits} appends and decisions served from a cached window, ${totals.misses} read from the database, ${totals.stale} found out of date`;
}
