// Copied into an empty project by scripts/pack-check.mjs and type-checked with
// `tsc --strict` against the declarations shipped in the tarball, in a project
// with no `pg`, no `@types/pg` and no `@types/node`. It is never run. It must
// not import anything except `dogwood-ts` and `dogwood-ts/postgres`.
import { parseTraceLine } from 'dogwood-ts';
import type { Decision, Event, Options } from 'dogwood-ts';
import { CommitOutcomeUnknownError, KeyedQueue, MIN_SERVER_VERSION, PostgresEngine, PostgresStore, SCHEMA_VERSION } from 'dogwood-ts/postgres';
import type { MigrateOptions, PgClient, PgPool, PgResult, PostgresEngineOptions, PostgresOptions, PostgresOutcome, ProcessOptions, PruneResult, StoredEvent } from 'dogwood-ts/postgres';

// A pool described structurally: what a caller without the driver's types would write.
const client: PgClient = {
  query: async (_text: string, _values?: unknown[]): Promise<PgResult> => ({ rows: [], rowCount: 0, command: 'SELECT' }),
  release: (_destroy?: boolean | Error): void => undefined,
};
const pool: PgPool = { connect: async () => client };

const options: PostgresEngineOptions = { policies: '', schema: '', historyLimit: 1000, providers: { declarations: { availableProviders: {} } } };
const postgres: PostgresOptions = { pool, schema: 'public', prefix: 'dogwood_', lockTimeoutMs: 2000, queueLocally: true };
const engine: PostgresEngine = new PostgresEngine(options, postgres);
const store: PostgresStore = engine.store;
const migrate: MigrateOptions = { allowDefinitionChange: false };
const migrated: Promise<void> = engine.migrate(migrate);
const event: Event = parseTraceLine('');
const retry: ProcessOptions = { idempotencyKey: 'request-1' };
const outcome: PostgresOutcome = await engine.process(event, retry);
const decision: Decision | undefined = outcome.decision;
const act: boolean = decision?.allowed === true && outcome.commitUnknown !== true;
const stamp: number | undefined = outcome.ts;
const replayed: true | undefined = outcome.replayed;
const pruned: PruneResult = await engine.prune({ batch: 100, dropEmptyKeys: false });
const history: StoredEvent[] = await engine.history(engine.keyOf(event));
const fingerprint: string = store.fingerprint;
const versions: number[] = [SCHEMA_VERSION, MIN_SERVER_VERSION];
const unknown: Error = new CommitOutcomeUnknownError('x');
const queued: Promise<number> = new KeyedQueue().run('key', async () => 1, 100);

// @ts-expect-error -- the store is Postgres: `store` is not an option of this engine.
const withStore: PostgresEngineOptions = { policies: '', schema: '', store: undefined as unknown as Options['store'] };
// @ts-expect-error -- nor is `monotonicTime`: the database stamps events.
const withClock: PostgresEngineOptions = { policies: '', schema: '', monotonicTime: false };
// @ts-expect-error -- a pool is required.
const noPool: PostgresOptions = {};
// @ts-expect-error -- the test-only hooks are not part of the public declarations.
import { unsafeSetTestHooks } from 'dogwood-ts/postgres';
// @ts-expect-error -- internals are not exported from the package.
import type { TestHooks } from 'dogwood-ts/dist/postgres-store.js';
// @ts-expect-error -- nor under any other spelling.
import type { EngineCore } from 'dogwood-ts/postgres-store';
// @ts-expect-error -- the key that loads a policy set without validation is not importable.
import { UNVALIDATED } from 'dogwood-ts/internal/unvalidated';
// @ts-expect-error -- and no option skips validation.
const unchecked: PostgresEngineOptions = { policies: '', schema: '', unsafeSkipValidation: true };
// @ts-expect-error -- nor does a symbol of the consumer's own making.
const lookAlike = (pool: PostgresOptions['pool']) => new PostgresEngine({ policies: '', schema: '' }, { pool }, Symbol('dogwood-ts unvalidated load'));

export { UNVALIDATED, act, fingerprint, history, lookAlike, migrated, noPool, pruned, queued, replayed, stamp, unchecked, unknown, versions, withClock, withStore };
export type { EngineCore, TestHooks };
export { unsafeSetTestHooks };
