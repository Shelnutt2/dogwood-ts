// Copied into an empty project by scripts/pack-check.mjs and type-checked with
// `tsc --strict` against the declarations shipped in the tarball, in a project
// with no `pg`, no `@types/pg` and no `@types/node`. It is never run. It must
// not import anything except `dogwood-ts` and `dogwood-ts/postgres`.
import { parseTraceLine } from 'dogwood-ts';
import type { Decision, Event, Options } from 'dogwood-ts';
import { CommitOutcomeUnknownError, DEFAULT_MAX_PENDING_GAPS, DEFAULT_MAX_REPLAY_AGE_SECONDS, GapNotRecordedError, KeyedQueue, MAX_KEY_LENGTH, MIN_SERVER_VERSION, PostgresEngine, PostgresStore, SCHEMA_VERSION, STORE_WIDE } from 'dogwood-ts/postgres';
import type { ClockSkew, GapFilter, HistoryGap, KeyedQueueLimits, MigrateOptions, PendingGap, PgClient, PgPool, PgResult, PostgresEngineOptions, PostgresOptions, PostgresOutcome, ProcessOptions, PruneResult, StoredEvent } from 'dogwood-ts/postgres';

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

// Replay bounds, byte bounds, the clock signal and history gaps.
const skews: ClockSkew[] = [];
const careful: PostgresOptions = {
  pool, maxReplayAgeSeconds: DEFAULT_MAX_REPLAY_AGE_SECONDS, clockSkewToleranceSeconds: 60,
  lockTimeoutMs: 500, gapLockTimeoutMs: 5000, maxPendingGaps: DEFAULT_MAX_PENDING_GAPS,
  onClockSkew: (skew: ClockSkew): void => { skews.push(skew); },
};
const bounded: PostgresEngineOptions = {
  policies: '', schema: '', maxEventBytes: 4 * 1024 * 1024, maxWindowBytes: 64 * 1024 * 1024, maxPendingPerKey: 1000, maxPending: 10_000,
  onHistoryGap: 'deny', onRefused: (_refused: Event, _reason: string, result: PostgresOutcome): void => { void result.gap; },
};
const guarded: PostgresEngine = new PostgresEngine(bounded, careful);
const ahead: number | undefined = outcome.clockAheadSeconds;
const stale: boolean = outcome.replayed === true && decision?.code === 'stale-replay';
const opened: HistoryGap | undefined = outcome.gap;
const unrecorded: { key: string; cause: string; error: string; pending?: true } | undefined = outcome.gapError;
const open: HistoryGap[] = await guarded.gaps({ limit: 100 });
const gap: HistoryGap | null = await guarded.gap(guarded.keyOf(event) ?? '');
const cleared: HistoryGap | null = await guarded.acknowledgeGap(guarded.keyOf(event) ?? '');
// A gap that could not be written: kept by the engine, listed, and reported when the engine stops.
const keptPending: boolean = unrecorded?.pending === true;
const notWritten: PendingGap[] = guarded.pendingGaps();
const everyKey: boolean = notWritten.some((g: PendingGap): boolean => g.key === STORE_WIDE && g.storeWide === true && g.count > 0 && g.key.length <= MAX_KEY_LENGTH);
const wide: HistoryGap | null = await guarded.acknowledgeGap(STORE_WIDE);
const causes: GapFilter = { cause: 'field ' };
const several: number = await guarded.acknowledgeGaps(causes) + await guarded.acknowledgeGaps();
const failed = (e: unknown): boolean => e instanceof GapNotRecordedError && e.pending && e.key === STORE_WIDE;
const forgotten: PendingGap[] = await guarded.close();
const limits: KeyedQueueLimits = { maxPerKey: 10, maxTotal: 100 };
const waiting: number = new KeyedQueue(limits).pending;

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

export { UNVALIDATED, act, ahead, cleared, everyKey, failed, fingerprint, forgotten, gap, keptPending, wide, history, lookAlike, migrated, noPool, open, opened, pruned, queued, replayed, several, stale, stamp, unchecked, unknown, unrecorded, versions, waiting, withClock, withStore };
export type { EngineCore, TestHooks };
export { unsafeSetTestHooks };
