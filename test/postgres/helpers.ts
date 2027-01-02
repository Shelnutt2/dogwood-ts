/** Shared by the Postgres tests: pools on the test cluster, and stores that clean up after themselves. */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PostgresEngine, type PgClient, type PgPool, type PostgresEngineOptions, type PostgresOptions } from '../../src/postgres.ts';
import { unsafeSetTestHooks, type TestHooks } from '../../src/internal/test-hooks.ts';
export type { TestHooks };

const given = process.env['DOGWOOD_PG_URL'];
if (!given) {
  // No silent skip: these tests prove the Postgres guarantees or they fail.
  throw new Error('DOGWOOD_PG_URL is not set. Start a throwaway cluster with `scripts/pg-test-cluster.sh start` and export the URL it prints.');
}
export const url: string = given;

/**
 * `DOGWOOD_PG_CACHE=off` runs every Postgres test with the window cache off
 * (each decision reads and rescans its key's window), as before the cache
 * existed. The default is the store's default: on. A test that sets `cache`
 * itself keeps what it set.
 */
export const cacheOff = process.env['DOGWOOD_PG_CACHE'] === 'off';
export const cacheSwitch: { cache?: false } = cacheOff ? { cache: false } : {};

const pools: pg.Pool[] = [];
/** A new pool on the test database. Closed by `cleanup`. */
export function newPool(max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max, application_name: 'dogwood-ts-test' });
  pool.on('error', () => { /* an idle connection died; the next checkout reconnects */ });
  pools.push(pool);
  return pool;
}

const prefixes: string[] = [];
/** A table prefix nobody else is using. */
export function newPrefix(): string {
  const prefix = `t_${randomBytes(6).toString('hex')}_`;
  prefixes.push(prefix);
  return prefix;
}

export interface Fresh { engine: PostgresEngine; pool: pg.Pool; prefix: string; hooks: TestHooks }
/**
 * A migrated engine on a store of its own. `hooks` is live: assign to it to
 * change the test clock or inject a failure.
 */
export async function fresh(options: PostgresEngineOptions, postgres: Partial<PostgresOptions> = {}, hooks: TestHooks = {}): Promise<Fresh> {
  const pool = (postgres.pool as pg.Pool | undefined) ?? newPool();
  const prefix = postgres.prefix ?? newPrefix();
  const engine = new PostgresEngine(options, { ...cacheSwitch, ...postgres, pool, prefix });
  unsafeSetTestHooks(engine.store, hooks);
  await engine.migrate();
  return { engine, pool, prefix, hooks };
}
/** Another engine on an existing store: a second replica, or the same one after a restart. */
export function attach(options: PostgresEngineOptions, prefix: string, hooks: TestHooks = {}, postgres: Partial<PostgresOptions> = {}): PostgresEngine {
  const engine = new PostgresEngine(options, { ...cacheSwitch, ...postgres, pool: (postgres.pool as pg.Pool | undefined) ?? newPool(), prefix });
  unsafeSetTestHooks(engine.store, hooks);
  return engine;
}

/** Drop every table this file made and close its pools. Call from `after`. */
export async function cleanup(): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    for (const prefix of prefixes.splice(0)) {
      for (const table of ['events', 'keys', 'meta']) await pool.query(`DROP TABLE IF EXISTS public."${prefix}${table}" CASCADE`);
    }
  } finally {
    await pool.end();
    await Promise.all(pools.splice(0).map((p) => p.end().catch(() => undefined)));
  }
}

/** Every statement a pool was asked to run, with its parameters. */
export interface Recorded { text: string; values: unknown[] }
/**
 * Wraps a pool so a test can see, change or fail individual statements.
 * `intercept` may return a result to use instead of running the statement,
 * throw, or return undefined to let it through.
 */
export function wrapPool(
  inner: PgPool,
  intercept: (text: string, values: unknown[], run: () => ReturnType<PgClient['query']>) => ReturnType<PgClient['query']> | undefined = () => undefined,
): { pool: PgPool; log: Recorded[]; released: (boolean | Error | undefined)[] } {
  const log: Recorded[] = [], released: (boolean | Error | undefined)[] = [];
  const pool: PgPool = {
    async connect() {
      const client = await inner.connect();
      return {
        query(text: string, values: unknown[] = []) {
          log.push({ text, values });
          const run = () => client.query(text, values);
          return intercept(text, values, run) ?? run();
        },
        release(destroy?: boolean | Error) { released.push(destroy); client.release(destroy); },
        on(event: 'error', listener: (error: Error) => void) { return client.on?.(event, listener); },
        removeListener(event: 'error', listener: (error: Error) => void) { return client.removeListener?.(event, listener); },
      };
    },
  };
  return { pool, log, released };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
