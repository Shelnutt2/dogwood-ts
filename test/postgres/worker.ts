/**
 * A separate process for the serialization test: its own engine, its own
 * pool, its own event loop. The parent tells it which store to use and when
 * to fire; it answers with what each request was told.
 */
import pg from 'pg';
import { PostgresEngine } from '../../src/postgres.ts';
import { unsafeSetTestHooks, type TestHooks } from '../../src/internal/test-hooks.ts';
import { pay, pinned, schema, threshold } from '../store-fixtures.ts';

export interface Setup { type: 'setup'; url: string; prefix: string; k: number; poolSize: number; skipKeyLock: boolean; hash42: boolean }
export interface Fire { type: 'fire'; id: number; agent: string; count: number; now: number | null }
export interface Fired { type: 'fired'; id: number; results: { allowed: boolean; seq: number | null; reason: string | null }[] }

let engine: PostgresEngine | undefined;
let pool: pg.Pool | undefined;
const hooks: TestHooks = {};

process.on('message', (m: Setup | Fire | { type: 'stop' }) => {
  void (async () => {
    if (m.type === 'setup') {
      pool = new pg.Pool({ connectionString: m.url, max: m.poolSize });
      pool.on('error', () => undefined);
      engine = new PostgresEngine({ policies: threshold(m.k), schema, eventSchema: pinned() }, { pool, prefix: m.prefix, queueLocally: false, ...(process.env['DOGWOOD_PG_CACHE'] === 'off' ? { cache: false as const } : {}) });
      if (m.skipKeyLock) hooks.skipKeyLock = true;
      if (m.hash42) hooks.hash = () => 42n;
      unsafeSetTestHooks(engine.store, hooks);
      process.send!({ type: 'ready' });
    } else if (m.type === 'fire') {
      if (m.now === null) delete hooks.now; else { const now = m.now; hooks.now = () => now; }
      const outcomes = await Promise.all(Array.from({ length: m.count }, () => engine!.process(pay(0, m.agent, 1))));
      const results = outcomes.map((o) => ({ allowed: o.decision?.allowed === true, seq: o.seq ?? null, reason: o.reason ?? null }));
      process.send!({ type: 'fired', id: m.id, results } satisfies Fired);
    } else {
      await pool?.end();
      process.exit(0);
    }
  })().catch((e: unknown) => { console.error(e); process.exit(1); });
});
